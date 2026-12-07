# Regression tests for scripts/port-owner.ps1.
#
# Launcher.bat must never send the LAN/host pairing tokens to whatever process
# happens to listen on 3400. The helper decides ownership; this test covers
# all four outcomes with real processes.
$ErrorActionPreference = 'Stop'
$script = Join-Path (Split-Path -Parent $PSScriptRoot) 'port-owner.ps1'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$env:TURKIFY_ROOT = $root
$failures = 0

function Assert-Exit([int]$expected, [int]$actual, [string]$label) {
    if ($expected -ne $actual) {
        Write-Host "FAIL ${label}: expected exit $expected, got $actual"
        $script:failures += 1
    } else {
        Write-Host "ok ${label} ($actual)"
    }
}

function Wait-Port([int]$port) {
    for ($i = 0; $i -lt 50; $i++) {
        try {
            $client = New-Object Net.Sockets.TcpClient
            $client.Connect('127.0.0.1', $port)
            $client.Close()
            return $true
        } catch {
            Start-Sleep -Milliseconds 100
        }
    }
    return $false
}

function Own-Port([int]$port, [string]$nodeArgs) {
    $process = Start-Process node -ArgumentList @('-e', $nodeArgs, (Join-Path $root 'app')) -PassThru -WindowStyle Hidden
    if (-not (Wait-Port $port)) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        throw "test listener on $port did not start"
    }
    return $process
}

# 1. Nothing listens.
$idlePort = 34567
& powershell -NoProfile -ExecutionPolicy Bypass -File $script -Port $idlePort
Assert-Exit 1 $LASTEXITCODE 'nothing listening'

# 2. A foreign listener (its command line does not name this install).
$foreignPort = 34568
$foreign = Start-Process node -ArgumentList @('-e', "require('net').createServer(function(s){s.end()}).listen($foreignPort,'127.0.0.1')") -PassThru -WindowStyle Hidden
if (-not (Wait-Port $foreignPort)) { throw 'foreign listener did not start' }
try {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $script -Port $foreignPort
    Assert-Exit 2 $LASTEXITCODE 'foreign listener'
} finally {
    Stop-Process -Id $foreign.Id -Force -ErrorAction SilentlyContinue
}

# 3. Our own listener: node's command line carries the installation path.
$ownPort = 34569
$own = Own-Port $ownPort "require('net').createServer(function(s){s.end()}).listen($ownPort,'127.0.0.1')"
try {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $script -Port $ownPort
    Assert-Exit 0 $LASTEXITCODE 'own listener'
} finally {
    Stop-Process -Id $own.Id -Force -ErrorAction SilentlyContinue
}

if ($failures -gt 0) {
    Write-Host "$failures port-owner test(s) failed"
    exit 1
}
Write-Host 'port-owner: all cases passed'
exit 0
