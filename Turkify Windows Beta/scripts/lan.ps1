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
function Ensure-FirewallRule([int]$RulePort) {
    $ruleName = "Turkify LAN Server ($RulePort)"
    try {
        $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
        if ($existing) {
            Write-Step "Guvenlik duvari kurali aktif ($ruleName)."
            return
        }

        $matched = Get-NetFirewallPortFilter -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalPort -contains [string]$RulePort }
        if ($matched) {
            Write-Step "Guvenlik duvari port $RulePort icin izin veriyor."
            return
        }

        $isAdmin = $false
        try {
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $principal = New-Object Security.Principal.WindowsPrincipal($identity)
            $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        } catch { }

        if ($isAdmin) {
            New-NetFirewallRule -Name "Turkify-LAN-$RulePort" `
                -DisplayName $ruleName `
                -Direction Inbound `
                -Action Allow `
                -Protocol TCP `
                -LocalPort $RulePort `
                -Profile Any `
                -Description "Turkify LAN mode phone streaming and pairing access" `
                -ErrorAction SilentlyContinue | Out-Null
            Write-Step "Guvenlik duvari kurali basariyla olusturuldu ($ruleName)."
        } else {
            Write-Host "  UYARI: Windows Defender Guvenlik Duvari kurali eksik (Port $RulePort)." -ForegroundColor Yellow
            Write-Host "  Ayni agdaki diger cihazlarin (telefon/tablet) baglanabilmesi icin guvenlik duvari izni gerekebilir." -ForegroundColor Yellow
            Write-Host "  Baglanti saglanamazsa PowerShell'i Yonetici olarak acip su komutu calistirin:" -ForegroundColor Yellow
            Write-Host "  New-NetFirewallRule -DisplayName `"$ruleName`" -Direction Inbound -LocalPort $RulePort -Protocol TCP -Action Allow" -ForegroundColor Cyan
        }
    } catch {
        Write-Host "  Guvenlik duvari kurali kontrol edilirken hata: $($_.Exception.Message)" -ForegroundColor DarkGray
    }
}

function Stop-Turkify {
    $listeners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $byId = @{}
    foreach ($p in $all) {
        $byId[[int]$p.ProcessId] = $p
    }

    $needle = (Join-Path $root 'app') + '\'
    $rootNeedle = $root + '\'
    $betaNeedle = (Join-Path $root 'Turkify Windows Beta') + '\'
    $isBeta = ($root -match 'Turkify Windows Beta')

    $roots = @{}
    $foreign = @()

    foreach ($conn in $listeners) {
        $cursor = $byId[[int]$conn.OwningProcess]
        $mine = @()
        while ($cursor) {
            $line = [string]$cursor.CommandLine
            $exe = [string]$cursor.ExecutablePath

            if (-not $isBeta) {
                if ($line.IndexOf($betaNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                    $exe.IndexOf($betaNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $cursor = $null
                    break
                }
            }

            if ($line.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $exe.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $line.IndexOf($rootNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $exe.IndexOf($rootNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $mine += [int]$cursor.ProcessId
            }
            if ($cursor.Name -notin 'node.exe', 'cmd.exe') { break }
            $cursor = $byId[[int]$cursor.ParentProcessId]
        }
        if ($mine.Count -eq 0) {
            $foreign += $conn.OwningProcess
            continue
        }
        $roots[$mine[-1]] = [string]$byId[$mine[-1]].Name
    }

    # Orphan cleanup: yt-dlp.exe, ffmpeg.exe, python.exe, node.exe belonging to this installation
    $orphans = @('yt-dlp.exe', 'ffmpeg.exe', 'python.exe', 'node.exe', 'TurkifyHost.exe')
    foreach ($p in $all) {
        if ($orphans -notcontains $p.Name) { continue }
        $line = [string]$p.CommandLine
        $exe = [string]$p.ExecutablePath

        if (-not $isBeta) {
            if ($line.IndexOf($betaNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $exe.IndexOf($betaNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                continue
            }
        }

        if ($line.IndexOf($rootNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $exe.IndexOf($rootNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $roots[[int]$p.ProcessId] = [string]$p.Name
        }
    }

    $lockFile = Join-Path $root '.runtime\launcher.lock'
    if (Test-Path $lockFile) {
        Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
    }

    if ($roots.Count -eq 0 -and $listeners.Count -eq 0) {
        Write-Step 'Turkify su an calismiyor.'
        return 0
    }

    foreach ($listenerId in $foreign) {
        Write-Step "Port $port, Turkify olmayan bir surece ait ($listenerId); ona dokunulmadi."
    }
    foreach ($processId in $roots.Keys) {
        Write-Step "Kapatiliyor: $($roots[$processId]) ($processId)"
        & taskkill.exe /PID $processId /T /F *> $null
    }
    if ($roots.Count -gt 0) {
        Start-Sleep -Seconds 1
        Write-Step 'Turkify ve bagli surecler (yt-dlp, ffmpeg) durduruldu.'
    }
    return $roots.Count
}

if ($Durdur) {
    $killed = Stop-Turkify
    if ($killed -eq 0 -and @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue).Count -gt 0) {
        $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        $procDesc = if ($conn) {
            $p = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
            if ($p) { "$($p.Name) (PID: $($p.Id))" } else { "PID: $($conn.OwningProcess)" }
        } else { "Bilinmeyen uygulama" }
        throw "Port $port Turkify'ye ait degil. Bu port '$procDesc' tarafindan kullaniliyor. Turkify olmayan bir surece dokunulmadi. O uygulamayi kendin kapat, sonra Durdur.bat'i tekrar calistir."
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
        $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        $procDesc = if ($conn) {
            $p = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
            if ($p) { "$($p.Name) (PID: $($p.Id))" } else { "PID: $($conn.OwningProcess)" }
        } else { "Bilinmeyen uygulama" }
        throw "Port cakismasi: Port $port baska bir uygulama ($procDesc) tarafindan kullaniliyor. Turkify olmayan bir surece dokunulmadi; o uygulamayi kapatin ya da '-Port <numara>' ile baska bir port belirtin."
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
# Sources are not the only input: package.json, next.config.ts, public/ and
# scripts/ change the bundle too, so they are checked as well. Watching src
# alone let a config or asset update keep running the old .next build.
if ((Test-Path $buildId) -and -not $Rebuild) {
    $buildTime = (Get-Item $buildId).LastWriteTime
    $watchPaths = @(
        (Join-Path $app 'src'),
        (Join-Path $app 'public'),
        (Join-Path $app 'scripts'),
        (Join-Path $app 'package.json'),
        (Join-Path $app 'next.config.ts')
    )
    $freshSource = $null
    foreach ($watch in $watchPaths) {
        if (-not (Test-Path -LiteralPath $watch)) { continue }
        $item = Get-Item -LiteralPath $watch
        if ($item.PSIsContainer) {
            $freshSource = Get-ChildItem -LiteralPath $watch -Recurse -File -ErrorAction SilentlyContinue |
                Where-Object { $_.LastWriteTime -gt $buildTime } |
                Select-Object -First 1
        } elseif ($item.LastWriteTime -gt $buildTime) {
            $freshSource = $item
        }
        if ($freshSource) { break }
    }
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
$virtualPattern = '(?i)vEthernet|WSL|Hyper-V|VirtualBox|VMware|Docker|Tailscale|ZeroTier|Loopback|Teredo'
$candidate = Get-NetIPConfiguration -ErrorAction SilentlyContinue |
    Where-Object {
        $_.IPv4DefaultGateway -and
        $_.NetAdapter.Status -eq 'Up' -and
        $_.InterfaceAlias -notmatch $virtualPattern -and
        $_.NetAdapter.InterfaceDescription -notmatch $virtualPattern
    } |
    Select-Object -First 1

if ($candidate -and $candidate.IPv4Address) {
    $firstAddr = @($candidate.IPv4Address) | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } | Select-Object -First 1
    if ($firstAddr) { $ip = $firstAddr.IPAddress }
}

if (-not $ip) {
    $adapterCandidate = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object {
            $_.IPAddress -notlike '127.*' -and
            $_.IPAddress -notlike '169.254.*' -and
            $_.InterfaceAlias -notmatch $virtualPattern
        } |
        Select-Object -First 1
    if ($adapterCandidate) {
        $ip = $adapterCandidate.IPAddress
    }
}
if ($ip -is [array]) { $ip = $ip[0] }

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
Ensure-FirewallRule $port
Ensure-FirewallRule ($port + 1)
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
} catch {
    Write-Host "  HATA: Sunucu baslatilamadi: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "  Port cakismasi veya guvenlik duvari erisim engeli kontrol edilmelidir." -ForegroundColor Yellow
    throw $_
} finally {
    Pop-Location
    Remove-Item Env:\TURKIFY_LAN_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:\TURKIFY_HOST_TOKEN -ErrorAction SilentlyContinue
}
