import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const physicalFs = process.versions.electron
  ? createRequire(import.meta.url)('original-fs').promises
  : { readFile, stat, readdir };

const manifestName = 'candidate.json';
const safeBuildId = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const inside = (parent, child) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};
const ps = value => `'${String(value).replaceAll("'", "''")}'`;

async function sha256(file) {
  const bytes = await physicalFs.readFile(file);
  return createHash('sha256').update(bytes).digest('hex');
}

async function filesUnder(root, current = root) {
  const entries = await physicalFs.readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(root, absolute));
    else if (entry.isFile()) files.push(path.relative(root, absolute).replaceAll('\\', '/'));
    else throw new Error('Candidate builds cannot contain links or special files.');
  }
  return files;
}

export async function verifyCandidateManifest(updateRoot, manifest) {
  if (!manifest || manifest.schema !== 1 || !safeBuildId(manifest.buildId) || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error('The verified candidate manifest is invalid.');
  }
  const candidatesRoot = path.join(updateRoot, 'candidates');
  const expectedDirectory = path.join(candidatesRoot, manifest.buildId);
  if (path.resolve(manifest.candidateDir) !== path.resolve(expectedDirectory) || !inside(candidatesRoot, expectedDirectory)) {
    throw new Error('The candidate path is outside CloudCode update storage.');
  }
  const diskFiles = await filesUnder(expectedDirectory);
  const declared = manifest.files.map(file => file.path);
  if (JSON.stringify(diskFiles) !== JSON.stringify(declared)) throw new Error('The candidate file list has changed since verification.');
  for (const file of manifest.files) {
    if (typeof file.path !== 'string' || !/^[^/\\](?:.*[^/\\])?$/.test(file.path) || file.path.includes('..') || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error('The candidate manifest contains an invalid file record.');
    }
    const absolute = path.join(expectedDirectory, ...file.path.split('/'));
    if (!inside(expectedDirectory, absolute)) throw new Error('The candidate manifest contains an unsafe path.');
    const info = await physicalFs.stat(absolute);
    if (!info.isFile() || info.size !== file.size || await sha256(absolute) !== file.sha256) {
      throw new Error(`Candidate verification failed for ${file.path}.`);
    }
  }
  return manifest;
}

export class UpdateService {
  constructor({ userData, installDir, executable, version, packaged, spawnImpl = spawn, pid = process.pid }) {
    this.updateRoot = path.join(userData, 'updates');
    this.manifestFile = path.join(this.updateRoot, manifestName);
    this.installDir = path.resolve(installDir);
    this.executable = path.resolve(executable);
    this.version = version;
    this.packaged = packaged;
    this.spawn = spawnImpl;
    this.pid = pid;
  }

  async candidate() {
    const state = { installedVersion: this.version, manifestPath: this.manifestFile };
    try {
      const installed = JSON.parse(await physicalFs.readFile(path.join(this.installDir, 'cloudcode-build.json'), 'utf8'));
      if (safeBuildId(installed.buildId)) state.installedBuildId = installed.buildId;
    } catch { /* Older installations have no build marker. */ }
    try {
      const manifest = JSON.parse(await physicalFs.readFile(this.manifestFile, 'utf8'));
      if (!safeBuildId(manifest.buildId)) throw new Error('Invalid build ID.');
      await verifyCandidateManifest(this.updateRoot, manifest);
      const alreadyInstalled = state.installedBuildId === manifest.buildId;
      return { ...state, available: !alreadyInstalled, alreadyInstalled, buildId: manifest.buildId, version: manifest.version,
        createdAt: manifest.createdAt, route: manifest.route, checks: manifest.checks };
    } catch (error) {
      return { ...state, available: false, error: error?.code === 'ENOENT'
        ? `Verified update files are missing. Checked ${this.manifestFile}.`
        : `Verified candidate unavailable: ${error.message}` };
    }
  }

