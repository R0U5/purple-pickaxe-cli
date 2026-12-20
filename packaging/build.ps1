#requires -Version 5.1
<#
.SYNOPSIS
    Build the Purple Pickaxe per-user Windows installer.

.DESCRIPTION
    Stages the Node.js runtime + CLI + ws dependency, generates assets,
    compiles the Inno Setup installer, writes version.json/SHA256SUMS, and
    runs the static validator. Uses the pinned Node version/checksum in
    packaging/project.json. Does not require a developer Node install.
#>
[CmdletBinding()]
param(
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'
$packaging = $PSScriptRoot
$repo = Split-Path -Parent $packaging
$project = Get-Content (Join-Path $packaging 'project.json') -Raw | ConvertFrom-Json
$version = $project.version
if ($version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$') {
    throw "Invalid SemVer in project.json: $version"
}

$dist = Join-Path $packaging 'dist'
$payload = Join-Path $packaging 'payload'
$work = Join-Path $env:TEMP ('purple-pickaxe-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $dist, $payload, $work | Out-Null

if ($Clean) {
    Get-ChildItem -Path $dist, $payload -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $dist, $payload | Out-Null
}

try {
    Write-Host '==> Purple Pickaxe packaging build'
    Write-Host "    version: $version"
    Write-Host "    node:    $($project.nodeVersion)"

    # 1. Checksum-verified Node.js win-x64 runtime.
    $nodeZip = Join-Path $work ('node-v' + $project.nodeVersion + '-win-x64.zip')
    if (-not (Test-Path $nodeZip)) {
        Write-Host '==> Downloading Node.js'
        Invoke-WebRequest -UseBasicParsing -Uri ('https://nodejs.org/dist/v' + $project.nodeVersion + '/node-v' + $project.nodeVersion + '-win-x64.zip') -OutFile $nodeZip
    }
    $actual = (Get-FileHash -LiteralPath $nodeZip -Algorithm SHA256).Hash
    if ($actual -ne ($project.nodeSha256.ToUpper())) {
        throw "Node.js checksum mismatch: expected $($project.nodeSha256.ToUpper()), got $actual"
    }
    $nodeRoot = Join-Path $work 'node'
    Expand-Archive -LiteralPath $nodeZip -DestinationPath $nodeRoot -Force
    $nodeExe = Get-ChildItem -Path $nodeRoot -Recurse -Filter node.exe | Select-Object -First 1
    if (-not $nodeExe) { throw 'node.exe not found in Node.js archive' }

    # 2. Install locked app dependencies and stage the payload.
    Push-Location $repo
    try {
        npm ci
    } finally {
        Pop-Location
    }
    $ws = Join-Path $repo 'node_modules/ws'
    if (-not (Test-Path $ws)) { throw 'node_modules/ws missing; run npm ci' }

    Copy-Item -LiteralPath (Join-Path $repo 'index.js') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $repo 'package.json') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $repo 'README.md') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $repo 'LICENSE') -Destination $payload
    Copy-Item -LiteralPath $ws -Destination (Join-Path $payload 'node_modules/ws') -Recurse
    Copy-Item -LiteralPath $nodeExe.FullName -Destination (Join-Path $payload 'node.exe')
    # 3. Native launcher (console subsystem; inherits stdio, exits with app code).
    if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
        throw 'Go toolchain not found (required to build packaging/launcher/launcher.go)'
    }
    & go build -trimpath -ldflags "-s -w" -o (Join-Path $payload 'purple-pickaxe.exe') (Join-Path $packaging 'launcher/launcher.go')
    if ($LASTEXITCODE -ne 0) { throw 'Go launcher build failed' }

    # 4. Branded assets (icon + wizard BMPs).
    $python = (Get-Command python3 -ErrorAction SilentlyContinue).Source
    if (-not $python) { $python = 'python' }
    & $python (Join-Path $packaging 'make_assets.py') `
        --icon (Join-Path $packaging 'assets/icon-source.png') `
        --accent $project.accent `
        --out (Join-Path $packaging 'assets')
    if ($LASTEXITCODE -ne 0) { throw 'make_assets.py failed' }
    Copy-Item -LiteralPath (Join-Path $packaging 'assets/icon.ico') -Destination (Join-Path $payload 'icon.ico')

    # 5. version.json is installed so the launcher/app can report its build.
    $versionJson = [ordered]@{
        app = $project.appName
        version = $version
        buildUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        nodeVersion = $project.nodeVersion
        dataDir = $project.dataDir
    }
    $versionJson | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $payload 'version.json') -Encoding ASCII

    # 6. Compile the installer from dist so OutputBaseFilename lands there.
    $iscc = (Get-Command iscc -ErrorAction SilentlyContinue).Source
    if (-not $iscc) {
        $v = Get-ChildItem -Path "$env:LOCALAPPDATA\Programs\Inno Setup 6" -Filter ISCC.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($v) { $iscc = $v.FullName }
    }
    if (-not $iscc) { throw 'Inno Setup ISCC.exe not found (install Inno Setup 6 or add it to PATH)' }
    Push-Location $dist
    try {
        $issArgs = @("/DMyAppVersion=$version", (Join-Path $packaging 'installer.iss'))
        & $iscc @issArgs
        if ($LASTEXITCODE -ne 0) { throw 'ISCC compilation failed' }
    } finally {
        Pop-Location
    }
    $installer = Get-ChildItem -Path $dist -Filter ("PurplePickaxe-Setup-" + $version + "*.exe") | Select-Object -First 1
    if (-not $installer) { throw 'Installer exe not found in dist' }

    # 7. Checksums and static validation.
    $sha = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash
    "$sha  $($installer.Name)" | Set-Content -LiteralPath (Join-Path $dist 'SHA256SUMS.txt') -Encoding ASCII
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $packaging 'validate.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'validate.ps1 failed' }

    Write-Host "==> Built: $($installer.FullName)"
    Write-Host "    SHA256: $sha"
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}