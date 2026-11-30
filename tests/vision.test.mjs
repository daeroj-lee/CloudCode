import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { ImageAttachmentStore, imageInputBytes } from '../desktop/image-attachments.mjs';
import { saveWorkspaceChat, loadWorkspaceChat, deleteWorkspaceData } from '../desktop/workspace-chat.mjs';
import { rollingContext } from '../server/chat-context.mjs';
import { chat, chatStream, listModels } from '../server/ollama.mjs';
import { freeApiChat, freeApiChatStream } from '../server/free-api.mjs';
import { createCompanion } from '../server/app.mjs';
import { modelCapabilities } from '../server/model-capabilities.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XcAAAAASUVORK5CYII=';
const dataUrl = `data:image/png;base64,${png}`;
const response = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

function fixtureStore(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'cloudcode-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const normalize = data => ({ data, thumbnail: data, mime: 'image/png', width: 1, height: 1 });
  const store = new ImageAttachmentStore({ root, normalize });
  const reference = store.add('default', { name: 'Screenshot.png', dataUrl });
  const body = { model: 'fixture-vision', url: 'http://127.0.0.1:11434', service: 'groq',
    messages: [{ role: 'user', content: 'Describe this screenshot.', attachments: [reference] }], resolveImage: id => store.read('default', id) };
  return { root, store, reference, body };
}

test('image capability differentiates supported, unsupported and unknown', () => {
  assert.equal(modelCapabilities({ capabilities: ['completion', 'vision'] }).imageInputStatus, 'supported');
  assert.equal(modelCapabilities({ input_modalities: ['text'] }).imageInputStatus, 'unsupported');
  assert.equal(modelCapabilities({ capabilities: ['completion'] }).imageInputStatus, 'unsupported');
  assert.equal(modelCapabilities({ id: 'qwen3.8:latest' }).imageInputStatus, 'unknown');
  assert.equal(modelCapabilities({ id: 'fixture', architecture: { modality: 'text+image->text' } }).imageInputStatus, 'supported');
});

test('Ollama fetch enriches tags with show capabilities and reuses digest-scoped metadata', async () => {
  let calls = 0;
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/api/tags')) return response({ models: [{ name: 'vision', digest: 'a' }, { name: 'text', digest: 'b' }, { name: 'unknown', digest: 'c' }] });
    calls++;
    const model = JSON.parse(options.body).model;
    if (model === 'unknown') throw new Error('Metadata unavailable');
    return response({ capabilities: model === 'vision' ? ['completion', 'vision'] : ['completion'] });
  };
  const body = { url: 'http://127.0.0.1:19001', includeCapabilities: true };
  const result = await listModels(body, undefined, fetchImpl);
  assert.equal(result.modelCapabilities.vision.imageInput, true);
  assert.equal(result.modelCapabilities.text.imageInputStatus, 'unsupported');
  assert.equal(result.modelCapabilities.unknown.imageInputStatus, 'unknown');
  await listModels(body, undefined, fetchImpl);
  assert.equal(calls, 4);
});

test('workspace history persists image references without embedding image bytes and isolates workspaces', t => {
  const { root, store, reference, body } = fixtureStore(t);
  saveWorkspaceChat(root, 'default', { messages: body.messages, usage: {} });
  const loaded = loadWorkspaceChat(root, 'default');
  assert.deepEqual(loaded.messages[0].attachments, [reference]);
  const savedJson = readFileSync(path.join(root, 'workspaces', 'default', 'chat-history.json'), 'utf8');
  assert.equal(savedJson.includes('data:image'), false);
  assert.equal(store.read('default', reference.id).dataUrl, dataUrl);
  assert.throws(() => store.read('12345678-abcd', reference.id), /missing or unreadable/);
  assert.throws(() => store.read('default', '../secret'), /Invalid image attachment/);
  assert.throws(() => store.add('../escape', { dataUrl }), /Invalid image workspace/);
  const remote = store.add('12345678-abcd', { dataUrl });
  deleteWorkspaceData(root, '12345678-abcd');
  assert.equal(existsSync(path.join(root, 'workspaces', '12345678-abcd', 'attachments', remote.id + '.image')), false);
});

