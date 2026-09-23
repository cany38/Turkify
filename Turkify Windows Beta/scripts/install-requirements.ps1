param(
    [switch]$CheckOnly,
    [switch]$NoLaunchPrompt
)

# Turkify'in ihtiyac duydugu araclari kontrol eder, eksik olanlari kurar.
# Launcher.bat'e dokunmaz; is bitince istenirse onu calistirir.
# Indirilen her dosya sabit surumdur ve SHA256 ile dogrulanir.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Root = Split-Path -Parent $PSScriptRoot
$App = Join-Path $Root 'app'
$ToolsDir = Join-Path $env:USERPROFILE '.spotdl'
$Work = Join-Path $env:TEMP 'turkify-requirements'

$Node = @{
    Url = 'https://nodejs.org/dist/v22.23.2/node-v22.23.2-x64.msi'
    Sha = 'ce9572ae220c345fbae2340bbb4d084e8ca5e0fe093ee7067d43094ae23be989'
}
$Python = @{
    Url = 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe'
    Sha = '67b5635e80ea51072b87941312d00ec8927c4db9ba18938f7ad2d27b328b95fb'
}
$FFmpeg = @{
    Url = 'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip'
    Sha = '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba'
}
$Deno = @{
    Url = 'https://github.com/denoland/deno/releases/download/v2.9.7/deno-x86_64-pc-windows-msvc.zip'
    Sha = 'a0c3101b4158d1dfb7d6a78a7bf0f3de80c96bb423c152beec8beb22786f2238'
}
$WebView2Url = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703'
$PipPackages = @('yt-dlp[default]', 'spotdl>=4.4,<5', 'spotapi[pymongo]>=1,<2')

$Report = New-Object System.Collections.Generic.List[object]
function Add-Report($Name, $State) { $Report.Add([pscustomobject]@{ Arac = $Name; Durum = $State }) }
function Say($Text) { Write-Host "  $Text" }
function Step($Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }

function Update-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ';'
}

function Get-Download($Spec, $FileName) {
    New-Item -ItemType Directory -Force -Path $Work | Out-Null
    $target = Join-Path $Work $FileName
    if (-not ((Test-Path -LiteralPath $target) -and ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -eq $Spec.Sha))) {
        Say "Indiriliyor: $($Spec.Url)"
        $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
        if ($curl) {
            & $curl.Source -L --fail --silent --show-error --retry 2 -o $target $Spec.Url
            if ($LASTEXITCODE -ne 0) { throw "Indirme basarisiz: $($Spec.Url)" }
        } else {
            Invoke-WebRequest -UseBasicParsing -Uri $Spec.Url -OutFile $target
        }
    }
    $actual = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash
    if ($actual -ne $Spec.Sha) {
        Remove-Item -LiteralPath $target -Force
        throw "SHA256 uyusmadi, dosya silindi: $FileName"
    }
    return $target
}

function Expand-ZipEntries($Zip, $Names, $Destination) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
        foreach ($name in $Names) {
            $entry = $archive.Entries | Where-Object { $_.Name -ieq $name } | Select-Object -First 1
            if (-not $entry) { throw "Arsivde bulunamadi: $name" }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $Destination $name), $true)
        }
    } finally {
        $archive.Dispose()
    }
}

function Invoke-Installer($File, $Arguments) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -eq 1602) { throw 'Kurulum iptal edildi.' }
    if ($process.ExitCode -notin 0, 3010) { throw "Kurulum hata koduyla bitti: $($process.ExitCode)" }
}

# Windows PowerShell 5.1'de stderr yonlendirmesi Stop modunda hata firlatir;
# sorgu komutlari bu yuzden Continue ile calisir.
function Get-NodeMajor {
    $ErrorActionPreference = 'Continue'
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return 0 }
    try { return [int](& node -p "process.versions.node.split('.')[0]" 2>$null) } catch { return 0 }
}

# Windows'un "python" magaza kisayolu cikti vermeden 9009 ile doner; gercek surumu sorariz.
function Get-PythonVersion {
    $ErrorActionPreference = 'Continue'
    if (-not (Get-Command python -ErrorAction SilentlyContinue)) { return 0 }
    try {
        $out = & python -c "import sys; print(sys.version_info[0]*100+sys.version_info[1])" 2>$null
        if ($LASTEXITCODE -ne 0) { return 0 }
        return [int]$out
    } catch { return 0 }
}

