import { defaultOllamaRuntimeSettings, normalizeOllamaRuntimeSettings } from '../server/ollama-runtime.mjs';

export { defaultOllamaRuntimeSettings, normalizeOllamaRuntimeSettings };

export const defaultOllamaServers = Object.freeze([
  { name: 'This PC', url: 'http://127.0.0.1:11434', ...defaultOllamaRuntimeSettings }
]);

export function normalizeOllamaServer(value) {
  const name = typeof value?.name === 'string' ? value.name.trim().slice(0, 48) : '';
  const rawUrl = typeof value?.url === 'string' ? value.url.trim() : '';
  if (!name) throw new Error('Enter a server name.');
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('Enter a valid Ollama server URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash
    || !['', '/'].includes(parsed.pathname)) throw new Error('Use an HTTP or HTTPS server URL without credentials, paths, queries, or fragments.');
  return { name, url: parsed.origin, ...normalizeOllamaRuntimeSettings(value) };
}

export function normalizeOllamaServers(value) {
  const source = Array.isArray(value) ? value : [];
  const result = [];
  const indexes = new Map();
  const defaultUrls = new Set(defaultOllamaServers.map(server => server.url));
  for (const item of [...defaultOllamaServers, ...source]) {
    try {
      const server = normalizeOllamaServer(item);
      if (indexes.has(server.url)) {
        if (defaultUrls.has(server.url) && source.includes(item)) {
          const index = indexes.get(server.url);
          result[index] = { ...result[index], ...normalizeOllamaRuntimeSettings(server) };
        }
        continue;
      }
      indexes.set(server.url, result.length);
      result.push(server);
      if (result.length === 64) break;
    } catch { /* Ignore invalid saved records. */ }
  }
  return result;
}
