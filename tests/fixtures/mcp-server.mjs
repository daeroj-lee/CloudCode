import readline from 'node:readline';

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const reply = message => process.stdout.write(`${JSON.stringify(message)}\n`);

input.on('line', line => {
  let request;
  try { request = JSON.parse(line); }
  catch { return; }
  if (!Object.hasOwn(request, 'id')) return;

  if (request.method === 'initialize') {
    reply({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        protocolVersion: request.params?.protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'cloudcode-test-mcp', version: '1.0.0' },
        instructions: 'Fixture instructions must not be sent to the planning model.'
      }
    });
    return;
  }
  if (request.method === 'tools/list') {
    reply({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'find_docs', description: 'Find relevant documentation.', inputSchema: { type: 'object' } }] } });
    return;
  }
  if (request.method === 'resources/list') {
    reply({ jsonrpc: '2.0', id: request.id, result: { resources: [{ name: 'Project guide', uri: 'docs://project-guide', description: 'CloudCode project documentation.' }] } });
    return;
  }
  if (request.method === 'tools/call' && request.params?.name === 'find_docs') {
    reply({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: `Found: ${request.params.arguments?.query || 'all'}` }] } });
    return;
  }
  reply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
});
