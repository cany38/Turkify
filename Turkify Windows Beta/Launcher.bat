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
powershell -NoProfile -Command "try { $c=New-Object Net.Sockets.TcpClient; $iar=$c.BeginConnect('127.0.0.1',3400,$null,$null); $ok=$iar.AsyncWaitHandle.WaitOne(1500); $c.Close(); if ($ok) { exit 0 } } catch { }; exit 1"
if not errorlevel 1 (
  start "" "http://localhost:3400"
  exit /b 0
)
echo Turkify baslatiliyor, bu pencere birazdan kapanacak...
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','npm run dev -- -p 3400 -H 127.0.0.1' -WorkingDirectory '%~dp0app' -WindowStyle Hidden"
powershell -NoProfile -Command "$n=0; while ($n -lt 60) { try { $c=New-Object Net.Sockets.TcpClient; $iar=$c.BeginConnect('127.0.0.1',3400,$null,$null); $ok=$iar.AsyncWaitHandle.WaitOne(1000); $c.Close(); if ($ok) { exit 0 } } catch { }; Start-Sleep -Seconds 1; $n=$n+1 }; exit 1"
if errorlevel 1 (
  echo Sunucu 60 saniyede acilamadi. Durdur ile temizleyip tekrar dene.
  pause
  exit /b 1
)
start "" "http://localhost:3400"
exit /b 0
