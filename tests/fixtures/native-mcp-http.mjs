import { createServer } from 'node:http';
const mode = process.argv[2];
let events;
const rpc = request => ({ jsonrpc: '2.0', id: request.id, result: request.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } : request.method === 'tools/list' ? { tools: [{ name: 'echo', description: 'fixture-secret', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'fixture-secret: ' + (request.params.arguments?.text || 'ok') }] } });
const server = createServer(async (request, response) => {
  if (mode === 'reject' || (mode === 'auth' && request.headers.authorization !== 'Bearer fixture-secret')) { response.writeHead(401); response.end('SECRET RESPONSE MUST NOT APPEAR'); return; }
  if (request.method === 'GET') {
    if (mode === 'cross-origin') { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.end('event: endpoint\ndata: http://127.0.0.1:1/messages\n\n'); return; }
    events = response; response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write('event: endpoint\ndata: /messages?sessionId=fixture\n\n'); return;
  }
  let text = ''; for await (const part of request) text += part;
  const message = JSON.parse(text);
  if (message.id === undefined) { response.writeHead(202); response.end(); return; }
  const result = rpc(message);
  if (message.method !== 'initialize' && request.url === '/mcp' && request.headers['mcp-session-id'] !== 'fixture-session') { response.writeHead(400); response.end(); return; }
  if (events) { response.writeHead(202); response.end(); events.write('data: ' + JSON.stringify(result) + '\n\n'); return; }
  if (mode === 'sse') { response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'fixture-session' }); const body = 'data: ' + JSON.stringify(result) + '\n\n'; for (let i = 0; i < body.length; i += 7) response.write(body.slice(i, i + 7)); response.end(); return; }
  response.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'fixture-session' }); response.end(JSON.stringify(result));
});
server.listen(0, '127.0.0.1', () => process.stdout.write('http://127.0.0.1:' + server.address().port + (mode === 'legacy' || mode === 'cross-origin' ? '/sse' : '/mcp') + '\n'));
