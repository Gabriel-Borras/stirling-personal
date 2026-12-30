param(
    [switch]$SkipSettings
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$VbsPath = Join-Path $PSScriptRoot 'launch-stirling.vbs'
$LegacyExe = Join-Path $PSScriptRoot 'StirlingPDF.exe'
$IconPath = Join-Path $RepoRoot 'frontend\src-tauri\icons\windows\app.ico'
$WscriptExe = Join-Path $env:WINDIR 'System32\wscript.exe'

if (Test-Path -LiteralPath $LegacyExe) {
    Remove-Item -LiteralPath $LegacyExe -Force -ErrorAction SilentlyContinue
}

if (-not (Test-Path -LiteralPath $VbsPath)) {
    throw "VBS launcher not found: $VbsPath"
}

$ProgId = 'StirlingPDF.Document'
$AppName = 'Stirling PDF'
$Command = "`"$WscriptExe`" //B //Nologo `"$VbsPath`" `"%1`""
$IconValue = if (Test-Path -LiteralPath $IconPath) { "`"$IconPath`",0" } else { "`"$WscriptExe`",0" }

function Set-RegValue {
    param(
        [string]$Path,
        [string]$Name,
        [string]$Value
    )
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -Path $Path -Force | Out-Null
    }
    New-ItemProperty -Path $Path -Name $Name -Value $Value -PropertyType String -Force | Out-Null
}

# Remove old Applications\StirlingPDF.exe entry if present
if (Test-Path -LiteralPath 'HKCU:\Software\Classes\Applications\StirlingPDF.exe') {
    Remove-Item -LiteralPath 'HKCU:\Software\Classes\Applications\StirlingPDF.exe' -Recurse -Force -ErrorAction SilentlyContinue
}

# ProgID registration (uses signed Microsoft wscript.exe -> launch-stirling.vbs -> node.exe)
Set-RegValue -Path "HKCU:\Software\Classes\$ProgId" -Name '(default)' -Value 'Stirling PDF Document'
Set-RegValue -Path "HKCU:\Software\Classes\$ProgId\DefaultIcon" -Name '(default)' -Value $IconValue
Set-RegValue -Path "HKCU:\Software\Classes\$ProgId\shell\open" -Name 'FriendlyAppName' -Value $AppName
Set-RegValue -Path "HKCU:\Software\Classes\$ProgId\shell\open\command" -Name '(default)' -Value $Command

# Associate .pdf with ProgID in OpenWithProgids
Set-RegValue -Path 'HKCU:\Software\Classes\.pdf\OpenWithProgids' -Name $ProgId -Value ''

# RegisteredApplications + Capabilities (so it appears in Windows Default Apps)
$CapPath = 'Software\StirlingPDF\Capabilities'
Set-RegValue -Path "HKCU:\$CapPath" -Name 'ApplicationName' -Value $AppName
Set-RegValue -Path "HKCU:\$CapPath" -Name 'ApplicationDescription' -Value 'Stirling PDF Viewer and Editor'
Set-RegValue -Path "HKCU:\$CapPath\FileAssociations" -Name '.pdf' -Value $ProgId
Set-RegValue -Path 'HKCU:\Software\RegisteredApplications' -Name $AppName -Value $CapPath

# Notify Windows Explorer of association changes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ShellNotify {
    [DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
}
'@
[ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)

Write-Host "Registered Stirling PDF (wscript.exe -> launch-stirling.vbs -> node.exe) for .pdf files."

if (-not $SkipSettings) {
    Start-Process 'ms-settings:defaultapps?registeredAppUser=Stirling%20PDF'
}
