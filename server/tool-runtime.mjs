export function cancellableToolBundle(bundle, signal) {
  if (!bundle) return bundle;
  return {
    ...bundle,
    run: async (name, args) => {
      signal.throwIfAborted();
      const result = await bundle.run(name, args, { signal });
      signal.throwIfAborted();
      return result;
    }
  };
}

export function mergeToolBundles(...bundles) {
  const active = bundles.filter(bundle => bundle && Array.isArray(bundle.definitions));
  const definitions = [];
  const owners = new Map();
  for (const bundle of active) {
    for (const definition of bundle.definitions) {
      const name = definition?.function?.name;
      if (typeof name !== 'string' || owners.has(name) || (bundle.has ? !bundle.has(name) : typeof bundle.run !== 'function')) continue;
      owners.set(name, bundle);
      definitions.push(definition);
    }
  }
  if (!definitions.length) return null;
  return {
    definitions,
    prompt: active.map(bundle => bundle.prompt).filter(value => typeof value === 'string' && value.trim()).join('\n\n'),
    has: name => owners.has(name),
    run: (name, args, options) => {
      const owner = owners.get(name);
      if (!owner) throw new Error(`The requested tool is unavailable: ${name}.`);
      return owner.run(name, args, options);
    }
  };
}
