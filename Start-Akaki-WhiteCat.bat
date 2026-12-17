@echo off
cd /d "%~dp0"
where node >nul 2>nul || (
  echo Node.js 18 or newer is required.
  echo Install it from https://nodejs.org/ and try again.
  pause
  exit /b 1
)
for /f "tokens=1 delims=v." %%a in ('node --version') do set "NODE_MAJOR=%%a"
if not defined NODE_MAJOR (
  echo Could not read the Node.js version.
  pause
  exit /b 1
)
if %NODE_MAJOR% LSS 18 (
  echo Node.js 18 or newer is required. Detected major version %NODE_MAJOR%.
  echo Install it from https://nodejs.org/ and try again.
  pause
  exit /b 1
)
if not exist "node_modules\lzma-purejs\main.js" (
  where npm >nul 2>nul || (
    echo npm is required for the first run so the replay decoder can be installed.
    pause
    exit /b 1
  )
  echo Installing the replay decoder dependency...
  call npm install --omit=dev
  if errorlevel 1 (
    echo Dependency installation failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)
set "UV_THREADPOOL_SIZE=8"
node server.js
pause
