$ErrorActionPreference = "Stop"

# Keep this file ASCII: Windows PowerShell 5.1 reads a script without a BOM in the system code page.
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$launcher = Join-Path $PSScriptRoot "start-agenthub.ps1"
$programs = [Environment]::GetFolderPath("Programs")
$shortcutPath = Join-Path $programs "AgentHub.lnk"
$shell = New-Object -ComObject WScript.Shell

# Remove shortcuts that earlier versions created under other names.
Get-ChildItem -LiteralPath $programs -Filter *.lnk |
  Where-Object { $_.FullName -ne $shortcutPath -and $_.Name -match '^(AgentHub|agent-hub|Wheelhouse)\b' } |
  Where-Object { $shell.CreateShortcut($_.FullName).Arguments -match 'start-(agenthub|agent-hub|wheelhouse)\.ps1' } |
  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force; Write-Host "Removed old shortcut: $($_.Name)" }

$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`""
$shortcut.WorkingDirectory = $projectRoot
$shortcut.Description = "Start AgentHub"
$shortcut.IconLocation = "$(Join-Path $projectRoot 'assets\agenthub.ico'),0"
$shortcut.Save()

Write-Host "Created Start Menu shortcut: $shortcutPath"
