param([int]$Port)

$ErrorActionPreference = "Stop"
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Get-AgentHubEnv {
  param([string]$Name)
  $value = [Environment]::GetEnvironmentVariable("AGENTHUB_$Name")
  if ($null -eq $value) { $value = [Environment]::GetEnvironmentVariable("WHEELHOUSE_$Name") }
  if ($null -eq $value) { $value = [Environment]::GetEnvironmentVariable("AGENT_HUB_$Name") }
  return $value
}

$configPath = Get-AgentHubEnv "CONFIG"
if ($null -eq $configPath) {
  $configPath = Join-Path $projectRoot "agenthub.config.json"
  if (-not (Test-Path -LiteralPath $configPath)) {
    foreach ($name in @("wheelhouse.config.json", "agent-hub.config.json")) {
      $legacyConfig = Join-Path $projectRoot $name
      if (Test-Path -LiteralPath $legacyConfig) { $configPath = $legacyConfig; break }
    }
  }
} elseif (-not [System.IO.Path]::IsPathRooted($configPath)) {
  $configPath = Join-Path $projectRoot $configPath
}

if (-not $PSBoundParameters.ContainsKey("Port")) {
  $configuredPort = Get-AgentHubEnv "PORT"
  if ($null -ne $configuredPort) {
    $Port = [int]$configuredPort
  } elseif (Test-Path $configPath) {
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $Port = if ($config.port) { [int]$config.port } else { 4711 }
  } else {
    $Port = 4711
  }
}

function Test-HubListener {
  param([int]$ListenPort)

  $client = [System.Net.Sockets.TcpClient]::new()
  try {
    $connect = $client.ConnectAsync("127.0.0.1", $ListenPort)
    return $connect.Wait(500) -and $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

if (-not (Test-HubListener $Port)) {
  $node = Get-Command node.exe -ErrorAction Stop
  $logs = Join-Path $projectRoot "data"
  New-Item -ItemType Directory -Path $logs -Force | Out-Null
  # Start-Process truncates redirected logs; keep the previous run's output for crash analysis.
  foreach ($name in @("hub.out.log", "hub.err.log")) {
    $current = Join-Path $logs $name
    if ((Test-Path -LiteralPath $current) -and (Get-Item -LiteralPath $current).Length -gt 0) {
      Move-Item -LiteralPath $current -Destination (Join-Path $logs ($name -replace "\.log$", ".prev.log")) -Force
    }
  }
  New-Item -ItemType Directory -Path (Join-Path $logs "reports") -Force | Out-Null
  # The watchdog starts node, restarts it after abnormal exits and records every exit code in data\watch.log.
  $watcher = Join-Path $PSScriptRoot "watch-agenthub.ps1"
  $shell = (Get-Command powershell.exe -ErrorAction Stop).Source
  Start-Process -FilePath $shell -WorkingDirectory $projectRoot -WindowStyle Hidden `
    -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watcher`" -Port $Port" | Out-Null

  $ready = $false
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Seconds 1
    if (Test-HubListener $Port) {
      $ready = $true
      break
    }
  }

  if (-not $ready) {
    throw "AgentHub did not start on localhost:$Port. Check data\hub.err.log, the project configuration and the Node.js installation."
  }
}
