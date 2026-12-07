@echo off
setlocal
title Turkify
set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
REM PowerShell'e yol bilgisi ortam degiskeniyle gecer: "-Command ... -Args" ile $args dolmaz.
set "TURKIFY_ROOT=%ROOT_DIR%"
set "APP_DIR=%ROOT_DIR%\app"
set "RUNTIME_DIR=%ROOT_DIR%\.runtime"
set "NODE_MODULES_BIN=%APP_DIR%\node_modules\.bin"

cd /d "%APP_DIR%"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js bulunamadi. Lutfen https://nodejs.org adresinden kurup tekrar deneyin.
  pause
  exit /b 1
)

if not exist "%RUNTIME_DIR%\" mkdir "%RUNTIME_DIR%"
REM Turbopack'in kalici onbellegi, Next'in minor surum atlayisiyla
REM (ornegin 16.3 -> 16.4) bozuluyor: derleme ve gelistirme sunucusu ic
REM kayikli "GenerateSourceMap ... was canceled" hatasi veriyor. Kurulumdaki
REM Next surumu degistiginde onbellek bir kez silinir.
powershell -NoProfile -Command "$root=$env:TURKIFY_ROOT; $app=Join-Path $root 'app'; $stamp=Join-Path $root '.runtime\next-version'; $pkg=Join-Path $app 'node_modules\next\package.json'; if (Test-Path -LiteralPath $pkg) { $v=(Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version; $old=''; if (Test-Path -LiteralPath $stamp) { $old=(Get-Content -LiteralPath $stamp -Raw).Trim() }; if ($old -ne $v) { $c=Join-Path $app '.next\cache'; if (Test-Path -LiteralPath $c) { Remove-Item -LiteralPath $c -Recurse -Force }; Set-Content -LiteralPath $stamp -Value $v } }"
REM PATH icindeki tirnak uyumsuzluklarini temizle ve basina node_modules bin ekle
set "PATH=%NODE_MODULES_BIN%;%PATH:"=%"

REM 1. Port acik mi ve bu kuruluma mi ait? Baska bir uygulama 3400'u
REM dinliyorsa Turkify sanip eslesme anahtarlarini gondermeyiz.
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT_DIR%\scripts\port-owner.ps1" -Port 3400
if %ERRORLEVEL%==0 goto ac
if %ERRORLEVEL%==2 goto foreign_port
if %ERRORLEVEL%==3 (
  powershell -NoProfile -Command "try { $c=New-Object Net.Sockets.TcpClient; $iar=$c.BeginConnect('127.0.0.1',3400,$null,$null); $ok=$iar.AsyncWaitHandle.WaitOne(1500); $c.Close(); if ($ok) { exit 0 } } catch { }; exit 1"
  if not errorlevel 1 goto ac
)
goto launch

:foreign_port
echo Port 3400 Turkify'ye ait olmayan bir uygulama tarafindan kullaniliyor.
echo Eslesme anahtarlari gonderilmedi. O uygulamayi kapatin ya da Durdur.bat calistirin.
pause
exit /b 1

:launch

