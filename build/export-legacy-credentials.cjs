const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const [source, profile] = process.argv.slice(2);
if (!process.env.CLOUDCODE_MIGRATION_PIPE || !source || !profile || !path.isAbsolute(source) || !path.isAbsolute(profile)) process.exit(2);
app.setPath('userData', profile);
app.whenReady().then(() => {
  const result = { providers: [], forge: [], unavailable: [] };
  const saved = JSON.parse(fs.readFileSync(path.join(source, 'api-keys.enc.json'), 'utf8'));
  for (const [service, record] of Object.entries(saved)) {
    try {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Unavailable');
      const key = safeStorage.decryptString(Buffer.from(typeof record === 'string' ? record : record.encrypted, 'base64'));
      result.providers.push({ service, key, ...(typeof record === 'object' ? {name: record.name, baseUrl: record.baseUrl} : {}) });
    } catch { result.unavailable.push(service); }
  }
  const forgeFile = path.join(source, 'git-connections.enc.json');
  if (fs.existsSync(forgeFile)) for (const [identity, encrypted] of Object.entries(JSON.parse(fs.readFileSync(forgeFile, 'utf8')))) {
    const [provider, host, ...label] = identity.split(':');
    if (!['github','gitlab'].includes(provider) || !host) continue;
    try { result.forge.push({ provider, host, name: label.join(':') || 'Default', token: safeStorage.decryptString(Buffer.from(encrypted, 'base64')) }); }
    catch { result.unavailable.push(`git:${provider}:${host}:${label.join(':') || 'Default'}`); }
  }
  process.stdout.write(JSON.stringify(result), () => app.exit(0));
}).catch(() => app.exit(2));
