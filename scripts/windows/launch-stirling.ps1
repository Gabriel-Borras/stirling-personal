param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$FilePaths = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$Port = if ($env:STIRLING_PORT) { $env:STIRLING_PORT } else { '4175' }
$Url = "http://127.0.0.1:$Port"
$ServerScript = Join-Path $PSScriptRoot 'serve-dist.mjs'
$DistIndex = Join-Path $RepoRoot 'frontend\dist\index.html'
$ProfileDir = Join-Path $RepoRoot '.stirling-app-profile'
$LocalTokenFile = Join-Path $ProfileDir '.local-token'

function Test-ServerReady {
    param([string]$TargetUrl)
    try {
        $response = Invoke-WebRequest -Uri "$TargetUrl/api/v1/info/status" -Method Get -TimeoutSec 2 -UseBasicParsing
        return ($response.StatusCode -eq 200)
    } catch {
        return $false
    }
}

function Find-ChromiumBrowser {
    $roots = @(
        ${env:ProgramFiles(x86)},
        $env:ProgramFiles,
        $env:LOCALAPPDATA
    ) | Where-Object { $_ }

    foreach ($root in $roots) {
        $edge = Join-Path $root 'Microsoft\Edge\Application\msedge.exe'
        if (Test-Path -LiteralPath $edge) {
            return $edge
        }
    }

    foreach ($root in $roots) {
        $chrome = Join-Path $root 'Google\Chrome\Application\chrome.exe'
        if (Test-Path -LiteralPath $chrome) {
            return $chrome
        }
    }

    foreach ($name in @('msedge.exe', 'chrome.exe')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd) {
            return $cmd.Source
        }
    }

    return $null
}

function Register-LocalFiles {
    param(
        [string]$TargetUrl,
        [string[]]$Paths
    )

    $ids = @()
    if (-not $Paths -or $Paths.Count -eq 0) {
        return $ids
    }
    if (-not (Test-Path -LiteralPath $LocalTokenFile)) {
        return $ids
    }

    $token = (Get-Content -LiteralPath $LocalTokenFile -Raw -Encoding UTF8).Trim()
    if (-not $token) {
        return $ids
    }

    foreach ($rawPath in $Paths) {
        if (-not $rawPath) { continue }
        $resolved = $null
        try {
            $resolved = (Resolve-Path -LiteralPath $rawPath -ErrorAction Stop).ProviderPath
        } catch {
            continue
        }
        if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
            continue
        }

        $json = @{ path = $resolved } | ConvertTo-Json -Compress
        $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        try {
            $resp = Invoke-RestMethod `
                -Uri "$TargetUrl/__local/open" `
                -Method Post `
                -Headers @{ 'x-stirling-local-token' = $token } `
                -ContentType 'application/json; charset=utf-8' `
                -Body $bodyBytes `
                -TimeoutSec 5
            if ($resp -and $resp.id) {
                $ids += [string]$resp.id
            }
        } catch {
            # Ignore failed registrations and still open the app
        }
    }

    return $ids
}

$ServerProcess = $null

try {
    if (-not (Test-ServerReady -TargetUrl $Url)) {
        if (-not (Test-Path -LiteralPath $DistIndex)) {
            throw "Frontend build not found at $DistIndex. Run the frontend build first."
        }
        if (-not (Test-Path -LiteralPath $ServerScript)) {
            throw "Static server script not found at $ServerScript."
        }

        $NodeCmd = Get-Command node -ErrorAction Stop
        $ServerProcess = Start-Process `
            -FilePath $NodeCmd.Source `
            -ArgumentList "`"$ServerScript`"" `
            -WorkingDirectory $RepoRoot `
            -WindowStyle Hidden `
            -PassThru

        $deadline = (Get-Date).AddSeconds(10)
        $ready = $false
        while ((Get-Date) -lt $deadline) {
            if ($ServerProcess.HasExited) {
                throw "Static server exited unexpectedly with code $($ServerProcess.ExitCode)."
            }
            if (Test-ServerReady -TargetUrl $Url) {
                $ready = $true
                break
            }
            Start-Sleep -Milliseconds 200
        }

        if (-not $ready) {
            throw "Timed out waiting for Stirling-PDF server at $Url."
        }
    }

    $TargetLaunchUrl = $Url
    $RegisteredIds = @(Register-LocalFiles -TargetUrl $Url -Paths $FilePaths)
    if ($RegisteredIds.Count -gt 0) {
        $EncodedIds = ($RegisteredIds | ForEach-Object { [Uri]::EscapeDataString($_) }) -join ','
        $TargetLaunchUrl = "$Url/editor?localFile=$EncodedIds"
    }

    $BrowserExe = Find-ChromiumBrowser
    if (-not $BrowserExe) {
        throw 'Could not find Microsoft Edge (msedge.exe) or Google Chrome (chrome.exe).'
    }

    # Warm up shared agy server in the background (if installed) to avoid cold starts
    try {
        $agyExe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
        if (-not (Test-Path -LiteralPath $agyExe)) {
            $agyCmd = Get-Command agy -ErrorAction SilentlyContinue
            $agyExe = if ($agyCmd) { $agyCmd.Source } else { $null }
        }
        if ($agyExe) {
            Start-Process -FilePath $agyExe -ArgumentList 'server','start' -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
        }
    } catch {
        # Non-fatal: agy CLI still works in embedded mode
    }

    $BrowserArgs = @(
        "--app=$TargetLaunchUrl",
        "--user-data-dir=`"$ProfileDir`"",
        '--window-size=1360,860',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-mode'
    )

    $BrowserProcess = Start-Process -FilePath $BrowserExe -ArgumentList $BrowserArgs -PassThru
    Wait-Process -Id $BrowserProcess.Id
} finally {
    if ($ServerProcess -and -not $ServerProcess.HasExited) {
        Stop-Process -Id $ServerProcess.Id -Force -ErrorAction SilentlyContinue
    }
}
