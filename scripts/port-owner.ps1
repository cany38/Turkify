# Tells whether the process holding a local port belongs to this installation.
#
# Launcher.bat used to treat "the port answers" as "this is Turkify" and then
# sent the LAN/host pairing tokens to whatever local process owned 3400. The
# ownership test is the same one lan.ps1 and update.ps1 use: the installation
# path has to appear in the process command line or executable path.
#
# Exit codes:
#   0  the listener belongs to this installation
#   2  a foreign process owns the port (do NOT send tokens, do NOT touch it)
#   1  nothing is listening
#   3  ownership could not be determined (send no tokens; plain address only)
param(
    [int]$Port = 3400
)

$ErrorActionPreference = 'Stop'

$root = $env:TURKIFY_ROOT
if ([string]::IsNullOrWhiteSpace($root)) {
    $root = Split-Path -Parent $PSScriptRoot
}
$root = $root.TrimEnd('\')

if (-not (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)) {
    exit 3
}
$listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
if ($listeners.Count -eq 0) { exit 1 }

$needle = (Join-Path $root 'app') + '\'
$rootNeedle = $root + '\'
$all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$byId = @{}
foreach ($process in $all) {
    $byId[[int]$process.ProcessId] = $process
}

foreach ($conn in $listeners) {
    $cursor = $byId[[int]$conn.OwningProcess]
    while ($cursor) {
        $line = [string]$cursor.CommandLine
        $exe = [string]$cursor.ExecutablePath
        if ($line.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $exe.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $line.IndexOf($rootNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $exe.IndexOf($rootNeedle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            exit 0
        }
        if ($cursor.Name -notin 'node.exe', 'cmd.exe') { break }
        $cursor = $byId[[int]$cursor.ParentProcessId]
    }
}

exit 2
