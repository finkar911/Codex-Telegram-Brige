@echo off
cd /d "%~dp0"
node bridge.js %*
if errorlevel 1 pause
