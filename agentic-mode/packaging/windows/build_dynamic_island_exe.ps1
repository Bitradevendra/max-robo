<#
.SYNOPSIS
Builds standalone dist/LOBO-DynamicIsland.exe via PyInstaller inside dynamic-island/.venv.
#>
param(
    [switch]$Clean
)

$ErrorActionPreference = "Stop"

$ScriptDir   = $PSScriptRoot
$AgenticRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
$IslandDir   = Join-Path $AgenticRoot "dynamic-island"
$VenvDir     = Join-Path $IslandDir ".venv"
$VenvPython  = Join-Path $VenvDir "Scripts\python.exe"
$DistDir     = Join-Path $AgenticRoot "dist"
$BuildDir    = Join-Path $AgenticRoot "build\pyinstaller-island"

if (-not (Test-Path $VenvPython)) {
    Write-Host "[Build] Creating dynamic-island\.venv..." -ForegroundColor Cyan
    if (Get-Command py -ErrorAction SilentlyContinue) {
        try { & py -3.12 -m venv $VenvDir } catch { & py -3 -m venv $VenvDir }
    } elseif (Get-Command python -ErrorAction SilentlyContinue) {
        & python -m venv $VenvDir
    } else {
        throw "Python 3.12+ not found on PATH."
    }
}

Write-Host "[Build] Installing Dynamic Island + PyInstaller dependencies..." -ForegroundColor Cyan
& $VenvPython -m pip install --upgrade pip
& $VenvPython -m pip install -r (Join-Path $IslandDir "requirements.txt") websockets pynput pyinstaller
if ($LASTEXITCODE -ne 0) {
    throw "pip install failed inside $VenvDir"
}

if ($Clean) {
    Remove-Item -Path $BuildDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -Path (Join-Path $DistDir "LOBO-DynamicIsland.exe") -Force -ErrorAction SilentlyContinue
}

New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
New-Item -ItemType Directory -Path $BuildDir -Force | Out-Null

$SrcAssets  = Join-Path $IslandDir "src"
$ConfigJson = Join-Path $IslandDir "config.json"
$EntryPy    = Join-Path $IslandDir "main.py"

$pyiArgs = @(
    "-m", "PyInstaller",
    "--noconfirm",
    "--clean",
    "--noconsole",
    "--onefile",
    "--name", "LOBO-DynamicIsland",
    "--distpath", $DistDir,
    "--workpath", $BuildDir,
    "--specpath", $BuildDir,
    "--paths", $IslandDir,
    "--add-data", "$SrcAssets;src",
    "--add-data", "$ConfigJson;.",
    "--collect-all", "winsdk",
    "--collect-all", "qtawesome",
    "--collect-all", "PyQt6",
    "--collect-all", "pynput",
    "--hidden-import", "brain_client",
    "--hidden-import", "media_monitor",
    "--hidden-import", "perf_monitor",
    "--hidden-import", "weather_monitor",
    "--hidden-import", "notification_monitor",
    "--hidden-import", "event_monitor",
    "--hidden-import", "app_styles",
    "--hidden-import", "PyQt6.QtCore",
    "--hidden-import", "PyQt6.QtGui",
    "--hidden-import", "PyQt6.QtWidgets",
    "--hidden-import", "PyQt6.sip",
    "--hidden-import", "websockets",
    "--hidden-import", "websockets.asyncio",
    "--hidden-import", "websockets.asyncio.client",
    "--hidden-import", "pynput.keyboard._win32",
    "--hidden-import", "pynput.mouse._win32",
    "--hidden-import", "winsdk.windows.media.control",
    "--hidden-import", "winsdk.windows.ui.notifications.management",
    "--hidden-import", "winsdk.windows.storage.streams",
    "--hidden-import", "PIL.Image",
    $EntryPy
)

Write-Host "[Build] Packaging LOBO-DynamicIsland.exe..." -ForegroundColor Cyan
Set-Location $IslandDir
& $VenvPython @pyiArgs
if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller build failed with exit code $LASTEXITCODE"
}

$OutputExe = Join-Path $DistDir "LOBO-DynamicIsland.exe"
if (-not (Test-Path $OutputExe)) {
    throw "Expected output binary was not produced: $OutputExe"
}

Write-Host "[Build] Success! Standalone binary ready: $OutputExe" -ForegroundColor Green
Write-Host "[Build] Tip: Set `$env:BRAIN_WS_URL='ws://192.168.122.1:8765' before launching in a KVM VM." -ForegroundColor DarkCyan
