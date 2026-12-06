param(
    [string]$Target = '',
    [switch]$Yes,
    [switch]$NoLaunchPrompt,
    [switch]$SkipRequirements
)

# Bu betik YENI paketin icinden calisir ve kullanicinin mevcut Turkify kurulumunu
# yerinde gunceller. Muzik, kutuphane, ayarlar, anahtarlar, cihaz eslesmeleri ve
# WebView2 profili korunan yollardadir; bu yollara hicbir sekilde yazilmaz.
# Kurulum adimi basarisiz olursa degisen kod dosyalari yedekten geri yuklenir.

$ErrorActionPreference = 'Stop'
$OutputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'

$Source = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
# Bu adlardan birini iceren her yol veri ya da yeniden uretilen dosyadir, kopyalanmaz.
$ProtectedDirs = @('Musics', '.runtime', '.git', '.venv', 'node_modules', '.next', '.claude', 'test-results', 'playwright-report', 'target')
# Veri yuruyusunde icine girilmeyen, yeniden uretilen klasorler.
$SkipWalk = @('node_modules', '.next', '.git', '.venv', 'update-backup', 'target')

function Say($Text) { Write-Host "  $Text" }
function Step($Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Fail($Text) { throw $Text }

function Test-Protected([string]$Rel) {
    $parts = $Rel -split '[\\/]'
    foreach ($part in $parts[0..($parts.Count - 2)]) { if ($ProtectedDirs -contains $part) { return $true } }
    $leaf = $parts[-1]
    if ($ProtectedDirs -contains $leaf) { return $true }
    return ($leaf -like '.env*') -or ($leaf -match '^\.turkify-.*\.json(\.|$)') -or ($leaf -like '*.log') -or
        ($leaf -eq 'tsconfig.tsbuildinfo') -or ($leaf -eq 'next-env.d.ts')
}

function Test-DataPath([string]$Rel) {
    $parts = $Rel -split '[\\/]'
    # Uygulama gunlugu veri degildir; WebView2'nin LevelDB .log dosyalari ise veridir.
    if ($parts[-1] -eq 'native-host.log') { return $false }
    if ($parts -contains 'Musics' -or $parts -contains '.runtime') { return $true }
    $leaf = $parts[-1]
    return ($leaf -like '.env*') -or ($leaf -match '^\.turkify-.*\.json(\.|$)')
}

# Dosyalari goreli yollariyla dolasir; $Skip adli klasorlere hic girmez.
function Get-RelativeFiles([string]$Root, [string[]]$Skip) {
    $result = New-Object System.Collections.Generic.List[string]
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($Root)
    while ($stack.Count -gt 0) {
        $dir = $stack.Pop()
        foreach ($sub in [IO.Directory]::EnumerateDirectories($dir)) {
            $name = [IO.Path]::GetFileName($sub)
            if ($Skip -contains $name) { continue }
            if (([IO.File]::GetAttributes($sub) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            $stack.Push($sub)
        }
        foreach ($file in [IO.Directory]::EnumerateFiles($dir)) {
            $result.Add($file.Substring($Root.Length + 1))
        }
    }
    return $result
}

function Get-Platform([string]$Root) {
    $versionFile = Join-Path $Root 'turkify-version.json'
    if (Test-Path -LiteralPath $versionFile) {
        try { return (Get-Content -LiteralPath $versionFile -Raw | ConvertFrom-Json).platform } catch { }
    }
    $launcher = Join-Path $Root 'Launcher.bat'
    if (Test-Path -LiteralPath $launcher) {
        return 'windows'
    }
    return $null
}

function Get-Version([string]$Root) {
    $versionFile = Join-Path $Root 'turkify-version.json'
    if (Test-Path -LiteralPath $versionFile) {
        try { return [string](Get-Content -LiteralPath $versionFile -Raw | ConvertFrom-Json).version } catch { }
    }
    return 'eski'
}

# Surumler noktali sayi dizisi; her bolum sayi olarak karsilastirilir.
# Duz dize karsilastirmasi 2026.10.14.10 < 2026.10.14.9 ve
# 2026.9.20.1 > 2026.10.14.1 sonucunu verir, yani downgrade uyarisi ters calisir.
function Get-VersionParts([string]$Text) {
    $parts = @()
    foreach ($match in [regex]::Matches($Text, '\d+')) { $parts += [int]$match.Value }
    return $parts
}

function Compare-Version([string]$A, [string]$B) {
    $left = @(Get-VersionParts $A)
    $right = @(Get-VersionParts $B)
    # Eksik bolumler sifir sayilir: 2026.10.14 ile 2026.10.14.0 ayni surumdur.
    for ($i = 0; $i -lt [Math]::Max($left.Count, $right.Count); $i++) {
        $l = if ($i -lt $left.Count) { $left[$i] } else { 0 }
        $r = if ($i -lt $right.Count) { $right[$i] } else { 0 }
        if ($l -ne $r) { if ($l -gt $r) { return 1 } else { return -1 } }
    }
    return 0
}

function Test-Install([string]$Root) {
    return (Test-Path -LiteralPath (Join-Path $Root 'app\package.json')) -and ((Get-Platform $Root) -eq $SourcePlatform)
}

function Get-Candidates {
    $found = New-Object System.Collections.Generic.List[string]
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop -and (Test-Path -LiteralPath $desktop)) {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($lnk in Get-ChildItem -LiteralPath $desktop -Filter 'Turkify*.lnk' -ErrorAction SilentlyContinue) {
            $targetPath = $shell.CreateShortcut($lnk.FullName).TargetPath
            if ($targetPath) { $found.Add((Split-Path -Parent $targetPath)) }
        }
    }
    foreach ($process in Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='TurkifyHost.exe'" -ErrorAction SilentlyContinue) {
        $cmd = [string]$process.CommandLine
        if ($cmd -match '--root\s+"([^"]+)\\app"') { $found.Add($Matches[1]) }
        elseif ($cmd -match '"?([A-Za-z]:\\[^"]*?)\\app\\node_modules\\') { $found.Add($Matches[1]) }
    }
    $unique = @{}
    foreach ($path in $found) {
        try { $full = [IO.Path]::GetFullPath($path).TrimEnd('\') } catch { continue }
        if ($full -ieq $Source) { continue }
        if (-not $unique.ContainsKey($full.ToLowerInvariant()) -and (Test-Install $full)) { $unique[$full.ToLowerInvariant()] = $full }
    }
    return @($unique.Values)
}

function Select-Folder {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = 'Guncellenecek ESKI Turkify klasorunu sec (icinde Launcher.bat olan klasor).'
    $dialog.ShowNewFolderButton = $false
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { return $null }
    return $dialog.SelectedPath
}

function Confirm-Step([string]$Question) {
    if ($Yes) { return $true }
    $answer = Read-Host "$Question (E/h)"
    return $answer -notmatch '^[hHnN]'
}

function Test-TargetShellRunning([string]$Root) {
    $expected = [IO.Path]::GetFullPath((Join-Path $Root $ShellExeName))
    foreach ($process in Get-CimInstance Win32_Process -Filter "Name='$ShellExeName'" -ErrorAction SilentlyContinue) {
        try {
            if ([IO.Path]::GetFullPath($process.ExecutablePath) -ieq $expected) { return $true }
        } catch { }
    }
    return $false
}

# Yalnizca bu kuruluma ait surecleri kapatir; ayni porttaki baska bir kopyaya dokunmaz.
function Stop-TargetProcesses([string]$Root) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $byId = @{}
    foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
    $needle = $Root + '\'
    $roots = @{}
    # yt-dlp ve ffprobe de indirme/donusturme sirasinda dosyalari acik tutar;
    # kapatilmazsa kopyalama sirasinda EBUSY olusur. Turkify.exe yeni native
    # kabuktur; eski TurkifyHost.exe da ayni sekilde durdurulur.
    $mediaNames = @('node.exe', 'Turkify.exe', 'turkify-desktop.exe', 'TurkifyHost.exe', 'msedgewebview2.exe', 'python.exe', 'ffmpeg.exe', 'ffprobe.exe', 'yt-dlp.exe', 'deno.exe')
    foreach ($p in $all) {
        if ($mediaNames -notcontains $p.Name) { continue }
        $cmd = [string]$p.CommandLine
        $exe = [string]$p.ExecutablePath
        if (-not ($cmd.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                  $exe.StartsWith($needle, [StringComparison]::OrdinalIgnoreCase))) { continue }
        $top = $p
        while ($true) {
            $parent = $byId[[int]$top.ParentProcessId]
            if (-not $parent -or $parent.Name -notin 'node.exe', 'cmd.exe' -or [string]$parent.CommandLine -notmatch 'npm') { break }
            $top = $parent
        }
        $roots[[int]$top.ProcessId] = $top.Name
    }
    foreach ($id in $roots.Keys) {
        Say "Kapatiliyor: $($roots[$id]) ($id)"
        & taskkill.exe /PID $id /T /F *> $null
    }
    if ($roots.Count -gt 0) {
        # Kapanma bitmeden kopyalamaya baslamak yarim dosya ve EBUSY uretir;
        # surecler gercekten gidene kadar bekle, kalanlari zorla tekrar kapat.
        $alive = @()
        for ($attempt = 1; $attempt -le 12; $attempt++) {
            Start-Sleep -Milliseconds 500
            $alive = @($roots.Keys | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
            if ($alive.Count -eq 0) { break }
            if ($attempt -eq 12) {
                foreach ($id in $alive) { & taskkill.exe /PID $id /T /F *> $null }
            }
        }
        $alive = @($roots.Keys | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
        if ($alive.Count -gt 0) {
            throw "Turkify surecleri durdurulamadi: $($alive -join ', ')"
        }
    }
    return $roots.Count
}

function Get-DataFingerprint([string]$Root) {
    $map = @{}
    foreach ($rel in Get-RelativeFiles $Root $SkipWalk) {
        if (-not (Test-DataPath $rel)) { continue }
        $file = Get-Item -LiteralPath (Join-Path $Root $rel) -Force
        $value = "$($file.Length)|$($file.LastWriteTimeUtc.Ticks)"
        if ($file.Length -le 1MB) { $value += '|' + (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
        $map[$rel] = $value
    }
    return $map
}

function Test-SameFile([string]$A, [string]$B) {
    $fa = Get-Item -LiteralPath $A -Force
    $fb = Get-Item -LiteralPath $B -Force
    if ($fa.Length -ne $fb.Length) { return $false }
    return (Get-FileHash -LiteralPath $A -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $B -Algorithm SHA256).Hash
}

function Copy-WithRetry([string]$From, [string]$To) {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($To)) | Out-Null
    for ($i = 1; ; $i++) {
        try { [IO.File]::Copy($From, $To, $true); return }
        catch { if ($i -ge 5) { throw }; Start-Sleep -Seconds 1 }
    }
}

# Kopyalama oncesi kilit kontrolu: acik bir surec dosyayi tutuyorsa
# FileShare::None ile acma basarisiz olur ve dosya kilitli sayilir.
function Test-PathLocked([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    try {
        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $stream.Close()
        return $false
    } catch {
        return $true
    }
}

function Invoke-Npm([string]$AppDir) {
    Push-Location -LiteralPath $AppDir
    try {
        & npm.cmd install --no-audit --no-fund | Out-Host
        return $LASTEXITCODE -eq 0
    } finally { Pop-Location }
}

Write-Host 'Turkify guncelleyici' -ForegroundColor Green
$SourcePlatform = Get-Platform $Source
$SourceVersion = Get-Version $Source
$ShellExeName = 'Turkify.exe'
if (-not $SourcePlatform -or -not (Test-Path -LiteralPath (Join-Path $Source 'app\package.json'))) {
    Write-Host 'HATA: Bu betik yeni Turkify paketinin icinde degil.' -ForegroundColor Red
    exit 1
}
Say "Yeni surum: $SourceVersion ($SourcePlatform)"

# 1. Eski kurulumu bul
Step 'Eski kurulum'
if ($Target) {
    $TargetRoot = [IO.Path]::GetFullPath($Target).TrimEnd('\')
} else {
    $candidates = @(Get-Candidates)
    $TargetRoot = $null
    if ($candidates.Count -eq 1) {
        $TargetRoot = $candidates[0]
    } elseif ($candidates.Count -gt 1) {
        for ($i = 0; $i -lt $candidates.Count; $i++) { Say "[$($i + 1)] $($candidates[$i]) (surum: $(Get-Version $candidates[$i]))" }
        $pick = Read-Host 'Hangisi guncellensin? (numara)'
        if ($pick -match '^\d+$' -and [int]$pick -ge 1 -and [int]$pick -le $candidates.Count) { $TargetRoot = $candidates[[int]$pick - 1] }
    }
    if (-not $TargetRoot) {
        Say 'Kurulum otomatik bulunamadi, klasor secme penceresi aciliyor.'
        $picked = Select-Folder
        if (-not $picked) { Write-Host 'Iptal edildi.'; exit 1 }
        $TargetRoot = [IO.Path]::GetFullPath($picked).TrimEnd('\')
    }
}
if ($TargetRoot -ieq $Source) {
    Write-Host 'HATA: Yeni paketin kendisi secildi. Eski kurulumun klasorunu sec.' -ForegroundColor Red
    exit 1
}
if (-not (Test-Path -LiteralPath (Join-Path $TargetRoot 'app\package.json'))) {
    Write-Host "HATA: Bu klasor bir Turkify kurulumu degil: $TargetRoot" -ForegroundColor Red
    exit 1
}
$TargetPlatform = Get-Platform $TargetRoot
if ($TargetPlatform -ne $SourcePlatform) {
    Write-Host "HATA: Platform uyusmuyor (kurulum: $TargetPlatform, yeni paket: $SourcePlatform)." -ForegroundColor Red
    exit 1
}
$TargetVersion = Get-Version $TargetRoot
Say "Kurulum: $TargetRoot"
Say "Surum:   $TargetVersion -> $SourceVersion"

# 2. Onay
if ($TargetVersion -ne 'eski' -and $TargetVersion -eq $SourceVersion) {
    if (-not (Confirm-Step 'Bu kurulum zaten ayni surumde. Yine de yeniden yazilsin mi?')) { exit 0 }
} elseif ($TargetVersion -ne 'eski' -and (Compare-Version $TargetVersion $SourceVersion) -gt 0) {
    Write-Host '  UYARI: Yeni paket kurulumdan DAHA ESKI bir surum.' -ForegroundColor Yellow
    if (-not (Confirm-Step 'Yine de eski surume donulsun mu?')) { exit 0 }
}
if (-not (Confirm-Step 'Bu kurulum guncellensin mi? Muzik, kutuphane ve ayarlar korunur.')) { Write-Host 'Iptal edildi.'; exit 0 }

# 3. Sunucuyu durdur
Step 'Turkify durduruluyor'
try {
    $stopped = Stop-TargetProcesses $TargetRoot
} catch {
    Write-Host "HATA: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
if ($stopped -eq 0) { Say 'Calismiyordu.' }

# 4. Veri parmak izi
Step 'Veri kontrolu (once)'
$before = Get-DataFingerprint $TargetRoot
Say "$($before.Count) veri dosyasi kayit altina alindi."

# 5-6. Yedekle ve kopyala
Step 'Dosyalar guncelleniyor'
$backupBase = Join-Path $TargetRoot '.runtime\update-backup'
New-Item -ItemType Directory -Force -Path $backupBase | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$Backup = Join-Path $backupBase $stamp
$suffix = 1
while (Test-Path -LiteralPath $Backup) {
    $Backup = Join-Path $backupBase ('{0}-{1}' -f $stamp, $suffix)
    $suffix++
}
$Changed = New-Object System.Collections.Generic.List[string]
$Added = New-Object System.Collections.Generic.List[string]
$Removed = New-Object System.Collections.Generic.List[string]
$script:RollbackDone = $false
$script:UpdateInProgress = $false

function Invoke-Rollback {
    if ($script:RollbackDone) { return }
    $script:RollbackDone = $true
    # Ctrl+C'yi rollback sirasinda girdi gibi yut; ikinci bir kesinti
    # yarisini geri alinmis bir kurulum birakmasin.
    $previousTreat = $null
    try {
        $previousTreat = [Console]::TreatControlCAsInput
        [Console]::TreatControlCAsInput = $true
    } catch { }
    try {
        Write-Host '  Degisiklikler geri aliniyor...' -ForegroundColor Yellow
        foreach ($rel in $Added) { Remove-Item -LiteralPath (Join-Path $TargetRoot $rel) -Force -ErrorAction SilentlyContinue }
        foreach ($rel in @($Changed) + @($Removed)) {
            try { Copy-WithRetry (Join-Path $Backup $rel) (Join-Path $TargetRoot $rel) }
            catch { Write-Host "  Geri alinamadi: $rel ($($_.Exception.Message))" -ForegroundColor Red }
        }
        Say "Eski surum geri yuklendi ($($Changed.Count + $Removed.Count) dosya, $($Added.Count) yeni dosya silindi)."
    } finally {
        if ($null -ne $previousTreat) {
            try { [Console]::TreatControlCAsInput = $previousTreat } catch { }
        }
    }
}

function Prune-Backups {
    # Yalnizca basariyla biten guncellemenin yedegi kalir; onceki iyi yedek
    # basariya kadar silinmez.
    Get-ChildItem -LiteralPath $backupBase -Force -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.FullName -ieq $Backup) { return }
        Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
    }
}

trap {
    if ($script:UpdateInProgress -and -not $script:RollbackDone) {
        try { Invoke-Rollback }
        catch { Write-Host "Geri alma tamamlanamadi: $($_.Exception.Message). Yedek: $Backup" -ForegroundColor Red }
    }
    exit 1
}

$failed = $null
$script:UpdateInProgress = $true
try {
    # Kopyalamadan once kilit kontrolu: acik medya surecleri (node/python/
    # ffmpeg/yt-dlp) hedef dosyalari tutuyorsa yarim kopya ve EBUSY olusur.
    # Hicbir sey yazilmadan once net bir hata ile dur.
    $lockProbe = @(
        (Join-Path $TargetRoot 'Launcher.bat'),
        (Join-Path $TargetRoot $ShellExeName),
        (Join-Path $TargetRoot 'desktop\target\release\turkify-desktop.exe'),
        (Join-Path $TargetRoot 'turkify-version.json'),
        (Join-Path $TargetRoot 'app\package.json'),
        (Join-Path $TargetRoot 'app\next.config.ts'),
        (Join-Path $TargetRoot 'app\tsconfig.json'),
        (Join-Path $TargetRoot 'Musics\.turkify-meta.json'),
        (Join-Path $TargetRoot 'Musics\.turkify-library.json')
    )
    $locked = @($lockProbe | Where-Object { Test-PathLocked $_ })
    if ($locked.Count -gt 0) {
        Fail "Dosya kilitli: $($locked -join ', '). Acik Turkify/medya sureclerini kapatip tekrar deneyin."
    }

    $sourceFiles = @(Get-RelativeFiles $Source $ProtectedDirs | Where-Object { -not (Test-Protected $_) })
    $sourceSet = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($rel in $sourceFiles) { [void]$sourceSet.Add($rel) }

    foreach ($rel in $sourceFiles) {
        $from = Join-Path $Source $rel
        $to = Join-Path $TargetRoot $rel
        if (Test-Path -LiteralPath $to) {
            if (Test-SameFile $from $to) { continue }
            Copy-WithRetry $to (Join-Path $Backup $rel)
            $Changed.Add($rel)
        } else {
            $Added.Add($rel)
        }
        Copy-WithRetry $from $to
    }

    # Eski surumden kalan kaynak dosyalari derlemeyi bozmasin diye app\src aynalanir.
    foreach ($rel in Get-RelativeFiles $TargetRoot $ProtectedDirs) {
        if ($rel -notmatch '(^|\\)app\\src\\') { continue }
        if ($sourceSet.Contains($rel) -or (Test-Protected $rel)) { continue }
        $srcDir = Join-Path $Source ($rel.Substring(0, $rel.IndexOf('app\src\') + 7))
        if (-not (Test-Path -LiteralPath $srcDir)) { continue }
        Copy-WithRetry (Join-Path $TargetRoot $rel) (Join-Path $Backup $rel)
        Remove-Item -LiteralPath (Join-Path $TargetRoot $rel) -Force
        $Removed.Add($rel)
    }

    # Kaldirilan WebView2 kabugu: exe durdukca Launcher onu acmayi dener ve hata verir.
    # Yalnizca exe kaldirilir (yedekli); Launcher o zaman dogrudan tarayiciyi acar.
    $obsoleteHost = 'native\publish\TurkifyHost.exe'
    if (-not $sourceSet.Contains($obsoleteHost) -and (Test-Path -LiteralPath (Join-Path $TargetRoot $obsoleteHost))) {
        Copy-WithRetry (Join-Path $TargetRoot $obsoleteHost) (Join-Path $Backup $obsoleteHost)
        Remove-Item -LiteralPath (Join-Path $TargetRoot $obsoleteHost) -Force
        $Removed.Add($obsoleteHost)
    }
    Say "$($Changed.Count) dosya guncellendi, $($Added.Count) dosya eklendi, $($Removed.Count) eski dosya kaldirildi."

    # 7. Kur ve derle
    Step 'Gereksinimler ve paketler'
    if ($SkipRequirements) {
        Say 'Gereksinim kontrolu atlandi.'
    } else {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $TargetRoot 'scripts\install-requirements.ps1') -NoLaunchPrompt
        if ($LASTEXITCODE -ne 0) { Fail 'Gereksinimler kurulamadi.' }
    }
    $apps = @(Join-Path $TargetRoot 'app')
    foreach ($nested in Get-ChildItem -LiteralPath $TargetRoot -Directory -Force) {
        $nestedApp = Join-Path $nested.FullName 'app'
        if ((Test-Path -LiteralPath (Join-Path $nestedApp 'node_modules')) -and (Test-Path -LiteralPath (Join-Path $nestedApp 'package.json'))) { $apps += $nestedApp }
    }
    foreach ($appDir in $apps) {
        Say "npm install: $appDir"
        if (-not (Invoke-Npm $appDir)) { Fail "npm paketleri kurulamadi: $appDir" }
        # .next yalnizca yeni kurulum basariyla tamamlaninca silinir; boylece
        # basarisiz guncellemede eski calisma ortami yerinde kalir.
        $cache = Join-Path $appDir '.next'
        if (Test-Path -LiteralPath $cache) { Remove-Item -LiteralPath $cache -Recurse -Force }
    }
    # Basariyla buraya gelindiyse finally rollback yapmamali.
    $script:UpdateInProgress = $false
} catch {
    $failed = $_.Exception.Message
} finally {
    if ($script:UpdateInProgress -and -not $script:RollbackDone) {
        try { Invoke-Rollback }
        catch { Write-Host "Geri alma tamamlanamadi: $($_.Exception.Message). Yedek: $Backup" -ForegroundColor Red }
    }
}

if ($failed) {
    Write-Host ''
    Write-Host "HATA: $failed" -ForegroundColor Red
    if (-not $script:RollbackDone) {
        try { Invoke-Rollback }
        catch { Write-Host "Geri alma tamamlanamadi: $($_.Exception.Message). Yedek: $Backup" -ForegroundColor Red }
    }
    # Kod dosyalari geri gelse bile node_modules yarim kalmis olabilir;
    # eski calisma ortami ancak npm install basariyla bitince geri gelmis sayilir.
    $restored = $true
    foreach ($appDir in @(Join-Path $TargetRoot 'app')) {
        if (-not (Invoke-Npm $appDir)) { $restored = $false }
    }
    if ($restored) {
        Say 'Eski surum ve calisma ortami geri yuklendi.'
    } else {
        Write-Host 'Eski surum dosyalari geri geldi ancak calisma ortami dogrulanamadi; install_requirements.bat calistir.' -ForegroundColor Red
    }
    $script:UpdateInProgress = $false
} else {
    $script:UpdateInProgress = $false
}

# 9. Veri parmak izi (sonra)
Step 'Veri kontrolu (sonra)'
$after = Get-DataFingerprint $TargetRoot
$problems = New-Object System.Collections.Generic.List[string]
foreach ($rel in $before.Keys) {
    if (-not $after.ContainsKey($rel)) { $problems.Add("KAYIP: $rel"); continue }
    # WebView2 profili kendi dosyalarini yeniler; orada yalnizca kayip dosya onemlidir.
    if ($rel -match '(^|\\)\.runtime\\webview2\\') { continue }
    if ($after[$rel] -ne $before[$rel]) { $problems.Add("DEGISTI: $rel") }
}
if ($problems.Count -gt 0) {
    Write-Host '  UYARI: Veri dosyalarinda beklenmeyen fark var:' -ForegroundColor Red
    $problems | Select-Object -First 20 | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
    exit 3
}
Say "Tum veri dosyalari ayni ($($before.Count) dosya)."

if ($failed) { exit 1 }

# Yalnizca basarili guncelleme eski yedekleri budar; basarisiz/iptal edilen
# islemde onceki iyi yedek oldugu gibi kalir.
Prune-Backups

Write-Host ''
Write-Host "Guncelleme tamam: $TargetVersion -> $SourceVersion" -ForegroundColor Green
Say "Kod yedegi: $Backup"
Say 'Bu yeni paket klasorunu artik silebilirsin; Turkify eski yerinde calismaya devam eder.'
if (-not $NoLaunchPrompt -and -not $Yes) {
    $answer = Read-Host 'Turkify simdi acilsin mi? (E/h)'
    if ($answer -notmatch '^[hHnN]') {
        Start-Process -FilePath (Join-Path $TargetRoot 'Launcher.bat') -WorkingDirectory $TargetRoot
    }
}
exit 0
