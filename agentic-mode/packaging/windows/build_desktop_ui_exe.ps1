<#
.SYNOPSIS
Wrapper calling build_lobo_windows.ps1 to produce dist\LOBO-Desktop.exe.
#>
param(
    [switch]$Clean
)

$Target = Join-Path $PSScriptRoot "build_lobo_windows.ps1"
if ($Clean) {
    & $Target -Clean
} else {
    & $Target
}
