<#
.SYNOPSIS
Creates a local Android release keystore under D:\lobo\.secrets\lobo-release.jks
and sets session/optional user environment variables expected by app/build.gradle.
#>
[CmdletBinding()]
param(
    [string]$KeystorePath = "D:\lobo\.secrets\lobo-release.jks",
    [string]$KeyAlias = "lobo-release",
    [string]$StorePassword,
    [string]$KeyPassword,
    [switch]$PersistUserEnv,
    [switch]$WriteKeystoreProperties
)

$ErrorActionPreference = "Stop"

function Resolve-Keytool {
    $cmd = Get-Command keytool -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $fallback = "C:\Program Files\Eclipse Adoptium\jdk-25.0.1.8-hotspot\bin\keytool.exe"
    if (Test-Path $fallback) { return $fallback }
    $found = Get-ChildItem "C:\Program Files" -Filter "keytool.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
    if ($found) { return $found }
    throw "keytool.exe not found. Install JDK 17/21+ or add JAVA_HOME\bin to PATH."
}

function New-RandomPassword {
    $bytes = New-Object byte[] 18
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    return ([Convert]::ToBase64String($bytes) -replace '[^a-zA-Z0-9]', '').Substring(0, 20)
}

$secretsDir = Split-Path -Parent $KeystorePath
if (-not (Test-Path $secretsDir)) {
    New-Item -ItemType Directory -Path $secretsDir -Force | Out-Null
}

$credsFile = Join-Path $secretsDir "lobo-release-creds.json"
if ((Test-Path $KeystorePath) -and (Test-Path $credsFile) -and (-not $StorePassword)) {
    $saved = Get-Content $credsFile -Raw | ConvertFrom-Json
    $StorePassword = $saved.storePassword
    $KeyPassword = if ($KeyPassword) { $KeyPassword } else { $saved.keyPassword }
    $KeyAlias = if ($saved.keyAlias) { $saved.keyAlias } else { $KeyAlias }
}

if (-not $StorePassword) {
    $StorePassword = if ($env:LOBO_SIGNING_STORE_PASSWORD) { $env:LOBO_SIGNING_STORE_PASSWORD } else { New-RandomPassword }
}
if (-not $KeyPassword) {
    $KeyPassword = if ($env:LOBO_SIGNING_KEY_PASSWORD) { $env:LOBO_SIGNING_KEY_PASSWORD } else { $StorePassword }
}

if (-not (Test-Path $KeystorePath)) {
    $keytool = Resolve-Keytool
    Write-Host "[Lobo Signing] Generating RSA 2048-bit release keystore at $KeystorePath ..."
    & $keytool -genkeypair `
        -v `
        -keystore $KeystorePath `
        -alias $KeyAlias `
        -keyalg RSA `
        -keysize 2048 `
        -validity 10000 `
        -storepass $StorePassword `
        -keypass $KeyPassword `
        -dname "CN=Lobo Companion, OU=PetBot, O=Lobo, L=Local, ST=NA, C=US"
    if ($LASTEXITCODE -ne 0) {
        throw "keytool failed with exit code $LASTEXITCODE"
    }
} else {
    Write-Host "[Lobo Signing] Using existing keystore at $KeystorePath"
}

@{
    storeFile = $KeystorePath
    storePassword = $StorePassword
    keyAlias = $KeyAlias
    keyPassword = $KeyPassword
} | ConvertTo-Json | Set-Content -Path $credsFile -Encoding UTF8

$env:LOBO_SIGNING_STORE_FILE = $KeystorePath
$env:LOBO_SIGNING_STORE_PASSWORD = $StorePassword
$env:LOBO_SIGNING_KEY_ALIAS = $KeyAlias
$env:LOBO_SIGNING_KEY_PASSWORD = $KeyPassword

if ($PersistUserEnv) {
    [Environment]::SetEnvironmentVariable("LOBO_SIGNING_STORE_FILE", $KeystorePath, "User")
    [Environment]::SetEnvironmentVariable("LOBO_SIGNING_STORE_PASSWORD", $StorePassword, "User")
    [Environment]::SetEnvironmentVariable("LOBO_SIGNING_KEY_ALIAS", $KeyAlias, "User")
    [Environment]::SetEnvironmentVariable("LOBO_SIGNING_KEY_PASSWORD", $KeyPassword, "User")
    Write-Host "[Lobo Signing] Persisted LOBO_SIGNING_* User environment variables."
}

if ($WriteKeystoreProperties) {
    $propsPath = "D:\lobo\apps\companion\android\keystore.properties"
    $escapedStore = $KeystorePath -replace '\\', '/'
    @(
        "storeFile=$escapedStore"
        "storePassword=$StorePassword"
        "keyAlias=$KeyAlias"
        "keyPassword=$KeyPassword"
    ) | Set-Content -Path $propsPath -Encoding ASCII
    Write-Host "[Lobo Signing] Wrote ignored $propsPath"
}

Write-Host "[Lobo Signing] Ready: LOBO_SIGNING_STORE_FILE=$KeystorePath (alias=$KeyAlias)"
