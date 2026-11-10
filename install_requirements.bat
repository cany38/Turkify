@echo off
setlocal
title Turkify - Gereksinimler
set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT_DIR%\scripts\install-requirements.ps1" %*
if errorlevel 1 (
  echo.
  echo Kurulum tamamlanamadi. Yukaridaki mesaji kontrol edip tekrar dene.
  pause
  exit /b 1
)
exit /b 0
