@echo off
setlocal
title Turkify Durdur
set "PID="
for /f "tokens=5" %%P in ('netstat -ano -p TCP ^| findstr /R /C:":3400 .*LISTENING"') do set "PID=%%P"
if not defined PID (
  echo Turkify su an calismiyor.
  pause
  exit /b 0
)
taskkill /PID %PID% /F >nul 2>nul
echo Turkify durduruldu.
