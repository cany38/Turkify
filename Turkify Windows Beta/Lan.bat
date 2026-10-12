@echo off
REM Turkify LAN mode: makes the app reachable from a phone on the same
REM network (or over Tailscale) and prints the pairing URL.
REM Normal, loopback-only start: Launcher.bat
setlocal
title Turkify LAN
cd /d "%~dp0"

if not exist "%~dp0scripts\lan.ps1" (
  echo HATA: scripts\lan.ps1 bulunamadi.
  echo.
  echo Lan.bat ile scripts klasoru yanyana olmali:
  echo   Turkify Windows Beta\Lan.bat
  echo   Turkify Windows Beta\scripts\lan.ps1
  echo.
  echo Zip'ten cikarmadan icinden calistirdiysan once klasore Cikar / Extract All yap.
  echo.
  pause
  exit /b 1
)

where powershell >nul 2>nul
if errorlevel 1 (
  echo HATA: powershell bulunamadi.
  echo.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\lan.ps1" %*
set ERR=%ERRORLEVEL%
echo.
echo Cikis kodu: %ERR%
if not "%ERR%"=="0" (
  echo.
  echo LAN modu baslatilamadi. Yukaridaki yazinin fotosunu gonder.
  pause
  exit /b %ERR%
)
echo.
echo Sunucu durdu. Kapatmak icin bir tusa bas.
pause
