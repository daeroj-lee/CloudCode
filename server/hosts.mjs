import { readFile, realpath, glob, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export const validAlias = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/.test(value);

export function tokens(line) {
  const result = [];
  let value = '', quote = false, started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { quote = !quote; started = true; }
    else if (c === '\\' && ['"', ' ', '#'].includes(line[i + 1])) { value += line[++i]; started = true; }
    else if (c === '#' && !quote) break;
    else if (!quote && (/\s/.test(c) || (c === '=' && result.length === 0))) {
      if (started) { result.push(value); value = ''; started = false; }
    } else { value += c; started = true; }
  }
  if (quote) throw new Error('Unclosed quote in SSH configuration.');
  if (started) result.push(value);
  return result;
}

// Discovery never evaluates Match exec, expands commands, or reads IdentityFile.
export async function discoverHosts(configPath = path.join(os.homedir(), '.ssh', 'config')) {
  const aliases = new Set(), visited = new Set(), warnings = new Set();
  const sshDir = path.dirname(configPath);
  let bytes = 0;
  async function visit(file, depth = 0) {
    if (depth > 16 || visited.size >= 128) throw new Error('SSH Include limit exceeded.');
    let canonical;
    try { canonical = await realpath(file); }
    catch (error) {
      if (error.code === 'ENOENT') { if (depth === 0) warnings.add('No ~/.ssh/config found.'); return; }
      throw new Error('Cannot read SSH configuration.');
    }
    if (visited.has(canonical)) return;
    visited.add(canonical);
    const data = await readFile(canonical, 'utf8');
    bytes += Buffer.byteLength(data);
    if (bytes > 2 * 1024 * 1024) throw new Error('SSH configuration exceeds discovery limit.');
    for (const line of data.split(/\r?\n/)) {
      const [key, ...values] = tokens(line);
      if (key?.toLowerCase() === 'host') {
        for (const alias of values) {
          if (validAlias(alias)) aliases.add(alias);
          else warnings.add('Wildcard, negated, or unsupported Host names are not selectable.');
        }
      }
      if (key?.toLowerCase() === 'match') warnings.add('Conditional blocks are listed as candidates; OpenSSH resolves them only when you authorize a connection.');
      if (key?.toLowerCase() === 'include') {
        for (let pattern of values) {
          if (pattern.startsWith('~/') || pattern.startsWith('~\\')) pattern = path.join(os.homedir(), pattern.slice(2));
          if (pattern.includes('%') || pattern.includes('${') || pattern.startsWith('~')) {
            warnings.add('An Include with variable expansion was skipped. Use a literal path for discovery.'); continue;
          }
          if (!path.isAbsolute(pattern)) pattern = path.join(sshDir, pattern);
          const matches = [];
          for await (const match of glob(pattern.replaceAll('\\', '/'))) {
            if ((await stat(match)).isFile()) matches.push(match);
            if (matches.length > 128) throw new Error('SSH Include limit exceeded.');
          }
          for (const match of matches.sort()) await visit(match, depth + 1);
        }
      }
    }
  }
  await visit(configPath);
  return { aliases: [...aliases].sort(), warnings: [...warnings] };
}
