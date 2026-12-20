param(
    [string]$Esp32Ip = "",
    [string]$WhisperModel = "",
    [string]$WhisperLanguage = "",
    [string]$Voice = "af_heart",
    [ValidateSet("desktop", "esp32", "auto")]
    [string]$MicSource = "desktop",
    [switch]$LockHost,
    [switch]$LocalOnly,
    [switch]$NoBonjour,
    [switch]$NoIsland,
    [switch]$NoHarness,
    [switch]$NoUi,
    [int]$HarnessPort = 8788
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PythonExe = Join-Path $RepoRoot ".venv\Scripts\python.exe"
if (-not (Test-Path $PythonExe)) {
    throw "Python venv not found at $PythonExe. Run setup or check D:\lobo\.venv."
}

$TmpDir = Join-Path $RepoRoot ".tmp"
if (-not (Test-Path $TmpDir)) {
    New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
}
$env:TEMP = $TmpDir
$env:TMP = $TmpDir

function Wait-LocalTcpPort {
    param(
        [int]$Port,
        [int]$TimeoutMs = 5000
    )
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ([DateTime]::UtcNow -lt $deadline) {
        $client = $null
        try {
            $client = New-Object System.Net.Sockets.TcpClient
            $iar = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
            if ($iar.AsyncWaitHandle.WaitOne(150, $false) -and $client.Connected) {
                $client.EndConnect($iar) | Out-Null
                return $true
            }
        } catch {
            # retry until deadline
        } finally {
            if ($client) {
                $client.Dispose()
            }
        }
        Start-Sleep -Milliseconds 150
    }
    return $false
}

function Warn-IfPortInUse {
    param([int]$Port, [string]$Label)
    try {
        $conns = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
        if ($conns) {
            $pids = ($conns | Select-Object -ExpandProperty OwningProcess -Unique) -join ", "
            Write-Host "WARNING: Port $Port ($Label) is already listening (PID: $pids). Close any stale instance if startup fails." -ForegroundColor Yellow
        }
    } catch {
        # Get-NetTCPConnection unavailable on minimal PowerShell environments
    }
}

$HarnessProc = $null
$BridgeProc = $null

Warn-IfPortInUse -Port 8765 -Label "BrainBus UI WS"
Warn-IfPortInUse -Port 8443 -Label "ESP32 WS"
Warn-IfPortInUse -Port 8447 -Label "LAN Whisper STT"
if (-not $NoHarness) {
    Warn-IfPortInUse -Port $HarnessPort -Label "Desktop Harness & Unified UI"
}

$CompanionDistIndex = Join-Path $RepoRoot "apps\companion\dist\index.html"
if (-not (Test-Path $CompanionDistIndex)) {
    Write-Host "Building @petbot/companion unified UI once..." -ForegroundColor Yellow
    pnpm --dir $RepoRoot --filter @petbot/companion build
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to build @petbot/companion (exit code $LASTEXITCODE)."
    }
}

