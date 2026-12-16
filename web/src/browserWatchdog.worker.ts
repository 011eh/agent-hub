import { writeBrowserLog, type BrowserReport, type BrowserView } from "./browserLog";

const stallMs = 5000;
let lastBeat: number | undefined;
let view: BrowserView = "sessions";
let stalled = false;
let lastCheck = performance.now();

self.onmessage = ({ data }: MessageEvent<BrowserReport>) => {
  if (data.kind !== "heartbeat") {
    void writeBrowserLog(data.kind === "error" ? "error" : "warn", `${data.detail} (view=${data.view})`);
    return;
  }
  const now = performance.now();
  if (stalled && lastBeat !== undefined) {
    void writeBrowserLog("info", `Page main thread responded after ${Math.round(now - lastBeat)} ms (view=${view})`);
  }
  view = data.view;
  lastBeat = data.visible ? now : undefined;
  stalled = false;
};

// The worker can record an ongoing stall even if the page is reloaded before its next heartbeat.
setInterval(() => {
  const now = performance.now();
  if (now - lastCheck > stallMs && lastBeat !== undefined && !stalled) {
    // The watchdog itself was suspended (for example during sleep). Start a fresh observation.
    lastBeat = now;
  } else if (!stalled && lastBeat !== undefined && now - lastBeat >= stallMs) {
    stalled = true;
    void writeBrowserLog("warn", `Page main thread unresponsive for ${Math.round(now - lastBeat)} ms (view=${view})`);
  }
  lastCheck = now;
}, 1000);
