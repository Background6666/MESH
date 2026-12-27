@echo off
setlocal
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24 or newer from https://nodejs.org/ first.
  pause
  exit /b 1
)
node.exe "%~dp0install-beta.mjs" --start
if errorlevel 1 (
  pause
  exit /b 1
)
