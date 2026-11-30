export function catalogCheck(result) {
  const hidden = result.confirmedUnavailable === true || result.httpStatus === 404;
  return { ...result, hidden, status: hidden ? 'unavailable' : result.retryable || result.status === 'unavailable' ? 'retryable' : result.status,
    message: result.message || 'Model validation did not finish.' };
}

export function modelSendBlockReason({ provider, model, check, loading }) {
  if (!['freeapi', 'autoroute'].includes(provider) || check?.status === 'ready') return '';
  if (!model) return 'Choose an available model before sending.';
  if (loading || check?.status === 'checking') return 'Checking model availability and tool support. You can keep typing.';
  if (check?.status === 'chat-only') return 'This model supports chat only. Use Plan Mode, or choose a tool-capable model for agent tasks.';
  return check?.message || 'This model has not passed its tool check. Check the model before sending.';
}

export class ModelValidationCache {
  constructor(ttl = 10 * 60 * 1000) { this.ttl = ttl; this.values = new Map(); }
  get(scope, model) { const value = this.values.get(JSON.stringify([scope, model])); return value && Date.now() - value.at < this.ttl ? value.check : null; }
  set(scope, model, check) { this.values.set(JSON.stringify([scope, model]), { check, at: Date.now() }); }
  clear() { this.values.clear(); }
}

export async function validateModelCatalog({ models, selected, capabilities = {}, validate, signal, onResult, onProgress }) {
  const queue = [...new Set([...(models.includes(selected) ? [selected] : []), ...models])];
  const total = queue.length;
  let finished = 0;
  const run = async model => {
    signal.throwIfAborted();
    let result;
    if (capabilities[model]?.imageGeneration && capabilities[model].textOutput === false) result = { status: 'image-only', message: 'Image-generation model: requires a provider image endpoint. Select a text model for agent chat.' };
    else {
      try { result = await validate(model, signal); }
      catch (error) { signal.throwIfAborted(); result = { status: 'retryable', message: error.message }; }
    }
    signal.throwIfAborted();
    onResult(model, catalogCheck(result)); onProgress?.(++finished, total);
  };
  if (queue[0] === selected) await run(queue.shift());
  await Promise.all([0, 1].map(async () => { while (queue.length) { const model = queue.shift(); await run(model); onProgress?.(finished, total); } }));
}
