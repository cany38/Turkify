param(
  [string]$ShortcutPath = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Turkify.lnk'),
  [string]$RootDir = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'
# The root Turkify.exe is a legacy build artifact and can be older than the
# desktop shell. Prefer the current desktop binary; otherwise use Launcher.bat
# so the shortcut always starts the code that is actually in this folder.
$desktopExe = Join-Path $RootDir 'desktop\target\release\turkify-desktop.exe'
$launcher = Join-Path $RootDir 'Launcher.bat'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($ShortcutPath)
if (Test-Path -LiteralPath $desktopExe -PathType Leaf) {
  $shortcut.TargetPath = $desktopExe
  $shortcut.Arguments = '--root "' + $RootDir + '"'
  $shortcut.IconLocation = "$desktopExe,0"
} elseif (Test-Path -LiteralPath $launcher -PathType Leaf) {
  $shortcut.TargetPath = $launcher
  $shortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
} else {
  Write-Error "Ne guncel desktop binary'si ne de Launcher.bat bulundu: $RootDir"
  exit 1
}
$shortcut.WorkingDirectory = $RootDir
$shortcut.Description = 'Turkify'
$shortcut.Save()