@echo off
setlocal
title Turkify - Guncelle
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\update.ps1" %*
if errorlevel 1 (
  echo.
  echo Guncelleme tamamlanamadi. Yukaridaki mesaji kontrol et.
  pause
  exit /b 1
)
exit /b 0
