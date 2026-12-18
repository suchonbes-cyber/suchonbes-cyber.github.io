@echo off
rem KLINELAB local server - double-click to start (replaces any older KLINELAB server window)
cd /d "%~dp0"
title KLINELAB local server
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0serve-local.ps1"
echo.
echo KLINELAB server stopped. Press any key to close this window.
pause >nul
