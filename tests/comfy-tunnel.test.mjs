import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { comfyTunnelArguments, ComfyTunnelService, normalizeComfyTunnel } from '../desktop/comfy-tunnel.mjs';

function childProcess() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.kill = () => queueMicrotask(() => child.emit('exit', 0));
  return child;
}

test('ComfyUI tunnel is loopback-only and uses noninteractive hardened SSH options', () => {
  const value = normalizeComfyTunnel({ alias: 'mini', localPort: 8188, remotePort: 8188 });
  assert.deepEqual(value, { alias: 'mini', localPort: 8188, remotePort: 8188 });
  const args = comfyTunnelArguments(value);
  assert.deepEqual(args.slice(-3), ['-L', '127.0.0.1:8188:127.0.0.1:8188', 'mini']);
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('ExitOnForwardFailure=yes'));
  assert.equal(args.includes('ClearAllForwardings=yes'), false);
  assert.throws(() => normalizeComfyTunnel({ alias: '-unsafe', localPort: 8188, remotePort: 8188 }), /valid saved SSH profile/);
});

test('ComfyUI tunnel starts independently and closes its SSH process', async () => {
  const calls = [];
  const child = childProcess();
  const service = new ComfyTunnelService({ sshExecutable: 'ssh.exe', startupDelayMs: 5, retryDelayMs: 5,
    spawnImpl: (executable, args, options) => { calls.push({ executable, args, options }); return child; } });
  const ready = await service.ensure({ alias: 'mini', localPort: 8188, remotePort: 8188 });
  assert.equal(ready.state, 'ready');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'ignore', 'pipe']);
  const stopped = await service.close();
  assert.equal(stopped.state, 'stopped');
});
