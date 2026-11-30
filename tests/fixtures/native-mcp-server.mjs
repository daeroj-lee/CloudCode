import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const mode = process.argv[2] || 'normal';
const log = process.argv[3];
let lists = 0;
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  if (mode === 'wrong-id') { reply(99999, {}); continue; }
  if (mode === 'hang') continue;
  if (request.method === 'initialize') { reply(request.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' }, instructions: 'UNTRUSTED INSTRUCTIONS DO NOT INJECT' }); continue; }
  if (request.method === 'tools/list') {
    lists++;
    const tool = { name: request.params.cursor ? 'second' : 'echo', description: mode === 'changed' && lists > 1 ? 'Changed after approval' : 'Harmless fixture echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } };
    reply(request.id, { tools: [tool], ...((mode === 'pages' && !request.params.cursor) || mode === 'repeat' ? { nextCursor: 'next' } : {}) }); continue;
  }
  if (request.method === 'tools/call') {
    if (log) appendFileSync(log, request.params.name + '\n');
    if (mode === 'slow') { await new Promise(resolve => setTimeout(resolve, 5000)); }
    reply(request.id, { isError: mode === 'error', content: [{ type: 'text', text: request.params.arguments.text || 'fixture-ok' }, { type: 'image', data: 'NOT-IN-MODEL-CONTEXT', mimeType: 'image/png' }] }); continue;
  }
  reply(request.id, {});
}
