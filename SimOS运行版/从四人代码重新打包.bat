@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Rebuilding SimOS from latest code in 01, 02, 03, 04 folders...
echo This will NOT modify anything inside those four folders.
node "%~dp0rebuild.mjs"
if errorlevel 1 (
  echo.
  echo [SimOS] Rebuild FAILED. Please check the messages above.
  pause
  exit /b 1
)
echo.
echo [SimOS] Rebuild OK. SimOS.exe is ready in this folder.
pause
exit /b 0
