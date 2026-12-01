<#
.SYNOPSIS
    Build and install PreBase CLI to %LOCALAPPDATA%\PreBase\bin\prebase.exe on Windows.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'PreBase\bin')
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot

& (Join-Path $PSScriptRoot 'build.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$SrcBin = Join-Path $RootDir 'target\release\prebase.exe'
if (-not (Test-Path $SrcBin)) {
    throw "Release binary not found at $SrcBin"
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$DstBin = Join-Path $InstallDir 'prebase.exe'
Copy-Item -Force -Path $SrcBin -Destination $DstBin

Write-Host "[prebase] Installed: $DstBin"
$UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($null -eq $UserPath -or ($UserPath -split ';' | Where-Object { $_.TrimEnd('\') -ieq $InstallDir.TrimEnd('\') }).Count -eq 0) {
    Write-Host "[prebase] Add $InstallDir to your User PATH to run 'prebase' from any terminal:"
    Write-Host "  `$env:Path += `";$InstallDir`""
}
