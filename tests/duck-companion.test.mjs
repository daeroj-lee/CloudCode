import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DuckCompanion, duckContext, duckSettings, fitDuckBounds } from '../desktop/duck-companion.mjs';

class Window extends EventEmitter {
  constructor(options = {}) {
    super(); this.options = options; this.bounds = { x: options.x || 0, y: options.y || 0, width: options.width || 1440, height: options.height || 900 }; this.destroyed = false;
    this.webContents = new EventEmitter(); this.webContents.id = ++Window.sequence; this.sent = [];
    this.webContents.send = (channel, value) => this.sent.push({ channel, value }); this.webContents.setWindowOpenHandler = value => { this.openHandler = value; };
  }
  isDestroyed() { return this.destroyed; }
  isFocused() { return this.focused || false; }
  isMinimized() { return false; }
  setMenuBarVisibility() {}
  setAlwaysOnTop(value) { this.onTop = value; }
  setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
  showInactive() { this.visible = true; }
  show() { this.visible = true; }
  focus() { this.focused = true; }
  getBounds() { return this.bounds; }
  setBounds(value) { this.bounds = value; }
  async loadURL(url) { this.url = url; }
  close() { this.destroyed = true; this.emit('closed'); }
}
Window.sequence = 0;
function fixture() {
  const saved = [];
  const screen = { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 }, bounds: { x: 0, y: 0, width: 1440, height: 940 } }), getDisplayMatching: () => screen.getPrimaryDisplay() };
  const companion = new DuckCompanion({ BrowserWindow: Window, screen, Menu: { buildFromTemplate: () => ({ popup() {} }) },
    directory: 'desktop', url: 'http://127.0.0.1:43127/#token=secret', settings: {}, onSave: value => saved.push(value) });
  const owner = new Window();
  const context = { workspaceId: 'default', workspaceName: 'Default', model: 'fixture', provider: 'Ollama', canSend: true, messages: [] };
  companion.publish(owner, context);
  return { companion, owner, context, saved };
}

test('companion settings and monitor bounds handle invalid or disconnected display positions', () => {
  assert.deepEqual(duckSettings(null), duckSettings());
  assert.deepEqual(duckSettings({ scale: 999, character: '../untrusted', position: { x: NaN, y: 1 } }), { enabled: false, alwaysOnTop: true, character: 'duck', scale: 1, position: null });
  assert.deepEqual(fitDuckBounds({ x: -5000, y: 3000, width: 380, height: 580 }, { x: -1440, y: 0, width: 1440, height: 900 }), { x: -1440, y: 320, width: 380, height: 580 });
});

test('character switches persist and update the existing window without losing chat or placement', () => {
  const { companion, context, saved } = fixture();
  companion.save({ enabled: true, position: { x: 20, y: 30 } });
  companion.expand(true);
  const window = companion.window, anchor = { ...companion.anchor };
  companion.save({ ...companion.settings, character: 'orange-cat' });
  assert.equal(companion.window, window);
  assert.equal(companion.snapshot().expanded, true);
  assert.equal(companion.snapshot().context.workspaceId, context.workspaceId);
  assert.deepEqual(companion.anchor, anchor);
  assert.equal(saved.at(-1).character, 'orange-cat');
  assert.equal(window.sent.at(-1).value.settings.character, 'orange-cat');
  assert.equal(duckSettings(saved.at(-1)).character, 'orange-cat');
  companion.save({ ...companion.settings, character: 'duck' });
  assert.equal(window.sent.at(-1).value.settings.character, 'duck');
  companion.close();
});

test('floating window has a restricted preload, no launch token, and closes independently', () => {
  const { companion, saved } = fixture();
  companion.save({ enabled: true, scale: 1.2 });
  const window = companion.window;
  assert.equal(window.options.transparent, true);
  assert.equal(window.options.frame, false);
  assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.match(window.options.webPreferences.preload, /duck-preload.cjs$/);
  assert.equal(new URL(window.url).hash, '');
  assert.equal(new URL(window.url).searchParams.get('companion'), 'duck');
  companion.expand(true); assert.equal(companion.window.getBounds().width, 380);
  companion.save({ ...companion.settings, enabled: false });
  assert.equal(window.isDestroyed(), true);
  assert.equal(companion.window, null);
  assert.equal(saved.at(-1).enabled, false);
});

test('companion routes prompts to the current workspace and rejects stale or duplicate submissions', () => {
  const { companion, owner, context } = fixture();
  assert.throws(() => companion.submit({ workspaceId: '12345678-abcd', text: 'hello' }), /workspace changed/);
  companion.submit({ workspaceId: 'default', text: ' hello ' });
  assert.deepEqual(owner.sent.at(-1), { channel: 'cloudcode-duck:prompt', value: { workspaceId: 'default', text: 'hello' } });
  assert.throws(() => companion.submit({ workspaceId: 'default', text: 'duplicate' }), /current reply/);
  companion.publish(owner, { ...context, busy: true }); assert.equal(companion.pending, null);
  assert.throws(() => companion.submit({ workspaceId: 'default', text: 'duplicate' }), /current reply/);
  companion.publish(owner, context);
  companion.submit({ workspaceId: 'default', text: 'next' });
  companion.close(); assert.equal(companion.pending, null);
});

test('workspace focus follows CloudCode windows and losing the owner clears the displayed context', () => {
  const { companion, owner, context } = fixture();
  const other = new Window();
  companion.publish(other, { ...context, workspaceId: '12345678-abcd', workspaceName: 'Other' });
  assert.equal(companion.snapshot().context.workspaceId, 'default');
  companion.focusOwner(other.webContents.id);
  companion.submit({ workspaceId: '12345678-abcd', text: 'only to Other' });
  assert.equal(other.sent.at(-1).channel, 'cloudcode-duck:prompt');
  assert.equal(owner.sent.length, 0);
  companion.removeOwner(other.webContents.id);
  assert.equal(companion.pending, null);
  assert.equal(companion.snapshot().context.workspaceId, 'default');
  companion.removeOwner(owner.webContents.id); assert.equal(companion.snapshot().context, null);
});

test('companion does not forward ready-blocked requests or leak structured tool or image data', () => {
  const { companion, owner, context } = fixture();
  companion.publish(owner, { ...context, canSend: false });
  assert.throws(() => companion.submit({ workspaceId: 'default', text: 'run it' }), /ready model/);
  assert.throws(() => duckContext({ workspaceId: '../escape' }), /Invalid companion workspace/);
  const result = duckContext({ ...context, reasoning: 'private', messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'x'.repeat(7000), attachments: [{ dataUrl: 'image bytes' }] }] });
  assert.equal(result.reasoning, undefined);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].content.length, 6000);
  assert.equal(result.messages[0].images, 1);
  assert.equal(JSON.stringify(result).includes('image bytes'), false);
});

test('fast replies acknowledge a pending request without requiring an observed busy frame', () => {
  const { companion, owner, context } = fixture();
  companion.submit({ workspaceId: 'default', text: 'fast reply' });
  companion.publish(owner, { ...context, messages: [{ role: 'user', content: 'fast reply' }, { role: 'assistant', content: 'Done' }] });
  assert.equal(companion.pending, null);
  assert.equal(companion.snapshot().error, '');
  companion.openOwner();
  assert.deepEqual(owner.sent.at(-1), { channel: 'cloudcode-menu-action', value: 'show-ai-assistant' });
});
