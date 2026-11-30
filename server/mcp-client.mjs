import { mkdir } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { providerRuntimePath } from './runtime-paths.mjs';

const text = (value, maximum) => typeof value === 'string' ? value.trim().slice(0, maximum) : '';

export async function inspectMcpConnector(connector) {
  const runtime = providerRuntimePath('mcp');
  await mkdir(runtime, { recursive: true });
  const transport = connector.transport === 'stdio'
    ? new StdioClientTransport({ command: connector.command, args: connector.args, cwd: runtime, stderr: 'pipe', maxBufferSize: 2 * 1024 * 1024 })
    : connector.transport === 'sse'
      ? new SSEClientTransport(new URL(connector.url), {
        ...(connector.token ? { eventSourceInit: { fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers, Authorization: `Bearer ${connector.token}` }, redirect: 'error' }) }, requestInit: { headers: { Authorization: `Bearer ${connector.token}` }, redirect: 'error' } } : { requestInit: { redirect: 'error' } }),
        redirectPolicy: 'same-origin'
      })
      : new StreamableHTTPClientTransport(new URL(connector.url), {
      ...(connector.token ? { authProvider: { token: async () => connector.token } } : {}),
      requestInit: { redirect: 'error' },
      redirectPolicy: 'same-origin'
    });
  const client = new Client({ name: 'cloudcode-planning', version: '1.0.0' }, { capabilities: {} });
  const signal = AbortSignal.timeout(12000);
  try {
    await client.connect(transport, { signal, timeout: 12000 });
    const capabilities = client.getServerCapabilities() || {};
    const [toolResult, resourceResult] = await Promise.all([
      capabilities.tools ? client.listTools(undefined, { signal, timeout: 12000 }) : { tools: [] },
      capabilities.resources ? client.listResources(undefined, { signal, timeout: 12000 }) : { resources: [] }
    ]);
    return {
      connector: connector.name,
      server: text(client.getServerVersion()?.name, 128) || connector.name,
      instructions: text(client.getInstructions(), 2000),
      tools: (toolResult.tools || []).slice(0, 100).map(tool => ({ name: text(tool?.name, 128), description: text(tool?.description, 1000) })).filter(tool => tool.name),
      resources: (resourceResult.resources || []).slice(0, 100).map(resource => ({ name: text(resource?.name, 128), uri: text(resource?.uri, 1000), description: text(resource?.description, 1000) })).filter(resource => resource.name || resource.uri)
    };
  } catch (error) {
    if (signal.aborted) throw new Error(`${connector.name} MCP inspection timed out.`);
    throw new Error(`${connector.name} MCP inspection failed: ${error.message}`);
  } finally {
    try { await client.close(); } catch { /* The failed connection may already be closed. */ }
  }
}
