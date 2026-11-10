@echo off
setlocal
title Turkify Durdur
REM Durdurma mantigi scripts\lan.ps1 icinde: yalnizca bu kuruluma ait
REM sureci kapatir ve yetim kalan yt-dlp, ffmpeg sureclerini de temizler.
del "%~dp0.runtime\launcher.lock" 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\lan.ps1" -Durdur -Port 3401
if errorlevel 1 (
  echo.
  pause
)
exit /b 0