<#
.SYNOPSIS
One-shot Windows builder for LOBO-Desktop.exe + Start-LOBO-Windows.ps1 launcher.

.DESCRIPTION
1. Verifies Python 3.11+ is installed.
2. Creates/activates .venv-win inside agentic-mode\.venv-win.
3. Installs pywebview and pyinstaller.
4. Bundles desktop-ui/ via --add-data into dist\LOBO-Desktop.exe (--onefile --windowed).
5. Generates dist\Start-LOBO-Windows.ps1 to start local Brain (when available) + open LOBO-Desktop.exe.
#>
param(
    [switch]$Clean
)

$ErrorActionPreference = "Stop"

$ScriptDir   = $PSScriptRoot
$AgenticRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
$DesktopDir  = Join-Path $AgenticRoot "desktop-ui"
$VenvDir     = Join-Path $AgenticRoot ".venv-win"
$DistDir     = Join-Path $AgenticRoot "dist"
$BuildDir    = Join-Path $AgenticRoot "build\pyinstaller-desktop"

function Find-Python311Plus {
    $candidates = @()
    if (Get-Command py -ErrorAction SilentlyContinue) {
        $candidates += ,@("py", "-3.12")
        $candidates += ,@("py", "-3.11")
        $candidates += ,@("py", "-3")
    }
    if (Get-Command python -ErrorAction SilentlyContinue) {
        $candidates += ,@("python")
    }
    foreach ($cmd in $candidates) {
        $exe = $cmd[0]
        $prefix = if ($cmd.Count -gt 1) { $cmd[1..($cmd.Count - 1)] } else { @() }
        try {
            & $exe @prefix -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" *> $null
            if ($LASTEXITCODE -eq 0) {
                return ,$cmd
            }
        } catch {}
    }
    throw "Python 3.11+ is required to build LOBO-Desktop.exe. Install Python 3.11 or 3.12 from python.org and retry."
}

$pyCmd = Find-Python311Plus
$pyExe = $pyCmd[0]
$pyPrefix = if ($pyCmd.Count -gt 1) { $pyCmd[1..($pyCmd.Count - 1)] } else { @() }

$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
if ($Clean -and (Test-Path $VenvDir)) {
    Remove-Item -Path $VenvDir -Recurse -Force -ErrorAction SilentlyContinue
}
if (-not (Test-Path $VenvPython)) {
    Write-Host "[LOBO WinBuild] Creating virtual environment at $VenvDir ..." -ForegroundColor Cyan
    & $pyExe @pyPrefix -m venv $VenvDir
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $VenvPython)) {
        throw "Failed to create .venv-win at $VenvDir"
    }
}

Write-Host "[LOBO WinBuild] Installing pywebview and pyinstaller..." -ForegroundColor Cyan
& $VenvPython -m pip install --upgrade pip
& $VenvPython -m pip install pywebview pyinstaller
if ($LASTEXITCODE -ne 0) {
    throw "pip install pywebview pyinstaller failed (exit code $LASTEXITCODE)"
}

if ($Clean) {
    Remove-Item -Path $BuildDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -Path (Join-Path $DistDir "LOBO-Desktop.exe") -Force -ErrorAction SilentlyContinue
}

New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
New-Item -ItemType Directory -Path $BuildDir -Force | Out-Null

$EntryPy = Join-Path $DesktopDir "app_window.py"

$pyiArgs = @(
    "-m", "PyInstaller",
    "--noconfirm",
    "--clean",
    "--onefile",
    "--windowed",
    "--name", "LOBO-Desktop",
    "--distpath", $DistDir,
    "--workpath", $BuildDir,
    "--specpath", $BuildDir,
    "--paths", $DesktopDir,
    "--add-data", "$DesktopDir;desktop-ui",
    "--collect-all", "webview",
    "--collect-all", "proxy_tools",
    "--hidden-import", "webview",
    "--hidden-import", "webview.platforms.winforms",
    "--hidden-import", "webview.platforms.edgechromium",
    "--hidden-import", "clr",
    $EntryPy
)

