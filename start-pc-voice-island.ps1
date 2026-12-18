param(
    [string]$Esp32Ip = "",
    [string]$WhisperModel = "base.en",
    [string]$WhisperLanguage = "auto",
    [string]$Voice = "af_heart",
    [ValidateSet("desktop", "esp32", "auto")]
    [string]$MicSource = "desktop",
    [switch]$LockHost,
    [switch]$LocalOnly,
    [switch]$NoBonjour,
    [switch]$NoIsland,
    [switch]$NoHarness,
    [int]$HarnessPort = 8788
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PythonExe = Join-Path $RepoRoot ".venv\Scripts\python.exe"
if (-not (Test-Path $PythonExe)) {
    throw "Python venv not found at $PythonExe. Run setup or check D:\lobo\.venv."
}

$env:TEMP = Join-Path $RepoRoot ".tmp"
$env:TMP = Join-Path $RepoRoot ".tmp"

$HarnessProc = $null
if (-not $NoHarness) {
    $HarnessEntry = Join-Path $RepoRoot "services\desktop-harness\dist\index.js"
    if (-not (Test-Path $HarnessEntry)) {
        Write-Host "Building @petbot/desktop-harness once..." -ForegroundColor Yellow
        pnpm --dir $RepoRoot --filter @petbot/desktop-harness build
    }
    $NodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($NodeCmd -and (Test-Path $HarnessEntry)) {
        $HarnessHost = if ($LocalOnly) { "127.0.0.1" } else { "0.0.0.0" }
        $HarnessArgs = @($HarnessEntry, "--host", $HarnessHost, "--port", "$HarnessPort", "--no-telemetry")
        if ($NoBonjour) {
            $HarnessArgs += "--no-bonjour"
        }
        $HarnessProc = Start-Process -FilePath $NodeCmd.Source -ArgumentList $HarnessArgs -WorkingDirectory $RepoRoot -PassThru -WindowStyle Hidden
        $env:LOBO_HARNESS_HTTP_URL = "http://127.0.0.1:$HarnessPort"
        Write-Host "Started @petbot/desktop-harness tool backend on ${HarnessHost}:$HarnessPort (pid=$($HarnessProc.Id))." -ForegroundColor DarkCyan
    }
}

$ArgsList = @(
    (Join-Path $RepoRoot "services\pc-voice-brain\pc_bridge.py"),
    "--whisper-model", $WhisperModel,
    "--whisper-language", $WhisperLanguage,
    "--voice", $Voice,
    "--mic-source", $MicSource
)
if ($Esp32Ip) {
    $ArgsList += @("--esp32-ip", $Esp32Ip)
}
if ($LockHost) {
    $ArgsList += "--lock-host"
}
if ($NoIsland) {
    $ArgsList += "--no-island"
}

Write-Host "Starting LOBO PC Offline Voice (Whisper + Kokoro + Desktop Harness) & Dynamic Island..." -ForegroundColor Cyan
try {
    & $PythonExe @ArgsList
} finally {
    if ($HarnessProc -and -not $HarnessProc.HasExited) {
        Stop-Process -Id $HarnessProc.Id -Force -ErrorAction SilentlyContinue
        Write-Host "Stopped @petbot/desktop-harness tool backend." -ForegroundColor DarkGray
    }
}
