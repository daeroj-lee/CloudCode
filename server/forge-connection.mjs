export function normalizeForgeProfile(value = 'Default') {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,63}$/.test(value)) throw new Error('Use a profile name of 1–64 letters, numbers, spaces, underscores or hyphens.');
  return value;
}

export function normalizeForgeConnection(value) {
  if (!value || !['github', 'gitlab'].includes(value.provider)) throw new Error('Choose GitHub or GitLab.');
  const host = value.host === undefined ? (value.provider === 'github' ? 'github.com' : 'gitlab.com') : value.host;
  if (typeof host !== 'string') throw new Error('Enter a valid Git host name.');
  const normalizedHost = host.trim().toLowerCase();
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(normalizedHost)) throw new Error('Enter a valid Git host name.');
  if ((normalizedHost === 'github.com' && value.provider !== 'github') || (normalizedHost === 'gitlab.com' && value.provider !== 'gitlab')) throw new Error('The selected Git provider does not match this host.');
  return { provider: value.provider, host: normalizedHost, profile: normalizeForgeProfile(value.profile) };
}

export function connectionFromBinding(binding) {
  if (!binding?.hostname || !binding?.repository) return null;
  if (typeof binding.repository !== 'string' || !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(binding.repository)
    || binding.repository.split('/').some(part => part === '.' || part === '..')) throw new Error('Invalid repository binding.');
  const profile = normalizeForgeProfile(binding.profile);
  const host = String(binding.hostname).toLowerCase();
  const provider = binding.provider === undefined ? (host === 'github.com' ? 'github' : host === 'gitlab.com' ? 'gitlab' : undefined) : binding.provider;
  if (provider === undefined) return null;
  return normalizeForgeConnection({ provider, host: binding.hostname, profile });
}

export function mergeRepositoryBinding(previous, binding) {
  const sameRemote = previous?.remote === binding.remote;
  const merged = { ...binding, profile: normalizeForgeProfile(binding.profile === undefined && sameRemote ? previous?.profile : binding.profile) };
  const provider = binding.provider === undefined && sameRemote ? previous?.provider : binding.provider;
  if (provider !== undefined) merged.provider = provider;
  const connection = connectionFromBinding(merged);
  return connection ? { ...merged, provider: connection.provider, hostname: connection.host } : merged;
}
