param(
  [string]$RemoteHost,
  [string]$RemotePath
)

$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($RemoteHost) -or [string]::IsNullOrWhiteSpace($RemotePath)) {
  throw 'Usage: npm run deploy:remote -- -RemoteHost user@host -RemotePath D:\path\to\agent-hub'
}
if ($RemotePath -notmatch '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)') {
  throw "RemotePath must be an absolute Windows path"
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$remotePathValue = [System.IO.Path]::GetFullPath($RemotePath)
$archive = Join-Path ([System.IO.Path]::GetTempPath()) ("agenthub-{0}.tar.gz" -f [guid]::NewGuid().ToString("N"))
$remoteArchiveName = "agenthub-{0}.tar.gz" -f [guid]::NewGuid().ToString("N")

function Invoke-CheckedCommand {
  param(
    [string]$FilePath,
    [string[]]$Arguments
  )

  & $FilePath @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$FilePath exited with code $LASTEXITCODE"
  }
}

function ConvertTo-PowerShellLiteral {
  param([string]$Value)
  return "'" + $Value.Replace("'", "''") + "'"
}

foreach ($toolName in @("npm", "tar", "ssh", "scp")) {
  if (-not (Get-Command $toolName -ErrorAction SilentlyContinue)) {
    throw "Required command not found: $toolName"
  }
}

Write-Host "Building the web interface..."
Invoke-CheckedCommand "npm" @("--prefix", "web", "ci")
Invoke-CheckedCommand "npm" @("run", "build:web")

if (-not (Test-Path (Join-Path $repoRoot "web\dist\index.html"))) {
  throw "The web build did not produce web\dist\index.html"
}

Write-Host "Packaging project files..."
$tarArguments = @(
  "-czf", $archive,
  "--exclude=.git", "--exclude=*/.git",
  "--exclude=node_modules", "--exclude=*/node_modules",
  "--exclude=data", "--exclude=./data",
  "--exclude=.env", "--exclude=agenthub.config.json", "--exclude=wheelhouse.config.json", "--exclude=agent-hub.config.json", "--exclude=agent-hub.config.json.bak",
  "--exclude=.claude-rewind-probe.mjs", "--exclude=.codex-briefs", "--exclude=NUL", "--exclude=*/NUL",
  "--exclude=*.log",
  "--exclude=web/test-results", "--exclude=web/playwright-report",
  "-C", $repoRoot, "."
)
Invoke-CheckedCommand "tar" $tarArguments

try {
  Write-Host "Copying project to $RemoteHost`:$remotePathValue ..."
  Invoke-CheckedCommand "scp" @($archive, "${RemoteHost}:$remoteArchiveName")

  $destinationLiteral = ConvertTo-PowerShellLiteral $remotePathValue
  $archiveLiteral = ConvertTo-PowerShellLiteral $remoteArchiveName
  $remoteScript = @"
`$ErrorActionPreference = 'Stop'
if (`$env:OS -ne 'Windows_NT') { throw 'The remote host must be Windows.' }
`$destination = $destinationLiteral
`$archive = Join-Path `$env:USERPROFILE $archiveLiteral
New-Item -ItemType Directory -Path `$destination -Force | Out-Null
`$tar = Get-Command tar.exe -ErrorAction Stop
& `$tar.Source -xzf `$archive -C `$destination
if (`$LASTEXITCODE -ne 0) { throw "Remote extraction failed with exit code `$LASTEXITCODE" }
Remove-Item -LiteralPath `$archive -Force
`$node = Get-Command node.exe -ErrorAction Stop
`$nodeVersion = [version]((& `$node.Source --version) -replace '^v', '')
if (`$nodeVersion -lt [version]'24.0') { throw 'Node.js 24 or newer is required.' }
`$npm = Get-Command npm.cmd -ErrorAction Stop
Push-Location `$destination
try {
  & `$npm.Source ci --omit=dev
  if (`$LASTEXITCODE -ne 0) { throw "npm ci failed with exit code `$LASTEXITCODE" }
} finally {
  Pop-Location
}
foreach (`$name in @('AgentHub.lnk', 'Wheelhouse.lnk', 'agent-hub.lnk')) {
  `$remoteShortcut = Join-Path ([Environment]::GetFolderPath('Programs')) `$name
  if (Test-Path -LiteralPath `$remoteShortcut) { Remove-Item -LiteralPath `$remoteShortcut -Force }
}
"@
  $encodedRemoteScript = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($remoteScript))
  $remoteCommand = "powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encodedRemoteScript"

  Write-Host "Installing remote dependencies and removing the old remote shortcut..."
  Invoke-CheckedCommand "ssh" @("-T", $RemoteHost, $remoteCommand)
  Write-Host "Creating the local Start Menu shortcut..."
  & (Join-Path $PSScriptRoot "install-start-menu.ps1")
  Write-Host "Deployment complete. Use the local AgentHub shortcut to monitor the remote machine."
}
finally {
  Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
}
