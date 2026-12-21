param(
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$BinDir = Join-Path $RootDir 'bin'
$HelperSrc = Join-Path $RootDir 'src\helper\OmniGateHelper.cs'

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("omnigate-setup-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

try {
    # 1. Compile omnigate-helper.exe from C# source
    $HelperOut = Join-Path $BinDir 'omnigate-helper.exe'
    if ($Force -or -not (Test-Path $HelperOut)) {
        $CscCandidates = @(
            "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
            "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
        )
        $CscExe = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
        if (-not $CscExe) {
            throw "Could not find .NET Framework csc.exe to compile OmniGateHelper.cs"
        }
        Write-Host "[1/3] Compiling omnigate-helper.exe..." -ForegroundColor Cyan
        & $CscExe /nologo /optimize+ /out:$HelperOut $HelperSrc
        if ($LASTEXITCODE -ne 0) {
            throw "csc.exe failed with exit code $LASTEXITCODE"
        }
    } else {
        Write-Host "[1/3] omnigate-helper.exe already exists (skipping, use -Force to rebuild)." -ForegroundColor Green
    }

    # 2. Download official sing-box (Windows amd64)
    $SingboxVersion = '1.14.8'
    $SingboxOut = Join-Path $BinDir 'sing-box.exe'
    if ($Force -or -not (Test-Path $SingboxOut)) {
        $SingboxZip = Join-Path $TempDir 'sing-box.zip'
        $SingboxUrl = "https://github.com/SagerNet/sing-box/releases/download/v$SingboxVersion/sing-box-$SingboxVersion-windows-amd64.zip"
        Write-Host "[2/3] Downloading sing-box v$SingboxVersion..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri $SingboxUrl -OutFile $SingboxZip -UseBasicParsing
        $SingboxExtract = Join-Path $TempDir 'singbox'
        Expand-Archive -Path $SingboxZip -DestinationPath $SingboxExtract -Force
        $FoundSingbox = Get-ChildItem -Path $SingboxExtract -Filter 'sing-box.exe' -Recurse | Select-Object -First 1
        if (-not $FoundSingbox) {
            throw "sing-box.exe not found inside downloaded archive."
        }
        Copy-Item -Path $FoundSingbox.FullName -Destination $SingboxOut -Force
    } else {
        Write-Host "[2/3] sing-box.exe already exists (skipping, use -Force to re-download)." -ForegroundColor Green
    }

    # 3. Download official Wintun driver DLL (amd64)
    $WintunOut = Join-Path $BinDir 'wintun.dll'
    if ($Force -or -not (Test-Path $WintunOut)) {
        $WintunZip = Join-Path $TempDir 'wintun.zip'
        $WintunUrl = 'https://www.wintun.net/builds/wintun-0.14.1.zip'
        Write-Host "[3/3] Downloading Wintun 0.14.1..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri $WintunUrl -OutFile $WintunZip -UseBasicParsing
        $WintunExtract = Join-Path $TempDir 'wintun'
        Expand-Archive -Path $WintunZip -DestinationPath $WintunExtract -Force
        $FoundWintun = Join-Path $WintunExtract 'wintun\bin\amd64\wintun.dll'
        if (-not (Test-Path $FoundWintun)) {
            $FoundWintun = (Get-ChildItem -Path $WintunExtract -Filter 'wintun.dll' -Recurse | Where-Object { $_.FullName -match 'amd64' } | Select-Object -First 1).FullName
        }
        if (-not $FoundWintun -or -not (Test-Path $FoundWintun)) {
            throw "amd64 wintun.dll not found inside downloaded archive."
        }
        Copy-Item -Path $FoundWintun -Destination $WintunOut -Force
    } else {
        Write-Host "[3/3] wintun.dll already exists (skipping, use -Force to re-download)." -ForegroundColor Green
    }

    Write-Host "`nAll runtime binaries are ready in bin\." -ForegroundColor Green
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
