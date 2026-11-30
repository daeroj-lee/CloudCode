export const managedAutorouteRoutes = Object.freeze(['auto/coding:free', 'auto/coding', 'auto/offline', 'auto/fast', 'auto/smart', 'auto/vision']);
export const routeOwner = 'CloudCode connected-provider routing v1';
export const managedRouteName = route => `cloudcode-${route.slice(5).replaceAll(':', '-')}`;
export const localProvider = provider => /^ollama(?:-local)?$/.test(provider);

export function connectionModels(connection, payload) {
  const values = Array.isArray(payload) ? payload : payload?.models || payload?.data || [];
  if (!Array.isArray(values)) return [];
  return values.flatMap(value => {
    const item = typeof value === 'string' ? { id: value } : value;
    const model = item?.id || item?.model;
    if (typeof model !== 'string' || !model || model.length > 256 || item.available === false || item.isHidden || item.supportsTools === false
      || /(?:whisper|embed|bge-|tts|rerank|prompt-guard|\/compound|image-generation)/i.test(model)) return [];
    return [{ provider: connection.provider, providerId: connection.provider, model, connectionId: connection.id,
      vision: item.supportsVision === true || item.capabilities?.vision === true || item.input_modalities?.includes('image') === true,
      free: localProvider(connection.provider) || item.free === true || item.isFree === true || (item.pricing?.input === 0 && item.pricing?.output === 0) }];
  });
}

export function connectedRoutePlan(route, candidates) {
  if (!managedAutorouteRoutes.includes(route)) throw new Error('Choose a supported CloudCode Autoroute route.');
  let pool = candidates.filter(item => route !== 'auto/offline' || localProvider(item.provider));
  if (route === 'auto/coding:free') pool = pool.filter(item => item.free);
  if (route === 'auto/vision') pool = pool.filter(item => item.vision);
  const score = item => {
    const name = item.model.toLowerCase();
    if (route === 'auto/fast') return (item.provider === 'groq' ? 100 : 0) + (/mini|flash|8b|20b|instant/.test(name) ? 40 : 0);
    return (/coder|coding|nemotron|gpt-oss|qwen|deepseek/.test(name) ? 40 : 0) + (/120b|70b|pro|kimi/.test(name) ? 20 : 0);
  };
  pool = [...pool].sort((a, b) => score(b) - score(a));
  // Interleave providers so one failing provider cannot consume the whole fallback budget.
  const groups = new Map();
  for (const candidate of pool) { const group = groups.get(candidate.provider) || []; if (group.length < 4) group.push(candidate); groups.set(candidate.provider, group); }
  const models = [];
  for (let index = 0; index < 4; index++) for (const group of groups.values()) if (group[index]) {
    const { provider, providerId, model, connectionId } = group[index];
    models.push({ provider, providerId, model, connectionId, allowedConnectionIds: [connectionId] });
  }
  return { name: managedRouteName(route), description: routeOwner, strategy: 'priority', models: models.slice(0, 12),
    config: { maxRetries: 0, fallbackDelayMs: 0, targetTimeoutMs: 25000, comboTimeoutMs: 110000 } };
}
