import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import type { MachineDevice, MachineOs } from "../model/index.ts";

export interface DeviceInfo { os: MachineOs; device: MachineDevice }

/** Win32_ComputerSystem.PCSystemType: 2 is mobile, 4/5/7 are server roles; everything else counts as a desktop. */
export function windowsDevice(pcSystemType: number): MachineDevice {
  if (pcSystemType === 2) return "portable";
  if ([4, 5, 7].includes(pcSystemType)) return "server";
  return "desktop";
}

export function macDevice(model: string): MachineDevice {
  return /macbook/i.test(model) ? "portable" : "desktop";
}

/** SMBIOS chassis types; a machine without battery or DMI data (VM, container) is treated as a server. */
export function linuxDevice(battery: boolean, chassisType?: number): MachineDevice {
  if (battery || [8, 9, 10, 14, 31, 32].includes(chassisType ?? -1)) return "portable";
  if ([3, 4, 5, 6, 7, 13, 15, 16, 24, 35, 36].includes(chassisType ?? -1)) return "desktop";
  return "server";
}

export function machineOs(platform: NodeJS.Platform): MachineOs {
  return platform === "win32" ? "windows" : platform === "darwin" ? "macos" : platform === "linux" ? "linux" : "other";
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { timeout: 10_000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout)));
}

/** Best effort; failures fall back to a desktop so startup never depends on it. */
export async function detectDevice(platform: NodeJS.Platform = process.platform): Promise<DeviceInfo> {
  const os = machineOs(platform);
  try {
    if (os === "windows") {
      const output = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_ComputerSystem).PCSystemType"]);
      return { os, device: windowsDevice(Number(output.trim())) };
    }
    if (os === "macos") return { os, device: macDevice(await run("sysctl", ["-n", "hw.model"])) };
    if (os === "linux") {
      const supplies = await readdir("/sys/class/power_supply").catch(() => [] as string[]);
      const chassis = Number((await readFile("/sys/class/dmi/id/chassis_type", "utf8").catch(() => "")).trim()) || undefined;
      return { os, device: linuxDevice(supplies.some(name => /^BAT/i.test(name)), chassis) };
    }
  } catch { /* fall through */ }
  return { os, device: "desktop" };
}

let cached: Promise<DeviceInfo> | undefined;
/** Detected once per process. */
export function localDevice(): Promise<DeviceInfo> {
  return cached ??= detectDevice();
}
