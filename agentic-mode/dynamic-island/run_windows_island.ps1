param(
    [string]$BrainUrl = ""
)

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($BrainUrl)) {
    if (-not [string]::IsNullOrWhiteSpace($env:BRAIN_WS_URL)) {
        $BrainUrl = $env:BRAIN_WS_URL
    } else {
        $WsPort = if (-not [string]::IsNullOrWhiteSpace($env:LOBO_WS_PORT)) { $env:LOBO_WS_PORT } else { "8765" }
        $BrainUrl = "ws://127.0.0.1:$WsPort"
    }
}

$VenvDir = Join-Path $PSScriptRoot ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$ActivateScript = Join-Path $VenvDir "Scripts\Activate.ps1"

if (-not (Test-Path $VenvPython)) {
    Write-Host "[LOBO Dynamic Island] Creating Windows virtual environment (.venv)..." -ForegroundColor Cyan
    if (Get-Command py -ErrorAction SilentlyContinue) {
        try {
            & py -3.12 -m venv $VenvDir
        } catch {
            & py -3 -m venv $VenvDir
        }
    } elseif (Get-Command python -ErrorAction SilentlyContinue) {
        & python -m venv $VenvDir
    } else {
        throw "Python 3 was not found on PATH. Install Python 3.12+ for Windows and retry."
    }
}

if (Test-Path $ActivateScript) {
    . $ActivateScript
}

Write-Host "[LOBO Dynamic Island] Installing dependencies (requirements.txt + websockets + pynput)..." -ForegroundColor Cyan
& $VenvPython -m pip install -r (Join-Path $PSScriptRoot "requirements.txt") websockets pynput

$env:BRAIN_WS_URL = $BrainUrl
Write-Host "[LOBO Dynamic Island] Connecting to BrainBus: $env:BRAIN_WS_URL" -ForegroundColor Green
Write-Host "[LOBO Dynamic Island] Voice trigger: click pill, click mic icon, or press Ctrl+Shift+L" -ForegroundColor DarkCyan

& $VenvPython (Join-Path $PSScriptRoot "main.py")
