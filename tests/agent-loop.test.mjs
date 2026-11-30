import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../desktop/agent-loop.mjs';

function fixture() {
  const calls = [];
  const terminalManager = {
    snapshot: () => ({ terminalId: 'terminal-2', backend: 'ssh', alias: 'mini', cols: 100, rows: 28 })
  };
  const commandExecution = {
    execute: async (windowId, target, command, options) => {
      calls.push({ windowId, target, command, options });
      return { backend: 'ssh', alias: 'mini', exitCode: 0, output: 'tests passed' };
    }
  };
  return { loop: new AgentLoop({ terminalManager, commandExecution }), calls };
}

test('agent command tools require window-scoped approval before executing', async () => {
  const { loop, calls } = fixture();
  let request;
  loop.once('approval', value => { request = value; loop.resolveApproval(42, value.id, true); });
  const tools = loop.toolBundle(42, 'default');
  const result = await tools.run('execute_command', { command: 'npm test', timeout_seconds: 30 });
  assert.equal(request.command, 'npm test');
  assert.equal(request.alias, 'mini');
  assert.deepEqual(calls, [{ windowId: 42, target: { terminalId: 'terminal-2', backend: 'ssh', alias: 'mini', cols: 100, rows: 28 }, command: 'npm test', options: { timeoutMs: 30000 } }]);
  assert.deepEqual(result, { status: 'completed', backend: 'ssh', alias: 'mini', exitCode: 0, output: 'tests passed' });
});

test('rejected agent commands return feedback to the model and never reach the terminal', async () => {
  const { loop, calls } = fixture();
  loop.once('approval', value => loop.resolveApproval(42, value.id, false));
  const result = await loop.toolBundle(42, 'default').run('execute_command', { command: 'Remove-Item -Recurse project' });
  assert.equal(result.status, 'rejected');
  assert.match(result.output, /User rejected/);
  assert.equal(calls.length, 0);
});

test('auto-approved commands execute without emitting an approval card', async () => {
  const { loop, calls } = fixture();
  let approvalEmitted = false;
  loop.on('approval', () => { approvalEmitted = true; });
  assert.deepEqual(loop.setApprovalPolicy(42, { readFiles: true, editFiles: true, executeCommands: true, webFetch: false, mcp: false }),
    { readFiles: true, editFiles: true, executeCommands: true, webFetch: false, mcp: false });
  const result = await loop.toolBundle(42, 'default').run('execute_command', { command: 'npm test' });
  assert.equal(result.status, 'completed');
  assert.equal(approvalEmitted, false);
  assert.equal(calls.length, 1);
});

test('MCP and web bundles obey their independent auto-approve controls', async () => {
  const { loop } = fixture();
  const source = { definitions: [], has: () => true, run: async name => ({ status: 'completed', output: name }) };
  loop.setApprovalPolicy(42, { mcp: true });
  const automatic = await loop.guardBundle(42, source, 'mcp_tool').run('search_memory', {});
  assert.equal(automatic.output, 'search_memory');
  let request;
  loop.once('approval', value => { request = value; loop.resolveApproval(42, value.id, false); });
  const rejected = await loop.guardBundle(42, source, 'web_fetch').run('browse_web', {});
  assert.equal(request.action, 'web_fetch');
  assert.equal(rejected.status, 'rejected');
});

test('agent command execution stays paused until the approval response arrives', async () => {
  const { loop, calls } = fixture();
  let request;
  loop.once('approval', value => { request = value; });
  let settled = false;
  const pending = loop.toolBundle(42, 'default').run('execute_command', { command: 'npm test' }).then(result => { settled = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(settled, false);
  assert.equal(calls.length, 0);
  loop.resolveApproval(42, request.id, true);
  assert.equal((await pending).status, 'completed');
  assert.equal(calls.length, 1);
});

test('terminal failures return a recovery message instead of rejecting the agent loop', async () => {
  const terminalManager = { snapshot: () => ({ backend: 'local' }) };
  const commandExecution = { execute: async () => { throw new Error('Shell exited unexpectedly'); } };
  const loop = new AgentLoop({ terminalManager, commandExecution });
  loop.once('approval', value => loop.resolveApproval(7, value.id, true));
  const result = await loop.toolBundle(7, 'default').run('execute_command', { command: 'npm test' });
  assert.equal(result.status, 'failed');
  assert.equal(result.output, 'Tool execution failed or timed out: Shell exited unexpectedly. Please tell the user what happened.');
});

test('approval timeout returns a recovery message instead of hanging', async () => {
  const terminalManager = { snapshot: () => ({ backend: 'local' }) };
  const commandExecution = { execute: async () => assert.fail('Command must not run without approval.') };
  const loop = new AgentLoop({ terminalManager, commandExecution, approvalTimeoutMs: 15 });
  const result = await loop.toolBundle(7, 'default').run('execute_command', { command: 'npm test' });
  assert.equal(result.status, 'failed');
  assert.match(result.output, /Command approval timed out/);
});

test('ComfyUI tools are injected only when the configured service enables them', () => {
  const { loop } = fixture();
  const disabled = loop.toolBundle(42, 'default');
  assert.equal(disabled.definitions.some(item => item.function.name === 'generate_image'), false);
  const comfyTools = { toolBundle: workspaceId => ({
    definitions: [{ type: 'function', function: { name: 'generate_image', parameters: { type: 'object' } } }],
    prompt: 'Local image tools', has: name => name === 'generate_image', run: async () => ({ workspaceId })
  }) };
  const enabled = new AgentLoop({ terminalManager: { snapshot: () => ({ backend: 'local' }) }, commandExecution: { execute: async () => ({}) }, comfyTools }).toolBundle(42, 'default');
  assert.equal(enabled.definitions.some(item => item.function.name === 'generate_image'), true);
});

test('nonzero command exits report failure with the captured error', async () => {
  const loop = new AgentLoop({ terminalManager: { snapshot: () => ({ backend: 'local' }) },
    commandExecution: { execute: async () => ({ backend: 'local', exitCode: 1, output: 'Test failed' }) } });
  loop.setApprovalPolicy(1, { executeCommands: true });
  const result = await loop.executeCommand(1, { command: 'npm test' });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 1);
  assert.equal(result.output, 'Test failed');
});

test('cancelling a request releases approvals without clearing saved permissions', async () => {
  const { loop, calls } = fixture();
  loop.setApprovalPolicy(42, { readFiles: true });
  loop.once('approval', () => loop.cancelRequest(42));
  const result = await loop.executeCommand(42, { command: 'npm test' });
  assert.equal(result.status, 'rejected');
  assert.equal(calls.length, 0);
  assert.equal(loop.approvalPolicy(42).readFiles, true);
});

test('approval cannot execute in a different terminal after the tab changes', async () => {
  let terminalId = 'first';
  const loop = new AgentLoop({ terminalManager: { snapshot: () => ({ terminalId, backend: 'local' }) },
    commandExecution: { execute: async () => assert.fail('Must not execute after the tab changes.') } });
  loop.once('approval', request => { terminalId = 'second'; loop.resolveApproval(1, request.id, true); });
  const result = await loop.executeCommand(1, { command: 'npm test' });
  assert.equal(result.status, 'failed');
  assert.match(result.output, /terminal changed/);
});
