@echo off
setlocal
cd /d "%~dp0\..\hub"
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 20+ not found in PATH. Install from https://nodejs.org
  pause
  exit /b 1
)
if not exist "node_modules" (
  echo [setup] Installing hub dependencies...
  call npm ci --omit=dev --no-fund --no-audit
  if errorlevel 1 (
    echo [ERROR] npm ci failed.
    pause
    exit /b 1
  )
)
node run-all.mjs --open-ui %*
if errorlevel 1 pause
