import path from 'node:path';
import { fileURLToPath } from 'node:url';

const developmentRuntime = path.resolve(fileURLToPath(new URL('../.runtime/', import.meta.url)));
const validProvider = /^[a-z][a-z0-9-]{0,31}$/;

export function providerRuntimePath(provider, environment = process.env) {
  if (typeof provider !== 'string' || !validProvider.test(provider)) throw new Error('Invalid provider runtime name.');
  const configured = environment.CLOUDCODE_RUNTIME_DIR;
  if (configured !== undefined && (typeof configured !== 'string' || !path.isAbsolute(configured))) {
    throw new Error('CLOUDCODE_RUNTIME_DIR must be an absolute path.');
  }
  return path.join(configured || developmentRuntime, provider);
}
