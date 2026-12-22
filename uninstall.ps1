# Undoes setup.ps1. Settings and paired devices are kept (see the last message).
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'host\AppleMusicRemote\bin\Release\net10.0-windows10.0.19041.0\AppleMusicRemote.exe'

# The task goes first, or it could start the host again while this runs.
$task = Get-ScheduledTask -TaskName 'Apple Music Remote watchdog' -ErrorAction SilentlyContinue
if ($task) { $task | Unregister-ScheduledTask -Confirm:$false; Write-Host 'Removed the background task.' }

Get-Process AppleMusicRemote -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object {
    $_ | Stop-Process -Force
    Write-Host 'Closed the host.'
}

$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if ((Get-ItemProperty $run -ErrorAction SilentlyContinue).AppleMusicRemote) {
    Remove-ItemProperty $run -Name AppleMusicRemote
    Write-Host 'Removed the startup entry.'
}

$link = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Apple Music Remote.lnk'
if (Test-Path $link) { Remove-Item $link; Write-Host 'Removed the desktop shortcut.' }

Write-Host "`nDone. You can delete this folder now." -ForegroundColor Green
Write-Host "Your settings and paired devices are still in $env:LOCALAPPDATA\AppleMusicRemote. Delete that folder too if you want them gone."
