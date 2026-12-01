<#
.SYNOPSIS
    Run PreBase CLI in development mode on Windows.
#>
[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$PrebaseArgs
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
Push-Location (Get-Location).Path

try {
    & (Join-Path $PSScriptRoot 'build.ps1') -Dev
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $Bin = Join-Path $RootDir 'target\debug\prebase.exe'
    & $Bin @PrebaseArgs
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
