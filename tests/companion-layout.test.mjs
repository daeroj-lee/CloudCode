import test from 'node:test';
import assert from 'node:assert/strict';
import { companionLayout } from '../desktop/companion-layout.mjs';
import { DuckCompanion } from '../desktop/duck-companion.mjs';
import { EventEmitter } from 'node:events';

const settings = { character: 'orange-cat', scale: 1 };
const area = { x: 0, y: 0, width: 1440, height: 900 };
const worldPet = layout => ({ x: layout.bounds.x + layout.pet.x, y: layout.bounds.y + layout.pet.y, width: layout.pet.width, height: layout.pet.height });
const inside = (rect, display) => {
  assert.ok(rect.x >= display.x && rect.y >= display.y);
  assert.ok(rect.x + rect.width <= display.x + display.width);
  assert.ok(rect.y + rect.height <= display.y + display.height);
};

test('chat opens below the pet at the top and above it at the bottom without moving the pet', () => {
  for (const [anchor, side] of [[{ x: 1300, y: 140 }, 'below'], [{ x: 1300, y: 870 }, 'above']]) {
    const closed = companionLayout(anchor, settings, false, area);
    const open = companionLayout(anchor, settings, true, area);
    const reclosed = companionLayout(open.anchor, settings, false, area, open.side);
    assert.equal(open.side, side);
    assert.deepEqual(worldPet(closed), worldPet(open));
    assert.deepEqual(worldPet(closed), worldPet(reclosed));
    inside(open.bounds, area);
    assert.ok(open.chat.height >= 350);
  }
});

test('chat aligns inward at left and right edges, including negative-coordinate monitors', () => {
  for (const display of [area, { x: -1920, y: -300, width: 1920, height: 1080 }]) {
    for (const x of [display.x + 110, display.x + display.width - 10]) {
      const layout = companionLayout({ x, y: display.y + 500 }, settings, true, display);
      inside(layout.bounds, display);
      inside(worldPet(layout), display);
      assert.equal(layout.chat.width, 366);
    }
  }
});

test('position clamps to remaining displays and panel adapts to smaller work areas', () => {
  const display = { x: 100, y: 50, width: 320, height: 600 };
  for (const anchor of [{ x: -8000, y: -9000 }, { x: 9000, y: 7000 }]) {
    const layout = companionLayout(anchor, { ...settings, scale: 1.2 }, true, display);
    inside(layout.bounds, display);
    inside(worldPet(layout), display);
    assert.equal(layout.chat.width, 306);
    assert.ok(layout.chat.height > 200);
  }
});

test('placement hysteresis avoids flipping around the midpoint but yields at the screen edge', () => {
  const first = companionLayout({ x: 700, y: 500 }, settings, true, area, 'above');
  const nearby = companionLayout({ x: 700, y: 498 }, settings, true, area, first.side);
  assert.equal(nearby.side, first.side);
  const top = companionLayout({ x: 700, y: 130 }, settings, true, area, first.side);
  assert.equal(top.side, 'below');
});

test('all pet sizes retain the same anchor and remain separate from their chat', () => {
  for (const character of ['duck', 'orange-cat']) for (const scale of [.8, 1, 1.2]) {
    const layout = companionLayout({ x: 900, y: 800 }, { character, scale }, true, area);
    assert.deepEqual(layout.anchor, { x: 900, y: 800 });
    const pet = worldPet(layout);
    const chat = { ...layout.chat, x: layout.bounds.x + layout.chat.x, y: layout.bounds.y + layout.chat.y };
    assert.ok(chat.y + chat.height < pet.y || pet.y + pet.height < chat.y);
    inside(layout.bounds, area);
  }
});

test('cat keeps its artwork anchor while reserving a lower status band', () => {
  const cat = companionLayout({ x: 900, y: 700 }, settings, false, area);
  const duck = companionLayout({ x: 900, y: 700 }, { character: 'duck', scale: 1 }, false, area);
  assert.deepEqual(cat.anchor, { x: 900, y: 700 });
  assert.equal(cat.pet.baseHeight, 210);
  assert.equal(duck.pet.baseHeight, 160);
  assert.ok(cat.pet.height > Math.ceil(160 * cat.pet.scale));
  assert.equal(worldPet(cat).y + Math.ceil(160 * cat.pet.scale), cat.anchor.y);
});

test('native cursor drag remains stable through window expansion and display scale changes', () => {
  const screen = new EventEmitter();
  let cursor = { x: 200, y: 300 }, display = area;
  screen.getPrimaryDisplay = () => ({ workArea: display });
  screen.getDisplayMatching = () => ({ workArea: display });
  screen.getCursorScreenPoint = () => cursor;
  const saved = [];
  const manager = new DuckCompanion({ BrowserWindow: class {}, screen, settings, onSave: value => saved.push(value) });
  let bounds = {};
  manager.window = { isDestroyed: () => false, getBounds: () => bounds, setBounds: value => { bounds = value; }, setIgnoreMouseEvents() {}, show() {}, focus() {}, close() {}, webContents: { send() {} } };
  manager.anchor = { x: 900, y: 800 }; manager.reflow(); manager.beginDrag();
  manager.expand(true);
  cursor = { x: 240, y: 320 }; manager.move({ drag: true });
  assert.deepEqual(manager.anchor, { x: 940, y: 820 });
  manager.savePosition();
  assert.deepEqual(saved.at(-1).position, { x: 750, y: 609 });
  display = { x: 0, y: 0, width: 800, height: 600 };
  screen.emit('display-metrics-changed'); inside(manager.layout.bounds, display);
  manager.dispose();
  assert.equal(screen.listenerCount('display-metrics-changed'), 0);
  assert.equal(screen.listenerCount('display-removed'), 0);
});
