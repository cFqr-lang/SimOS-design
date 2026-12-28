@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "%~dp0SimOS.exe" (
  echo [SimOS] SimOS.exe not found, building first...
  node "%~dp0rebuild.mjs"
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
echo Starting SimOS desktop app...
start "" "%~dp0SimOS.exe"
exit /b 0