Write-Host "[LOBO WinBuild] Building dist\LOBO-Desktop.exe ..." -ForegroundColor Cyan
Push-Location $DesktopDir
try {
    & $VenvPython @pyiArgs
    if ($LASTEXITCODE -ne 0) {
        throw "PyInstaller failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

$OutputExe = Join-Path $DistDir "LOBO-Desktop.exe"
if (-not (Test-Path $OutputExe)) {
    throw "Expected output binary was not produced: $OutputExe"
}

$IslandBuilderPs1 = Join-Path $ScriptDir "build_dynamic_island_exe.ps1"
if (-not (Test-Path $IslandBuilderPs1)) {
    throw "Missing Dynamic Island builder script: $IslandBuilderPs1"
}
Write-Host "[LOBO WinBuild] Packaging updated Windows Dynamic Island (LOBO-DynamicIsland.exe)..." -ForegroundColor Cyan
if ($Clean) {
    & $IslandBuilderPs1 -Clean
} else {
    & $IslandBuilderPs1
}
$IslandExe = Join-Path $DistDir "LOBO-DynamicIsland.exe"
if (-not (Test-Path $IslandExe)) {
    throw "Expected Windows Dynamic Island binary was not produced: $IslandExe"
}

$LauncherPs1 = Join-Path $DistDir "Start-LOBO-Windows.ps1"
$launcherContent = @'
<#
.SYNOPSIS
Starts LOBO Brain (if running locally alongside repo), Windows Dynamic Island, and LOBO-Desktop.exe.
#>
param(
    [string]$RemoteHost = "",
    [switch]$SkipIsland
)

$ErrorActionPreference = "Stop"
$DistDir = $PSScriptRoot
$ExePath = Join-Path $DistDir "LOBO-Desktop.exe"
$IslandExe = Join-Path $DistDir "LOBO-DynamicIsland.exe"
$RepoRoot = Split-Path $DistDir -Parent
$BrainScript = Join-Path $RepoRoot "brain\main.py"
$VenvPy = Join-Path $RepoRoot ".venv\Scripts\python.exe"
$WinVenvPy = Join-Path $RepoRoot ".venv-win\Scripts\python.exe"
$BrainProc = $null
$IslandProc = $null

try {
    if ([string]::IsNullOrWhiteSpace($RemoteHost) -and (Test-Path $BrainScript)) {
        $PyCmd = if (Test-Path $VenvPy) { $VenvPy } elseif (Test-Path $WinVenvPy) { $WinVenvPy } else { "python" }
        Write-Host "[LOBO] Starting local Python Brain ($BrainScript)..." -ForegroundColor Cyan
        $BrainProc = Start-Process -FilePath $PyCmd -ArgumentList @("-u", $BrainScript) -WorkingDirectory $RepoRoot -WindowStyle Minimized -PassThru
        Start-Sleep -Seconds 2
        $UrlArg = "--url=http://localhost:8080/"
        $env:BRAIN_WS_URL = "ws://127.0.0.1:8765"
    } elseif (-not [string]::IsNullOrWhiteSpace($RemoteHost)) {
        $CleanHost = $RemoteHost.Trim()
        $UrlArg = "--url=http://${CleanHost}:8080/"
        $env:BRAIN_WS_URL = "ws://${CleanHost}:8765"
    } else {
        $UrlArg = ""
        if (-not $env:BRAIN_WS_URL) { $env:BRAIN_WS_URL = "ws://127.0.0.1:8765" }
    }

    if (-not $SkipIsland -and (Test-Path $IslandExe)) {
        Write-Host "[LOBO] Launching Windows Dynamic Island ($IslandExe -> $($env:BRAIN_WS_URL))..." -ForegroundColor Cyan
        $IslandProc = Start-Process -FilePath $IslandExe -WorkingDirectory $DistDir -PassThru
    }

    Write-Host "[LOBO] Launching LOBO-Desktop.exe..." -ForegroundColor Green
    if ($UrlArg) {
        & $ExePath $UrlArg
    } else {
        & $ExePath
    }
} finally {
    if ($IslandProc -and -not $IslandProc.HasExited) {
        Stop-Process -Id $IslandProc.Id -Force -ErrorAction SilentlyContinue
    }
    if ($BrainProc -and -not $BrainProc.HasExited) {
        Write-Host "[LOBO] Stopping local Brain (PID $($BrainProc.Id))..." -ForegroundColor Yellow
        Stop-Process -Id $BrainProc.Id -Force -ErrorAction SilentlyContinue
    }
}
'@
Set-Content -Path $LauncherPs1 -Value $launcherContent -Encoding UTF8

Write-Host "============================================================" -ForegroundColor Green
Write-Host " BUILD SUCCESS (Desktop): $OutputExe" -ForegroundColor Green
Write-Host " BUILD SUCCESS (Island) : $IslandExe" -ForegroundColor Green
Write-Host " LAUNCHER READY         : $LauncherPs1" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