  async promote() {
    if (!this.packaged || process.platform !== 'win32') throw new Error('Verified promotion is available only from the installed Windows app.');
    const manifest = await verifyCandidateManifest(this.updateRoot, JSON.parse(await readFile(this.manifestFile, 'utf8')));
    const expectedExecutable = path.join(this.installDir, path.basename(this.executable));
    if (path.resolve(expectedExecutable) !== this.executable) throw new Error('The installed executable path is invalid.');
    const parent = path.dirname(this.installDir);
    const nextDir = path.join(parent, `${path.basename(this.installDir)}.next-${manifest.buildId}`);
    const backupDir = path.join(parent, `${path.basename(this.installDir)}.previous-${Date.now()}`);
    if (!inside(parent, nextDir) || !inside(parent, backupDir)) throw new Error('The update directories are invalid.');
    const helperFile = path.join(this.updateRoot, `promote-${manifest.buildId}.ps1`);
    const healthFile = path.join(this.updateRoot, `health-${manifest.buildId}.json`);
    const resultFile = path.join(this.updateRoot, 'last-promotion.json');
    const healthData = path.join(this.updateRoot, `health-profile-${manifest.buildId}`);
    if (!inside(this.updateRoot, healthData)) throw new Error('The health-check profile path is invalid.');
    const lockName = `Local\\CloudCodeVerifiedUpdate-${createHash('sha256').update(this.installDir.toLowerCase()).digest('hex').slice(0, 24)}`;
    const script = `$ErrorActionPreference = 'Stop'
$candidate = ${ps(manifest.candidateDir)}
$install = ${ps(this.installDir)}
$next = ${ps(nextDir)}
$backup = ${ps(backupDir)}
$exeName = ${ps(path.basename(this.executable))}
$health = ${ps(healthFile)}
$healthData = ${ps(healthData)}
$result = ${ps(resultFile)}
$pidToWait = ${this.pid}
$originalMoved = $false
$candidateActivated = $false
$shutdownConfirmed = $false
$restored = $false
$promotionLock = $null
$lockAcquired = $false
function Stop-CandidateProcesses {
  $expected = Join-Path $install $exeName
  $owned = @(Get-Process -Name ([System.IO.Path]::GetFileNameWithoutExtension($exeName)) -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $expected })
  foreach ($ownedProcess in $owned) { Stop-Process -Id $ownedProcess.Id -Force -ErrorAction Stop }
  $stopDeadline = (Get-Date).AddSeconds(10)
  do {
    $remaining = @(Get-Process -Name ([System.IO.Path]::GetFileNameWithoutExtension($exeName)) -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $expected })
    if ($remaining.Count -eq 0) { return }
    Start-Sleep -Milliseconds 100
  } while ((Get-Date) -lt $stopDeadline)
  throw 'Candidate processes did not stop. Backup preserved for recovery.'
}
$expectedFiles = @'
${JSON.stringify(manifest.files)}
'@ | ConvertFrom-Json
try {
  $promotionLock = New-Object System.Threading.Mutex($false, ${ps(lockName)})
  try { $lockAcquired = $promotionLock.WaitOne(0) }
  catch [System.Threading.AbandonedMutexException] { $lockAcquired = $true }
  if (-not $lockAcquired) { throw 'Another CloudCode promotion is already running. No installation files were changed.' }
  Wait-Process -Id $pidToWait -Timeout 60 -ErrorAction SilentlyContinue
  if (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) { throw 'CloudCode did not close within 60 seconds.' }
  $processName = [System.IO.Path]::GetFileNameWithoutExtension($exeName)
  $shutdownDeadline = (Get-Date).AddSeconds(10)
  do {
    $running = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $install $exeName) })
    if ($running.Count -eq 0) { break }
    Start-Sleep -Milliseconds 200
  } while ((Get-Date) -lt $shutdownDeadline)
  if ($running.Count -gt 0) { throw 'CloudCode background processes are still running. Close them before installing. The installed app was left unchanged.' }
  $shutdownConfirmed = $true
  if (Test-Path -LiteralPath $next) { throw 'An update staging directory already exists. The installed app was left unchanged.' }
  Copy-Item -LiteralPath $candidate -Destination $next -Recurse -Force
  $stagedFiles = @(Get-ChildItem -LiteralPath $next -Recurse -File)
  if ($stagedFiles.Count -ne @($expectedFiles).Count -or @(Get-ChildItem -LiteralPath $next -Recurse -Attributes ReparsePoint).Count -gt 0) { throw 'The staged candidate file list changed during copying.' }
  foreach ($file in $expectedFiles) {
    $copied = Join-Path $next $file.path
    $stream = [System.IO.File]::OpenRead($copied)
    $hasher = [System.Security.Cryptography.SHA256]::Create()
    try { $hash = [System.BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $hasher.Dispose() }
    if ((Get-Item -LiteralPath $copied).Length -ne $file.size -or $hash -ne $file.sha256) { throw ('Staged candidate verification failed: ' + $file.path) }
  }
  [System.IO.Directory]::Move($install, $backup)
  $originalMoved = $true
  [System.IO.Directory]::Move($next, $install)
  $candidateActivated = $true
  Remove-Item -LiteralPath $health -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $healthData) {
    if ((Get-Item -LiteralPath $healthData -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Health profile cannot be a filesystem link.' }
    Remove-Item -LiteralPath $healthData -Recurse -Force
  }
  $healthProcess = Start-Process -FilePath (Join-Path $install $exeName) -ArgumentList @(('--cloudcode-health-check="' + $health + '"'), ('--user-data-dir="' + $healthData + '"')) -WindowStyle Hidden -PassThru
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline -and -not (Test-Path -LiteralPath $health)) { Start-Sleep -Milliseconds 250 }
  if (-not (Test-Path -LiteralPath $health)) {
    Stop-CandidateProcesses
    throw 'The promoted build did not pass its startup health check.'
  }
  if (-not (Get-Content -LiteralPath $health -Raw | ConvertFrom-Json).ok) { throw 'The promoted build reported an unhealthy startup.' }
  Stop-CandidateProcesses
  @{ ok = $true; buildId = ${ps(manifest.buildId)}; completedAt = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress | Set-Content -LiteralPath $result -Encoding UTF8
  Start-Process -FilePath (Join-Path $install $exeName) -WindowStyle Hidden
} catch {
  $failure = $_.Exception.Message
  try {
    if ($originalMoved) {
      if ($candidateActivated) { Stop-CandidateProcesses }
      if ($candidateActivated -and (Test-Path -LiteralPath $install)) {
        $failed = $next + '.failed'
        if (Test-Path -LiteralPath $failed) { $failed = $failed + '-' + [guid]::NewGuid().ToString('N') }
        [System.IO.Directory]::Move($install, $failed)
      }
      if (-not (Test-Path -LiteralPath $backup)) { throw 'This attempt has no rollback backup. No stale backup was used.' }
      [System.IO.Directory]::Move($backup, $install)
      $restored = $true
    }
  } catch { $failure = $failure + ' Rollback could not finish: ' + $_.Exception.Message + ' Recovery backup: ' + $backup }
  $relaunchError = $null
  if ($shutdownConfirmed -and (-not $originalMoved -or $restored) -and (Test-Path -LiteralPath (Join-Path $install $exeName))) {
    try { Start-Process -FilePath (Join-Path $install $exeName) -WindowStyle Hidden }
    catch { $relaunchError = $_.Exception.Message }
  }
  @{ ok = $false; error = $failure; restored = $restored; recoveryBackup = $(if ($originalMoved -and -not $restored) { $backup } else { $null }); relaunchError = $relaunchError; completedAt = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress | Set-Content -LiteralPath $result -Encoding UTF8
  exit 1
} finally {
  if ($lockAcquired -and $promotionLock) { $promotionLock.ReleaseMutex() }
  if ($promotionLock) { $promotionLock.Dispose() }
}`;
    await writeFile(helperFile, script, { encoding: 'utf8', mode: 0o600 });
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = this.spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperFile], {
      detached: true, windowsHide: true, stdio: 'ignore', shell: false
    });
    child.unref();
    return { accepted: true, buildId: manifest.buildId };
  }
}
