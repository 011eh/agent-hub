import type { IncomingMessage } from "node:http";
import { parseListen, type HubConfig } from "../config.ts";

const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];

export function listenerHostname(req: IncomingMessage): string {
  const address = req.socket.localAddress?.replace(/^::ffff:/, "") ?? "";
  return address.includes(":") ? `[${address}]` : address;
}

export function listenerRejection(req: IncomingMessage, lan: boolean, config: HubConfig): string | undefined {
  const port = req.socket.localPort;
  const host = req.headers.host?.toLowerCase();
  const localHosts = loopbackHosts.map(name => `${name}:${port}`);
  if (!lan && (!host || !localHosts.includes(host))) return "Forbidden Host header";
  const origin = req.headers.origin;
  if (origin === undefined) return;
  if (!lan) {
    if (localHosts.some(host => origin === `http://${host}`) || config.allowedOrigins?.includes(origin)) return;
    return "Forbidden Origin header";
  }
  // A wildcard bind has no public origin. Use the interface that accepted this
  // request, plus loopback aliases when the connection itself is loopback.
  const addressHost = listenerHostname(req);
  const hosts = [`${addressHost}:${port}`];
  if (addressHost === "[::1]" || addressHost.startsWith("127.")) hosts.push(...localHosts);
  const configuredHost = parseListen(config.lan!.listen).host;
  if (configuredHost !== "0.0.0.0" && configuredHost !== "::") {
    hosts.push(`${configuredHost.includes(":") ? `[${configuredHost}]` : configuredHost}:${port}`.toLowerCase());
  }
  if (host && hosts.includes(host) && origin === `http://${host}`) return;
  return "Forbidden Origin header";
}
