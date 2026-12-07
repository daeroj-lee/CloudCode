import path from 'node:path';
import { existsSync } from 'node:fs';

const validId = /^mcp:[a-f0-9-]{8,64}$/i;

export function isLoopbackMcpUrl(value) {
  try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(value).hostname.toLowerCase()); }
  catch { return false; }
}

export function normalizeMcpConnector(value) {
  if (!value || typeof value !== 'object') throw new Error('Enter MCP connector settings.');
  const id = typeof value.id === 'string' && validId.test(value.id) ? value.id : '';
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const transport = ['stdio', 'sse', 'http'].includes(value.transport) ? value.transport : '';
  const token = typeof value.token === 'string' ? value.token : '';
  if (!name || name.length > 64) throw new Error('Enter an MCP connector name up to 64 characters.');
  if (!transport) throw new Error('Choose SSE or stdio transport.');
  if (token.length > 4096 || /[\0\r\n]/.test(token)) throw new Error('The MCP bearer token is invalid.');
  if (transport !== 'stdio') {
    let parsed;
    try { parsed = new URL(typeof value.url === 'string' ? value.url.trim() : ''); }
    catch { throw new Error('Enter a valid MCP server URL.'); }
    const loopback = isLoopbackMcpUrl(parsed);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) throw new Error('Remote MCP URLs require HTTPS; HTTP is allowed only on this PC.');
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Use an MCP URL without credentials, query text, or a fragment.');
    return { id, name, transport, url: parsed.toString(), command: '', args: [], token };
  }
  const command = typeof value.command === 'string' ? value.command.trim() : '';
  const args = Array.isArray(value.args) ? value.args : [];
  const safePathCommand = path.isAbsolute(command) && (process.platform === 'win32' ? /\.(?:exe|com|cmd)$/i.test(command) : !/[\0\r\n]/.test(command));
  const safePathLookup = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(command);
  if (!safePathCommand && !safePathLookup) throw new Error('Choose an absolute executable path or a simple command available on PATH, such as npx.');
  if (args.length > 32 || args.some(argument => typeof argument !== 'string' || argument.length > 1024 || /[\0\r\n]/.test(argument))) {
    throw new Error('MCP arguments must be a JSON array of up to 32 single-line strings.');
  }
  if (value.confirmCommand !== true) throw new Error('Confirm before allowing CloudCode to start this local MCP command.');
  return { id, name, transport, url: '', command, args, token: '' };
}

export function publicMcpConnector(record) {
  return {
    id: record.id,
    name: record.name,
    transport: record.transport,
    url: record.url || '',
    command: record.command || '',
    args: Array.isArray(record.args) ? record.args : [],
    hasToken: Boolean(record.encryptedToken)
  };
}

export function validMcpConnectorId(value) {
  return typeof value === 'string' && validId.test(value);
}

export function discoverAiMemoryConnector(env = process.env) {
  const home = env.USERPROFILE || env.HOME || '';
  const roots = home ? [home, path.join(home, 'Documents'), path.join(home, 'source'), path.join(home, 'repos')] : [];
  const override = typeof env.CLOUDCODE_AI_MEMORY_ENTRY === 'string' && path.isAbsolute(env.CLOUDCODE_AI_MEMORY_ENTRY) ? env.CLOUDCODE_AI_MEMORY_ENTRY : '';
  const entries = [override, ...roots.flatMap(root => [
    path.join(root, 'ai-memory', 'dist', 'index.js'),
    path.join(root, 'ai-memory', 'build', 'index.js'),
    path.join(root, 'ai-memory', 'src', 'index.js'),
    path.join(root, 'ai-memory', 'server.js'),
    path.join(root, 'ai-memory', 'server.py'),
    path.join(root, 'ai-memory', 'main.py')
  ])].filter(candidate => candidate && existsSync(candidate));
  const entry = entries[0];
  if (!entry) return null;
  const executableName = /\.py$/i.test(entry)
    ? (process.platform === 'win32' ? 'python.exe' : 'python3')
    : (process.platform === 'win32' ? 'node.exe' : 'node');
  const overrideCommand = /\.py$/i.test(entry) ? env.CLOUDCODE_PYTHON_PATH : env.CLOUDCODE_NODE_PATH;
  const pathValue = Object.entries(env).find(([name]) => name.toLowerCase() === 'path')?.[1] || '';
  const command = [overrideCommand, ...String(pathValue).split(path.delimiter).map(directory => path.join(directory.replace(/^"|"$/g, ''), executableName))]
    .find(candidate => typeof candidate === 'string' && path.isAbsolute(candidate) && existsSync(candidate));
  if (!command) return null;
  return normalizeMcpConnector({ name: 'ai-memory', transport: 'stdio', command, args: [entry], confirmCommand: true });
}
