import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { McpService } from '../desktop/mcp-service.mjs';

test('keeps a stdio MCP client connected and routes discovered tool calls', async t => {
  const service = new McpService();
  t.after(() => service.closeAll());
  await service.sync([{
    id: 'mcp:12345678-service',
    name: 'Fixture memory',
    transport: 'stdio',
    command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))],
    url: '',
    token: ''
  }]);
  assert.deepEqual(service.status('mcp:12345678-service'), { status: 'connected', toolCount: 1, error: '' });
  const tools = service.toolBundle();
  assert.equal(tools.definitions[0].function.name, 'find_docs');
  assert.match(tools.prompt, /Parameters:/);
  assert.deepEqual(await tools.run('find_docs', { query: 'memory' }), { isError: false, content: [{ type: 'text', text: 'Found: memory' }] });
  assert.equal(service.toolBundle(new Set(['mcp:other-service'])), null);
  assert.equal(service.toolBundle(new Set(['mcp:12345678-service'])).definitions[0].function.name, 'find_docs');
});

test('ambiguous tool names stay unavailable when three MCP servers expose the same tool', async t => {
  const service = new McpService();
  t.after(() => service.closeAll());
  const connectors = [1, 2, 3].map(id => ({ id: `mcp:12345678-${id}`, name: `Fixture ${id}`, transport: 'stdio',
    command: process.execPath, args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))], url: '', token: '' }));
  await service.sync(connectors);
  assert.equal(service.toolBundle(), null);
  assert.equal(service.toolBundle(new Set([connectors[0].id])).has('find_docs'), true);
});
