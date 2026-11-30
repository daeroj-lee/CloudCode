import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../desktop/git-service.mjs';

test('Autoroute snapshot retains committed WAL data and rejects an existing destination', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-snapshot-test-'));
  try {
    const script = fileURLToPath(new URL('../build/snapshot-autoroute.py', import.meta.url));
    const fixture = `import sqlite3,pathlib,sys,runpy,json
root=pathlib.Path(sys.argv[1]); script=sys.argv[2]
source=root/'source.sqlite'; target=root/'snapshot.sqlite'
c=sqlite3.connect(source)
c.execute('PRAGMA journal_mode=WAL')
c.execute('PRAGMA wal_autocheckpoint=0')
c.executescript('CREATE TABLE _omniroute_migrations(version TEXT,name TEXT); CREATE TABLE provider_connections(id TEXT,provider TEXT);')
c.execute("INSERT INTO _omniroute_migrations VALUES('001','initial')")
c.execute("INSERT INTO provider_connections VALUES('connection','groq')")
c.commit()
assert pathlib.Path(str(source)+'-wal').stat().st_size>0
sys.argv=[script,str(source),str(target)]
runpy.run_path(script,run_name='__main__')
d=sqlite3.connect(target)
assert d.execute('SELECT provider FROM provider_connections').fetchone()[0]=='groq'
d.close()
try:
 runpy.run_path(script,run_name='__main__')
 raise AssertionError('Existing snapshot overwritten')
except RuntimeError as e:
 assert 'new file' in str(e)
assert c.execute('SELECT count(*) FROM provider_connections').fetchone()[0]==1
c.close()
`;
    const result = await runProcess('python', ['-c', fixture, root, script]);
    assert.equal(result.code, 0, result.stderr);
    const metadata = JSON.parse(result.stdout);
    assert.deepEqual(metadata.providers, [['connection', 'groq']]);
    assert.deepEqual(metadata.migrations, [['001', 'initial']]);
    assert.match(metadata.sha256, /^[a-f0-9]{64}$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
