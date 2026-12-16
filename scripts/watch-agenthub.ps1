# Keeps AgentHub running: restarts it whenever it exits abnormally (non-zero exit code).
# A clean exit (0) is a shutdown or a self-restart; in the self-restart case the new process is watched by port.
# Every abnormal exit is recorded in data\watch.log (code, uptime, last sampled memory) and its logs are archived with a timestamp.
param([int]$Port = 4711)

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$logs = Join-Path $projectRoot "data"
New-Item -ItemType Directory -Path $logs -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $logs "reports") -Force | Out-Null
$node = (Get-Command node.exe -ErrorAction Stop).Source
$nodeArgs = "--report-on-fatalerror --report-directory=data/reports --max-old-space-size=4096 src/main.ts"

function Test-HubListener {
  $client = [System.Net.Sockets.TcpClient]::new()
  try { return $client.ConnectAsync("127.0.0.1", $Port).Wait(500) -and $client.Connected }
  catch { return $false }
  finally { $client.Dispose() }
}

function Get-ExitMeaning([int]$Code) {
  switch ($Code) {
    0 { "clean exit" }
    1 { "JS error or fault storm (see crash.log)" }
    -1073741819 { "0xC0000005 access violation (native crash)" }
    -1073740791 { "0xC0000409 stack buffer overrun / fast-fail (native crash)" }
    -1073740940 { "0xC0000374 heap corruption (native crash)" }
    -1073741571 { "0xC00000FD stack overflow" }
    -1073741510 { "0xC000013A terminated by Ctrl+C/close" }
    134 { "abort, typically V8 fatal error / OOM (see data\reports)" }
    default { "unknown" }
  }
}

while ($true) {
  # Never start a second hub while one is serving: it would overwrite the live hub's logs, and a hub that
  # starts on the same database marks the running jobs failed.
  if (Test-HubListener) { Start-Sleep -Seconds 5; continue }
  $startedAt = Get-Date
  $process = Start-Process -FilePath $node -ArgumentList $nodeArgs -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $logs "hub.out.log") -RedirectStandardError (Join-Path $logs "hub.err.log")
  # Without a cached handle, Windows PowerShell reports ExitCode as $null, which looked like a crash and restarted the hub every few seconds.
  $null = $process.Handle
  $peakMb = 0
  while (-not $process.WaitForExit(30000)) {
    try { $process.Refresh(); $peakMb = [Math]::Max($peakMb, [int]($process.WorkingSet64 / 1MB)); $handles = $process.HandleCount } catch { }
  }
  $code = $process.ExitCode
  $uptime = [int]((Get-Date) - $startedAt).TotalSeconds
  $lastSample = $null
  $resourceLog = Join-Path $logs "resource.log"
  if (Test-Path -LiteralPath $resourceLog) { $lastSample = Get-Content -LiteralPath $resourceLog -Tail 1 }
  Add-Content -LiteralPath (Join-Path $logs "watch.log") -Value "$(Get-Date -Format o) pid=$($process.Id) exit=$code ($(Get-ExitMeaning $code)) uptime=${uptime}s peakWorkingSet=${peakMb}MB lastHandles=$handles lastSample=[$lastSample]"
  if ($code -eq 0) {
    Start-Sleep -Seconds 15
    if (-not (Test-HubListener)) { break }   # intentional shutdown
    while (Test-HubListener) { Start-Sleep -Seconds 5 }   # replaced by a self-restart; take over when it goes down
    continue
  }
  # Archive the failed run's output with a timestamp before the next start truncates it.
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  foreach ($name in @("hub.out.log", "hub.err.log")) {
    $current = Join-Path $logs $name
    if (Test-Path -LiteralPath $current) {
      Copy-Item -LiteralPath $current -Destination (Join-Path $logs ($name -replace "\.log$", ".$stamp.crash.log")) -Force
    }
  }
  # Keep only the 20 newest archived crash logs.
  Get-ChildItem -LiteralPath $logs -Filter "hub.*.crash.log" | Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 | Remove-Item -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 3
}
