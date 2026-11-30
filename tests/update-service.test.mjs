import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { UpdateService, verifyCandidateManifest } from '../desktop/update-service.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const updateRoot = path.join(root, 'updates');
  const buildId = '0123456789abcdef';
  const candidateDir = path.join(updateRoot, 'candidates', buildId);
  const executable = path.join(candidateDir, 'CloudCode Local.exe');
  await mkdir(candidateDir, { recursive: true });
  const bytes = Buffer.from('verified candidate');
  await writeFile(executable, bytes);
  const manifest = { schema: 1, buildId, version: '1.0.78', createdAt: new Date().toISOString(), candidateDir,
    route: 'auto/coding:free', checks: ['lint', 'unit tests'],
    files: [{ path: 'CloudCode Local.exe', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] };
  await writeFile(path.join(updateRoot, 'candidate.json'), JSON.stringify(manifest));
  return { root, updateRoot, candidateDir, executable, manifest };
}

test('verified candidate accepts only fixed update storage and matching hashes', async t => {
  const value = await fixture(t);
  assert.equal((await verifyCandidateManifest(value.updateRoot, value.manifest)).buildId, value.manifest.buildId);
  await writeFile(value.executable, 'tampered');
  await assert.rejects(verifyCandidateManifest(value.updateRoot, value.manifest), /verification failed/);
  await assert.rejects(verifyCandidateManifest(value.updateRoot, { ...value.manifest, candidateDir: path.join(value.root, 'outside') }), /outside CloudCode update storage/);
});

test('promotion revalidates the candidate and starts a detached fixed-path helper', { skip: process.platform !== 'win32' }, async t => {
  const value = await fixture(t);
  const calls = [];
  const service = new UpdateService({ userData: value.root, installDir: path.join(value.root, 'CloudCode Local'),
    executable: path.join(value.root, 'CloudCode Local', 'CloudCode Local.exe'), version: '1.0.78', packaged: true, pid: 1234,
    spawnImpl: (command, args, options) => { calls.push({ command, args, options }); return { unref() {} }; } });
  const state = await service.candidate();
  assert.equal(state.available, true);
  assert.equal(state.route, 'auto/coding:free');
  assert.equal((await service.promote()).accepted, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.shell, false);
  const helper = calls[0].args.at(-1);
  const source = await readFile(helper, 'utf8');
  assert.match(source, /startup health check/);
  assert.match(source, /CloudCode Local\.previous/);
  assert.match(source, /if \(\$originalMoved\)/);
  assert.match(source, /Staged candidate verification failed/);
  assert.doesNotMatch(source, /Remove-Item -LiteralPath \$install/);
  assert.doesNotMatch(source, /Move-Item -LiteralPath/);
  assert.match(source, /\[System.IO.Directory\]::Move\(\$install, \$backup\)/);
  assert.match(source, /background processes are still running/);
  assert.doesNotMatch(source, /cloudcode-local-companion\\workspace-storage/);
});

test('candidate discovery reports missing files and tampering rather than offering installation', async t => {
  const value = await fixture(t);
  const service = new UpdateService({ userData: value.root, installDir: path.join(value.root, 'installed'), executable: path.join(value.root, 'installed', 'CloudCode Local.exe'), version: '1.0.78', packaged: true });
  assert.equal((await service.candidate()).available, true);
  await writeFile(value.executable, 'tampered');
  const invalid = await service.candidate();
  assert.equal(invalid.available, false);
  assert.match(invalid.error, /verification failed/);
  await rm(path.join(value.updateRoot, 'candidate.json'));
  const missing = await service.candidate();
  assert.equal(missing.available, false);
  assert.equal(missing.manifestPath, path.join(value.updateRoot, 'candidate.json'));
  assert.match(missing.error, /files are missing/);
});

test('candidate discovery recognizes a promoted build without a semantic version change', async t => {
  const value = await fixture(t);
  const installDir = path.join(value.root, 'installed');
  await mkdir(installDir);
  await writeFile(path.join(installDir, 'cloudcode-build.json'), JSON.stringify({ buildId: value.manifest.buildId }));
  const service = new UpdateService({ userData: value.root, installDir, executable: path.join(installDir, 'CloudCode Local.exe'), version: '1.0.78', packaged: true });
  const state = await service.candidate();
  assert.equal(state.alreadyInstalled, true);
  assert.equal(state.available, false);
  assert.equal(state.installedBuildId, value.manifest.buildId);
});

