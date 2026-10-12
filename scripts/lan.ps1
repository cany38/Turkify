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
    [switch]$Rebuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root 'app'
$port = 3400

function Write-Step($text) { Write-Host "  $text" }

if (-not (Test-Path $app)) { throw "app folder not found next to this script: $app" }

# --- Node present? ------------------------------------------------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js bulunamadi. https://nodejs.org adresinden kurup tekrar deneyin.' -ForegroundColor Red
    exit 1
}

# --- A loopback instance would already own the port ---------------------
$busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($busy) {
    Write-Step "Port $port kullanimda, onceki Turkify durduruluyor..."
    foreach ($conn in $busy) {
        Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 2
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
