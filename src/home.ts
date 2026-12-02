import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readEnv } from "./env.ts";

export function agenthubHome(env: NodeJS.ProcessEnv = process.env, userHome = homedir()): string {
  const override = readEnv("AGENTHUB_HOME", env).value;
  if (override !== undefined) return override;
  const home = join(userHome, ".agenthub");
  return [home, join(userHome, ".wheelhouse"), join(userHome, ".agent-hub")].find(existsSync) ?? home;
}
