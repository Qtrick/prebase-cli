<#
.SYNOPSIS
    Build PreBase CLI and its embedded frontend assets on Windows.
.PARAMETER Dev
    Build using Cargo's incremental debug profile (skips unchanged frontend builds).
#>
[CmdletBinding()]
param(
    [switch]$Dev
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
Push-Location $RootDir

try {
    $DistDir = Join-Path $RootDir 'crates\prebase-server\dist'
    $BuildFrontend = $true
    $IndexPath = Join-Path $DistDir 'index.html'
    if ($Dev -and (Test-Path -LiteralPath $IndexPath)) {
        $BundleTime = (Get-Item -LiteralPath $IndexPath).LastWriteTimeUtc
        $Inputs = @(Get-ChildItem -LiteralPath (Join-Path $RootDir 'frontend\src') -File -Recurse)
        $Inputs += @(Get-ChildItem -LiteralPath (Join-Path $RootDir 'frontend') -File)
        $BuildFrontend = @($Inputs | Where-Object { $_.LastWriteTimeUtc -gt $BundleTime }).Count -gt 0
        if (-not $BuildFrontend) { Write-Host '[prebase] Reusing unchanged embedded frontend assets.' }
    }

    if ($BuildFrontend) {
        Write-Host '[prebase] Building frontend bundle...'
        Push-Location (Join-Path $RootDir 'frontend')
        try {
            if (-not (Test-Path 'node_modules')) {
                npm ci
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            }
            npm run build:bundle
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        finally {
            Pop-Location
        }
    }

    if ($Dev) {
        Write-Host '[prebase] Building Rust debug binary...'
        cargo build --locked --bin prebase
    }
    else {
        Write-Host '[prebase] Building Rust release binary...'
        cargo build --release --locked --bin prebase
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $BinPath = if ($Dev) {
        Join-Path $RootDir 'target\debug\prebase.exe'
    } else {
        Join-Path $RootDir 'target\release\prebase.exe'
    }
    Write-Host "[prebase] Build complete: $BinPath"
}
finally {
    Pop-Location
}
