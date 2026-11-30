$ErrorActionPreference = 'Stop'
$sourceFile = Join-Path $env:APPDATA 'cloudcode-local-companion\workspace-storage.json'
$targetFile = Join-Path $env:APPDATA 'org.cloudcode.rust.preview\profile-v1\profile.json'
$pythonRuntime = Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Python') -Directory | ForEach-Object { Join-Path $_.FullName 'python.exe' } | Where-Object { Test-Path -LiteralPath $_ } | Sort-Object | Select-Object -Last 1
if (-not $pythonRuntime) { throw 'A direct Python runtime is required; WindowsApps launch aliases are not used for AppData migration.' }
if (Get-Process cloudcode-rust-preview -ErrorAction SilentlyContinue) { throw 'Close CloudCode Rust Preview before migration.' }
$oldTargetHash = $env:CLOUDCODE_EXPECTED_PROFILE_HASH
$oldSourceHash = $env:CLOUDCODE_EXPECTED_SOURCE_HASH
try {
    $env:CLOUDCODE_EXPECTED_PROFILE_HASH = (Get-FileHash -LiteralPath $targetFile -Algorithm SHA256).Hash.ToLowerInvariant()
    $env:CLOUDCODE_EXPECTED_SOURCE_HASH = (Get-FileHash -LiteralPath $sourceFile -Algorithm SHA256).Hash.ToLowerInvariant()
    & $pythonRuntime (Join-Path $PSScriptRoot 'migrate-legacy-data.py') --execute
    if ($LASTEXITCODE -ne 0) { throw 'Data migration did not complete; review the concise result above.' }
} finally {
    $env:CLOUDCODE_EXPECTED_PROFILE_HASH = $oldTargetHash
    $env:CLOUDCODE_EXPECTED_SOURCE_HASH = $oldSourceHash
}
