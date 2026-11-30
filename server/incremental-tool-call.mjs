const prefixPattern = /\{\s*"tool_call"\s*:/;

function validToolCall(value) {
  const call = value?.tool_call;
  return call && typeof call.name === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(call.name)
    && call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments);
}

function completeJsonLength(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') depth++;
    else if (character === '}' && --depth === 0) return index + 1;
  }
  return 0;
}

export class IncrementalToolCallParser {
  #buffer = '';
  #capturing = false;

  push(value) {
    this.#buffer += typeof value === 'string' ? value : '';
    let content = '';
    if (!this.#capturing) {
      const match = prefixPattern.exec(this.#buffer);
      if (!match) {
        const possible = this.#buffer.lastIndexOf('{');
        if (possible >= 0 && this.#buffer.length - possible <= 64) {
          content = this.#buffer.slice(0, possible);
          this.#buffer = this.#buffer.slice(possible);
        } else {
          content = this.#buffer;
          this.#buffer = '';
        }
        return { content };
      }
      content = this.#buffer.slice(0, match.index);
      this.#buffer = this.#buffer.slice(match.index);
      this.#capturing = true;
    }
    const length = completeJsonLength(this.#buffer);
    if (!length) return { content };
    const json = this.#buffer.slice(0, length);
    const trailing = this.#buffer.slice(length);
    let parsed;
    try { parsed = JSON.parse(json); }
    catch (error) {
      this.#capturing = false;
      this.#buffer = trailing;
      return { content, error: `Invalid tool-call JSON: ${error.message}` };
    }
    this.#capturing = false;
    this.#buffer = trailing;
    if (!validToolCall(parsed)) return { content, error: 'Tool calls require a valid name and an arguments object.' };
    return { content, toolCall: parsed.tool_call };
  }

  finish() {
    const content = this.#buffer;
    this.#buffer = '';
    this.#capturing = false;
    return { content };
  }
}
