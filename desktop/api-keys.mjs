export const apiKeyProviders = Object.freeze({
  openai: { name: 'OpenAI', envKey: 'OPENAI_API_KEY', pattern: /^sk-proj-[A-Za-z0-9_-]{20,}$/ },
  groq: { name: 'Groq', envKey: 'GROQ_API_KEY', pattern: /^gsk_[A-Za-z0-9_-]{20,}$/ },
  openrouter: { name: 'OpenRouter', envKey: 'OPENROUTER_API_KEY', pattern: /^sk-or-v1-[A-Za-z0-9_-]{20,}$/ },
  nvidia: { name: 'NVIDIA', envKey: 'NVIDIA_API_KEY', pattern: /^nvapi-[A-Za-z0-9_-]{20,}$/ }
});

export function detectApiKeyProvider(value) {
  if (typeof value !== 'string') throw new Error('Enter a Groq, OpenRouter, NVIDIA, or OpenAI project key.');
  const key = value.trim();
  if (!key || key.length > 4096 || /\s/.test(key)) throw new Error('Enter one valid API key without spaces.');
  const match = Object.entries(apiKeyProviders).find(([, provider]) => provider.pattern.test(key));
  if (!match) throw new Error('CloudCode could not identify this key. Use Custom / Self-Hosted for this key, with its provider URL.');
  return { service: match[0], key, ...match[1] };
}

export function normalizeCustomApiProvider(value) {
  if (!value || typeof value !== 'object') throw new Error('Enter a provider name, server URL, and API key.');
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const key = typeof value.key === 'string' ? value.key : '';
  if (!name || name.length > 64) throw new Error('Enter a provider name up to 64 characters.');
  if (key.length > 4096 || /[\0\r\n]/.test(key)) throw new Error('API keys must be at most 4096 characters without line breaks or null bytes.');
  let parsed;
  try { parsed = new URL(typeof value.baseUrl === 'string' ? value.baseUrl.trim() : ''); }
  catch { throw new Error('Enter a valid OpenAI-compatible server URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Use an HTTP or HTTPS server URL without credentials, query text, or a fragment.');
  }
  const baseUrl = parsed.toString().replace(/\/$/, '');
  return { name, baseUrl, key };
}
