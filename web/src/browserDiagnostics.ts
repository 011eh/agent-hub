import type { BrowserReport, BrowserView } from "./browserLog";

// These entries are available in Chromium before they are available in lib.dom.
interface PerformanceScriptTiming { duration: number; sourceURL: string; sourceCharPosition: number }
interface PerformanceLongAnimationFrameTiming extends PerformanceEntry { blockingDuration: number; scripts: PerformanceScriptTiming[] }

function currentView(): BrowserView {
  if (location.hash.startsWith("#/system")) return "system";
  if (location.hash.startsWith("#/s/")) return "conversation";
  if (location.hash.startsWith("#/new")) return "composer";
  return "sessions";
}

function startBrowserDiagnostics(): void {
  let worker: Worker;
  try { worker = new Worker(new URL("./browserWatchdog.worker.ts", import.meta.url), { type: "module" }); }
  catch { return; }
  const send = (report: BrowserReport) => worker.postMessage(report);
  const heartbeat = () => send({ kind: "heartbeat", visible: !document.hidden, view: currentView() });
  heartbeat();
  setInterval(heartbeat, 1000);
  document.addEventListener("visibilitychange", heartbeat);
  window.addEventListener("hashchange", heartbeat);
  window.addEventListener("pageshow", heartbeat);
  window.addEventListener("pagehide", () => send({ kind: "heartbeat", visible: false, view: currentView() }));

  let lastError = -Infinity;
  function reportError(kind: string, error: unknown, event?: ErrorEvent) {
    const now = performance.now();
    if (now - lastError < 1000) return;
    lastError = now;
    const name = error instanceof Error && /^[A-Za-z]{1,24}Error$/.test(error.name) ? error.name : "Error";
    const react = error instanceof Error && /^Minified React error #(\d+)/.exec(error.message);
    // Bundle offsets identify the code without storing URLs, tokens or conversation text in error messages.
    const frame = (error instanceof Error ? error.stack : "")?.match(/\/assets\/([\w.-]+\.js:\d+:\d+)/)?.[1];
    const at = frame || (event?.lineno ? `line ${event.lineno}:${event.colno}` : "");
    send({ kind: "error", view: currentView(), detail: `${kind} ${name}${react ? ` #${react[1]}` : ""}${at ? ` at ${at}` : ""}` });
  }
  window.addEventListener("error", event => reportError("Uncaught", event.error, event));
  window.addEventListener("unhandledrejection", event => reportError("Unhandled rejection", event.reason));

  if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")) {
    let lastFrame = -Infinity;
    const observer = new PerformanceObserver(list => {
      for (const frame of list.getEntries() as PerformanceLongAnimationFrameTiming[]) {
        if (document.hidden || frame.duration < 2000 || frame.startTime - lastFrame < 30_000) continue;
        lastFrame = frame.startTime;
        const script = frame.scripts.reduce<PerformanceScriptTiming | undefined>((longest, next) =>
          !longest || next.duration > longest.duration ? next : longest, undefined);
        const asset = script && /\/assets\/([\w.-]+\.js)$/.exec(script.sourceURL)?.[1];
        const detail = `Slow frame ${Math.round(frame.duration)} ms, blocking ${Math.round(frame.blockingDuration)} ms`
          + (script ? `, longest script ${Math.round(script.duration)} ms${asset ? ` at ${asset} offset ${script.sourceCharPosition}` : ""}` : "");
        send({ kind: "slow-frame", detail, view: currentView() });
      }
    });
    observer.observe({ type: "long-animation-frame", buffered: true });
  }
}

startBrowserDiagnostics();
