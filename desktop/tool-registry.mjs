function toolName(definition) {
  const name = definition?.function?.name;
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(name)) throw new Error('Agent tool definitions require a valid function name.');
  return name;
}

export class ToolRegistry {
  #tools = new Map();
  #prompts = [];

  register(definition, run) {
    const name = toolName(definition);
    if (this.#tools.has(name)) throw new Error(`Duplicate agent tool: ${name}.`);
    if (typeof run !== 'function') throw new Error(`Agent tool ${name} requires an executor.`);
    this.#tools.set(name, { definition, run });
    return this;
  }

  addBundle(bundle) {
    if (!bundle) return this;
    for (const definition of bundle.definitions || []) {
      const name = toolName(definition);
      if (!bundle.has?.(name)) throw new Error(`Tool bundle cannot execute ${name}.`);
      this.register(definition, args => bundle.run(name, args));
    }
    if (typeof bundle.prompt === 'string' && bundle.prompt.trim()) this.#prompts.push(bundle.prompt.trim());
    return this;
  }

  bundle(prompt = '') {
    const tools = this.#tools;
    const prompts = [prompt, ...this.#prompts].filter(value => typeof value === 'string' && value.trim());
    return Object.freeze({
      definitions: [...tools.values()].map(item => item.definition),
      prompt: prompts.join('\n\n'),
      has: name => tools.has(name),
      run: (name, args) => {
        const tool = tools.get(name);
        if (!tool) throw new Error(`The requested agent tool is unavailable: ${name}.`);
        return tool.run(args);
      }
    });
  }
}
