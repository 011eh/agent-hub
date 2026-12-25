import { useEffect, useRef } from "react";
import type { FileExcerpt } from "../../src/model/index";

/** A file, or some of its lines, that the user wants in a conversation's next message. `path` is absolute. */
export interface FileContext { path: string; name: string; excerpt?: FileExcerpt }

const eventName = "agenthub:file-context";
interface Detail { sessionId: string | undefined; file: FileContext }

/** Offers a file to the composer of a session, or of the new conversation when `sessionId` is undefined.
 *  Returns false when no composer took it. */
export function addFileContext(sessionId: string | undefined, file: FileContext): boolean {
  return !window.dispatchEvent(new CustomEvent<Detail>(eventName, { cancelable: true, detail: { sessionId, file } }));
}

/** `receive` returns true when the composer added the file. */
export function useFileContextReceiver(sessionId: string | undefined, receive: (file: FileContext) => boolean): void {
  const latest = useRef(receive);
  latest.current = receive;
  useEffect(() => {
    const listen = (event: Event) => {
      const { detail } = event as CustomEvent<Detail>;
      if (!event.defaultPrevented && detail.sessionId === sessionId && latest.current(detail.file)) event.preventDefault();
    };
    window.addEventListener(eventName, listen);
    return () => window.removeEventListener(eventName, listen);
  }, [sessionId]);
}
