import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const load = async file => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const median = values => { const sorted = [...values].sort((a,b) => a-b); return sorted[Math.floor(sorted.length / 2)]; };
const round = value => Math.round(value * 100) / 100;
const versions = ['before-final', 'after-final'];
const scenarios = ['startup', 'idle', 'provider', 'terminal', 'chat', 'hidden', 'expiry'];
const results = {};
const states = {};
for (const version of versions) {
  states[version] = [];
  for (let run = 1; run <= 3; run++) {
    const state = await load(path.join(project, 'release', `memory-${version}`, `${run}-state.json`));
    assert.equal(state.saved, 80, 'Comparable fixtures must preserve the same message count.');
    if (version === 'after-final') { assert.equal(state.ownedNodeProcessesAfterIdle, 0); assert.ok(state.mounted <= 100); }
    else assert.ok(state.ownedNodeProcessesAfterIdle >= 1);
    states[version].push(state);
  }
}
for (const scenario of scenarios) {
  results[scenario] = {};
  for (const version of versions) {
    const values = { app: { private: [], workingSet: [], cpu: [] }, service: { private: [], workingSet: [], cpu: [] } };
    for (let run = 1; run <= 3; run++) {
      const root = path.join(project, 'release', `memory-${version}`);
      const rows = await load(path.join(root, `${run}-${scenario}.json`));
      assert.ok(rows.length, 'A measurement cannot omit all app processes.');
      if (scenario === 'expiry') {
        const hidden = await load(path.join(root, `${run}-hidden.json`));
        const elapsed = Date.parse(rows[0].At) - Date.parse(hidden.at(-1).At);
        assert.ok(elapsed >= 300000 && elapsed < 360000, 'Discard expiry runs interrupted by sleep or a clock change.');
      }
      for (const group of ['app', 'service']) for (const sample of [0,1,2]) {
        const selected = rows.filter(row => row.Group === group && row.Sample === sample);
        values[group].private.push(selected.reduce((sum,row) => sum + row.PrivateBytes, 0) / 1048576);
        values[group].workingSet.push(selected.reduce((sum,row) => sum + row.WorkingSet, 0) / 1048576);
        if (sample) values[group].cpu.push(selected.reduce((sum,row) => sum + (row.CpuPercent || 0), 0));
      }
    }
    results[scenario][version] = Object.fromEntries(Object.entries(values).map(([group, value]) => [group, { medianPrivateMiB: round(median(value.private)), medianWorkingSetMiB: round(median(value.workingSet)), medianCpuPercent: round(median(value.cpu)) }]));
  }
}
const userData = path.join(process.env.APPDATA, 'cloudcode-local-companion');
const candidate = await load(path.join(userData, 'updates', 'candidate.json'));
const installed = await load(path.join(process.env.LOCALAPPDATA, 'Programs', 'CloudCode Local', 'cloudcode-build.json'));
const report = {
  createdAt: new Date().toISOString(), installedBuild: installed.buildId, candidateBuild: candidate.buildId,
  checks: candidate.checks, route: candidate.route,
  method: { repetitions: 3, samplesPerScenario: 3, intervalSeconds: 2, idleWaitSeconds: 305, scope: 'Isolated profiles, synthetic chat and terminal data, local model fixture, one stdio MCP fixture. App and child services measured separately. No provider quota used by benchmarks.', cpu: 'Percent of total logical-machine CPU; excludes the first sample without a delta.', stateFields: 'mcp lists connectors before the idle wait; ownedNodeProcessesAfterIdle is the OS process count after expiry.', companion: 'Disabled in memory fixtures. Companion behavior is covered separately by desktop smoke checks.' },
  results, states,
  limitations: ['These are fixture measurements, not a reproduction of every long-running user workspace.', 'Real GPU model unloading and live ComfyUI/SSH tunnel expiry were not measured. Ollama keep-alive values and ownership behavior have automated coverage.']
};
await writeFile(path.join(project, 'release', 'resource-comparison.json'), JSON.stringify(report, null, 2));
for (const [scenario, result] of Object.entries(results)) {
  console.log(JSON.stringify({ scenario, appBeforeMiB: result['before-final'].app.medianPrivateMiB, appAfterMiB: result['after-final'].app.medianPrivateMiB, servicesBeforeMiB: result['before-final'].service.medianPrivateMiB, servicesAfterMiB: result['after-final'].service.medianPrivateMiB }));
}
