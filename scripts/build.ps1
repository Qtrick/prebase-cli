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
    $DistDir = Join-Path $RootDir 'frontend\dist'
    $BuildFrontend = $true
    if ($Dev -and (Test-Path (Join-Path $DistDir 'index.html'))) {
        $BuildFrontend = $false
        Write-Host '[prebase] Reusing existing frontend/dist for dev build.'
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
