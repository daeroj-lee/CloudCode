import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codexChat, codexModels, buildCodexInput } from '../server/codex.mjs';
import { withCliImages } from '../server/cli-images.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XcAAAAASUVORK5CYII=';
const reference = { id: '12345678-abcd-4321-8123-123456789abc', name: 'Screenshot.png', mime: 'image/png', bytes: Buffer.from(png, 'base64').length, width: 1, height: 1 };
const body = { model: 'fixture-vision', messages: [{ role: 'user', content: 'Describe the screenshot.', attachments: [reference] }],
  resolveImage: () => ({ ...reference, dataUrl: `data:image/png;base64,${png}` }) };

function childProcess() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  return child;
}

function dependencies(t, onInput) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cloudcode cli images '));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const calls = [];
  return { workspace, calls, options: {
    resolveCliImpl: async () => ({ executable: 'fixture.exe', argsPrefix: [] }),
    prepareImpl: async () => ({ workspace, schema: path.join(workspace, 'schema.json') }),
    stopImpl: child => queueMicrotask(() => child.emit('close', 1)),
    spawnImpl: (_executable, args, options) => {
      const child = childProcess();
      let prompt = '';
      child.stdin.on('data', value => { prompt += value; });
      child.stdin.on('finish', () => {
        const files = args.flatMap((value, index) => value === '--image' ? [args[index + 1]] : []);
        for (const file of files) assert.equal(readFileSync(file).toString('base64'), png);
        const call = { args, options, prompt, files }; calls.push(call);
        queueMicrotask(() => onInput(child, call, calls.length));
      });
      return child;
    }
  } };
}

function reply(child, data) {
  child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(data) } }) + '\n');
  child.emit('close', 0);
}

test('Codex model discovery uses inputModalities metadata keyed by selectable model slug', async () => {
  const child = childProcess();
  child.stdin.on('data', value => {
    const request = JSON.parse(value);
    if (request.method === 'account/read') child.stdout.write(JSON.stringify({ id: request.id, result: { account: { type: 'chatgpt' } } }) + '\n');
    if (request.method === 'model/list') child.stdout.write(JSON.stringify({ id: request.id, result: { data: [
      { id: 'catalog-id-1', model: 'vision', inputModalities: ['text', 'image'] },
      { id: 'catalog-id-2', model: 'text', inputModalities: ['text'] },
      { id: 'catalog-id-3', model: 'unknown' },
      { id: 'hidden-id', model: 'hidden', hidden: true, inputModalities: ['image'] }
    ] } }) + '\n');
  });
  const result = await codexModels({ includeCapabilities: true }, undefined, {
    resolveCliImpl: async () => ({ executable: 'fixture.exe', argsPrefix: [] }),
    prepareImpl: async () => ({ workspace: tmpdir() }), spawnImpl: () => child,
    stopImpl: child => queueMicrotask(() => child.emit('close', 0))
  });
  assert.deepEqual(result.models, ['vision', 'text', 'unknown']);
  assert.equal(result.modelCapabilities.vision.imageInput, true);
  assert.equal(result.modelCapabilities.text.imageInputStatus, 'unsupported');
  assert.equal(result.modelCapabilities.unknown.imageInputStatus, 'unknown');
  assert.equal(result.modelCapabilities['catalog-id-1'], undefined);
});

test('Codex sends actual image files through repeated --image flags and cleans them after completion', async t => {
  const fixture = dependencies(t, child => reply(child, { content: 'Screenshot received.' }));
  const result = await codexChat({ ...body, messages: [{ ...body.messages[0], attachments: [reference, reference] }] }, undefined, fixture.options);
  assert.equal(result.content, 'Screenshot received.');
  const call = fixture.calls[0];
  assert.equal(call.files.length, 2);
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.ok(call.args.includes('read-only'));
  assert.deepEqual(call.args.slice(-2), ['--', '-']);
  assert.ok(call.prompt.includes('Describe the screenshot.'));
  assert.equal(call.prompt.includes(png), false);
  assert.deepEqual(readdirSync(fixture.workspace), []);
});

test('Codex follow-up and tool rounds continue to receive saved images', async t => {
  let toolCalls = 0;
  const fixture = dependencies(t, (child, _call, count) => reply(child, count === 1
    ? { tool_call: { name: 'read_file', arguments: { path: 'README.md' } } } : { content: 'Confirmed.' }));
  const agentTools = { definitions: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    has: name => name === 'read_file', run: async () => { toolCalls++; return { content: 'Readme' }; } };
  const messages = [...body.messages, { role: 'assistant', content: 'Seen.' }, { role: 'user', content: 'Check that against the README.' }];
  const result = await codexChat({ ...body, messages, agentTools }, undefined, fixture.options);
  assert.equal(result.content, 'Confirmed.');
  assert.equal(toolCalls, 1);
  assert.equal(fixture.calls.length, 2);
  for (const call of fixture.calls) assert.equal(call.files.length, 1);
  assert.ok(fixture.calls[1].prompt.includes('Readme'));
  assert.deepEqual(readdirSync(fixture.workspace), []);
});

test('Codex image staging cleans up after spawn errors, provider errors and cancellation', async t => {
  for (const mode of ['spawn', 'provider', 'cancel']) {
    const controller = new AbortController();
    const fixture = dependencies(t, child => {
      if (mode === 'spawn') child.emit('error', new Error('fixture launch failed'));
      if (mode === 'provider') { child.stderr.write('fixture provider failed'); child.emit('close', 1); }
      if (mode === 'cancel') controller.abort();
    });
    await assert.rejects(codexChat(body, controller.signal, fixture.options), /failed|cancelled/);
    assert.deepEqual(readdirSync(fixture.workspace), []);
  }
});

test('Codex missing images fail before launching a model and partial staging is removed', async t => {
  const fixture = dependencies(t, () => assert.fail('The model must not run.'));
  let reads = 0;
  await assert.rejects(codexChat({ ...body,
    messages: [{ ...body.messages[0], attachments: [reference, reference] }],
    resolveImage: () => { if (++reads === 2) throw new Error('Workspace image is missing'); return body.resolveImage(); }
  }, undefined, fixture.options), /image is missing/);
  assert.deepEqual(readdirSync(fixture.workspace), []);
  await assert.rejects(withCliImages({}, [reference], fixture.workspace, () => assert.fail('No resolver.')), /workspace storage/);
});

test('Codex image selection follows rolling context and does not serialize image bytes into text', () => {
  const messages = [];
  for (let index = 0; index < 9; index++) messages.push({ ...body.messages[0], content: `Image ${index}` }, { role: 'assistant', content: 'Seen.' });
  messages.push({ role: 'user', content: 'Compare the latest four.' });
  const result = buildCodexInput({ ...body, messages });
  assert.equal(result.images.length, 4);
  assert.ok(result.prompt.includes('Image 5'));
  assert.equal(result.prompt.includes('Image 4'), false);
  assert.equal(result.prompt.includes('data:image'), false);
});
