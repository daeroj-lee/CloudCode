import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComfyClient, comfyBaseUrl, comfyConnectionError } from '../desktop/comfy-client.mjs';

class FixtureSocket extends EventTarget {
  static current;
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    FixtureSocket.current = this;
    queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
  }
  sendEvent(type, data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, data }) })); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
}

test('ComfyUI URL is strictly local and has no credentials or path', () => {
  assert.equal(comfyBaseUrl(), 'http://127.0.0.1:8188');
  assert.equal(comfyBaseUrl('http://localhost:8188'), 'http://localhost:8188');
  for (const value of ['https://127.0.0.1:8188', 'http://192.168.1.8:8188', 'http://user:pass@127.0.0.1:8188', 'http://127.0.0.1:8188/api', 'http://127.0.0.1:8188?x=1']) assert.throws(() => comfyBaseUrl(value));
});

test('turns low-level ComfyUI connection failures into recovery guidance', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-comfy-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const refused = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  assert.match(comfyConnectionError(refused, 'http://127.0.0.1:8188').message, /Start or install ComfyUI/);
  const client = new ComfyClient({ dataRoot: root, fetchImpl: async () => { throw refused; }, WebSocketImpl: FixtureSocket });
  await assert.rejects(client.status(), /Cannot reach ComfyUI at http:\/\/127\.0\.0\.1:8188/);
});

test('queues one workflow, tracks only its prompt, and saves history output locally', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-comfy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const steps = [];
  let queued, historyReads = 0;
  const fetchImpl = async (url, options) => {
    const target = new URL(url);
    if (target.pathname === '/prompt') {
      queued = JSON.parse(options.body);
      assert.equal(FixtureSocket.current.readyState, 1);
      setTimeout(() => {
        const ws = FixtureSocket.current;
        ws.sendEvent('progress', { prompt_id: 'another-job', value: 20, max: 20 });
        ws.sendEvent('executing', { prompt_id: 'another-job', node: null });
        ws.sendEvent('execution_start', { prompt_id: queued.prompt_id });
        ws.sendEvent('progress', { prompt_id: queued.prompt_id, value: 12, max: 20 });
        ws.sendEvent('executed', { prompt_id: queued.prompt_id, node: '9' });
        ws.sendEvent('executing', { prompt_id: queued.prompt_id, node: null });
      }, 5);
      return new Response(JSON.stringify({ prompt_id: queued.prompt_id, number: 0 }), { status: 200 });
    }
    if (target.pathname.startsWith('/history/')) {
      historyReads++;
      return new Response(JSON.stringify(historyReads === 1 ? {} : { [queued.prompt_id]: { outputs: { 9: { images: [{ filename: 'result.png', subfolder: '', type: 'output' }] } } } }), { status: 200 });
    }
    if (target.pathname === '/view') {
      assert.equal(target.searchParams.get('filename'), 'result.png');
      return new Response(Uint8Array.from([137, 80, 78, 71, 1, 2]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const client = new ComfyClient({ dataRoot: root, fetchImpl, WebSocketImpl: FixtureSocket });
  const result = await client.runWorkflow({ workflow: { 1: { class_type: 'SaveImage', inputs: {} } }, workspaceId: 'default', onProgress: step => steps.push(step) });
  assert.equal(queued.client_id, new URL(FixtureSocket.current.url).searchParams.get('clientId'));
  assert.equal(queued.prompt_id, result.promptId);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].kind, 'image');
  assert.deepEqual([...readFileSync(result.filePath)], [137, 80, 78, 71, 1, 2]);
  assert.equal(steps.find(step => step.stage === 'progress')?.percent, 60);
  assert.deepEqual(steps.filter(step => step.stage === 'complete').map(step => step.count), [1]);
  assert.equal(historyReads, 2);
});

test('surfaces execution errors and never downloads a failed output', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-comfy-error-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let viewRequested = false;
  const fetchImpl = async (url, options) => {
    const target = new URL(url);
    if (target.pathname === '/prompt') {
      const { prompt_id } = JSON.parse(options.body);
      setTimeout(() => {
        FixtureSocket.current.sendEvent('execution_error', { prompt_id, exception_message: 'Missing checkpoint' });
        FixtureSocket.current.sendEvent('executing', { prompt_id, node: null });
      }, 5);
      return new Response(JSON.stringify({ prompt_id }), { status: 200 });
    }
    if (target.pathname === '/view') viewRequested = true;
    throw new Error(`Unexpected request: ${url}`);
  };
  const client = new ComfyClient({ dataRoot: root, fetchImpl, WebSocketImpl: FixtureSocket });
  await assert.rejects(client.runWorkflow({ workflow: { 1: { class_type: 'SaveImage', inputs: {} } }, workspaceId: 'default' }), /Missing checkpoint/);
  assert.equal(viewRequested, false);
});
