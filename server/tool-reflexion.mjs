const DEFAULT_OBSERVATION_BYTES = 16 * 1024;

function byteSlice(value, start, end) {
  return Buffer.from(value, 'utf8').subarray(start, end).toString('utf8');
}

export function truncateObservation(value, maximumBytes = DEFAULT_OBSERVATION_BYTES) {
  const text = String(value ?? '');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maximumBytes) return text;
  const marker = `\n\n[CloudCode omitted ${bytes - maximumBytes} bytes from the middle of this observation.]\n\n`;
  const available = Math.max(0, maximumBytes - Buffer.byteLength(marker, 'utf8'));
  const headBytes = Math.ceil(available / 2);
  const tailBytes = Math.floor(available / 2);
  return byteSlice(text, 0, headBytes) + marker + byteSlice(text, bytes - tailBytes, bytes);
}

export function compactToolResult(result, maximumBytes = DEFAULT_OBSERVATION_BYTES) {
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maximumBytes) return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    for (const field of ['output', 'content', 'error']) {
      if (typeof result[field] !== 'string') continue;
      const compact = { ...result, [field]: truncateObservation(result[field], Math.floor(maximumBytes * 0.8)), truncated: true };
      if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= maximumBytes) return compact;
    }
  }
  return {
    status: result?.status || 'completed',
    truncated: true,
    output: truncateObservation(JSON.stringify(result), Math.floor(maximumBytes * 0.8))
  };
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function actionSignature(name, args) {
  return `${name}:${JSON.stringify(stableValue(args))}`;
}

export class ReflexionState {
  #failures = new Map();

  observe(name, args, result) {
    const compactResult = compactToolResult(result);
    const signature = actionSignature(name, args);
    if (compactResult?.status !== 'failed') {
      this.#failures.delete(signature);
      return { result: compactResult, instruction: '', attempts: 0 };
    }
    const attempts = (this.#failures.get(signature) || 0) + 1;
    this.#failures.set(signature, attempts);
    const repeated = attempts > 1
      ? ` This unchanged action has now failed ${attempts} times; do not run it again unless you first change a relevant condition or its arguments.`
      : '';
    return {
      result: compactResult,
      attempts,
      instruction: `CloudCode Reflexion checkpoint: the ${name} action failed.${repeated} Before choosing the next action, briefly diagnose the root cause from the observation, identify what must change, then return a corrected tool call or a concise final explanation. Do not apologize, blindly retry, or expose private chain-of-thought.`
    };
  }
}