REM 2. Cift tiklama (TOCTOU) kilit kontrolu: Baska bir pencere su an baslatiliyorsa bekle
REM Kilit icinde baslatan surecin PID'i ve UTC zaman damgasi tutulur. Kayitli
REM surec artik yoksa (pencere kapatilmis ya da cokmus) veya kilit 90 sn'den
REM eskiyip surec bir baslatma sureci degilse beklemeden silinir; boylece
REM yarim kalan bir ilk baslatmadan sonra bos yere 60 sn beklenmez.
if exist "%RUNTIME_DIR%\launcher.lock" (
  powershell -NoProfile -Command "$lock=Join-Path $env:TURKIFY_ROOT '.runtime\launcher.lock'; $stale=$true; try { $raw=(Get-Content -LiteralPath $lock -Raw -ErrorAction Stop).Trim(); $parts=$raw -split '\s+'; $ts=0L; $procId=0; [void][long]::TryParse($parts[0],[ref]$ts); if ($parts.Count -gt 1) { [void][int]::TryParse($parts[1],[ref]$procId) }; if ($ts -gt 0) { $proc=if ($procId -gt 0) { Get-Process -Id $procId -ErrorAction SilentlyContinue } else { $null }; if ($proc) { $age=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()-$ts; $startup=@('cmd','powershell','pwsh','node'); if ($age -le 90 -or $startup -contains $proc.ProcessName) { $stale=$false } } } } catch { $stale=$true }; if ($stale) { exit 0 } else { exit 1 }"
  if not errorlevel 1 del "%RUNTIME_DIR%\launcher.lock" 2>nul
)
if exist "%RUNTIME_DIR%\launcher.lock" (
  echo Turkify zaten baslatiliyor, acilmasi bekleniyor...
  powershell -NoProfile -Command "$n=0; while ($n -lt 60) { try { $c=New-Object Net.Sockets.TcpClient; $iar=$c.BeginConnect('127.0.0.1',3400,$null,$null); $ok=$iar.AsyncWaitHandle.WaitOne(1000); $c.Close(); if ($ok) { exit 0 } } catch { }; Start-Sleep -Seconds 1; $n=$n+1 }; exit 1"
  if not errorlevel 1 goto ac
  del "%RUNTIME_DIR%\launcher.lock" 2>nul
)

REM Kilidi al: baslatan surecin PID'i ve UTC zaman damgasi yazilir.
powershell -NoProfile -Command "$lock=Join-Path $env:TURKIFY_ROOT '.runtime\launcher.lock'; $me=(Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $PID) -ErrorAction SilentlyContinue).ParentProcessId; if (-not $me) { $me=$PID }; Set-Content -LiteralPath $lock -Value ('{0} {1}' -f [DateTimeOffset]::UtcNow.ToUnixTimeSeconds(), $me) -Encoding ascii"

if not exist "%APP_DIR%\node_modules\" (
  echo Bagimliliklar kuruluyor, ilk calistirma biraz surebilir...
  call npm install
  if errorlevel 1 (
    echo Bagimliliklar kurulamadi. Internet baglantinizi kontrol edip tekrar deneyin.
    del "%RUNTIME_DIR%\launcher.lock" 2>nul
    pause
    exit /b 1
  )
  echo Bagimliliklar kuruldu.
)

echo Turkify baslatiliyor, bu pencere birazdan kapanacak...
REM Sunucu cmd.exe uzerinden degil, dogrudan npm.cmd ile baslatiliyor:
REM '> ""...""' bicimindeki yonlendirme bosluklu yollarda sessizce hicbir sey
REM yapmiyor (cmd 0 donup cikiyor, sunucu hic acilmiyor). PowerShell'in kendi
REM yonlendirmesi kullaniliyor; iki akim ayri dosyalarda toplaniyor.
powershell -NoProfile -WindowStyle Hidden -Command "$root=$env:TURKIFY_ROOT; $log=Join-Path $root '.runtime\server.log'; $err=Join-Path $root '.runtime\server.err.log'; $app=Join-Path $root 'app'; $ticket=Join-Path $root '.runtime\instance'; $v=''; if (Test-Path -LiteralPath $ticket) { $v=(Get-Content -LiteralPath $ticket -Raw).Trim() }; if ($v -notmatch '^[A-Za-z0-9-]{8,80}$') { $v=[guid]::NewGuid().ToString('N'); Set-Content -LiteralPath $ticket -Value $v -Encoding ascii }; $env:TURKIFY_INSTANCE=$v; Start-Process -FilePath 'npm.cmd' -ArgumentList 'run','dev','--','-p','3400','-H','127.0.0.1' -WorkingDirectory $app -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $err"
powershell -NoProfile -Command "$n=0; while ($n -lt 60) { try { $c=New-Object Net.Sockets.TcpClient; $iar=$c.BeginConnect('127.0.0.1',3400,$null,$null); $ok=$iar.AsyncWaitHandle.WaitOne(1000); $c.Close(); if ($ok) { exit 0 } } catch { }; Start-Sleep -Seconds 1; $n=$n+1 }; exit 1"
set /a "LAUNCH_ERR=%ERRORLEVEL%"
del "%RUNTIME_DIR%\launcher.lock" 2>nul
if %LAUNCH_ERR% neq 0 (
  echo Sunucu 60 saniyede acilamadi.
  if exist "%RUNTIME_DIR%\server.log" (
    echo.
    echo Son sunucu kayitlari:
    powershell -NoProfile -Command "$root=$env:TURKIFY_ROOT; Get-Content -LiteralPath (Join-Path $root '.runtime\server.log') -Tail 15 -ErrorAction SilentlyContinue"
  )
  if exist "%RUNTIME_DIR%\server.err.log" (
    echo.
    echo Hata kayitlari:
    powershell -NoProfile -Command "$root=$env:TURKIFY_ROOT; $p=Join-Path $root '.runtime\server.err.log'; if ((Get-Item -LiteralPath $p -ErrorAction SilentlyContinue).Length -gt 0) { Get-Content -LiteralPath $p -Tail 15 -ErrorAction SilentlyContinue }"
  )
  echo.
  echo Durdur ile temizleyip tekrar dene.
  pause
  exit /b 1
)

