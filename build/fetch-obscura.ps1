$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Version = 'v0.2.5'
$AssetName = 'obscura-x86_64-windows.zip'
$ExpectedSha256 = '9e56fa1cc1f9e4fb78926f7e9f36c40166b65177541ad7b7fd9645944c49174e'
$RepositoryRoot = Split-Path -Parent $PSScriptRoot
$Destination = Join-Path $RepositoryRoot 'vendor\obscura\win32-x64'
$Archive = Join-Path ([System.IO.Path]::GetTempPath()) "cloudcode-$Version-$AssetName"
$DownloadUrl = "https://github.com/h4ckf0r0day/obscura/releases/download/$Version/$AssetName"

Invoke-WebRequest -Uri $DownloadUrl -OutFile $Archive
$ActualSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $Archive).Hash.ToLowerInvariant()
if ($ActualSha256 -ne $ExpectedSha256) {
  throw "Obscura archive checksum mismatch. Expected $ExpectedSha256 but received $ActualSha256."
}

New-Item -ItemType Directory -Path $Destination -Force | Out-Null
Expand-Archive -LiteralPath $Archive -DestinationPath $Destination -Force
$Executable = Join-Path $Destination 'obscura.exe'
$Worker = Join-Path $Destination 'obscura-worker.exe'
if (-not (Test-Path -LiteralPath $Executable -PathType Leaf) -or -not (Test-Path -LiteralPath $Worker -PathType Leaf)) {
  throw 'The verified Obscura archive did not contain both required executables.'
}

$VersionOutput = & $Executable --version 2>&1
if ($LASTEXITCODE -ne 0 -or ($VersionOutput -join ' ') -notmatch [regex]::Escape($Version.TrimStart('v'))) {
  throw "Obscura verification failed: $($VersionOutput -join ' ')"
}

Remove-Item -LiteralPath $Archive -Force
Write-Output "Verified Obscura $Version at $Destination"
