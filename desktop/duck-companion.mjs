import path from 'node:path';
import { companionLayout } from './companion-layout.mjs';

export function duckSettings(value = {}) {
  value = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { enabled: value.enabled === true, alwaysOnTop: value.alwaysOnTop !== false,
    character: value.character === 'orange-cat' ? 'orange-cat' : 'duck',
    scale: [0.8, 1, 1.2].includes(value.scale) ? value.scale : 1,
    position: value.position && [value.position.x, value.position.y].every(number => Number.isFinite(number) && Math.abs(number) < 100000)
      ? { x: Math.round(value.position.x), y: Math.round(value.position.y) } : null };
}

export function fitDuckBounds(bounds, area) {
  const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height);
  return { width, height, x: Math.round(Math.max(area.x, Math.min(bounds.x, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))) };
}

export function duckContext(value) {
  if (!value || typeof value.workspaceId !== 'string' || !/^(?:default|[a-f0-9-]{8,64})$/i.test(value.workspaceId)) throw new Error('Invalid companion workspace.');
  const text = (input, limit) => typeof input === 'string' ? input.slice(0, limit) : '';
  return { workspaceId: value.workspaceId, workspaceName: text(value.workspaceName, 80), model: text(value.model, 256), provider: text(value.provider, 80),
    busy: value.busy === true, canSend: value.canSend === true, approval: value.approval === true,
    notice: text(value.notice, 500), streaming: text(value.streaming, 8000), status: text(value.status, 500),
    messages: (Array.isArray(value.messages) ? value.messages : []).slice(-8).flatMap(message => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string'
      ? [{ role: message.role, content: message.content.slice(-6000), images: Array.isArray(message.attachments) ? Math.min(4, message.attachments.length) : 0 }] : []) };
}

export class DuckCompanion {
  constructor({ BrowserWindow, screen, Menu, directory, url, settings, onSave }) {
    Object.assign(this, { BrowserWindow, screen, Menu, directory, url, onSave });
    this.settings = duckSettings(settings);
    this.contexts = new Map(); this.owners = new Map(); this.ownerId = null;
    this.window = null; this.expanded = false; this.pending = null; this.error = '';
    this.anchor = this.settings.position ? { x: this.settings.position.x + 190, y: this.settings.position.y + 211 } : null;
    this.layout = null; this.dragOrigin = null;
    this.displayChanged = () => { if (this.window && !this.window.isDestroyed()) this.reflow(); };
    for (const event of ['display-metrics-changed', 'display-removed', 'display-added']) screen.on?.(event, this.displayChanged);
  }