test('candidate publishing preserves the previous manifest until atomic publication', async () => {
  const source = await readFile(new URL('../build/create-candidate.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /rm\(path.join\(updateRoot, 'candidate.json'\)/);
  assert.match(source, /writeJsonAtomic\(path.join\(updateRoot, 'candidate.json'\), manifest\)/);
});

test('failed helper staging and failed startup both preserve the installed application', { skip: process.platform !== 'win32' }, async t => {
  for (const phase of ['staging', 'startup']) {
    const value = await fixture(t);
    const installDir = path.join(value.root, 'CloudCode Local');
    await mkdir(installDir);
    const executable = path.join(installDir, 'CloudCode Local.exe');
    await writeFile(executable, 'original installation');
    let helper;
    const service = new UpdateService({ userData: value.root, installDir, executable, version: '1.0.78', packaged: true, pid: 2147483000,
      spawnImpl: (_command, args) => { helper = args.at(-1); return { unref() {} }; } });
    await service.promote();
    if (phase === 'staging') await mkdir(`${installDir}.next-${value.manifest.buildId}`);
    await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper], { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill(); reject(new Error('Updater fixture timed out')); }, 20000);
      child.once('error', reject);
      child.once('exit', code => { clearTimeout(timer); assert.notEqual(code, 0); resolve(); });
    });
    assert.equal(await readFile(executable, 'utf8'), 'original installation');
    if (phase === 'startup') assert.equal(await readFile(path.join(`${installDir}.next-${value.manifest.buildId}.failed`, 'CloudCode Local.exe'), 'utf8'), 'verified candidate');
    const result = JSON.parse((await readFile(path.join(value.updateRoot, 'last-promotion.json'), 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(result.ok, false);
    assert.match(result.error, phase === 'staging' ? /staging directory/ : /application|valid|format|operation/i);
  }
});


test('generated updater preserves installs across controlled Windows failure phases', { skip: process.platform !== 'win32' }, async t => {
  for (const phase of ['copy-failure', 'promotion-busy', 'blocked-close', 'unhealthy', 'malformed-health', 'launch-failure', 'activation-failure', 'health-timeout', 'stale-backup', 'rollback-locked', 'success']) {
    await t.test(phase, async t => {
      const value = await fixture(t);
      const installDir = path.join(value.root, 'CloudCode Local');
      await mkdir(installDir);
      const executable = path.join(installDir, 'CloudCode Local.exe');
      await writeFile(executable, 'original installation');
      const stale = path.join(value.root, 'CloudCode Local.previous-stale');
      await mkdir(stale); await writeFile(path.join(stale, 'CloudCode Local.exe'), 'stale build');
      const data = path.join(value.root, 'user-data-sentinel.json');
      await writeFile(data, 'workspaces, chats, memory, profiles and credentials untouched');
      let helper;
      const service = new UpdateService({userData:value.root,installDir,executable,version:'1.0.78',packaged:true,pid:2147483000,
        spawnImpl:(_command,args)=>{helper=args.at(-1);return {unref(){}};}});
      await service.promote();
      if (phase === 'promotion-busy') {
        const lockName=`Local\\CloudCodeVerifiedUpdate-${createHash('sha256').update(path.resolve(installDir).toLowerCase()).digest('hex').slice(0,24)}`;
        const holder=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$lock=New-Object System.Threading.Mutex($false,'${lockName}');try{$null=$lock.WaitOne();[Console]::Out.WriteLine('ready');Start-Sleep -Seconds 15}finally{$lock.ReleaseMutex();$lock.Dispose()}`],{windowsHide:true,stdio:['ignore','pipe','ignore']});
        t.after(()=>{if(holder.exitCode===null)holder.kill();});
        await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Mutex holder did not start')),5000);holder.stdout.once('data',()=>{clearTimeout(timer);resolve();});holder.once('error',reject);});
      }
      if (phase === 'activation-failure') await writeFile(helper, (await readFile(helper,'utf8')).replace('[System.IO.Directory]::Move($next, $install)', "throw 'Simulated activation failure'"));
      const harness = path.join(value.root, 'harness.ps1');
      const quote = value => "'" + value.replaceAll("'", "''") + "'";
      await writeFile(harness, `$scenario=${quote(phase)}
$script:healthRunning=$false
$script:stopped=$false
$script:held=$null
if ($scenario -eq 'health-timeout') {
 $script:clock=0
 function Get-Date { $script:clock++; return [datetime]::UtcNow.AddMinutes($script:clock) }
}
function Wait-Process { [CmdletBinding()]param($Id,$Timeout) }
function Start-Sleep { [CmdletBinding()]param($Milliseconds) }
function Get-Process {
 [CmdletBinding()]param($Id,$Name)
 if ($Id -and $scenario -eq 'blocked-close') { return [pscustomobject]@{Id=$Id;Path=${quote(executable)}} }
 if ($Name -and $script:healthRunning) { return [pscustomobject]@{Id=1234567;Path=${quote(executable)}} }
}
function Stop-Process {
 [CmdletBinding()]param($Id,[switch]$Force)
 if ($scenario -eq 'rollback-locked') { throw 'Simulated candidate process lock' }
 if ($script:held) { $script:held.Dispose(); $script:held=$null }
 $script:healthRunning=$false
 $script:stopped=$true
}
function Copy-Item {
 [CmdletBinding()]param($LiteralPath,$Destination,[switch]$Recurse,[switch]$Force)
 if ($scenario -in @('copy-failure','stale-backup')) { throw 'Simulated copy failure' }
 Microsoft.PowerShell.Management\\Copy-Item -LiteralPath $LiteralPath -Destination $Destination -Recurse -Force
}
function Start-Process {
 [CmdletBinding()]param($FilePath,$ArgumentList,$WindowStyle,[switch]$PassThru)
 if ($PassThru) {
  if ($scenario -eq 'launch-failure') { throw 'Simulated health launch failure' }
  $script:healthRunning=$true
  $script:held=[System.IO.File]::Open($FilePath,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read)
  $healthArgument=@($ArgumentList | Where-Object { $_ -like '--cloudcode-health-check=*' })[0]
  if (-not $healthArgument) { throw 'Health arguments were not separated correctly' }
  $healthPath=$healthArgument.Substring('--cloudcode-health-check='.Length).Trim([char]34)
  if ($scenario -eq 'health-timeout') { return [pscustomobject]@{Id=1234567} }
  if ($scenario -eq 'malformed-health') { Set-Content -LiteralPath $healthPath -Value '{broken' }
  elseif ($scenario -eq 'success') { Set-Content -LiteralPath $healthPath -Value '{"ok":true}' }
  else { Set-Content -LiteralPath $healthPath -Value '{"ok":false}' }
  return [pscustomobject]@{Id=1234567}
 }
 if ($script:healthRunning) { throw 'Relaunched before candidate health processes stopped' }
}
& ${quote(helper)}
exit $LASTEXITCODE
`, 'utf8');
      const code = await new Promise((resolve, reject) => {
        const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',harness],{windowsHide:true,stdio:'ignore'});
        const timer=setTimeout(()=>{child.kill();reject(new Error('Controlled update fixture timed out'));},15000);
        child.once('error',reject);child.once('exit',code=>{clearTimeout(timer);resolve(code);});
      });
      const result=JSON.parse((await readFile(path.join(value.updateRoot,'last-promotion.json'),'utf8')).replace(/^\uFEFF/,''));
      assert.equal(await readFile(data,'utf8'),'workspaces, chats, memory, profiles and credentials untouched');
      assert.equal(await readFile(path.join(stale,'CloudCode Local.exe'),'utf8'),'stale build');
      if (phase==='success') {
        assert.equal(code,0);assert.equal(result.ok,true);assert.equal(await readFile(executable,'utf8'),'verified candidate');
      } else if (phase==='rollback-locked') {
        assert.notEqual(code,0);assert.equal(result.ok,false);assert.match(result.error,/Rollback could not finish/);
        assert.equal(await readFile(path.join(result.recoveryBackup,'CloudCode Local.exe'),'utf8'),'original installation');
      } else {
        assert.notEqual(code,0);assert.equal(result.ok,false);assert.equal(await readFile(executable,'utf8'),'original installation');
        if (['unhealthy','malformed-health','launch-failure','activation-failure','health-timeout'].includes(phase)) assert.equal(result.restored,true);
        if (phase==='stale-backup') assert.equal(result.restored,false);
      }
    });
  }
});