:ac
REM LAN modu acikken duz adres 403 doner: proxy her istegi, yerel olani
REM dahil, eslesme cereziyle sinirliyor. Bu yuzden .runtime altindaki iki
REM anahtarla (scripts\lan.ps1 yaziyor) eslesme adresini bir kez dogruluyoruz:
REM LAN modu acikken adres 307 doner ve eslesme + host cerezi yazilir, kapali
REM ya da anahtar yokken 403 doner ve duz adres acilir.
REM
REM Anahtarlar yalnizca portun sahibi bu kurulum VE HTTP kimligi (.runtime\instance
REM ile /api/server'in dondurdugu "instance") eslesirse gonderilir. Aksi halde
REM yerel yabanci bir servise eslesme sirri sizmaz.
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT_DIR%\scripts\port-owner.ps1" -Port 3400
set "TURKIFY_OWNED="
if not errorlevel 1 set "TURKIFY_OWNED=1"
powershell -NoProfile -Command "$root=$env:TURKIFY_ROOT; $u='http://localhost:3400'; $amp=[char]38; $owned=($env:TURKIFY_OWNED -eq '1'); $verified=$false; $lan=(Get-Content -LiteralPath (Join-Path $root '.runtime\lan-token') -Raw -ErrorAction SilentlyContinue); try { $r=[System.Net.HttpWebRequest]::Create('http://127.0.0.1:3400/api/server'); $r.Headers.Add('X-Turkify-Client','1'); if (-not [string]::IsNullOrWhiteSpace($lan)) { $r.Headers.Add('Cookie','turkify_lan=' + $lan.Trim()) }; $r.Timeout=4000; $s=$r.GetResponse(); $reader=New-Object System.IO.StreamReader($s.GetResponseStream()); $body=$reader.ReadToEnd(); $s.Close(); $reported=(($body | ConvertFrom-Json).instance); $ticket=(Get-Content -LiteralPath (Join-Path $root '.runtime\instance') -Raw -ErrorAction SilentlyContinue); if ([string]::IsNullOrWhiteSpace($reported)) { $verified=$owned } elseif (-not [string]::IsNullOrWhiteSpace($ticket) -and $reported.Trim() -eq $ticket.Trim()) { $verified=$true } } catch { }; if (-not $owned) { Write-Host 'Port 3400 Turkify disi bir surece ait gorunuyor; eslesme anahtarlari gonderilmedi.'; exit 0 }; if ($verified) { $key=(Get-Content -LiteralPath (Join-Path $root '.runtime\host-token') -Raw -ErrorAction SilentlyContinue); if (-not [string]::IsNullOrWhiteSpace($lan) -and -not [string]::IsNullOrWhiteSpace($key)) { $pair='{0}/api/server/pair?token={1}{2}host={3}' -f $u,$lan.Trim(),$amp,$key.Trim(); try { $q=[System.Net.HttpWebRequest]::Create($pair); $q.AllowAutoRedirect=$false; $q.Timeout=5000; $s=$q.GetResponse(); $c=[int]$s.StatusCode; $s.Close(); if ($c -ge 300 -and $c -lt 400) { $u=$pair } } catch { } } }; try { Start-Process $u } catch { Start-Process 'http://localhost:3400' }"
exit /b 0
