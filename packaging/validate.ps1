#requires -Version 5.1
<#
.SYNOPSIS
    Static acceptance checks for the Purple Pickaxe packaging tree.

.DESCRIPTION
    Runs on any OS. Checks project.json/installer consistency, asset presence,
    checksums, the launcher data-dir override, and ASCII-only PowerShell.
    The real install/upgrade/uninstall matrix is a Windows/clean-VM gate and
    is intentionally reported as not run by this static validator.
#>
[CmdletBinding()]
param(
    [switch]$SkipVmTest
)

$ErrorActionPreference = 'Stop'
$packaging = $PSScriptRoot
$repo = Split-Path -Parent $packaging
$failures = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]

function Check($ok, $message) {
    if ($ok) { Write-Host "PASS  $message" }
    else { Write-Host "FAIL  $message"; $script:failures.Add($message) }
}

function Warn($message) {
    Write-Host "WARN  $message"
    $script:warnings.Add($message)
}

$project = Get-Content (Join-Path $packaging 'project.json') -Raw | ConvertFrom-Json
$version = $project.version

Check ($version -match '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$') "project.json version is SemVer ($version)"
Check ($project.appName -eq 'Purple Pickaxe') 'project.json app name'
Check ($project.entry -eq 'index.js') 'project.json entry point'
Check ($project.stack -eq 'node-cli') 'project.json stack is node-cli'
Check ($project.nodeSha256 -match '^[0-9a-f]{64}$') 'project.json pins a Node.js SHA256'
Check ($project.signing -eq $false) 'signing is explicitly disabled (unsigned build)'

$iss = Get-Content (Join-Path $packaging 'installer.iss') -Raw
Check ($iss -match [regex]::Escape($version)) 'installer.iss carries the project version'
Check ($iss -match 'PrivilegesRequired=lowest') 'installer is per-user (no elevation)'
Check ($iss -notmatch 'PrivilegesRequired\s*=\s*admin') 'installer does not request admin'
Check ($iss -notmatch '\{pf\}') 'installer does not use Program Files'
Check ($iss -notmatch '@[A-Z0-9_]+\@') 'installer has no unresolved @TOKEN@ placeholders'

foreach ($file in @('build.ps1','validate.ps1')) {
    $path = Join-Path $packaging $file
    if (Test-Path $path) {
        $text = Get-Content -LiteralPath $path -Raw
        Check (([Text.Encoding]::ASCII.GetString([Text.Encoding]::UTF8.GetBytes($text))) -eq $text) "$file is ASCII-only"
    } else {
        Check $false "$file exists"
    }
}

$payload = Join-Path $packaging 'payload'
foreach ($relative in @('node.exe','index.js','package.json','purple-pickaxe.exe','icon.ico','version.json','node_modules/ws/index.js')) {
    Check (Test-Path (Join-Path $payload $relative)) "payload contains $relative"
}
Check (Test-Path (Join-Path $packaging 'launcher/launcher.go')) 'launcher source exists'
Check (Test-Path (Join-Path $packaging 'build.ps1')) 'build.ps1 exists'

$launcher = Get-Content (Join-Path $packaging 'launcher/launcher.go') -Raw
Check ($launcher -match 'PURPLE_PICKAXE_DATA_DIR') 'launcher sets the per-user data directory'
Check ($launcher -match '--selftest') 'launcher implements --selftest'
Check ($launcher -match 'os.Executable') 'launcher resolves its own directory'
Check ($launcher -match 'node.exe') 'launcher runs the bundled Node runtime'
$index = Get-Content (Join-Path $repo 'index.js') -Raw
Check ($index -match 'PURPLE_PICKAXE_DATA_DIR') 'index.js honors PURPLE_PICKAXE_DATA_DIR'
Check ($iss -match 'purple-pickaxe\.exe') 'installer launches the console exe'
Check ($iss -notmatch 'purple-pickaxe\.cmd') 'installer does not launch a .cmd fallback'
Check ($project.launcher -eq 'launcher/launcher.go') 'project.json names the Go launcher'
Check ((Get-Content (Join-Path $packaging 'build.ps1') -Raw) -match 'go build') 'build.ps1 compiles the Go launcher'

$sums = Join-Path $packaging 'dist\SHA256SUMS.txt'
$installer = Get-ChildItem -Path (Join-Path $packaging 'dist') -Filter 'PurplePickaxe-Setup-*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($installer) {
    $expected = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash
    $lines = Get-Content $sums -ErrorAction SilentlyContinue
    Check ($lines -and ($lines -join "`n") -match [regex]::Escape($expected)) 'SHA256SUMS.txt matches the installer'
} else {
    Warn 'installer not built yet (run packaging/build.ps1 on Windows)'
}

# Asset dimensions if Pillow is available.
$py = (Get-Command python3 -ErrorAction SilentlyContinue).Source
if (-not $py) { $py = 'python' }
$assetCheck = @'
import sys
from pathlib import Path
try:
    from PIL import Image
except Exception:
    print('Pillow unavailable')
    raise SystemExit(0)
root = Path(sys.argv[1])
checks = {
    'icon.ico': None,
    'wizard.bmp': (164, 314),
    'wizard_small.bmp': (55, 55),
    'wizard_2x.bmp': (328, 628),
    'wizard_small_2x.bmp': (110, 110),
}
failed = False
for name, expected in checks.items():
    p = root / name
    if not p.exists():
        print(f'MISSING {name}')
        failed = True
        continue
    if name.endswith('.ico'):
        continue
    with Image.open(p) as im:
        if expected and im.size != expected:
            print(f'BAD SIZE {name}: {im.size} != {expected}')
            failed = True
        else:
            print(f'OK {name}: {im.size}')
raise SystemExit(1 if failed else 0)
'@
$tmp = [IO.Path]::GetTempFileName()
Set-Content -LiteralPath $tmp -Value $assetCheck -Encoding ASCII
try {
    $assetOut = & $py $tmp (Join-Path $packaging 'assets') 2>&1
    $assetRc = $LASTEXITCODE
    $assetOut | ForEach-Object { Write-Host "    $_" }
    Check ($assetRc -eq 0) 'asset dimensions/sizes'
} finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) {
    Write-Host ''
    Write-Host "VALIDATION FAILED: $($failures.Count) issue(s)"
    exit 1
}
Write-Host ''
if ($warnings.Count -gt 0) {
    Write-Host "VALIDATION PASSED (static only; $($warnings.Count) warning(s)): clean-VM/Windows matrix not run."
} else {
    Write-Host 'VALIDATION PASSED (static only): clean-VM/Windows matrix not run.'
}
exit 0