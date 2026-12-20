<#
.SYNOPSIS
One-click Windows launcher for LOBO Agentic Mode (Brain + Dynamic Island).

.DESCRIPTION
Runs BOTH the Python AI Brain (brain/main.py) and the Windows Dynamic Island UI
(dynamic-island/main.py) connected locally on ws://127.0.0.1:8765, OR runs only
the Dynamic Island UI connected to a remote Ubuntu/Windows Brain when -RemoteBrainUrl
is provided (e.g. -RemoteBrainUrl "ws://192.168.122.1:8765" for a KVM Windows 11 VM).
Stops the local background Brain process cleanly when Dynamic Island exits.
#>
param(
    [string]$RemoteBrainUrl = "",
    [switch]$OpenSimulator,
    [switch]$SoftwareGL,
    [switch]$UpgradeDeps
)

$ErrorActionPreference = "Stop"

$WsPort = 8765
if (-not [string]::IsNullOrWhiteSpace($env:LOBO_WS_PORT)) {
    $WsPort = [int]$env:LOBO_WS_PORT
} elseif (-not [string]::IsNullOrWhiteSpace($env:WS_UI_PORT)) {
    $WsPort = [int]$env:WS_UI_PORT
}
$SimPort = 8080
if (-not [string]::IsNullOrWhiteSpace($env:HTTP_SIM_PORT)) {
    $SimPort = [int]$env:HTTP_SIM_PORT
}
$ScriptDir   = $PSScriptRoot
$AgenticRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
$IslandDir   = Join-Path $AgenticRoot "dynamic-island"

function Resolve-Python3Command {
    if (Get-Command py -ErrorAction SilentlyContinue) {
        try {
            & py -3.12 -c "import sys" *> $null
            if ($LASTEXITCODE -eq 0) { return @("py", "-3.12") }
        } catch {}
        try {
            & py -3 -c "import sys" *> $null
            if ($LASTEXITCODE -eq 0) { return @("py", "-3") }
        } catch {}
    }
    if (Get-Command python -ErrorAction SilentlyContinue) {
        return @("python")
    }
    throw "Python 3.12+ was not found on PATH. Install Python 3.12+ for Windows and retry."
}

function Ensure-Venv {
    param(
        [string]$VenvPath
    )
    $pyExe = Join-Path $VenvPath "Scripts\python.exe"
    if (-not (Test-Path $pyExe)) {
        Write-Host "[LOBO] Creating virtual environment at $VenvPath ..." -ForegroundColor Cyan
        $pyCmd = Resolve-Python3Command
        $exe = $pyCmd[0]
        $prefixArgs = @()
        if ($pyCmd.Count -gt 1) { $prefixArgs = $pyCmd[1..($pyCmd.Count - 1)] }
        & $exe @prefixArgs -m venv $VenvPath
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $pyExe)) {
            throw "Failed to create virtual environment at $VenvPath"
        }
    }
    return $pyExe
}