test('image upload rejects non-images, mismatched MIME types, oversized data and extra reference fields', t => {
  const { body } = fixtureStore(t);
  assert.throws(() => imageInputBytes('data:image/svg+xml;base64,PHN2Zz4='), /Only PNG/);
  assert.throws(() => imageInputBytes('data:image/jpeg;base64,' + png), /declared image format/);
  assert.throws(() => imageInputBytes('data:image/png;base64,' + 'A'.repeat(14 * 1024 * 1024)), /10 MiB/);
  const messages = structuredClone(body.messages);
  messages[0].attachments[0].dataUrl = 'untrusted';
  const result = rollingContext({ role: 'system', content: 'Rules' }, messages);
  assert.equal(result[1].attachments[0].dataUrl, undefined);
});

test('rolling context budgets image references separately and retains newest complete turns', t => {
  const { reference } = fixtureStore(t);
  const messages = [];
  for (let i = 0; i < 9; i++) messages.push({ role: 'user', content: `Image ${i}`, attachments: [reference] }, { role: 'assistant', content: 'Seen.' });
  messages.push({ role: 'user', content: 'Compare the latest images.' });
  const context = rollingContext({ role: 'system', content: 'Keep instructions' }, messages);
  assert.equal(context[0].content, 'Keep instructions');
  assert.equal(context[1].content, 'Image 5');
  assert.equal(context.at(-1).content, 'Compare the latest images.');
  assert.equal(context.reduce((count, message) => count + (message.attachments?.length || 0), 0), 4);
});

test('Ollama receives base64 image bytes and follow-up requests preserve previous images', async t => {
  const { body } = fixtureStore(t);
  const requests = [];
  const fetchImpl = async (_url, options) => { requests.push(JSON.parse(options.body)); return response({ message: { content: 'A screenshot.' } }); };
  await chat(body, undefined, fetchImpl);
  await chat({ ...body, messages: [...body.messages, { role: 'assistant', content: 'A screenshot.' }, { role: 'user', content: 'What does it say?' }] }, undefined, fetchImpl);
  for (const request of requests) {
    assert.deepEqual(request.messages[1].images, [png]);
    assert.equal(request.messages[1].attachments, undefined);
  }
  assert.equal(requests[1].messages.at(-1).content, 'What does it say?');
});

test('compatible APIs receive structured image_url input while text-only messages stay strings', async t => {
  const { body } = fixtureStore(t);
  let sent;
  await freeApiChat(body, undefined, async (_url, options) => {
    sent = JSON.parse(options.body);
    return response({ choices: [{ message: { content: 'A screenshot.' } }] });
  }, { GROQ_API_KEY: 'fixture' });
  assert.equal(typeof sent.messages[0].content, 'string');
  assert.deepEqual(sent.messages[1].content, [{ type: 'text', text: 'Describe this screenshot.' }, { type: 'image_url', image_url: { url: dataUrl } }]);
  assert.equal(sent.messages[1].attachments, undefined);
});

test('streaming providers route image inputs and return streamed final text', async t => {
  const { body } = fixtureStore(t);
  const ollama = await chatStream(body, undefined, () => {}, async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body).messages[1].images, [png]);
    return new Response(JSON.stringify({ message: { content: 'Visible screenshot' }, done: true }) + '\n');
  });
  assert.equal(ollama.content, 'Visible screenshot');
  const compatible = await freeApiChatStream(body, undefined, () => {}, async (_url, options) => {
    assert.equal(JSON.parse(options.body).messages[1].content[1].image_url.url, dataUrl);
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Visible screenshot' } }] }) + '\n\ndata: [DONE]\n\n');
  }, { GROQ_API_KEY: 'fixture' });
  assert.equal(compatible.content, 'Visible screenshot');
});

test('missing workspace images fail visibly before contacting the model', async t => {
  const { store, reference, body } = fixtureStore(t);
  await assert.rejects(chat({ ...body, resolveImage: id => store.read('12345678-abcd', id) }, undefined,
    async () => assert.fail('The provider must not be called')), /missing or unreadable/);
  await assert.rejects(chat({ ...body, messages: [{ role: 'user', content: 'Image', attachments: [{ ...reference, id: '../../secret' }] }] }), /Invalid image attachment/);
});

test('companion rejects image input for CLI routes and unavailable desktop storage', async t => {
  const { body } = fixtureStore(t);
  const { server } = createCompanion({ token: 'fixture-token' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const options = { method: 'POST', headers: { Authorization: 'Bearer fixture-token', Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, workspaceId: 'default' }) };
  const cli = await fetch(origin + '/api/antigravity/chat', options);
  assert.match((await cli.json()).error, /Antigravity native headless mode accepts text only/);
  const noStorage = await fetch(origin + '/api/ollama/chat', options);
  assert.match((await noStorage.json()).error, /active desktop workspace/);
});
