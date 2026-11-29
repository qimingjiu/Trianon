@echo off
setlocal
title Trianon Mobile
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -ChooseNetwork
set "trianonExit=%errorlevel%"
if not "%trianonExit%"=="0" pause
exit /b %trianonExit%
