import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { discoverAiMemoryConnector, isLoopbackMcpUrl, normalizeMcpConnector, publicMcpConnector, validMcpConnectorId } from '../desktop/mcp-connectors.mjs';

test('normalizes HTTPS and loopback MCP connectors without returning secrets', () => {
  const remote = normalizeMcpConnector({ name: 'Planning docs', transport: 'http', url: 'https://mcp.example.com/mcp', token: 'secret' });
  assert.equal(remote.url, 'https://mcp.example.com/mcp');
  assert.equal(normalizeMcpConnector({ name: 'Local', transport: 'http', url: 'http://127.0.0.1:3000/mcp' }).transport, 'http');
  assert.equal(normalizeMcpConnector({ name: 'Events', transport: 'sse', url: 'https://mcp.example.com/sse' }).transport, 'sse');
  assert.deepEqual(publicMcpConnector({ ...remote, id: 'mcp:12345678-abcd', encryptedToken: 'ciphertext' }), {
    id: 'mcp:12345678-abcd', name: 'Planning docs', transport: 'http', url: 'https://mcp.example.com/mcp', command: '', args: [], hasToken: true
  });
  assert.throws(() => normalizeMcpConnector({ name: 'Bad', transport: 'http', url: 'http://example.com/mcp' }), /require HTTPS/);
  assert.equal(isLoopbackMcpUrl('http://localhost:3000/mcp'), true);
  assert.equal(isLoopbackMcpUrl('https://mcp.example.com/mcp'), false);
});

test('local MCP connectors require an explicit command confirmation and safe arguments', () => {
  const command = path.resolve('fixture.exe');
  assert.throws(() => normalizeMcpConnector({ name: 'Local', transport: 'stdio', command, args: [] }), /Confirm/);
  assert.equal(normalizeMcpConnector({ name: 'Local', transport: 'stdio', command, args: ['server.js'], confirmCommand: true }).command, command);
  assert.equal(normalizeMcpConnector({ name: 'Local', transport: 'stdio', command: 'npx', args: ['-y', '@example/mcp'], confirmCommand: true }).command, 'npx');
  assert.throws(() => normalizeMcpConnector({ name: 'Local', transport: 'stdio', command: 'bad command', args: [], confirmCommand: true }), /absolute executable/);
  assert.throws(() => normalizeMcpConnector({ name: 'Local', transport: 'stdio', command, args: ['bad\narg'], confirmCommand: true }), /JSON array/);
  assert.equal(validMcpConnectorId('mcp:12345678-abcd'), true);
});

test('ai-memory default is created only from a real entry point and executable', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-ai-memory-'));
  const entry = path.join(root, 'ai-memory', 'server.js');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, '');
  const connector = discoverAiMemoryConnector({ USERPROFILE: root, CLOUDCODE_NODE_PATH: process.execPath, PATH: '' });
  assert.equal(connector.name, 'ai-memory');
  assert.equal(connector.command, process.execPath);
  assert.deepEqual(connector.args, [entry]);
  assert.equal(discoverAiMemoryConnector({ USERPROFILE: path.join(root, 'missing'), CLOUDCODE_NODE_PATH: process.execPath, PATH: '' }), null);
});
