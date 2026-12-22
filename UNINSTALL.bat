@echo off
title Uninstall
echo This closes Apple Music Remote and removes its background task, startup entry and desktop shortcut.
echo Close this window to cancel, or
pause
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1"
echo.
pause
