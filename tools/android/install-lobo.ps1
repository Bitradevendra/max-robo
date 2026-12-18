<#
.SYNOPSIS
Builds the signed Lobo release APK and installs it onto a USB or wireless ADB device
so Android skips browser sideload Play Protect / Restricted Settings friction.
#>
[CmdletBinding()]
param(
    [string]$WirelessTarget,
    [string]$PairEndpoint,
    [string]$PairCode,
    [switch]$DebugBuild,
    [switch]$SkipWebBuild
)

$ErrorActionPreference = "Stop"

function Resolve-Adb {
    $cmd = Get-Command adb -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $std = "C:\Users\iamir\AppData\Local\Android\Sdk\platform-tools\adb.exe"
    if (Test-Path $std) { return $std }
    throw "adb.exe not found in PATH or $std"
}

function Get-JavaMajorVersion {
    param([string]$JavaHomeDir)
    if ([string]::IsNullOrWhiteSpace($JavaHomeDir)) { return $null }
    $javaExe = Join-Path $JavaHomeDir "bin\java.exe"
    if (-not (Test-Path $javaExe)) { return $null }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = (& $javaExe -version 2>&1 | Out-String)
        if ($out -match 'version\s+"(\d+)(?:\.(\d+))?') {
            $first = [int]$Matches[1]
            if ($first -eq 1 -and $Matches[2]) {
                return [int]$Matches[2]
            }
            return $first
        }
    } catch {
        return $null
    } finally {
        $ErrorActionPreference = $prevEap
    }
    return $null
}

function Resolve-CompatibleJavaHome {
    $candidates = New-Object System.Collections.Generic.List[string]
    if ($env:JAVA_HOME) {
        $candidates.Add($env:JAVA_HOME.Trim())
    }
    $candidates.Add("C:\Program Files\Android\Android Studio\jbr")

    $globPatterns = @(
        "C:\Program Files\Eclipse Adoptium\jdk-21*",
        "C:\Program Files\Eclipse Adoptium\jdk-17*",
        "C:\Program Files\Java\jdk-21*",
        "C:\Program Files\Java\jdk-17*"
    )
    foreach ($pattern in $globPatterns) {
        $dirs = Get-ChildItem -Path $pattern -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($d in $dirs) {
            $candidates.Add($d.FullName)
        }
    }

    foreach ($candidate in $candidates) {
        if (-not (Test-Path $candidate)) { continue }
        $major = Get-JavaMajorVersion -JavaHomeDir $candidate
        if ($null -ne $major -and $major -ge 17 -and $major -le 21) {
            return [PSCustomObject]@{
                JavaHome = $candidate
                Major    = $major
            }
        }
    }
    throw "No compatible JDK (17-21) found. Checked JAVA_HOME, Android Studio JBR, Eclipse Adoptium, and Program Files\Java."
}

if (-not $SkipWebBuild) {
    Write-Host "[Lobo Install] Building companion web bundle..."
    Push-Location "D:\lobo"
    try {
        pnpm --filter @petbot/companion build
        if ($LASTEXITCODE -ne 0) { throw "Companion web build failed" }
    } finally {
        Pop-Location
    }
}

Write-Host "[Lobo Install] Syncing Capacitor Android assets..."
Push-Location "D:\lobo\apps\companion"
try {
    pnpm exec cap sync android
    if ($LASTEXITCODE -ne 0) { throw "cap sync android failed" }
} finally {
    Pop-Location
}

if (-not $DebugBuild) {
    & "D:\lobo\tools\android\setup-release-signing.ps1"
}

$jdk = Resolve-CompatibleJavaHome
$env:JAVA_HOME = $jdk.JavaHome
$env:PATH = "$($jdk.JavaHome)\bin;$env:PATH"
Write-Host "[Lobo Install] Using JDK $($jdk.Major) at $($jdk.JavaHome)"

Push-Location "D:\lobo\apps\companion\android"
try {
    if ($DebugBuild) {
        Write-Host "[Lobo Install] Running assembleDebug..."
        .\gradlew.bat assembleDebug --no-daemon
        if ($LASTEXITCODE -ne 0) { throw "assembleDebug failed" }
        $apkPath = "D:\lobo\apps\companion\android\app\build\outputs\apk\debug\app-debug.apk"
    } else {
        Write-Host "[Lobo Install] Running assembleRelease..."
        .\gradlew.bat assembleRelease --no-daemon
        if ($LASTEXITCODE -ne 0) { throw "assembleRelease failed" }
        $apkPath = "D:\lobo\apps\companion\android\app\build\outputs\apk\release\app-release.apk"
    }
} finally {
    Pop-Location
}

if (-not (Test-Path $apkPath)) {
    throw "Expected APK missing at $apkPath"
}
Write-Host "[Lobo Install] Built APK: $apkPath"

$adb = Resolve-Adb
if ($PairEndpoint -and $PairCode) {
    Write-Host "[Lobo Install] Pairing wireless ADB $PairEndpoint..."
    & $adb pair $PairEndpoint $PairCode
}
if ($WirelessTarget) {
    Write-Host "[Lobo Install] Connecting wireless ADB $WirelessTarget..."
    & $adb connect $WirelessTarget
}

$devicesOut = & $adb devices
$onlineLines = $devicesOut | Select-String -Pattern '\sdevice$'
if (-not $onlineLines) {
    Write-Warning "No online ADB device detected. Connect your phone via USB Debugging or Wireless Debugging and re-run install-lobo.ps1."
    Write-Host "APK ready at: $apkPath"
    exit 0
}

Write-Host "[Lobo Install] Installing via ADB (-r)..."
& $adb install -r $apkPath
if ($LASTEXITCODE -ne 0) {
    throw "adb install failed with exit code $LASTEXITCODE"
}

$pkg = if ($DebugBuild) { "com.petbot.companion.debug" } else { "com.petbot.companion" }
Write-Host "[Lobo Install] Installed $pkg cleanly via ADB (bypassing sideload Restricted Settings block)."
