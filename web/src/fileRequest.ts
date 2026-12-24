import { authHeaders } from "./data";
import { text } from "./strings";

export class FilePanelRequestError extends Error {
  constructor(readonly status: number) { super(text.fileRequestFailed); }
}

export async function fileRequest<T>(url: string, signal?: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    signal,
    method: body === undefined ? "GET" : "POST",
    headers: { ...authHeaders(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new FilePanelRequestError(response.status);
  }
  return response.json() as Promise<T>;
}

export function fileError(error: unknown): string {
  if (!(error instanceof FilePanelRequestError)) return text.fileRequestFailed;
  if (error.status === 401) return text.fileUnauthorized;
  if (error.status === 403) return text.fileUnreadable;
  if (error.status === 404) return text.fileMissing;
  if (error.status === 501) return text.filePeerUnsupported;
  if (error.status === 400) return text.fileInvalidPath;
  return text.fileRequestFailed;
}