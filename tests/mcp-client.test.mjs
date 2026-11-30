import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectMcpConnector } from '../server/mcp-client.mjs';

test('inspects a local MCP server without invoking its tools or reading resources', async t => {
  const runtime = await mkdtemp(path.join(os.tmpdir(), 'cloudcode-mcp-'));
  const previousRuntime = process.env.CLOUDCODE_RUNTIME_DIR;
  process.env.CLOUDCODE_RUNTIME_DIR = runtime;
  t.after(async () => {
    if (previousRuntime === undefined) delete process.env.CLOUDCODE_RUNTIME_DIR;
    else process.env.CLOUDCODE_RUNTIME_DIR = previousRuntime;
    await rm(runtime, { recursive: true, force: true });
  });

  const catalog = await inspectMcpConnector({
    name: 'Local fixture',
    transport: 'stdio',
    command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))]
  });

  assert.equal(catalog.server, 'cloudcode-test-mcp');
  assert.deepEqual(catalog.tools, [{ name: 'find_docs', description: 'Find relevant documentation.' }]);
  assert.deepEqual(catalog.resources, [{ name: 'Project guide', uri: 'docs://project-guide', description: 'CloudCode project documentation.' }]);
});
