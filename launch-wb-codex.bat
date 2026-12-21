@echo off
setlocal EnableExtensions
chcp 65001 >nul
set "SCRIPT_DIR=%~dp0"

rem If the Codex desktop app is already running, do nothing: it keeps whichever mode it was started in.
tasklist /fi "IMAGENAME eq ChatGPT.exe" 2>nul | findstr /i "ChatGPT.exe" >nul
if not errorlevel 1 (
    echo Codex is already running. Close it first, then double-click this shortcut again.
    exit /b 0
)

rem 1) Switch Codex config to WorkBuddy mode (provider wb2codex + catalog)
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%switch-codex-config.ps1" -Mode wb

rem 2) Ensure the bridge is listening on 127.0.0.1:8787 (start hidden if not)
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%start-bridge.ps1"

rem 3) Launch the Codex desktop app
start "" explorer.exe shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App

rem 4) Wait for the Codex desktop app (ChatGPT.exe) to appear (up to ~30s)
set /a tries=0
:waitStart
timeout /t 1 /nobreak >nul
tasklist /fi "IMAGENAME eq ChatGPT.exe" 2>nul | findstr /i "ChatGPT.exe" >nul
if not errorlevel 1 goto running
set /a tries+=1
if %tries% lss 30 goto waitStart
goto cleanup

rem 5) Wait until the Codex desktop app fully exits
:running
timeout /t 2 /nobreak >nul
tasklist /fi "IMAGENAME eq ChatGPT.exe" 2>nul | findstr /i "ChatGPT.exe" >nul
if not errorlevel 1 goto running

:cleanup
rem 6) Kill the bridge listening on port 8787 (auto-stop when Codex closes)
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8787" ^| findstr "LISTENING"') do (
    taskkill /f /pid %%p >nul 2>&1
)

rem 7) Restore official Codex config so the plain ChatGPT/Codex shortcut shows official models again
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%switch-codex-config.ps1" -Mode official

endlocal
