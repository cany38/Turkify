@echo off
REM Turkify LAN mode: makes the app reachable from a phone on the same
REM network (or over Tailscale) and prints the pairing URL.
REM Normal, loopback-only start: Launcher.bat
setlocal
title Turkify LAN
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\lan.ps1" %*
if errorlevel 1 (
  echo.
  echo LAN modu baslatilamadi.
  pause
)
