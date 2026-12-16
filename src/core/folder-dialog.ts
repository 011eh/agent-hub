import { execFile } from "node:child_process";
import { ControlError } from "../model/index.ts";

// The modern Explorer folder picker. Windows PowerShell's FolderBrowserDialog only offers the old tree.
const source = `
using System;
using System.Runtime.InteropServices;
public static class HubFolderDialog {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialog {}
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(); void GetParent();
    void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }
  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
    void SetOptions(uint options); void GetOptions(out uint options);
    void SetDefaultFolder(); void SetFolder(IShellItem item); void GetFolder(); void GetCurrentSelection();
    void SetFileName(); void GetFileName(); void SetTitle(); void SetOkButtonLabel(); void SetFileNameLabel();
    void GetResult(out IShellItem item);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);
  public static string Pick(string initial, IntPtr owner) {
    var dialog = (IFileDialog)new FileOpenDialog();
    uint options; dialog.GetOptions(out options);
    dialog.SetOptions(options | 0x20 | 0x40); // pick folders, file system only
    if (!String.IsNullOrEmpty(initial)) try {
      var iid = typeof(IShellItem).GUID; IShellItem folder;
      SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out folder);
      dialog.SetFolder(folder);
    } catch (Exception) {}
    var result = dialog.Show(owner);
    if (result == unchecked((int)0x800704C7)) return null; // cancelled
    Marshal.ThrowExceptionForHR(result);
    IShellItem item; dialog.GetResult(out item);
    string path; item.GetDisplayName(0x80058000, out path);
    return path;
  }
}`;

// The hub has no window of its own, so a topmost owner keeps the dialog above the browser.
const script = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
${source}
'@
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; StartPosition = 'CenterScreen' }
$owner.Show(); $owner.Activate()
try { $path = [HubFolderDialog]::Pick($env:AGENTHUB_PICK_INITIAL, $owner.Handle) } finally { $owner.Close() }
if ($path) { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path))) }`;

export type FolderPicker = (initial: string | undefined, signal?: AbortSignal) => Promise<string | null>;

/** Opens the system folder dialog on the hub's machine; null means the user cancelled. */
export const pickFolder: FolderPicker = (initial, signal) => {
  if (process.platform !== "win32") return Promise.reject(new ControlError("unavailable", "The system folder dialog requires Windows"));
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 10 * 60_000, signal, env: { ...process.env, AGENTHUB_PICK_INITIAL: initial ?? "" } },
      (error, stdout) => {
        if (error) reject(new ControlError("unavailable", "The system folder dialog failed"));
        else resolve(stdout.trim() ? Buffer.from(stdout.trim(), "base64").toString("utf8") : null);
      });
  });
};