if (-not $NoHarness) {
    $HarnessEntry = Join-Path $RepoRoot "services\desktop-harness\dist\index.js"
    if (-not (Test-Path $HarnessEntry)) {
        Write-Host "Building @petbot/desktop-harness once..." -ForegroundColor Yellow
        pnpm --dir $RepoRoot --filter @petbot/desktop-harness build
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to build @petbot/desktop-harness (exit code $LASTEXITCODE)."
        }
    }
    $NodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($NodeCmd -and (Test-Path $HarnessEntry)) {
        $HarnessHost = if ($LocalOnly) { "127.0.0.1" } else { "0.0.0.0" }
        $HarnessArgs = @("`"$HarnessEntry`"", "--host", $HarnessHost, "--port", "$HarnessPort", "--no-telemetry")
        if ($NoBonjour) {
            $HarnessArgs += "--no-bonjour"
        }
        $HarnessProc = Start-Process -FilePath $NodeCmd.Source -ArgumentList $HarnessArgs -WorkingDirectory $RepoRoot -PassThru -WindowStyle Hidden
        $env:LOBO_HARNESS_HTTP_URL = "http://127.0.0.1:$HarnessPort"
        $null = Wait-LocalTcpPort -Port $HarnessPort -TimeoutMs 5000
        Write-Host "Started @petbot/desktop-harness & Unified UI on http://127.0.0.1:$HarnessPort/ (${HarnessHost}:$HarnessPort, pid=$($HarnessProc.Id))." -ForegroundColor DarkCyan
    }
}

$LocalTurboModel = Join-Path $RepoRoot "agentic-mode\models\whisper\large-v3-turbo"
if (-not $WhisperModel) {
    if ($env:WHISPER_MODEL) {
        $WhisperModel = $env:WHISPER_MODEL
    } elseif (Test-Path (Join-Path $LocalTurboModel "model.bin")) {
        $WhisperModel = $LocalTurboModel
    } else {
        $WhisperModel = "base.en"
    }
}
$BridgeScript = Join-Path $RepoRoot "services\pc-voice-brain\pc_bridge.py"
$ArgsList = @(
    $BridgeScript,
    "--whisper-model", $WhisperModel,
    "--voice", $Voice,
    "--mic-source", $MicSource
)
if ($WhisperLanguage) {
    $ArgsList += @("--whisper-language", $WhisperLanguage)
}
if ($Esp32Ip) {
    $ArgsList += @("--esp32-ip", $Esp32Ip)
}
if ($LockHost) {
    $ArgsList += "--lock-host"
}
if ($NoIsland) {
    $ArgsList += "--no-island"
}
if ($LocalOnly) {
    $ArgsList += "--local-only"
}

Write-Host "Starting LOBO PC Offline Voice (Hermes :8447 + Whisper + Kokoro + BrainBus :8765) & Dynamic Island..." -ForegroundColor Cyan
try {
    if ($NoUi) {
        & $PythonExe @ArgsList
    } else {
        $QuotedBridgeArgs = $ArgsList | ForEach-Object {
            if ($_ -match "\s") { "`"$_`"" } else { $_ }
        }
        $BridgeProc = Start-Process -FilePath $PythonExe -ArgumentList $QuotedBridgeArgs -WorkingDirectory $RepoRoot -PassThru -NoNewWindow
        $null = Wait-LocalTcpPort -Port 8447 -TimeoutMs 4000

        $UiUrl = "http://127.0.0.1:$HarnessPort/"
        $AppWindowScript = Join-Path $RepoRoot "agentic-mode\desktop-ui\app_window.py"
        $HasPyWebView = $false
        if (Test-Path $AppWindowScript) {
            & $PythonExe -c "import webview" 2>$null
            if ($LASTEXITCODE -eq 0) {
                $HasPyWebView = $true
            }
        }

        if ($HasPyWebView) {
            Write-Host "Opening LOBO Unified Desktop App ($UiUrl)..." -ForegroundColor Green
            & $PythonExe $AppWindowScript --url $UiUrl
        } else {
            Write-Host "pywebview unavailable; opening LOBO Unified UI in default browser ($UiUrl)..." -ForegroundColor Yellow
            Start-Process $UiUrl
            if ($BridgeProc -and -not $BridgeProc.HasExited) {
                Wait-Process -Id $BridgeProc.Id
            }
        }
    }
} finally {
    if ($BridgeProc -and -not $BridgeProc.HasExited) {
        try {
            & taskkill.exe /PID $BridgeProc.Id /T /F 2>$null | Out-Null
        } catch {
            Stop-Process -Id $BridgeProc.Id -Force -ErrorAction SilentlyContinue
        }
        Write-Host "Stopped pc_bridge.py & Dynamic Island." -ForegroundColor DarkGray
    }
    if ($HarnessProc -and -not $HarnessProc.HasExited) {
        try {
            & taskkill.exe /PID $HarnessProc.Id /T /F 2>$null | Out-Null
        } catch {
            Stop-Process -Id $HarnessProc.Id -Force -ErrorAction SilentlyContinue
        }
        Write-Host "Stopped @petbot/desktop-harness tool backend." -ForegroundColor DarkGray
    }
}
