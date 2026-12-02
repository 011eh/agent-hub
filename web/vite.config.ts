import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readEnv } from "../src/env.ts";

const hub = readEnv("AGENTHUB_URL").value ?? "http://127.0.0.1:4711";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { "/api": { target: hub, changeOrigin: true } } },
  build: { outDir: "dist", emptyOutDir: true },
});
