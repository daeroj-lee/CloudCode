import { createCompanion } from './app.mjs';
import { createMemoryStore } from '../desktop/memory-store.mjs';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const allowed = [];
let apiKeysFile = '';
let privacyMode = false;
let publicOrigin = process.env.CLOUDCODE_PUBLIC_ORIGIN || '';
let tokenFile = process.env.CLOUDCODE_TOKEN_FILE || '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--allow-host' && args[i + 1]) allowed.push(args[++i]);
  else if (args[i] === '--api-keys-file' && args[i + 1] && !apiKeysFile) apiKeysFile = args[++i];
  else if (args[i] === '--public-origin' && args[i + 1]) publicOrigin = args[++i];
  else if (args[i] === '--token-file' && args[i + 1]) tokenFile = args[++i];
  else if (args[i] === '--privacy-mode') privacyMode = true;
  else throw new Error('Usage: npm start -- [--allow-host ALIAS] [--api-keys-file PATH] [--public-origin URL] [--token-file PATH] [--privacy-mode]');
}
if (apiKeysFile) process.env.CLOUDCODE_API_KEYS_FILE = apiKeysFile;
let token = process.env.CLOUDCODE_AUTH_TOKEN || '';
if (!token && tokenFile) token = readFileSync(tokenFile, 'utf8').trim();
if (token && !/^[A-Za-z0-9._-]{32,256}$/.test(token)) {
  throw new Error('Configured auth token must be 32-256 URL-safe characters.');
}
const { server, token: activeToken } = createCompanion({
  allowed,
  privacyMode,
  publicOrigin,
  ...(token ? { token } : {}),
  memory: createMemoryStore(path.join(os.homedir(), '.cloudcode'))
});
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
const port = Number(process.env.CLOUDCODE_PORT || 43127);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('CLOUDCODE_PORT must be 1024–65535.');
server.listen(port, '127.0.0.1', () => {
  console.log(`CloudCode: http://127.0.0.1:${server.address().port}/#token=${activeToken}`);
  if (publicOrigin) console.log(`CloudCode public origin: ${publicOrigin.replace(/\/$/, '')}/#token=${activeToken}`);
  console.log(allowed.length ? 'Only explicitly allowlisted aliases may connect. Each action also requires browser confirmation.' : 'Discovery-only mode. All SSH connections are disabled.');
});
