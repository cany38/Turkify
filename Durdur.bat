@echo off
setlocal
title Turkify Durdur
set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
REM Durdurma mantigi scripts\lan.ps1 icinde: yalnizca bu kuruluma ait
REM sureci kapatir ve yetim kalan yt-dlp, ffmpeg sureclerini de temizler.
del "%ROOT_DIR%\.runtime\launcher.lock" 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT_DIR%\scripts\lan.ps1" -Durdur -Port 3400
if errorlevel 1 (
  echo.
  pause
)
exit /b 0
