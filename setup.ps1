. (Join-Path $PSScriptRoot "setup-common.ps1")

Say 'Apple Music Remote: needs .NET 10'
Need-DotNetDesktop 10
$exe = Join-Path $Here 'host\AppleMusicRemote\bin\Release\net10.0-windows10.0.19041.0\AppleMusicRemote.exe'
New-Shortcut 'Apple Music Remote' $exe
Say 'Watchdog (restarts the host if it stops)'
$act = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $Here 'tools\host-watchdog.ps1') + '"')
$trig = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 2)
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName 'Apple Music Remote watchdog' -Action $act -Trigger $trig -Settings $set -Force | Out-Null
Ok 'watchdog task added'
Start-Process $exe -WorkingDirectory (Split-Path $exe)
Done 'When Windows Firewall asks, click Allow. Pair your tablet from the tray icon (see README).'
