import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCompanion, parsePublicOrigin, resolveAuthToken } from '../server/app.mjs';

function request(port, { method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('parsePublicOrigin validates https and loopback origins and rejects paths or insecure hosts', () => {
  assert.equal(parsePublicOrigin(''), null);
  assert.deepEqual(parsePublicOrigin('https://code.jdlsys.com'), { origin: 'https://code.jdlsys.com', host: 'code.jdlsys.com' });
  assert.deepEqual(parsePublicOrigin('http://127.0.0.1:43127'), { origin: 'http://127.0.0.1:43127', host: '127.0.0.1:43127' });
  assert.throws(() => parsePublicOrigin('http://code.jdlsys.com'), /https/);
  assert.throws(() => parsePublicOrigin('https://code.jdlsys.com/subpath'), /origin only/);
  assert.throws(() => parsePublicOrigin('https://user:pass@code.jdlsys.com'), /origin only/);
});

test('createCompanion allows configured publicOrigin while still blocking forged hosts and cross-site requests', async t => {
  const { server, token } = createCompanion({
    publicOrigin: 'https://code.jdlsys.com',
    discover: async () => ({ aliases: [], warnings: [] }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const ok = await request(port, {
    path: '/api/hosts',
    headers: {
      Host: 'code.jdlsys.com',
      Origin: 'https://code.jdlsys.com',
      Authorization: `Bearer ${token}`,
    },
  });
  assert.equal(ok.status, 200);

  const postOk = await request(port, {
    method: 'POST',
    path: '/api/privacy',
    headers: {
      Host: 'code.jdlsys.com',
      Origin: 'https://code.jdlsys.com',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(postOk.status, 200);

  const forgedHost = await request(port, {
    path: '/api/hosts',
    headers: { Host: 'evil.example', Authorization: `Bearer ${token}` },
  });
  assert.equal(forgedHost.status, 403);

  const crossSite = await request(port, {
    path: '/api/hosts',
    headers: {
      Host: 'code.jdlsys.com',
      Origin: 'https://code.jdlsys.com',
      'Sec-Fetch-Site': 'cross-site',
      Authorization: `Bearer ${token}`,
    },
  });
  assert.equal(crossSite.status, 403);

  const crossSiteNav = await request(port, {
    path: '/',
    headers: {
      Host: 'code.jdlsys.com',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'navigate',
    },
  });
  assert.notEqual(crossSiteNav.status, 403);

  const crossSiteApiNav = await request(port, {
    path: '/api/hosts',
    headers: {
      Host: 'code.jdlsys.com',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'navigate',
      Authorization: `Bearer ${token}`,
    },
  });
  assert.equal(crossSiteApiNav.status, 403);

  const missingToken = await request(port, {
    path: '/api/hosts',
    headers: { Host: 'code.jdlsys.com', Origin: 'https://code.jdlsys.com' },
  });
  assert.equal(missingToken.status, 401);
});

test('resolveAuthToken rejects empty token files and empty env tokens', t => {
  assert.equal(resolveAuthToken({}), '');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-token-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const emptyFile = path.join(dir, 'empty.token');
  writeFileSync(emptyFile, '   \n', 'utf8');
  assert.throws(() => resolveAuthToken({ tokenFile: emptyFile }), /32-256 URL-safe/);
  assert.throws(() => resolveAuthToken({ authToken: '' }), /32-256 URL-safe/);

  const validToken = 'a'.repeat(32);
  const validFile = path.join(dir, 'valid.token');
  writeFileSync(validFile, ` ${validToken}\n`, 'utf8');
  assert.equal(resolveAuthToken({ tokenFile: validFile }), validToken);
  assert.equal(resolveAuthToken({ authToken: ` ${validToken} ` }), validToken);
});
