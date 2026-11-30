import test from 'node:test';
import assert from 'node:assert/strict';
import { appendTerminalLines, boundedTerminalContext, filterByQuery, normalizePanelSizes, normalizePresets, resizePanelSizes, validLayout } from '../src/workspace-settings.js';

const layout = { explorer: 'left', editor: 'center', assistant: 'right', terminal: 'bottom' };

test('validates complete one-panel-per-position layouts', () => {
  assert.equal(validLayout(layout), true);
  assert.equal(validLayout({ ...layout, terminal: 'right' }), false);
  assert.equal(validLayout({ ...layout, assistant: 'floating' }), false);
});

test('normalizes panel dimensions within usable limits', () => {
  assert.deepEqual(normalizePanelSizes({ leftWidth: 120, rightWidth: 900, bottomHeight: 900 }), { leftWidth: 140, rightWidth: 480, bottomHeight: 420 });
  assert.deepEqual(normalizePanelSizes({}), { leftWidth: 280, rightWidth: 280, bottomHeight: 192 });
  assert.deepEqual(normalizePanelSizes({ sideWidth: 330, bottomHeight: 200 }), { leftWidth: 330, rightWidth: 330, bottomHeight: 200 });
});

test('resizes left, right, and bottom panels from pointer movement', () => {
  const start = { leftWidth: 280, rightWidth: 300, bottomHeight: 192 };
  assert.deepEqual(resizePanelSizes(start, 'left', 40, 0), { leftWidth: 320, rightWidth: 300, bottomHeight: 192 });
  assert.deepEqual(resizePanelSizes(start, 'right', -40, 0), { leftWidth: 280, rightWidth: 340, bottomHeight: 192 });
  assert.deepEqual(resizePanelSizes(start, 'bottom', 0, -40), { leftWidth: 280, rightWidth: 300, bottomHeight: 232 });
  assert.deepEqual(resizePanelSizes(start, 'bottom', 0, 1000), { leftWidth: 280, rightWidth: 300, bottomHeight: 140 });
});

test('keeps only unique valid workspace presets', () => {
  const presets = normalizePresets([
    { name: ' Coding ', layout, hiddenPanels: ['terminal', 'unknown'], sizes: { leftWidth: 320, rightWidth: 300, bottomHeight: 220 } },
    { name: 'coding', layout, hiddenPanels: [] },
    { name: 'broken', layout: { ...layout, terminal: 'left' }, hiddenPanels: [] }
  ]);
  assert.deepEqual(presets, [{ name: 'Coding', layout, hiddenPanels: ['terminal'], sizes: { leftWidth: 320, rightWidth: 300, bottomHeight: 220 } }]);
});

test('filters visible metadata case-insensitively', () => {
  const hosts = [{ name: 'Mini-Dev' }, { name: 'Home-Lab' }];
  assert.deepEqual(filterByQuery(hosts, 'HOME', host => host.name), [{ name: 'Home-Lab' }]);
  assert.equal(filterByQuery(hosts, 'missing', host => host.name).length, 0);
});

test('terminal context preserves early and recent output while bounding model input', () => {
  const lines = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`);
  const context = boundedTerminalContext(lines, { maxLines: 30, maxChars: 10000 });
  assert.match(context, /^line 1\n/);
  assert.match(context, /470 terminal lines omitted/);
  assert.match(context, /line 500$/);
  assert.equal(context.includes('line 250'), false);
  assert.ok(context.split('\n').length <= 31);
});

test('terminal display keeps its first and newest lines while bounding retained output', () => {
  let lines = appendTerminalLines([], Array.from({ length: 12 }, (_, index) => `line ${index + 1}`), { maxLines: 8, headLines: 2 });
  assert.deepEqual(lines, ['line 1', 'line 2', '[... 5 earlier terminal lines omitted ...]', 'line 8', 'line 9', 'line 10', 'line 11', 'line 12']);
  lines = appendTerminalLines(lines, ['line 13', 'line 14'], { maxLines: 8, headLines: 2 });
  assert.deepEqual(lines, ['line 1', 'line 2', '[... 7 earlier terminal lines omitted ...]', 'line 10', 'line 11', 'line 12', 'line 13', 'line 14']);
});
