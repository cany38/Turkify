@echo off
setlocal
title Turkify - Gereksinimler
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-requirements.ps1" %*
if errorlevel 1 (
  echo.
  echo Kurulum tamamlanamadi. Yukaridaki mesaji kontrol edip tekrar dene.
  pause
  exit /b 1
)
exit /b 0
