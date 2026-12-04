@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install Node.js 24 LTS from https://nodejs.org/
  echo Then close this window and run start-dev.cmd again.
  pause
  exit /b 1
)
node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]<22||(v[0]===22&&v[1]<12)?1:0)"
if errorlevel 1 (
  echo Node.js 22.12 or newer is required. Node.js 24 was used for verification.
  pause
  exit /b 1
)
if not exist "node_modules\.package-lock.json" (
  echo Installing dependencies. Internet access is required for the first run.
  call npm.cmd ci
  if errorlevel 1 (
    echo Installation failed. Please read README.md for troubleshooting.
    pause
    exit /b 1
  )
)
echo.
echo Open http://127.0.0.1:5173 in your browser when Vite is ready.
echo Keep this window open. Press Ctrl+C to stop the local app.
echo.
call npm.cmd run dev
pause
