[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent $PSScriptRoot
$package = Get-Content -LiteralPath (Join-Path $projectDirectory 'package.json') -Raw | ConvertFrom-Json
$productVersion = [string]$package.version
if ($productVersion -notmatch '^\d+\.\d+\.\d+$') { throw "package.json contains an unsupported version: $productVersion" }
$sourceDirectory = Join-Path $projectDirectory 'release\win-arm64-unpacked'
$outputFile = Join-Path $projectDirectory "release\CloudCode-Local-Setup-$productVersion.exe"
$scriptFile = Join-Path $PSScriptRoot 'installer.nsi'
$cacheDirectory = Join-Path $env:LOCALAPPDATA 'electron-builder\Cache'
$makeNsis = Get-ChildItem -LiteralPath $cacheDirectory -Filter 'makensis.exe' -Recurse -File |
  Sort-Object FullName |
  Select-Object -First 1 -ExpandProperty FullName

if (-not $makeNsis) { throw 'NSIS compiler was not found. Run electron-builder once to install its Windows packaging tools.' }
if (-not (Test-Path -LiteralPath (Join-Path $sourceDirectory 'CloudCode Local.exe'))) { throw 'The unpacked CloudCode application is missing.' }

$arguments = @(
  '-V2',
  "-DSOURCE_DIR=$sourceDirectory",
  "-DOUTPUT_FILE=$outputFile",
  "-DPRODUCT_VERSION=$productVersion",
  $scriptFile
)
& $makeNsis @arguments
if ($LASTEXITCODE -ne 0) { throw "NSIS failed with exit code $LASTEXITCODE." }
if (-not (Test-Path -LiteralPath $outputFile)) { throw 'The CloudCode installer was not created.' }

$result = Get-Item -LiteralPath $outputFile
Write-Output "Created $($result.FullName) ($($result.Length) bytes)"