  accepts(id) { return this.window && !this.window.isDestroyed() && this.window.webContents.id === id; }
  snapshot() { return { settings: this.settings, expanded: this.expanded, error: this.error,
    context: this.contexts.get(this.ownerId) || null, pending: Boolean(this.pending), layout: this.layout }; }
  broadcast() { if (this.window && !this.window.isDestroyed()) this.window.webContents.send('cloudcode-duck:state', this.snapshot()); }
  save(value) {
    const next = duckSettings(value);
    const resetPosition = this.settings.position && !next.position;
    this.onSave(next); this.settings = next;
    if (resetPosition) this.anchor = null;
    if (!next.enabled) this.close();
    else { this.show(); this.window.setAlwaysOnTop(next.alwaysOnTop); this.reflow(); }
    this.broadcast(); return this.settings;
  }
  focusOwner(id) {
    if (!this.contexts.has(id)) return;
    if (this.ownerId !== id) { this.clearPending(); this.error = ''; }
    this.ownerId = id; this.broadcast();
  }
  publish(owner, value) {
    const context = duckContext(value);
    if (this.pending?.ownerId === owner.webContents.id && this.contexts.get(owner.webContents.id)?.workspaceId !== context.workspaceId) this.clearPending();
    this.contexts.set(owner.webContents.id, context); this.owners.set(owner.webContents.id, owner);
    if (this.ownerId === null || owner.isFocused()) this.focusOwner(owner.webContents.id);
    if (this.pending?.ownerId === owner.webContents.id && (context.busy || context.notice !== this.pending.notice
      || (JSON.stringify(context.messages) !== this.pending.baseline && context.messages.some(message => message.role === 'user' && message.content === this.pending.text)))) this.clearPending();
    if (this.ownerId === owner.webContents.id) this.broadcast();
  }
  removeOwner(id) {
    this.contexts.delete(id); this.owners.delete(id);
    if (this.ownerId === id) { this.clearPending(); this.ownerId = this.contexts.keys().next().value ?? null; this.broadcast(); }
  }
  clearPending() { if (this.pending) clearTimeout(this.pending.timer); this.pending = null; }
  submit(value) {
    const context = this.contexts.get(this.ownerId), owner = this.owners.get(this.ownerId);
    if (!context || !owner || owner.isDestroyed()) throw new Error('Open a CloudCode workspace first.');
    if (value?.workspaceId !== context.workspaceId) throw new Error('The workspace changed. Review the current conversation and retry.');
    if (context.busy || this.pending) throw new Error('Wait for the current reply or stop it first.');
    if (!context.canSend) throw new Error('Choose a ready model in CloudCode. Check the image-input and provider settings.');
    if (typeof value.text !== 'string' || !value.text.trim() || Buffer.byteLength(value.text) > 8192) throw new Error('Enter a message up to 8 KiB.');
    this.error = '';
    this.pending = { ownerId: this.ownerId, text: value.text.trim(), baseline: JSON.stringify(context.messages), notice: context.notice,
      timer: setTimeout(() => { this.clearPending(); this.error = 'CloudCode did not accept the message. Open the workspace and retry.'; this.broadcast(); }, 5000) };
    this.pending.timer.unref?.();
    owner.webContents.send('cloudcode-duck:prompt', { text: value.text.trim(), workspaceId: context.workspaceId });
    this.broadcast(); return true;
  }
  openOwner() {
    const owner = this.owners.get(this.ownerId);
    if (!owner || owner.isDestroyed()) throw new Error('Open a CloudCode workspace first.');
    owner.webContents.send('cloudcode-menu-action', 'show-ai-assistant');
    if (owner.isMinimized()) owner.restore(); owner.show(); owner.focus();
  }
  stop() {
    const owner = this.owners.get(this.ownerId);
    if (owner && !owner.isDestroyed()) owner.webContents.send('cloudcode-duck:stop');
  }
  show() {
    if (this.window && !this.window.isDestroyed()) { this.window.showInactive(); return; }
    const area = this.screen.getPrimaryDisplay().workArea;
    this.anchor ||= { x: area.x + area.width - 30, y: area.y + area.height - 19 };
    this.expanded = false;
    this.reflow();
    const bounds = this.layout.bounds;
    const window = new this.BrowserWindow({ ...bounds, transparent: true, frame: false, resizable: false,
      backgroundColor: '#00000000', hasShadow: false, show: false, skipTaskbar: true, alwaysOnTop: this.settings.alwaysOnTop,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: true, preload: path.join(this.directory, 'duck-preload.cjs') } });
    this.window = window;
    const publishVisibility = () => { if (!window.isDestroyed()) window.webContents.send('cloudcode-window:visibility', window.isVisible() && !window.isMinimized()); };
    for (const event of ['show', 'hide', 'minimize', 'restore']) window.on(event, publishVisibility);
    window.webContents.on('did-finish-load', publishVisibility);
    window.setMenuBarVisibility(false);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('context-menu', (_event, params) => this.Menu.buildFromTemplate(params.isEditable || params.selectionText
      ? [...(params.misspelledWord ? [...params.dictionarySuggestions.slice(0, 5).map(label => ({ label, click: () => window.webContents.replaceMisspelling(label) })),
        ...(params.dictionarySuggestions.length ? [] : [{ label: 'No spelling suggestions', enabled: false }]), { type: 'separator' }] : []),
        { role: 'undo', enabled: params.isEditable }, { role: 'redo', enabled: params.isEditable }, { type: 'separator' },
        { role: 'cut', enabled: params.isEditable }, { role: 'copy' }, { role: 'paste', enabled: params.isEditable }, { role: 'selectAll' }]
      : [
      { label: 'Chat', click: () => this.expand(true) }, { label: 'Open CloudCode', click: () => this.openOwner() },
      { label: 'Always on top', type: 'checkbox', checked: this.settings.alwaysOnTop, click: item => this.save({ ...this.settings, alwaysOnTop: item.checked }) },
      { type: 'separator' }, { label: 'Hide companion', click: () => this.save({ ...this.settings, enabled: false }) }
    ]).popup({ window }));
    window.once('ready-to-show', () => { if (!window.isDestroyed()) { window.showInactive(); window.setIgnoreMouseEvents(true, { forward: true }); } });
    window.once('closed', () => { if (this.window === window) { this.window = null; this.expanded = false; } });
    const target = new URL(this.url); target.hash = ''; target.searchParams.set('companion', 'duck');
    window.loadURL(target.toString()).catch(() => { if (this.window === window && !window.isDestroyed()) { this.error = 'The desktop companion could not open. Try enabling it again.'; this.close(); } });
  }
  expand(open) {
    if (!this.window || this.window.isDestroyed() || this.expanded === open) return;
    this.expanded = open; this.reflow(); this.window.setIgnoreMouseEvents(false);
    if (open) { this.window.show(); this.window.focus(); }
    this.broadcast();
  }
  move(value) {
    if (!this.window || this.window.isDestroyed()) return;
    if (value?.drag === true && this.dragOrigin) {
      const cursor = this.screen.getCursorScreenPoint();
      value = { x: this.dragOrigin.anchor.x + cursor.x - this.dragOrigin.cursor.x, y: this.dragOrigin.anchor.y + cursor.y - this.dragOrigin.cursor.y };
    }
    if (![value?.x, value?.y].every(number => Number.isFinite(number) && Math.abs(number) < 100000)) return;
    this.anchor = { x: Math.round(value.x), y: Math.round(value.y) }; this.reflow();
  }
  beginDrag() {
    if (!this.window || this.window.isDestroyed()) return;
    this.dragOrigin = { cursor: this.screen.getCursorScreenPoint(), anchor: { ...this.anchor } };
  }
  reflow() {
    if (!this.anchor) {
      const area = this.screen.getPrimaryDisplay().workArea;
      this.anchor = { x: area.x + area.width - 30, y: area.y + area.height - 19 };
    }
    const display = this.screen.getDisplayMatching({ x: this.anchor.x - 1, y: this.anchor.y - 1, width: 1, height: 1 });
    const area = display.bounds || display.workArea;
    this.layout = companionLayout(this.anchor, this.settings, this.expanded, area, this.layout?.side);
    this.anchor = this.layout.anchor;
    if (this.window && !this.window.isDestroyed() && JSON.stringify(this.window.getBounds()) !== JSON.stringify(this.layout.bounds)) this.window.setBounds(this.layout.bounds);
    this.broadcast();
  }
  savePosition() {
    if (!this.window || this.window.isDestroyed()) return;
    this.dragOrigin = null;
    const next = { ...this.settings, position: { x: this.anchor.x - 190, y: this.anchor.y - 211 } };
    this.onSave(next); this.settings = next;
  }
  close() { this.clearPending(); if (this.window && !this.window.isDestroyed()) this.window.close(); }
  dispose() {
    this.close();
    for (const event of ['display-metrics-changed', 'display-removed', 'display-added']) this.screen.removeListener?.(event, this.displayChanged);
  }
}
