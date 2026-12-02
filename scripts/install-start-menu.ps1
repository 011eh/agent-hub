$ErrorActionPreference = "Stop"

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$launcher = Join-Path $PSScriptRoot "start-agenthub.ps1"
$programs = [Environment]::GetFolderPath("Programs")
$shortcutPath = Join-Path $programs "AgentHub - 远端监控.lnk"
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $PSHOME "powershell.exe"
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$launcher`""
$shortcut.WorkingDirectory = $projectRoot
$shortcut.Description = "Start local AgentHub and open the remote monitoring dashboard"
$shortcut.IconLocation = "$(Join-Path $projectRoot 'assets\agenthub.ico'),0"
$shortcut.Save()

Write-Host "Created Start Menu shortcut: $shortcutPath"
