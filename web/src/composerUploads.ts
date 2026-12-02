import { authHeaders, catalog } from "./data";
import { attachmentText as a, controlText as t } from "./strings";

export interface Upload { id: string; name: string; path: string; size: number; mime: string; image: boolean }

export function uploadFile(file: File, progress: (value: number) => void, signal: AbortSignal): Promise<Upload> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("POST", `/api/uploads?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    for (const [name, value] of Object.entries(authHeaders())) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = event => { if (event.lengthComputable) progress(Math.round(event.loaded / event.total * 100)); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); } catch { reject(new Error(a.uploadFailed)); }
      } else {
        let error = `${a.uploadFailed} (HTTP ${xhr.status})`;
        try {
          const body = JSON.parse(xhr.responseText);
          const detail = typeof body.error === "string" ? body.error : body.error?.message;
          if (detail) error += ` · ${detail}`;
        } catch { /* Keep the HTTP status when the server cannot return JSON. */ }
        if (xhr.status === 403) catalog.update({ ...catalog.value, controlAllowed: false, controlError: t.denied });
        reject(new Error(error));
      }
    };
    // A stalled connection must settle, or submit waits on it forever.
    xhr.timeout = 5 * 60_000;
    xhr.ontimeout = () => reject(new Error(a.uploadFailed));
    xhr.onerror = () => reject(new Error(a.uploadFailed));
    xhr.onabort = () => reject(new Error(a.uploadInterrupted));
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { reject(new Error(a.uploadInterrupted)); return; }
    xhr.send(file);
  });
}
