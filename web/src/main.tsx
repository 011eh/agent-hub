import "./browserDiagnostics";
import "./fontSize";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installSlidingPill } from "./slidingPill";

installSlidingPill();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
