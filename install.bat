@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows.ps1" -Action install
set "rc=%errorlevel%"
pause
exit /b %rc%
