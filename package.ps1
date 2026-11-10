param(
    [string]$Destination = ''
)

$ErrorActionPreference = 'Stop'
$env:PYTHONDONTWRITEBYTECODE = '1'
$root = $PSScriptRoot
$rootFull = [IO.Path]::GetFullPath($root).TrimEnd([IO.Path]::DirectorySeparatorChar)
if (-not $Destination) { $Destination = Join-Path $root 'Turkify Mac' }
$destination = [IO.Path]::GetFullPath($Destination).TrimEnd([IO.Path]::DirectorySeparatorChar)
if (-not $destination.StartsWith($rootFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Destination must stay inside the macOS packaging folder.'
}
$files = [IO.File]::ReadAllLines((Join-Path $root 'PACKAGE-CONTENTS.txt')) | Where-Object { $_ }
$forbidden = '(?i)(^|/)(node_modules|\.next|\.git|\.venv|\.runtime|Musics|test-results|playwright-report)(/|$)|\.env|\.(png|jpg|jpeg|ico|mp3|m4a|opus|log|zip|pyc)$'
$brandImages = @('app/src/app/icon.png','app/public/turkify-logo.png','app/public/icon-192.png','app/public/icon-512.png','app/public/maskable-512.png','app/public/apple-touch-icon.png')
$secrets = '(?i)\b[A-Z]:\\|cany' + 'i|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY|https?://[^\s/]+:[^\s/]+@'
$hashes = @{}
foreach ($relative in $files) {
    if ($relative.Contains('..') -or $relative.Contains('\') -or [IO.Path]::IsPathRooted($relative)) { throw "Forbidden entry: $relative" }
    if (($relative -notin $brandImages) -and ($relative -match $forbidden)) { throw "Forbidden entry: $relative" }
    $file = Join-Path $root $relative
    $item = Get-Item -LiteralPath $file
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link rejected: $relative" }
    $parent = $item.Directory
    while ($parent.FullName -ne $root) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked parent: $relative" }
        $parent = $parent.Parent
    }
    $text = [IO.File]::ReadAllText($file)
    if ($relative -ne 'package.ps1' -and $text -match $secrets) { throw "Privacy scan failed: $relative" }
    $hashes[$relative] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
}
node -e "const p=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); for(const v of Object.values(p.packages)) { if(v.resolved && !v.resolved.startsWith('https://registry.npmjs.org/')) process.exit(1); }" (Join-Path $root 'app/package-lock.json')
if ($LASTEXITCODE -ne 0) { throw 'Dependency source validation failed' }
if (Test-Path -LiteralPath $destination) { throw 'Destination already exists; preserve it and choose a fresh output folder.' }
[IO.Directory]::CreateDirectory($destination) | Out-Null
foreach ($relative in $files) {
    $target = Join-Path $destination $relative
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    [IO.File]::Copy((Join-Path $root $relative), $target)
    if ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ne $hashes[$relative]) {
        throw "Content mismatch: $relative"
    }
}
& python -B (Join-Path $root 'scripts/assemble-vendor.py') $root $destination darwin-x64 darwin-arm64
if ($LASTEXITCODE -ne 0) { throw 'Bundled dependency copy failed' }
& python -B (Join-Path $destination 'scripts/offline-setup.py') --verify-only
if ($LASTEXITCODE -ne 0) { throw 'Bundled dependency verification failed' }

# Clean up any transient compiler or file manager artifacts
Get-ChildItem -LiteralPath $destination -Recurse -Force | Where-Object {
    $_.Name -eq '__pycache__' -or $_.Extension -eq '.pyc' -or $_.Name -eq '.DS_Store'
} | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

$unexpected = @(Get-ChildItem -LiteralPath $destination -Recurse -Force -File | Where-Object {
    $relative = $_.FullName.Substring($destination.Length + 1).Replace('\', '/')
    $relative -match $forbidden -and $relative -notin $brandImages
})
if ($unexpected.Count -ne 0) { throw "Forbidden output file: $($unexpected[0].FullName)" }
$oldZip = Join-Path $root 'Turkify-mac-source.zip'
if (Test-Path -LiteralPath $oldZip) { [IO.File]::Delete($oldZip) }
$outputCount = @(Get-ChildItem -LiteralPath $destination -Recurse -Force -File).Count
"Verified $outputCount packaged files; privacy/path scan and SHA256 comparisons passed. Output: $destination"
