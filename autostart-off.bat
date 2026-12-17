@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows.ps1" -Action autostart-off
set "rc=%errorlevel%"
if not "%rc%"=="0" pause
exit /b %rc%
