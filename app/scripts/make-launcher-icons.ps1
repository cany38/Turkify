# Generates Android launcher icons from the Turkify logo with a black background.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-launcher-icons.ps1
param(
    [string]$LogoPath = "C:\Users\canyi\Desktop\opencode projeler\Turkify\Turkify windows\app\public\icon-512.png",
    [string]$MaskablePath = "C:\Users\canyi\Desktop\opencode projeler\Turkify\Turkify windows\app\public\maskable-512.png",
    [string]$ResPath = "C:\Users\canyi\Desktop\opencode projeler\Turkify\turkify android\app\android\app\src\main\res",
    [string]$Background = "#121212"
)

Add-Type -AssemblyName System.Drawing

function Load-Png([string]$path) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $stream = New-Object System.IO.MemoryStream(,$bytes)
    return [System.Drawing.Image]::FromStream($stream)
}

function New-Canvas([int]$size) {
    $bitmap = New-Object System.Drawing.Bitmap($size, $size)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    return @{ Bitmap = $bitmap; Graphics = $graphics }
}

function Draw-Cover($canvas, [System.Drawing.Image]$logo, [double]$scale = 1.0) {
    $size = $canvas.Bitmap.Width
    $target = [int][Math]::Round($size * $scale)
    $offset = [int][Math]::Round(($size - $target) / 2)
    $canvas.Graphics.DrawImage($logo, $offset, $offset, $target, $target)
}

function Save-Png($canvas, [string]$path) {
    $dir = Split-Path $path -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $canvas.Bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $canvas.Graphics.Dispose()
    $canvas.Bitmap.Dispose()
    Write-Host "wrote $path"
}

$logo = Load-Png $LogoPath
$maskable = Load-Png $MaskablePath
$black = [System.Drawing.ColorTranslator]::FromHtml($Background)

$densities = @{
    "mdpi"    = 48
    "hdpi"    = 72
    "xhdpi"   = 96
    "xxhdpi"  = 144
    "xxxhdpi" = 192
}

# Legacy square + round icons: solid background, logo on top.
foreach ($entry in $densities.GetEnumerator()) {
    $name = $entry.Key
    $size = $entry.Value

    $square = New-Canvas $size
    $square.Graphics.Clear($black)
    Draw-Cover $square $logo 1.0
    Save-Png $square (Join-Path $ResPath "mipmap-$name\ic_launcher.png")

    $round = New-Canvas $size
    $round.Graphics.Clear($black)
    $clip = New-Object System.Drawing.Drawing2D.GraphicsPath
    $clip.AddEllipse(0, 0, $size, $size)
    $round.Graphics.SetClip($clip)
    Draw-Cover $round $logo 1.0
    Save-Png $round (Join-Path $ResPath "mipmap-$name\ic_launcher_round.png")
    $clip.Dispose()
}

# Adaptive icon foreground: transparent canvas, maskable logo inside the safe zone.
$foregroundSizes = @{
    "mdpi"    = 108
    "hdpi"    = 162
    "xhdpi"   = 216
    "xxhdpi"  = 324
    "xxxhdpi" = 432
}
foreach ($entry in $foregroundSizes.GetEnumerator()) {
    $name = $entry.Key
    $size = $entry.Value
    $fg = New-Canvas $size
    Draw-Cover $fg $maskable 0.92
    Save-Png $fg (Join-Path $ResPath "mipmap-$name\ic_launcher_foreground.png")
}

# Adaptive icon background color.
$bgFile = Join-Path $ResPath "values\ic_launcher_background.xml"
Set-Content -Path $bgFile -Value "<?xml version=`"1.0`" encoding=`"utf-8`"?>`n<resources>`n    <color name=`"ic_launcher_background`">$Background</color>`n</resources>"
Write-Host "wrote $bgFile"

$logo.Dispose()
$maskable.Dispose()
Write-Host "Launcher icons generated."