function Test-PythonImports {
    $ErrorActionPreference = 'Continue'
    try {
        & python -c "import yt_dlp, spotdl, spotapi" 2>$null | Out-Null
        return $LASTEXITCODE -eq 0
    } catch { return $false }
}

function Test-Tool($Name) {
    return [bool](Get-Command "$Name.exe" -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath (Join-Path $ToolsDir "$Name.exe"))
}

function Test-WebView2 {
    $id = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($key in "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$id",
                     "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$id",
                     "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$id") {
        $pv = (Get-ItemProperty -Path $key -Name pv -ErrorAction SilentlyContinue).pv
        if ($pv -and $pv -ne '0.0.0.0') { return $true }
    }
    return $false
}

Write-Host 'Turkify gereksinim kontrolu' -ForegroundColor Green
if ($CheckOnly) { Write-Host '(yalnizca kontrol: hicbir sey kurulmayacak)' }
Update-SessionPath

try {
    Step 'Node.js 22+'
    $major = Get-NodeMajor
    if ($major -ge 22) {
        Say "Hazir (v$major)."; Add-Report 'Node.js' "hazir (v$major)"
    } elseif ($CheckOnly) {
        Say 'Eksik.'; Add-Report 'Node.js' 'EKSIK'
    } else {
        Say 'Kuruluyor. Windows yonetici izni isteyebilir.'
        Invoke-Installer 'msiexec.exe' @('/i', "`"$(Get-Download $Node 'node-v22.23.2-x64.msi')`"", '/passive', '/norestart')
        Update-SessionPath
        $major = Get-NodeMajor
        if ($major -lt 22) { throw 'Node.js kuruldu ama bulunamadi. Bilgisayari yeniden baslatip tekrar dene.' }
        Say "Kuruldu (v$major)."; Add-Report 'Node.js' "kuruldu (v$major)"
    }

    Step 'Python 3.12+'
    $py = Get-PythonVersion
    if ($py -ge 312) {
        Say "Hazir ($([math]::Floor($py / 100)).$($py % 100))."; Add-Report 'Python' 'hazir'
    } elseif ($CheckOnly) {
        Say 'Eksik.'; Add-Report 'Python' 'EKSIK'
    } else {
        Say 'Kuruluyor (sadece bu kullanici icin, yonetici izni gerekmez).'
        Invoke-Installer (Get-Download $Python 'python-3.12.10-amd64.exe') @('/passive', 'InstallAllUsers=0', 'InstallLauncherAllUsers=0', 'PrependPath=1', 'Include_test=0', 'Include_launcher=1')
        Update-SessionPath
        if ((Get-PythonVersion) -lt 312) {
            throw 'Python kuruldu ama "python" komutu calismiyor. Ayarlar > Uygulamalar > Gelismis uygulama ayarlari > Uygulama yurutme diger adlari bolumunden python.exe ve python3.exe kisayollarini kapatip tekrar dene.'
        }
        Say 'Kuruldu (3.12.10).'; Add-Report 'Python' 'kuruldu (3.12.10)'
    }

    Step 'Python paketleri (yt-dlp, spotdl, spotapi)'
    $havePy = (Get-PythonVersion) -ge 312
    $imports = $havePy -and (Test-PythonImports)
    if ($CheckOnly) {
        if ($imports) { Say 'Hazir.'; Add-Report 'Python paketleri' 'hazir' } else { Say 'Eksik.'; Add-Report 'Python paketleri' 'EKSIK' }
    } elseif (-not $havePy) {
        throw 'Python olmadan paketler kurulamaz.'
    } else {
        # yt-dlp YouTube degisikliklerine ayak uydurmak icin sik guncellenir; her calistirmada tazelenir.
        $packages = if ($imports) { @('yt-dlp[default]') } else { $PipPackages }
        Say "Kuruluyor/guncelleniyor: $($packages -join ', ')"
        & python -m pip install --upgrade --disable-pip-version-check --quiet @packages
        if ($LASTEXITCODE -ne 0) {
            Say 'Yazma izni yok gibi gorunuyor, kullanici klasorune kuruluyor.'
            & python -m pip install --user --upgrade --disable-pip-version-check --quiet @packages
            if ($LASTEXITCODE -ne 0) { throw 'Python paketleri kurulamadi. Internet baglantisini kontrol et.' }
        }
        if (-not (Test-PythonImports)) { throw 'Python paketleri kuruldu ama yuklenemedi.' }
        Say 'Hazir.'; Add-Report 'Python paketleri' $(if ($imports) { 'hazir (yt-dlp guncellendi)' } else { 'kuruldu' })
    }

    Step 'FFmpeg'
    if (Test-Tool 'ffmpeg') {
        Say 'Hazir.'; Add-Report 'FFmpeg' 'hazir'
    } elseif ($CheckOnly) {
        Say 'Eksik.'; Add-Report 'FFmpeg' 'EKSIK'
    } else {
        Expand-ZipEntries (Get-Download $FFmpeg 'ffmpeg-9.0.2-essentials_build.zip') @('ffmpeg.exe', 'ffprobe.exe') $ToolsDir
        Say "Kuruldu: $ToolsDir"; Add-Report 'FFmpeg' 'kuruldu (9.0.2)'
    }

    Step 'Deno'
    if (Test-Tool 'deno') {
        Say 'Hazir.'; Add-Report 'Deno' 'hazir'
    } elseif ($CheckOnly) {
        Say 'Eksik.'; Add-Report 'Deno' 'EKSIK'
    } else {
        Expand-ZipEntries (Get-Download $Deno 'deno-2.9.7.zip') @('deno.exe') $ToolsDir
        Say "Kuruldu: $ToolsDir"; Add-Report 'Deno' 'kuruldu (2.9.7)'
    }

    Step 'WebView2 (yerel pencere icin, yoksa tarayicida acilir)'
    if (Test-WebView2) {
        Say 'Hazir.'; Add-Report 'WebView2' 'hazir'
    } elseif ($CheckOnly) {
        Say 'Eksik.'; Add-Report 'WebView2' 'EKSIK (istege bagli)'
    } else {
        try {
            New-Item -ItemType Directory -Force -Path $Work | Out-Null
            $setup = Join-Path $Work 'MicrosoftEdgeWebview2Setup.exe'
            Invoke-WebRequest -UseBasicParsing -Uri $WebView2Url -OutFile $setup
            $signature = Get-AuthenticodeSignature -FilePath $setup
            if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
                throw 'WebView2 kurulum dosyasinin Microsoft imzasi dogrulanamadi.'
            }
            Invoke-Installer $setup @('/silent', '/install')
            Say 'Kuruldu.'; Add-Report 'WebView2' 'kuruldu'
        } catch {
            Say "Kurulamadi, Turkify tarayicida acilir: $($_.Exception.Message)"; Add-Report 'WebView2' 'kurulamadi (istege bagli)'
        }
    }

    Step 'Uygulama paketleri (npm)'
    if (Test-Path -LiteralPath (Join-Path $App 'node_modules')) {
        Say 'Hazir.'; Add-Report 'npm paketleri' 'hazir'
    } elseif ($CheckOnly) {
        Say 'Eksik (Launcher ilk acilista da kurar).'; Add-Report 'npm paketleri' 'EKSIK'
    } else {
        Push-Location $App
        try {
            & npm.cmd install --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw 'npm paketleri kurulamadi. Internet baglantisini kontrol et.' }
        } finally { Pop-Location }
        Say 'Kuruldu.'; Add-Report 'npm paketleri' 'kuruldu'
    }
} catch {
    Write-Host ''
    Write-Host "HATA: $($_.Exception.Message)" -ForegroundColor Red
    $Report | Format-Table -AutoSize | Out-String | Write-Host
    exit 1
}

Write-Host ''
$Report | Format-Table -AutoSize | Out-String | Write-Host
if (Test-Path -LiteralPath $Work) { Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue }

if ($CheckOnly) {
    if ($Report | Where-Object { $_.Durum -eq 'EKSIK' }) { exit 2 }
    exit 0
}

Write-Host 'Her sey hazir. Turkify artik Launcher.bat ile acilabilir.' -ForegroundColor Green
if (-not $NoLaunchPrompt) {
    $answer = Read-Host 'Turkify simdi acilsin mi? (E/h)'
    if ($answer -notmatch '^[hHnN]') {
        Start-Process -FilePath (Join-Path $Root 'Launcher.bat') -WorkingDirectory $Root
    }
}
exit 0
