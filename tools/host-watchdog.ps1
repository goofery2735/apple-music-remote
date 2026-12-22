# Keeps the Apple Music Remote host running. Run every 2 minutes (not 1, to cut
# background PowerShell launches) by the scheduled task
# "Apple Music Remote watchdog" (through conhost --headless, so no window ever shows):
# each run checks for the host, starts it if missing, writes a line to the log and exits.
# A long-running version of this script kept vanishing with no trace, so
# nothing here stays alive between checks.
#
# A host that is running but no longer answers (frozen) is also restarted,
# after 2 failed checks in a row (about 4 minutes), so one slow moment never kills it.
$exe = Join-Path (Split-Path $PSScriptRoot) 'host\AppleMusicRemote\bin\Release\net10.0-windows10.0.19041.0\AppleMusicRemote.exe'
$dir = Join-Path $env:LOCALAPPDATA 'AppleMusicRemote\logs'
$log = Join-Path $dir 'watchdog.log'
$failFile = Join-Path $dir 'watchdog.failures'
function Note($text) { Add-Content -Path $log -Value ("{0:yyyy-MM-dd HH:mm:ss.fff} {1}" -f (Get-Date), $text) }
function Start-Host {
    Start-Process $exe -ArgumentList '--quiet' -WindowStyle Hidden
    Start-Sleep 5
    $p = Get-Process AppleMusicRemote -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) { Note "host started, pid $($p.Id)" } else { Note "host did not start" }
}

$running = Get-Process AppleMusicRemote -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $running) {
    # Tray > Exit leaves this note, and starting the host again removes it.
    if (Test-Path (Join-Path $env:LOCALAPPDATA 'AppleMusicRemote\exited-by-user')) { exit 0 }
    Note "host not running, starting it"
    Start-Host
    Remove-Item $failFile -ErrorAction SilentlyContinue
    exit 0
}

# The port the host was set to use (config.json "Port"), 8787 if not set.
$port = 8787
try {
    $cfg = Get-Content (Join-Path $env:LOCALAPPDATA 'AppleMusicRemote\config.json') -Raw | ConvertFrom-Json
    if ($cfg.Port -is [int] -or $cfg.Port -is [long]) { if ($cfg.Port -gt 0 -and $cfg.Port -lt 65536) { $port = [int]$cfg.Port } }
} catch { }

# Running: does it answer? /api/info needs no key and never touches Apple Music.
$ok = $false
try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/info" -UseBasicParsing -TimeoutSec 10
    $ok = $r.StatusCode -eq 200
} catch { $ok = $false }

if ($ok) {
    Remove-Item $failFile -ErrorAction SilentlyContinue
    exit 0
}

# A host started in the last 2 minutes may still be starting up.
if (((Get-Date) - $running.StartTime).TotalSeconds -lt 120) { exit 0 }

$fails = 0
if (Test-Path $failFile) { [int]::TryParse((Get-Content $failFile -Raw).Trim(), [ref]$fails) | Out-Null }
$fails++
Set-Content -Path $failFile -Value $fails
Note "host pid $($running.Id) did not answer (check $fails of 2)"
if ($fails -lt 2) { exit 0 }

Note "host pid $($running.Id) frozen, restarting it"
Stop-Process -Id $running.Id -Force -ErrorAction SilentlyContinue
Start-Sleep 2
Start-Host
Remove-Item $failFile -ErrorAction SilentlyContinue
