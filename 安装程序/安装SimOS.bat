@echo off
setlocal
cd /d "%~dp0"
set "TARGET=%TEMP%\SimOS-Setup-1.0.0.exe"
echo ============================================================
echo   SimOS v1.0.0 Setup Launcher
echo   Preparing installation package, please wait...
echo ============================================================
if exist "%TARGET%" del /f /q "%TARGET%" >nul 2>&1
copy /b "SimOS-Setup-1.0.0.exe.part1"+"SimOS-Setup-1.0.0.exe.part2"+"SimOS-Setup-1.0.0.exe.part3" "%TARGET%" >nul
if errorlevel 1 (
  echo [ERROR] Missing installer parts or failed to assemble. Please run "git pull" again.
  pause
  exit /b 1
)
set "HASH="
for /f "delims=" %%L in ('certutil -hashfile "%TARGET%" SHA256 ^| findstr /r "^[0-9a-fA-F][0-9a-fA-F]*$"') do set "HASH=%%L"
if not "%HASH%"=="" if /i not "%HASH%"=="08d5aad47ccd313b0b6dad65e19e24a5c160b3fa32a63ccb5096f5db79f71861" (
  echo [ERROR] Package checksum mismatch. Please re-pull the repository to get intact files.
  pause
  exit /b 1
)
echo Package verified. Launching SimOS Setup Wizard...
start "" "%TARGET%"
endlocal
