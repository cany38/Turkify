@echo off
setlocal
title Turkify Durdur
REM Durdurma mantigi scripts\lan.ps1 icinde: yalnizca bu kuruluma ait
REM sureci kapatir (port N'i tutan baska bir seye dokunmaz) ve indirme
REM yardimcilarini da (/T) birlikte oldurur.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\lan.ps1" -Durdur
if errorlevel 1 (
  echo.
  pause
)