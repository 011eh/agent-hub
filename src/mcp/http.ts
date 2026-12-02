import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { HubAggregator } from "../core/aggregator.ts";
import { createMcpServer } from "./server.ts";
import { extractMcpRequest, type McpCallLog } from "../core/observability.ts";

export async function handleMcpRequest(req: IncomingMessage, res: ServerResponse, hub: HubAggregator, calls?: McpCallLog): Promise<void> {
  let body: unknown;
  let parseError: string | undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) { parseError = "MCP payload too large"; break; }
    chunks.push(Buffer.from(chunk));
  }
  try { if (!parseError) body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { parseError = "Invalid JSON"; }
  const finish = calls?.start(extractMcpRequest(body, req.headers["user-agent"]), req.socket.remoteAddress);
  let bytes = 0;
  let responseText = "";
  const capture = (chunk: unknown, encoding?: BufferEncoding) => {
    if (chunk === undefined || chunk === null || typeof chunk === "function") return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding);
    bytes += buffer.byteLength;
    if (responseText.length < 64000) responseText += buffer.toString("utf8").slice(0, 64000 - responseText.length);
  };
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  res.write = ((chunk: unknown, ...args: unknown[]) => { capture(chunk, typeof args[0] === "string" ? args[0] as BufferEncoding : undefined); return (write as Function)(chunk, ...args); }) as typeof res.write;
  res.end = ((chunk: unknown, ...args: unknown[]) => { capture(chunk, typeof args[0] === "string" ? args[0] as BufferEncoding : undefined); return (end as Function)(chunk, ...args); }) as typeof res.end;
  let completed = false;
  const record = () => {
    if (completed) return;
    completed = true;
    let error = parseError;
    try {
      const response = JSON.parse(responseText);
      error ||= response.error?.message || (response.result?.isError ? response.result.content?.[0]?.text || "Tool failed" : undefined);
    } catch { /* notifications and aborted requests may have no JSON response */ }
    error ||= !res.writableFinished ? "Request disconnected" : res.statusCode >= 400 ? `HTTP ${res.statusCode}` : undefined;
    finish?.({ ok: !error, error, responseBytes: bytes });
  };
  res.once("finish", record);
  res.once("close", record);
  if (parseError) {
    res.writeHead(size > 1024 * 1024 ? 413 : 400, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: parseError } }));
    return;
  }
  const controller = new AbortController();
  const server = createMcpServer(hub, controller.signal);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      controller.abort();
      req.removeListener("aborted", onClose);
      res.removeListener("close", onClose);
      await transport.close();
      await server.close();
    })();
    return closing;
  };
  const onClose = (): void => { void close(); };
  req.once("aborted", onClose);
  res.once("close", onClose);
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
    await close();
    throw error;
  }
}
