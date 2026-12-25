@echo off
setlocal EnableExtensions
title Real Estates Watcher - Dashboard Tunnel

set "CONFIG_FILE=%~dp0.dashboard-target.env"
set "REW_SSH_USER="
set "REW_VM_IP="
set "REW_LOCAL_PORT=8080"
set "REW_SSH_KEY=%USERPROFILE%\.ssh\rew_ed25519"

if exist "%CONFIG_FILE%" (
    for /f "usebackq tokens=1,* delims==" %%A in ("%CONFIG_FILE%") do (
        if /i "%%A"=="REW_SSH_USER" set "REW_SSH_USER=%%B"
        if /i "%%A"=="REW_VM_IP" set "REW_VM_IP=%%B"
        if /i "%%A"=="REW_LOCAL_PORT" set "REW_LOCAL_PORT=%%B"
        if /i "%%A"=="REW_SSH_KEY" set "REW_SSH_KEY=%%B"
    )
)

if not defined REW_SSH_USER (
    set /p "REW_SSH_USER=Enter VM SSH username [martin]: "
    if not defined REW_SSH_USER set "REW_SSH_USER=martin"
)

if not defined REW_VM_IP (
    set /p "REW_VM_IP=Enter VM external IP address: "
)

if not defined REW_VM_IP (
    echo [ERROR] VM external IP is required.
    pause
    exit /b 1
)

if not exist "%CONFIG_FILE%" (
    > "%CONFIG_FILE%" (
        echo REW_SSH_USER=%REW_SSH_USER%
        echo REW_VM_IP=%REW_VM_IP%
        echo REW_LOCAL_PORT=%REW_LOCAL_PORT%
        echo REW_SSH_KEY=%REW_SSH_KEY%
    )
    echo Saved settings to %CONFIG_FILE% for future one-click launches.
    echo.
)

if not exist "%REW_SSH_KEY%" (
    if exist "%USERPROFILE%\.ssh\google_compute_engine" (
        set "REW_SSH_KEY=%USERPROFILE%\.ssh\google_compute_engine"
    ) else (
        echo [ERROR] SSH key not found at "%REW_SSH_KEY%".
        pause
        exit /b 1
    )
)

echo ================================================================
echo   Real Estates Watcher - Dashboard SSH Tunnel
echo   Target : %REW_SSH_USER%@%REW_VM_IP%
echo   URL    : http://localhost:%REW_LOCAL_PORT%
echo   Key    : %REW_SSH_KEY%
echo.
echo   Keep this window open while using the dashboard.
echo   Press Ctrl+C or close this window to disconnect.
echo ================================================================
echo.

REM Open the browser after a short delay so the tunnel is ready
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:%REW_LOCAL_PORT%'"

ssh -i "%REW_SSH_KEY%" -N -L %REW_LOCAL_PORT%:127.0.0.1:8080 -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new "%REW_SSH_USER%@%REW_VM_IP%"

if errorlevel 1 (
    echo.
    echo [ERROR] SSH tunnel disconnected or failed to start.
    pause
    exit /b 1
)
