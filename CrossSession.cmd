@echo off
setlocal
title CrossSession
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo CrossSession needs Node.js 20 or newer. Get it from https://nodejs.org, then open this again.
  pause
  exit /b 1
)
if not exist "node_modules\" (
  echo Setting up, this happens once...
  call npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  if errorlevel 1 (
    echo Setup did not finish. Check your internet connection and open this again.
    pause
    exit /b 1
  )
)
node src\cli.js open
if errorlevel 1 pause
