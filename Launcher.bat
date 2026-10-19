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
if not errorlevel 1 goto ac
echo Turkify baslatiliyor, bu pencere birazdan kapanacak...
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','npm run dev -- -p 3400 -H 127.0.0.1' -WorkingDirectory '%~dp0app' -WindowStyle Hidden"
powershell -NoProfile -Command "$n=0; while ($n -lt 60) { try { $c=New-Object Net.Sockets.TcpClient; $iar=$c.BeginConnect('127.0.0.1',3400,$null,$null); $ok=$iar.AsyncWaitHandle.WaitOne(1000); $c.Close(); if ($ok) { exit 0 } } catch { }; Start-Sleep -Seconds 1; $n=$n+1 }; exit 1"
if errorlevel 1 (
  echo Sunucu 60 saniyede acilamadi. Durdur ile temizleyip tekrar dene.
  pause
  exit /b 1
)
:ac
REM LAN modu acikken duz adres 403 doner: proxy her istegi, yerel olani
REM dahil, eslesme cereziyle sinirliyor. Bu yuzden .runtime altindaki iki
REM anahtarla (scripts\lan.ps1 yaziyor) eslesme adresini bir kez dogruluyoruz:
REM LAN modu acikken adres 307 doner ve eslesme + host cerezi yazilir, kapali
REM ya da anahtar yokken 403 doner ve duz adres acilir.
powershell -NoProfile -Command "$root='%~dp0'; $u='http://localhost:3400'; $amp=[char]38; $lan=(Get-Content -LiteralPath (Join-Path $root '.runtime\lan-token') -Raw -ErrorAction SilentlyContinue); $key=(Get-Content -LiteralPath (Join-Path $root '.runtime\host-token') -Raw -ErrorAction SilentlyContinue); if (-not [string]::IsNullOrWhiteSpace($lan) -and -not [string]::IsNullOrWhiteSpace($key)) { $pair='{0}/api/server/pair?token={1}{2}host={3}' -f $u,$lan.Trim(),$amp,$key.Trim(); try { $q=[System.Net.HttpWebRequest]::Create($pair); $q.AllowAutoRedirect=$false; $q.Timeout=5000; $s=$q.GetResponse(); $c=[int]$s.StatusCode; $s.Close(); if ($c -ge 300 -and $c -lt 400) { $u=$pair } } catch { } }; try { Start-Process $u } catch { Start-Process 'http://localhost:3400' }"
exit /b 0