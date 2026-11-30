import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { agentSshArguments, CommandExecutionService } from '../desktop/command-execution-service.mjs';

class FakeChild extends EventEmitter {
  pid = 1234;
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  killCalls = [];
  kill(signal) { this.killCalls.push(signal); }
}

function fixture() {
  const calls = [];
  const output = [];
  const spawnImpl = (executable, args, options) => {
    const child = new FakeChild();
    calls.push({ executable, args, options, child });
    return child;
  };
  const service = new CommandExecutionService({ spawnImpl, localExecutable: 'powershell.exe', sshExecutable: 'ssh.exe', cwd: 'C:\\Users\\test',
    env: {}, emitData: (windowId, data) => output.push({ windowId, data }) });
  return { service, calls, output };
}

test('local agent commands use a separate non-interactive process and structured exit event', async () => {
  const { service, calls, output } = fixture();
  const resultPromise = service.execute(7, { backend: 'local', alias: '' }, 'npm test', { timeoutMs: 5000 });
  const call = calls[0];
  assert.equal(call.executable, 'powershell.exe');
  assert.equal(call.options.shell, false);
  assert.equal(call.options.env.CI, '1');
  assert.deepEqual(call.args.slice(-2), ['-Command', 'npm test']);
  call.child.stdout.write('tests passed\n');
  call.child.emit('close', 0);
  const result = await resultPromise;
  assert.deepEqual(result, { backend: 'local', alias: '', exitCode: 0, output: 'tests passed\n', outputTruncated: false, totalOutputChars: 13 });
  assert.match(output.map(item => item.data).join(''), /Command exited with code 0/);
});

test('SSH agent commands use the active alias without a terminal completion marker', async () => {
  const { service, calls } = fixture();
  const resultPromise = service.execute(8, { backend: 'ssh', alias: 'mini' }, 'pm2 status', { timeoutMs: 5000 });
  const call = calls[0];
  assert.equal(call.executable, 'ssh.exe');
  assert.equal(call.args.at(-2), 'mini');
  assert.equal(call.args.at(-1), 'pm2 status');
  assert.equal(call.args.includes('BatchMode=yes'), true);
  assert.equal(call.args.some(value => value.includes('CLOUDCODE_AGENT')), false);
  call.child.stderr.write('warning\n');
  call.child.emit('close', 1);
  const result = await resultPromise;
  assert.equal(result.exitCode, 1);
  assert.equal(result.output, 'warning\n');
});

test('cancelling a command releases the waiting agent immediately', async () => {
  const { service } = fixture();
  const resultPromise = service.execute(9, { backend: 'ssh', alias: 'mini' }, 'python main.py', { timeoutMs: 5000 });
  assert.equal(service.cancel(9), true);
  await assert.rejects(resultPromise, /interrupted by the user/);
  assert.equal(service.cancel(9), false);
});

test('task cancellation holds the execution slot until the process has closed', async () => {
  const { service, calls } = fixture();
  const result = service.execute(11, { backend: 'ssh', alias: 'mini', task: true }, 'echo task', { timeoutMs: 5000 });
  const rejected = assert.rejects(result, /interrupted by the user/);
  assert.equal(service.cancel(11), true);
  assert.throws(() => service.execute(11, { backend: 'ssh', alias: 'mini', task: true }, 'echo next'), /already running/);
  calls[0].child.emit('close', 1);
  await rejected;
  assert.equal(service.cancel(11), false);
});

test('SSH execution rejects option injection through an alias', () => {
  assert.throws(() => agentSshArguments('-oProxyCommand=bad', 'pwd'), /Invalid SSH alias/);
});

test('agent tools can send bounded data through stdin without placing it in command arguments', async () => {
  const { service, calls } = fixture();
  let input = '';
  const resultPromise = service.execute(10, { backend: 'ssh', alias: 'mini' }, 'python3 tool.py', { timeoutMs: 5000, input: '{"content":"secret"}' });
  calls[0].child.stdin.setEncoding('utf8');
  calls[0].child.stdin.on('data', value => { input += value; });
  await new Promise(resolve => calls[0].child.stdin.on('end', resolve));
  assert.equal(input, '{"content":"secret"}');
  assert.equal(calls[0].args.at(-1), 'python3 tool.py');
  calls[0].child.emit('close', 0);
  await resultPromise;
});
