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
  Start-Process -FilePath $node.Source -ArgumentList "src/main.ts" -WorkingDirectory $projectRoot -WindowStyle Hidden | Out-Null

  $ready = $false
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Seconds 1
    if (Test-HubListener $Port) {
      $ready = $true
      break
    }
  }

  if (-not $ready) {
    throw "AgentHub did not start on 127.0.0.1:$Port. Check the remote project configuration and Node.js installation."
  }
}

Start-Process "http://127.0.0.1:$Port"
