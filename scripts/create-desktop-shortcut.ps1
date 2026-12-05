param(
  [string]$ShortcutPath = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Turkify.lnk'),
  [string]$RootDir = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'
$exe = Join-Path $RootDir 'Turkify.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
  Write-Error "Turkify.exe bulunamadı: $exe"
  exit 1
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($ShortcutPath)
$shortcut.TargetPath = $exe
$shortcut.WorkingDirectory = $RootDir
$shortcut.IconLocation = "$exe,0"
$shortcut.Description = 'Turkify'
$shortcut.Save()
