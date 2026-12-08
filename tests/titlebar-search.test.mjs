import test from 'node:test';
import assert from 'node:assert/strict';
import { filterSearchItems, formatRelativeAge } from '../src/titlebar-search.js';

test('formatRelativeAge formats seconds, minutes, hours, and days', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatRelativeAge(now - 20_000, now), 'now');
  assert.equal(formatRelativeAge(now - 48 * 60_000, now), '48m');
  assert.equal(formatRelativeAge(now - 5 * 3_600_000, now), '5h');
  assert.equal(formatRelativeAge(now - 2 * 86_400_000, now), '2d');
  assert.equal(formatRelativeAge(0, now), '');
});

test('filterSearchItems filters conversations and files by scope and query', () => {
  const now = 1_700_000_000_000;
  const chats = [
    { id: 'c1', title: 'Upload Website To GitHub', updatedAt: now - 48 * 60_000, active: true },
    { id: 'c2', title: 'Azure VPN TLS Handshake Error', updatedAt: now - 5 * 86_400_000 },
  ];
  const files = [
    { id: 'f1', name: 'AppTitleBar.tsx', path: 'src/AppTitleBar.tsx' },
    { id: 'f2', name: 'README.md', path: 'README.md' },
  ];

  const convOnly = filterSearchItems({ chats, files, scope: 'conversations', query: 'github', nowMs: now });
  assert.equal(convOnly.length, 1);
  assert.equal(convOnly[0].kind, 'chat');
  assert.equal(convOnly[0].age, '48m');

  const filesOnly = filterSearchItems({ chats, files, scope: 'files', query: 'titlebar', nowMs: now });
  assert.equal(filesOnly.length, 1);
  assert.equal(filesOnly[0].kind, 'file');
  assert.equal(filesOnly[0].subtitle, 'src/AppTitleBar.tsx');

  const all = filterSearchItems({ chats, files, scope: 'all', query: '', nowMs: now });
  assert.equal(all.length, 4);
});
