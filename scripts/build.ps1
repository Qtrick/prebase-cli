<#
.SYNOPSIS
    Build PreBase CLI and its embedded frontend assets on Windows.
.PARAMETER Dev
    Build using Cargo's incremental debug profile (skips unchanged frontend builds).
.PARAMETER ForceFrontend
    Bypass frontend freshness check and rebuild frontend assets.
#>
[CmdletBinding()]
param(
    [switch]$Dev,
    [switch]$ForceFrontend
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
Push-Location $RootDir

$StagingDir = $null
$OldDistDir = $null

function Get-FrontendInputHash {
    param([string]$FrontendDir)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $sb = [System.Text.StringBuilder]::new()
    try {
        $cfgFiles = @('index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts')
        foreach ($cfg in $cfgFiles) {
            $p = Join-Path $FrontendDir $cfg
            if (Test-Path -LiteralPath $p -PathType Leaf) {
                $bytes = [System.IO.File]::ReadAllBytes($p)
                $h = [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
                [void]$sb.AppendLine("${cfg}:$h")
            }
        }
        foreach ($sub in @('src', 'public')) {
            $subDir = Join-Path $FrontendDir $sub
            if (Test-Path -LiteralPath $subDir -PathType Container) {
                $files = Get-ChildItem -LiteralPath $subDir -File -Recurse | Where-Object { $_.Name -ne '.DS_Store' } | Sort-Object FullName
                foreach ($f in $files) {
                    $rel = $f.FullName.Substring($FrontendDir.Length).TrimStart('\', '/').Replace('\', '/')
                    $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
                    $h = [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
                    [void]$sb.AppendLine("${h}  ${rel}")
                }
            }
        }
        $allBytes = [System.Text.Encoding]::UTF8.GetBytes($sb.ToString())
        return [System.BitConverter]::ToString($sha.ComputeHash($allBytes)).Replace('-', '').ToLowerInvariant()
    }
    finally {
        $sha.Dispose()
    }
}

function Test-ValidDistDir {
    param([string]$DirPath)
    if (-not (Test-Path -LiteralPath $DirPath -PathType Container)) { return $false }
    $rootItem = Get-Item -LiteralPath $DirPath -Force
    if ($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $false }
    $allEntries = Get-ChildItem -LiteralPath $DirPath -Recurse -Force
    foreach ($entry in $allEntries) {
        if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $false }
    }
    $indexFile = Join-Path $DirPath 'index.html'
    if (-not (Test-Path -LiteralPath $indexFile -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $indexFile).Length -le 0) { return $false }
    $indexText = Get-Content -LiteralPath $indexFile -Raw
    $matches = [regex]::Matches($indexText, '(?:src|href)="(/[^"]+)"')
    foreach ($m in $matches) {
        $relRef = $m.Groups[1].Value.TrimStart('/') -replace '/', '\'
        if ($relRef) {
            $refPath = Join-Path $DirPath $relRef
            if (-not (Test-Path -LiteralPath $refPath -PathType Leaf)) { return $false }
            if ((Get-Item -LiteralPath $refPath).Length -le 0) { return $false }
        }
    }
    return $true
}

function Get-DirManifestHash {
    param([string]$DirPath)
    if (-not (Test-ValidDistDir -DirPath $DirPath)) { return '' }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $sb = [System.Text.StringBuilder]::new()
    try {
        $files = Get-ChildItem -LiteralPath $DirPath -File -Recurse | Where-Object { $_.Name -ne '.DS_Store' } | Sort-Object FullName
        foreach ($f in $files) {
            $rel = $f.FullName.Substring($DirPath.Length).TrimStart('\', '/').Replace('\', '/')
            $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
            $h = [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
            [void]$sb.AppendLine("${h}  ${rel}")
        }
        $allBytes = [System.Text.Encoding]::UTF8.GetBytes($sb.ToString())
        return [System.BitConverter]::ToString($sha.ComputeHash($allBytes)).Replace('-', '').ToLowerInvariant()
    }
    finally {
        $sha.Dispose()
    }
}

try {
    $TargetRoot = if ($env:CARGO_TARGET_DIR) {
        if ([System.IO.Path]::IsPathRooted($env:CARGO_TARGET_DIR)) { $env:CARGO_TARGET_DIR } else { Join-Path $RootDir $env:CARGO_TARGET_DIR }
    } else {
        Join-Path $RootDir 'target'
    }
    $FrontendDir = Join-Path $RootDir 'frontend'
    $DistDir = Join-Path $RootDir 'crates\prebase-server\dist'
    $StampPath = Join-Path $TargetRoot '.prebase-frontend-stamp'
    $ExpectedHash = Get-FrontendInputHash -FrontendDir $FrontendDir
    $CurrentHash = if (Test-Path -LiteralPath $StampPath -PathType Leaf) { (Get-Content -LiteralPath $StampPath -Raw).Trim() } else { '' }

    $BuildFrontend = $ForceFrontend -or ($CurrentHash -ne $ExpectedHash) -or (-not (Test-ValidDistDir -DirPath $DistDir))

    if (-not $BuildFrontend) {
        Write-Host '[prebase] Frontend assets: current (skipping rebuild)'
    } else {
        Write-Host '[prebase] Building frontend bundle...'
        if (-not (Test-Path -LiteralPath $TargetRoot)) { New-Item -ItemType Directory -Path $TargetRoot -Force | Out-Null }
        $StagingDir = Join-Path $RootDir ("crates\prebase-server\.dist.staging." + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
        Push-Location $FrontendDir
        try {
            if (-not (Test-Path 'node_modules')) {
                npm ci
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            }
            npm run typecheck
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            npx vite build --outDir $StagingDir --emptyOutDir
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        finally {
            Pop-Location
        }

        if (-not (Test-ValidDistDir -DirPath $StagingDir)) {
            throw 'Built frontend distribution failed validation (missing assets or symlink/junction detected).'
        }

        $StagingHash = Get-DirManifestHash -DirPath $StagingDir
        $ExistingHash = Get-DirManifestHash -DirPath $DistDir
        if ($StagingHash -and ($StagingHash -eq $ExistingHash)) {
            Write-Host '[prebase] Frontend bundle output identical; preserving existing dist/ timestamps'
            Remove-Item -LiteralPath $StagingDir -Recurse -Force
            $StagingDir = $null
        } else {
            if (Test-Path -LiteralPath $DistDir) {
                $OldDistDir = Join-Path $RootDir ("crates\prebase-server\.dist.old." + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
                Move-Item -LiteralPath $DistDir -Destination $OldDistDir
            }
            Move-Item -LiteralPath $StagingDir -Destination $DistDir
            $StagingDir = $null
            if ($OldDistDir -and (Test-Path -LiteralPath $OldDistDir)) {
                Remove-Item -LiteralPath $OldDistDir -Recurse -Force -ErrorAction SilentlyContinue
                $OldDistDir = $null
            }
        }
        Set-Content -LiteralPath $StampPath -Value $ExpectedHash -NoNewline
    }

    if ($Dev) {
        Write-Host '[prebase] Building Rust debug binary...'
        cargo build --locked --bin prebase
    } else {
        Write-Host '[prebase] Building Rust release binary...'
        cargo build --release --locked --bin prebase
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $BinPath = if ($Dev) {
        Join-Path $TargetRoot 'debug\prebase.exe'
    } else {
        Join-Path $TargetRoot 'release\prebase.exe'
    }
    Write-Host "[prebase] Build complete: $BinPath"
}
finally {
    if ($StagingDir -and (Test-Path -LiteralPath $StagingDir)) {
        Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($OldDistDir -and (Test-Path -LiteralPath $OldDistDir)) {
        Remove-Item -LiteralPath $OldDistDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Pop-Location
}
