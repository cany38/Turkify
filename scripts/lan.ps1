<#
  Turkify LAN mode for Windows.

  A normal Launcher.bat start binds loopback only, so a phone cannot reach it
  at all. This script binds every interface, hands the server a pairing token
  and prints the one URL the phone needs.

  The token lives in .runtime\lan-token and is reused across starts, so a
  paired phone stays paired. Delete that file to rotate it; every device then
  has to pair again.
#>
[CmdletBinding()]
param(
    [switch]$Rebuild,
    [switch]$Durdur,
    [int]$Port = 3400
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root 'app'
$port = $Port

function Write-Step($text) { Write-Host "  $text" }

if (-not (Test-Path $app)) { throw "app folder not found next to this script: $app" }

# --- Stopping: only this installation, and all of it ----------------------
#
# Two separate faults used to live in these few lines.
#
# The process on the port is not automatically Turkify. The Beta copy sits
# inside the stable folder and both use 3400, and any other program may hold it
# too, so ownership is decided the way update.ps1 decides it: the installation
# path has to appear in the command line or the executable path. Nothing that
# fails that test is touched, and the caller is told the port is not ours.
#
# Killing the listener alone also leaves its children behind. A download runs
# python/yt-dlp/ffmpeg as the server's own descendants, so the server looked
# stopped while the helper kept the CPU, the network and the Musics folder busy.
# /T walks the tree, the pattern update.ps1 already uses.
function Stop-Turkify {
    $listeners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -eq 0) {
        Write-Step 'Turkify su an calismiyor.'
        return 0
    }

    $byId = @{}
    foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
        $byId[[int]$p.ProcessId] = $p
    }
    # Only the app folder counts: the install root alone also matches the other
    # copy, which lives inside it.
    $needle = (Join-Path $root 'app') + '\'

    $roots = @{}
    $foreign = @()
    foreach ($conn in $listeners) {
        $cursor = $byId[[int]$conn.OwningProcess]
        $mine = @()
        while ($cursor) {
            $line = [string]$cursor.CommandLine
            $exe = [string]$cursor.ExecutablePath
            if ($line.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $exe.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $mine += [int]$cursor.ProcessId
            }
            # Climb only through the npm/next shell chain; above it sits the
            # shell or the test runner that started us, which is not ours to
            # kill even if it happens to mention the path.
            if ($cursor.Name -notin 'node.exe', 'cmd.exe') { break }
            $cursor = $byId[[int]$cursor.ParentProcessId]
        }
        if ($mine.Count -eq 0) {
            $foreign += $conn.OwningProcess
            continue
        }
        # The highest match is the npm/next wrapper, so it goes down too instead
        # of restarting the worker we just killed.
        $roots[$mine[-1]] = [string]$byId[$mine[-1]].Name
    }

    foreach ($listenerId in $foreign) {
        Write-Step "Port $port, Turkify olmayan bir surece ait ($listenerId); ona dokunulmadi."
    }
    foreach ($processId in $roots.Keys) {
        Write-Step "Kapatiliyor: $($roots[$processId]) ($processId)"
        & taskkill.exe /PID $processId /T /F *> $null
    }
    if ($roots.Count -gt 0) {
        Start-Sleep -Seconds 2
        Write-Step 'Turkify durduruldu.'
    }
    return $roots.Count
}

if ($Durdur) {
    $killed = Stop-Turkify
    if ($killed -eq 0 -and @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue).Count -gt 0) {
        throw "Port $port Turkify'ye ait degil. Baska bir Turkify kopyasi ya da baska bir uygulama kullaniliyor; Turkify olmayan bir surece dokunulmadi. O uygulamayi kendin kapat, sonra Durdur.bat'i tekrar calistir."
    }
    exit 0
}

# --- Node present? ------------------------------------------------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js bulunamadi. https://nodejs.org adresinden kurup tekrar deneyin.' -ForegroundColor Red
    exit 1
}

# --- A previous Turkify of ours would already own the port ---------------
if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
    Write-Step "Port $port kullanimda, onceki Turkify durduruluyor..."
    Stop-Turkify | Out-Null
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
        throw "Port $port baska bir Turkify kopyasi ya da baska bir uygulama tarafindan kullaniliyor. Turkify olmayan bir surece dokunulmadi; o uygulamayi kendin kapat, sonra Lan.bat'i tekrar calistir."
    }
}

# --- Dependencies -------------------------------------------------------
if (-not (Test-Path (Join-Path $app 'node_modules'))) {
    Write-Step 'Bagimliliklar kuruluyor, ilk calistirma biraz surebilir...'
    Push-Location $app
    try { & npm install --no-audit --no-fund | Out-Host; if ($LASTEXITCODE -ne 0) { throw 'npm install basarisiz.' } }
    finally { Pop-Location }
}

# --- Pairing token ------------------------------------------------------
$state = Join-Path $root '.runtime'
if (-not (Test-Path $state)) { New-Item -ItemType Directory -Path $state | Out-Null }
$tokenFile = Join-Path $state 'lan-token'
if (Test-Path $tokenFile) {
    $token = (Get-Content $tokenFile -Raw).Trim()
}
if ([string]::IsNullOrWhiteSpace($token)) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = ($bytes | ForEach-Object { '{0:x2}' -f $_ }) -join ''
    Set-Content -Path $tokenFile -Value $token -Encoding ascii
    Write-Step 'Yeni eslesme anahtari uretildi.'
}

