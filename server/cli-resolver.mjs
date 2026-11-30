import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';

const setup = {
  codex: {
    override: 'CLOUDCODE_CODEX_PATH',
    executable: 'codex.exe',
    url: 'https://learn.chatgpt.com/docs/codex/cli',
    message: 'Codex CLI is not installed or is not on PATH. Run npm install -g @openai/codex, then restart CloudCode.'
  },
  antigravity: {
    override: 'CLOUDCODE_ANTIGRAVITY_PATH',
    executable: 'agy.exe',
    url: 'https://antigravity.google/docs/getting-started?tab=cli',
    message: "Google Antigravity CLI is not installed. Install it from Google's official CLI docs or add agy.exe to your system PATH, then restart CloudCode."
  }
};

const isFile = async candidate => {
  try { return (await stat(candidate)).isFile(); } catch { return false; }
};

function pathDirectories(env) {
  const value = Object.entries(env).find(([name]) => name.toLowerCase() === 'path')?.[1] || '';
  return String(value).split(path.delimiter).map(item => item.trim().replace(/^"|"$/g, '')).filter(path.isAbsolute);
}

async function npmCodexShim(shim, directories) {
  const script = path.join(path.dirname(shim), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (!await isFile(script)) return null;
  for (const directory of directories) {
    const node = path.join(directory, 'node.exe');
    if (await isFile(node)) return { executable: node, argsPrefix: [script] };
  }
  return null;
}

async function codexAppExecutable(env) {
  if (!env.LOCALAPPDATA) return null;
  const root = path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const candidate = path.join(root, entry.name, ...(entry.isDirectory() ? ['codex.exe'] : []));
      if (path.basename(candidate).toLowerCase() === 'codex.exe' && await isFile(candidate)) return candidate;
    }
  } catch { /* The app may be installed without its CLI bundle. */ }
  return null;
}

export function missingCliError(provider) {
  const info = setup[provider];
  if (!info) throw new Error('Unsupported CLI provider.');
  const error = new Error(info.message);
  error.code = 'CLI_NOT_FOUND';
  error.setupUrl = info.url;
  return error;
}

export async function resolveCli(provider, env = process.env) {
  const info = setup[provider];
  if (!info) throw new Error('Unsupported CLI provider.');
  const directories = pathDirectories(env);
  const override = env[info.override];
  if (override) {
    if (path.isAbsolute(override) && await isFile(override)) {
      if (path.extname(override).toLowerCase() === '.exe') return { executable: override, argsPrefix: [] };
      if (provider === 'codex' && path.extname(override).toLowerCase() === '.cmd') {
        const shim = await npmCodexShim(override, directories);
        if (shim) return shim;
      }
    }
    throw missingCliError(provider);
  }
  for (const directory of directories) {
    const candidate = path.join(directory, info.executable);
    if (await isFile(candidate)) return { executable: candidate, argsPrefix: [] };
  }
  if (provider === 'codex') {
    for (const directory of directories) {
      const candidate = path.join(directory, 'codex.cmd');
      if (await isFile(candidate)) {
        const shim = await npmCodexShim(candidate, directories);
        if (shim) return shim;
      }
    }
    const installed = await codexAppExecutable(env);
    if (installed) return { executable: installed, argsPrefix: [] };
  } else if (env.LOCALAPPDATA) {
    const installed = path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    if (await isFile(installed)) return { executable: installed, argsPrefix: [] };
  }
  throw missingCliError(provider);
}
