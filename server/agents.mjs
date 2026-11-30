import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../agents/', import.meta.url)));
const valid = value => typeof value === 'string' && /^agency-[a-z-]+$/.test(value);

export async function listAgents() {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter(entry => entry.isDirectory() && valid(entry.name)).map(entry => entry.name).sort();
}

export async function readAgent(name) {
  if (!valid(name)) throw new Error('Choose a bundled agent.');
  const file = path.join(root, name, 'SKILL.md');
  if (!file.startsWith(root + path.sep)) throw new Error('Invalid agent path.');
  const content = await readFile(file, 'utf8');
  if (Buffer.byteLength(content) > 32 * 1024) throw new Error('Agent instructions are too large.');
  return content;
}