function Ensure-EnvFile {
    param([string]$RootPath)
    $envPath = Join-Path $RootPath ".env"
    $examplePath = Join-Path $RootPath ".env.example"

    if (-not (Test-Path $envPath)) {
        if (-not (Test-Path $examplePath)) {
            throw "Missing .env and .env.example in $RootPath"
        }
        Copy-Item $examplePath $envPath
        Write-Host "[LOBO] Created .env from .env.example." -ForegroundColor Yellow
    }

    $lines = Get-Content $envPath -Encoding UTF8
    $provider = "openrouter"
    $hasApiKey = $false
    foreach ($line in $lines) {
        if ($line -match '^\s*LLM_PROVIDER\s*=\s*(.+)$') {
            $provider = $Matches[1].Trim().ToLower()
        }
        if ($line -match '^\s*(LLM_API_KEY|OPENROUTER_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|ANTHROPIC_API_KEY)\s*=\s*(.+)$') {
            $val = $Matches[2].Trim()
            if ($val -and -not ($val -match '^(your-|replace-|changeme|sk-xxx)')) {
                $hasApiKey = $true
            }
        }
    }

    if ($provider -ne "ollama" -and -not $hasApiKey) {
        Write-Host ""
        Write-Host "[LOBO] No API key found in .env for provider '$provider'." -ForegroundColor Yellow
        $secureKey = Read-Host "Enter OPENROUTER_API_KEY (or press Enter to edit .env manually)" -AsSecureString
        $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
        try {
            $enteredKey = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
        } finally {
            [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
        if ([string]::IsNullOrWhiteSpace($enteredKey)) {
            throw "API key required in $envPath before starting the AI Brain."
        }
        $cleanKey = $enteredKey.Trim()
        Remove-Variable enteredKey -ErrorAction SilentlyContinue
        $updated = $false
        $newLines = @(foreach ($line in $lines) {
            if ($line -match '^\s*LLM_API_KEY\s*=') {
                $updated = $true
                "LLM_API_KEY=$cleanKey"
            } else {
                $line
            }
        })
        if (-not $updated) {
            $newLines += "OPENROUTER_API_KEY=$cleanKey"
        }
        Set-Content -Path $envPath -Value $newLines -Encoding UTF8
        Write-Host "[LOBO] Saved API key to .env." -ForegroundColor Green
    }
}

function Test-IsVirtualMachine {
    try {
        $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
        $info = "$($cs.Manufacturer) $($cs.Model)"
        return ($info -match "QEMU|KVM|VirtualBox|VMware|Hyper-V|Bochs|Virtual Machine|Standard PC")
    } catch {
        return $false
    }
}

$brainProc = $null

try {
    # 1. Start local Python AI Brain unless -RemoteBrainUrl is specified
    if ([string]::IsNullOrWhiteSpace($RemoteBrainUrl)) {
        Ensure-EnvFile -RootPath $AgenticRoot
        $brainVenv   = Join-Path $AgenticRoot ".venv"
        $brainPython = Ensure-Venv -VenvPath $brainVenv

        $needsBrainDeps = $UpgradeDeps.IsPresent
        if (-not $needsBrainDeps) {
            # The project wrapper lives in brain.hermes_agent; the third-party
            # package exposes hermes_cli/run_agent, not a top-level hermes_agent
            # module. Checking the real imports avoids reinstalling dependencies
            # on every launch.
            & $brainPython -c "import brain.hermes_agent, hermes_cli, run_agent, faster_whisper, kokoro_onnx, websockets, dotenv" *> $null
            if ($LASTEXITCODE -ne 0) { $needsBrainDeps = $true }
        }
        if ($needsBrainDeps) {
            Write-Host "[LOBO] Installing Brain dependencies from requirements.txt..." -ForegroundColor Cyan
            & $brainPython -m pip install -r (Join-Path $AgenticRoot "requirements.txt")
            if ($LASTEXITCODE -ne 0) { throw "Failed to install Brain requirements.txt" }
        }

        Write-Host "[LOBO] Starting AI Brain (brain/main.py) in background..." -ForegroundColor Cyan
        $brainMain = Join-Path $AgenticRoot "brain\main.py"
        $brainProc = Start-Process -FilePath $brainPython `
            -ArgumentList @($brainMain) `
            -WorkingDirectory $AgenticRoot `
            -WindowStyle Minimized `
            -PassThru

        # Wait briefly for BrainBus WS port to bind
        $ready = $false
        for ($i = 0; $i -lt 45; $i++) {
            if ($brainProc.HasExited) {
                throw "Brain process exited early (code $($brainProc.ExitCode)). Run python brain/main.py to inspect logs."
            }
            try {
                $tcp = New-Object System.Net.Sockets.TcpClient
                $iar = $tcp.BeginConnect("127.0.0.1", $WsPort, $null, $null)
                if ($iar.AsyncWaitHandle.WaitOne(250, $false) -and $tcp.Connected) {
                    $tcp.Close()
                    $ready = $true
                    break
                }
                $tcp.Close()
            } catch {}
            Start-Sleep -Milliseconds 400
        }
        if ($ready) {
            Write-Host "[LOBO] BrainBus online on ws://127.0.0.1:$WsPort (PID $($brainProc.Id))." -ForegroundColor Green
        } else {
            Write-Host "[LOBO] Brain still initializing models; Dynamic Island will auto-connect once ready." -ForegroundColor Yellow
        }

        $env:BRAIN_WS_URL = "ws://127.0.0.1:$WsPort"
        $simUrl = "http://127.0.0.1:$SimPort"
    } else {
        $env:BRAIN_WS_URL = $RemoteBrainUrl.Trim()
        $uri = [uri]$env:BRAIN_WS_URL
        $simUrl = "http://$($uri.Host):8080"
        Write-Host "[LOBO] Remote Brain mode -> $($env:BRAIN_WS_URL)" -ForegroundColor Cyan
    }

    # 2. Prepare Dynamic Island venv
    $islandVenv   = Join-Path $IslandDir ".venv"
    $islandPython = Ensure-Venv -VenvPath $islandVenv

    $needsIslandDeps = $UpgradeDeps.IsPresent
    if (-not $needsIslandDeps) {
        & $islandPython -c "import PyQt6, qtawesome, winsdk, websockets, pynput, psutil" *> $null
        if ($LASTEXITCODE -ne 0) { $needsIslandDeps = $true }
    }
    if ($needsIslandDeps) {
        Write-Host "[LOBO] Installing Dynamic Island dependencies..." -ForegroundColor Cyan
        & $islandPython -m pip install -r (Join-Path $IslandDir "requirements.txt") websockets pynput
        if ($LASTEXITCODE -ne 0) { throw "Failed to install Dynamic Island dependencies" }
    }

    # 3. Ensure software OpenGL fallback inside VMs or when -SoftwareGL is requested
    if ($SoftwareGL -or (Test-IsVirtualMachine)) {
        $env:QT_OPENGL = "software"
        Write-Host "[LOBO] VM / Software OpenGL mode active (QT_OPENGL=software)." -ForegroundColor DarkCyan
    } elseif ([string]::IsNullOrWhiteSpace($env:QT_OPENGL)) {
        $env:QT_OPENGL = "software"
    }

    if ($OpenSimulator) {
        Write-Host "[LOBO] Opening Virtual ESP32 Simulator: $simUrl" -ForegroundColor Cyan
        Start-Process $simUrl
    }

    Write-Host "[LOBO] Launching Windows Dynamic Island -> $($env:BRAIN_WS_URL)" -ForegroundColor Green
    Write-Host "[LOBO] Voice trigger: click pill, click mic icon, or press Ctrl+Shift+L" -ForegroundColor DarkCyan
    Set-Location $IslandDir
    & $islandPython (Join-Path $IslandDir "main.py")
}
finally {
    if ($brainProc -and -not $brainProc.HasExited) {
        Write-Host "[LOBO] Stopping background AI Brain (PID $($brainProc.Id))..." -ForegroundColor Yellow
        try {
            & taskkill /PID $brainProc.Id /T /F *> $null
        } catch {
            Stop-Process -Id $brainProc.Id -Force -ErrorAction SilentlyContinue
        }
    }
}
