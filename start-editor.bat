@echo off
cd /d "%~dp0"
if exist "%~dp0runtime\node.exe" (
  start "Return1990 Save Editor" /min "%~dp0runtime\node.exe" "%~dp0server.js"
) else (
  where node >nul 2>nul
  if errorlevel 1 (
    echo No bundled runtime or Node.js installation found.
    pause
    exit /b 1
  )
  start "Return1990 Save Editor" /min cmd /c node server.js
)
timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:47822/
