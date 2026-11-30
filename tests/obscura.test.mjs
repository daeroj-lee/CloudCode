import test from 'node:test';
import assert from 'node:assert/strict';
import { browsePage, publicWebUrl, readUrl, searchWeb, webToolStatus } from '../server/obscura.mjs';

const publicLookup = async hostname => hostname === 'private.example'
  ? [{ address: '192.168.1.20', family: 4 }]
  : [{ address: '93.184.216.34', family: 4 }];
const htmlResponse = (html, status = 200, headers = {}) => new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers } });

test('web URLs reject credentials, carrier-grade NAT, and private destinations', async () => {
  await assert.rejects(publicWebUrl('http://127.0.0.1/admin', publicLookup), /private/);
  await assert.rejects(publicWebUrl('http://100.100.10.20/admin', publicLookup), /private/);
  await assert.rejects(publicWebUrl('https://private.example/admin', publicLookup), /private/);
  await assert.rejects(publicWebUrl('https://user:secret@example.com', publicLookup), /credentials/);
  assert.equal(await publicWebUrl('https://example.com/docs#part', publicLookup), 'https://example.com/docs');
});

test('native reader extracts article Markdown and resolves links without Obscura', async () => {
  const result = await readUrl({ url: 'https://example.com/docs' }, {
    lookupImpl: publicLookup,
    fetchImpl: async () => htmlResponse('<html><head><title>CloudCode Guide</title></head><body><article><h1>CloudCode Guide</h1><p>This documentation paragraph contains enough useful text for the article reader to preserve it accurately.</p><a href="/next">Next page</a></article></body></html>')
  });
  assert.equal(result.engine, 'native');
  assert.equal(result.title, 'CloudCode Guide');
  assert.match(result.markdown, /documentation paragraph/);
  assert.match(result.markdown, /https:\/\/example\.com\/next/);
});

test('redirect targets are revalidated before the native reader follows them', async () => {
  let calls = 0;
  await assert.rejects(readUrl({ url: 'https://example.com/start' }, {
    lookupImpl: publicLookup,
    fetchImpl: async () => { calls++; return new Response('', { status: 302, headers: { Location: 'http://127.0.0.1/private' } }); },
    env: { CLOUDCODE_OBSCURA_PATH: '' }, accessImpl: async () => { throw new Error('missing'); }
  }), /private/);
  assert.equal(calls, 1);
});

test('rendered browsing falls back to Obscura and passes cancellation to its process', async () => {
  const controller = new AbortController();
  const calls = [];
  const result = await browsePage({ url: 'https://example.com/app' }, {
    lookupImpl: publicLookup,
    fetchImpl: async () => htmlResponse('blocked', 403),
    env: { CLOUDCODE_OBSCURA_PATH: 'C:\\Tools\\obscura.exe' },
    accessImpl: async () => {}, signal: controller.signal,
    execute: async (executable, args, options) => { calls.push({ executable, args, options }); return { stdout: '# Rendered page\n\nApplication content', stderr: '' }; }
  });
  assert.equal(result.engine, 'obscura');
  assert.match(result.fallbackReason, /HTTP 403/);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.deepEqual(calls[0].args.slice(0, 5), ['fetch', 'https://example.com/app', '--dump', 'markdown', '--quiet']);
});

test('web search returns bounded source metadata', async () => {
  const html = '<div class="result"><a class="result__a" href="https://example.com/docs">Example docs</a><span class="result__snippet">Official documentation result.</span></div>'
    + '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fguide">Guide</a><span class="result__snippet">A second result.</span></div>';
  const result = await searchWeb({ query: 'CloudCode documentation', limit: 2 }, { lookupImpl: publicLookup, fetchImpl: async () => htmlResponse(html) });
  assert.equal(result.results.length, 2);
  assert.deepEqual(result.results[0], { title: 'Example docs', url: 'https://example.com/docs', snippet: 'Official documentation result.' });
  assert.equal(result.results[1].url, 'https://example.org/guide');
});

test('web status reports the native baseline when rendered fallback is absent', async () => {
  const status = await webToolStatus({ env: {}, accessImpl: async () => { throw new Error('missing'); } });
  assert.equal(status.nativeReader.available, true);
  assert.equal(status.search.available, true);
  assert.equal(status.obscura.available, false);
});
