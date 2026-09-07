@echo off
setlocal
title Turkify
cd /d "%~dp0app"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js bulunamadi. Lutfen https://nodejs.org adresinden kurup tekrar deneyin.
  pause
  exit /b 1
)
if not exist "%~dp0app\node_modules\" (
  echo Bagimliliklar kuruluyor, ilk calistirma biraz surebilir...
  call npm install
  if errorlevel 1 (
    echo Bagimliliklar kurulamadi. Internet baglantinizi kontrol edip tekrar deneyin.
    pause
    exit /b 1
  )
  echo Bagimliliklar kuruldu.
)
set "PORT="
for %%P in (3400 3401 3402 3403 3404 3405 3406 3407 3408 3409 3410) do call :TryPort %%P
if not defined PORT (
  echo Uygun port bulunamadi - 3400-3410 arasi tum portlar dolu. Baska bir programi kapatip tekrar deneyin.
  pause
  exit /b 1
)
echo Sunucu baslatiliyor: http://localhost:%PORT%
echo Pencereyi kapatmak sunucuyu durdurur.
start "" powershell -NoProfile -Command "$p=%PORT%; $n=0; while ($n -lt 60) { try { $c=New-Object Net.Sockets.TcpClient; $iar=$c.BeginConnect('127.0.0.1',$p,$null,$null); $ok=$iar.AsyncWaitHandle.WaitOne(1000); $c.Close(); if ($ok) { break } } catch { }; Start-Sleep -Seconds 1; $n=$n+1 }; Start-Process ('http://localhost:'+$p)"
call npm run dev -- -p %PORT%
echo.
echo Sunucu durdu.
pause
goto :eof
:TryPort
if defined PORT exit /b 0
netstat -an -p TCP | findstr /R /C:":%1 .*LISTENING" >nul 2>nul
if errorlevel 1 set "PORT=%1"
exit /b 0