# A second secret marks this machine's own browser. It is never printed and
# never goes to a phone, so downloading and stopping the server stay here even
# though the server now answers the whole network. Persisted like the pairing
# token (not rotated per start): the host cookie lives a year in the browser,
# so rotating here would sign the owner's own tabs out on every restart and
# hide the download buttons on localhost. Delete the file to rotate; the local
# browser then pairs again through the auto-opened URL below.
$hostTokenFile = Join-Path $state 'host-token'
if (Test-Path $hostTokenFile) {
    $hostToken = (Get-Content $hostTokenFile -Raw).Trim()
}
if ([string]::IsNullOrWhiteSpace($hostToken)) {
    $hostBytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($hostBytes)
    $hostToken = ($hostBytes | ForEach-Object { '{0:x2}' -f $_ }) -join ''
    Set-Content -Path $hostTokenFile -Value $hostToken -Encoding ascii
    Write-Step 'Yeni host anahtari uretildi.'
}

# --- Production build: dev mode is too slow on a phone ------------------
$buildId = Join-Path $app '.next\BUILD_ID'
if ($Rebuild -and (Test-Path (Join-Path $app '.next'))) {
    Remove-Item -Recurse -Force (Join-Path $app '.next')
}
# A stale bundle silently drops newer routes and UI (the phone then pulls
# nothing and the share card never appears). Rebuild when sources are newer
# than the last build, so an update can never be missed by accident.
if ((Test-Path $buildId) -and -not $Rebuild) {
    $buildTime = (Get-Item $buildId).LastWriteTime
    $freshSource = Get-ChildItem -Path (Join-Path $app 'src') -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -gt $buildTime } |
        Select-Object -First 1
    if ($freshSource) {
        Write-Step 'Kaynaklar paketten yeni, yeniden derleniyor...'
        Remove-Item -Recurse -Force (Join-Path $app '.next')
    }
}
if (-not (Test-Path $buildId)) {
    Write-Step 'Uygulama derleniyor (ilk sefere ozgu, 1-2 dakika)...'
    Push-Location $app
    try {
        $env:TURKIFY_LAN_TOKEN = $token
        & npm run build | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'Derleme basarisiz.' }
    } finally { Pop-Location }
}

# --- Local address the phone should use --------------------------------
$ip = $null
$candidate = Get-NetIPConfiguration -ErrorAction SilentlyContinue |
    Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } |
    Select-Object -First 1
if ($candidate) { $ip = $candidate.IPv4Address.IPAddress }
if (-not $ip) {
    $ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
        Select-Object -First 1).IPAddress
}

Write-Host ''
Write-Host '  Turkify LAN modu' -ForegroundColor Green
Write-Host '  ----------------'
if ($ip) {
    $pairUrl = "http://${ip}:${port}/api/server/pair?token=$token"
    Write-Host '  Telefonda Safari ile bir kez bu adresi ac:'
    Write-Host ''
    Write-Host "  $pairUrl" -ForegroundColor Cyan
    Write-Host ''
    Write-Host '  Sonra Paylas -> Ana Ekrana Ekle. Ikon uygulamayi acar.'
} else {
    Write-Host '  Yerel IP bulunamadi. "ipconfig" ile IPv4 adresini bul ve sunu ac:'
    Write-Host "  http://<o-adres>:$port/api/server/pair?token=$token" -ForegroundColor Cyan
}

# Tailscale, when present, is the way to reach this from outside the house:
# the tunnel is encrypted, so a cafe network sees only ciphertext.
$ts = $null
try {
    $tsExe = Get-Command tailscale -ErrorAction SilentlyContinue
    if (-not $tsExe) {
        $candidate = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
        if (Test-Path $candidate) { $tsExe = $candidate }
    } else { $tsExe = $tsExe.Source }
    if ($tsExe) {
        $out = & $tsExe ip -4 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) { $ts = ($out | Select-Object -First 1).Trim() }
    }
} catch { }
if ($ts) {
    Write-Host '  Ev disindayken bunu kullan (Tailscale, sifreli):'
    Write-Host "  http://${ts}:${port}/api/server/pair?token=$token" -ForegroundColor Cyan
    Write-Host ''
} else {
    Write-Host '  Ev disindan baglanmak icin Tailscale kur; acik WiFi da duz baglanti kullanma.' -ForegroundColor DarkGray
    Write-Host ''
}
Write-Host '  Bu adres parola yerine gecer, kimseyle paylasma.' -ForegroundColor Yellow
Write-Host '  Guvenlik duvari sorarsa "Ozel aglar" icin izin ver.'
Write-Host '  Durdurmak icin bu pencereyi kapat ya da Durdur.bat calistir.'
Write-Host ''

# --- Serve ---------------------------------------------------------------
$env:TURKIFY_LAN_TOKEN = $token
$env:TURKIFY_HOST_TOKEN = $hostToken

# Open this machine's browser through the pairing URL that carries both
# secrets, so the owner keeps the download button while every phone gets the
# pairing token alone.
$localUrl = "http://localhost:${port}/api/server/pair?token=$token&host=$hostToken"
Start-Job -ScriptBlock {
    param($u, $p)
    for ($i = 0; $i -lt 60; $i++) {
        try {
            $c = New-Object Net.Sockets.TcpClient
            $c.Connect('127.0.0.1', $p)
            $c.Close()
            Start-Process $u
            break
        } catch { Start-Sleep -Seconds 1 }
    }
} -ArgumentList $localUrl, $port | Out-Null

Push-Location $app
try {
    & npx next start --hostname 0.0.0.0 --port $port
} finally {
    Pop-Location
    Remove-Item Env:\TURKIFY_LAN_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:\TURKIFY_HOST_TOKEN -ErrorAction SilentlyContinue
}
