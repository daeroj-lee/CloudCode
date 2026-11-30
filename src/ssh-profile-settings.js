const authMethods = new Set(['config', 'key', 'password']);
const hostPattern = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?|\[[0-9a-fA-F:]+\]|[0-9a-fA-F:]+)$/;
const usernamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const port = value => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 0;
};

export function createSshProfile(alias = '') {
  return {
    id: crypto.randomUUID(),
    name: alias || 'New SSH profile',
    hostAlias: alias,
    hostname: alias,
    username: '',
    authMethod: alias ? 'config' : 'key',
    identityFile: '',
    portForwarding: []
  };
}

export function createPortForwardingRule() {
  return { id: crypto.randomUUID(), remoteHost: '127.0.0.1', remotePort: 3000, localPort: 3000 };
}

export function normalizeSshProfile(value) {
  if (!value || typeof value !== 'object') throw new Error('SSH profile is invalid.');
  const id = typeof value.id === 'string' && /^[a-f0-9-]{8,64}$/i.test(value.id) ? value.id : crypto.randomUUID();
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const hostAlias = typeof value.hostAlias === 'string' ? value.hostAlias.trim() : '';
  const hostname = typeof value.hostname === 'string' ? value.hostname.trim() : '';
  const username = typeof value.username === 'string' ? value.username.trim() : '';
  const authMethod = authMethods.has(value.authMethod) ? value.authMethod : '';
  const identityFile = typeof value.identityFile === 'string' ? value.identityFile.trim() : '';
  if (!name || name.length > 64) throw new Error('Enter a profile name up to 64 characters.');
  if (hostAlias && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/.test(hostAlias)) throw new Error('The OpenSSH alias is invalid.');
  if (!hostname || hostname.length > 253 || !hostPattern.test(hostname)) throw new Error('Enter a valid hostname or IP address.');
  if (username && !usernamePattern.test(username)) throw new Error('Enter a valid SSH username.');
  if (!authMethod) throw new Error('Choose an SSH authentication method.');
  if (identityFile.length > 1024 || /[\0\r\n]/.test(identityFile)) throw new Error('The identity file path is invalid.');
  if (authMethod === 'key' && !identityFile) throw new Error('Choose an identity file for key authentication.');
  if (!Array.isArray(value.portForwarding) || value.portForwarding.length > 16) throw new Error('A profile supports up to 16 port-forwarding rules.');
  const localPorts = new Set();
  const portForwarding = value.portForwarding.map(rule => {
    const remoteHost = typeof rule?.remoteHost === 'string' ? rule.remoteHost.trim() : '';
    const remotePort = port(rule?.remotePort);
    const localPort = port(rule?.localPort);
    if (!remoteHost || remoteHost.length > 253 || !hostPattern.test(remoteHost)) throw new Error('Each forwarding rule needs a valid remote host.');
    if (!remotePort || !localPort) throw new Error('Forwarded ports must be between 1 and 65535.');
    if (localPorts.has(localPort)) throw new Error(`Local port ${localPort} is used more than once.`);
    localPorts.add(localPort);
    return {
      id: typeof rule.id === 'string' && /^[a-f0-9-]{8,64}$/i.test(rule.id) ? rule.id : crypto.randomUUID(),
      remoteHost,
      remotePort,
      localPort
    };
  });
  return { id, name, hostAlias, hostname, username, authMethod, identityFile, portForwarding };
}

export function normalizeSshProfiles(value) {
  if (!Array.isArray(value)) return [];
  const ids = new Set(), names = new Set();
  return value.slice(0, 32).flatMap(profile => {
    try {
      const normalized = normalizeSshProfile(profile);
      const lowerName = normalized.name.toLowerCase();
      if (ids.has(normalized.id) || names.has(lowerName)) return [];
      ids.add(normalized.id);
      names.add(lowerName);
      return [normalized];
    } catch { return []; }
  });
}
