import { execFile } from "node:child_process";

// The hub runs in the background, so Windows opens its child windows behind the browser.
// The synthetic Alt key press lets this process hand over and take the foreground.
const source = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class HubForeground {
  delegate bool Callback(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr state);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int process);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  public static long[] Windows(string className) {
    var found = new List<long>();
    EnumWindows((window, state) => {
      if (!IsWindowVisible(window) || GetWindowTextLength(window) == 0) return true;
      var name = new StringBuilder(256);
      GetClassName(window, name, name.Capacity);
      if (className.Length == 0 || name.ToString() == className) found.Add(window.ToInt64());
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  static void TapAlt() { keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); }
  public static void Allow() { TapAlt(); AllowSetForegroundWindow(-1); }
  public static bool Activate(long handle) {
    var window = new IntPtr(handle);
    if (IsIconic(window)) ShowWindow(window, 9);
    TapAlt();
    SetForegroundWindow(window);
    if (GetForegroundWindow() == window) return true;
    // Share the input queue of the current foreground window to get past the focus lock.
    var current = GetCurrentThreadId();
    var owner = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
    AttachThreadInput(current, owner, true);
    BringWindowToTop(window);
    SetForegroundWindow(window);
    AttachThreadInput(current, owner, false);
    if (GetForegroundWindow() == window) return true;
    // Restoring a minimized window activates it.
    ShowWindow(window, 6);
    ShowWindow(window, 9);
    return GetForegroundWindow() == window;
  }
}`;

const script = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${source}
'@
$folder = $env:AGENTHUB_OPEN_FOLDER
$class = if ($folder) { 'CabinetWClass' } else { '' }
$before = [HubForeground]::Windows($class)
[HubForeground]::Allow()
Start-Process -FilePath $env:AGENTHUB_OPEN_COMMAND -ArgumentList $env:AGENTHUB_OPEN_ARGUMENT
try {
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Milliseconds 100
    $window = [HubForeground]::Windows($class) | Where-Object { $before -notcontains $_ } | Select-Object -First 1
    # Explorer may reuse a window that already shows the folder.
    if (-not $window -and $folder -and $attempt -ge 8) {
      $window = (New-Object -ComObject Shell.Application).Windows() |
        Where-Object { $_.Document.Folder.Self.Path -eq $folder } | Select-Object -First 1 -ExpandProperty HWND
    }
    if ($window) { [void][HubForeground]::Activate([long]$window); break }
  }
} catch {}`;

/** Starts a Windows application and brings its window in front of the caller's browser. */
export function openInForeground(command: string, argumentLine: string, folder: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 30_000, env: { ...process.env, AGENTHUB_OPEN_COMMAND: command, AGENTHUB_OPEN_ARGUMENT: argumentLine, AGENTHUB_OPEN_FOLDER: folder } },
      error => error ? reject(new Error(`Could not open ${command}`, { cause: error })) : resolve());
  });
}
