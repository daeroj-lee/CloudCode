import test from 'node:test';
import assert from 'node:assert/strict';
import { providerLoginUrl } from '../desktop/external-links.mjs';

test('provider login pages are fixed HTTPS destinations', () => {
  assert.match(providerLoginUrl('antigravity'), /^https:\/\/accounts\.google\.com\//);
  assert.match(providerLoginUrl('codex'), /^https:\/\/chatgpt\.com\//);
});

test('unknown providers cannot open arbitrary external links', () => {
  assert.throws(() => providerLoginUrl('https://evil.example'), /Unsupported/);
});
