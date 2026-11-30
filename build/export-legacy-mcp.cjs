const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const [source, profile] = process.argv.slice(2);
if (!process.env.CLOUDCODE_MIGRATION_PIPE || !source || !profile || !path.isAbsolute(source) || !path.isAbsolute(profile)) process.exit(2);
app.setPath('userData', profile);
app.whenReady().then(() => {
  const records = JSON.parse(fs.readFileSync(path.join(source, 'mcp-connectors.enc.json'), 'utf8'));
  const secrets = records.filter(record => record.encryptedToken).map(record => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage unavailable');
    return { id: record.id, token: safeStorage.decryptString(Buffer.from(record.encryptedToken, 'base64')) };
  });
  process.stdout.write(JSON.stringify(secrets), () => app.exit(0));
}).catch(() => app.exit(2));
