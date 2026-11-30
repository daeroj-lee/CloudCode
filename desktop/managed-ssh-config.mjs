import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeSshProfiles } from './ssh-profile-settings.mjs';

const includeLine = 'Include config.d/*.conf';

function quoted(value) {
  const text = String(value || '');
  if (!text || /[\0\r\n]/.test(text)) throw new Error('SSH configuration contains an invalid value.');
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function managedAlias(profile) {
  if (profile.hostAlias) return profile.hostAlias;
  return `cloudcode-${profile.id.replace(/[^a-f0-9]/gi, '').slice(0, 12).toLowerCase()}`;
}

export function renderManagedSshConfig(values) {
  if (!Array.isArray(values)) throw new Error('SSH profiles must be an array.');
  const normalized = normalizeSshProfiles(values);
  if (normalized.length !== values.length) throw new Error('One or more SSH profiles are invalid or duplicated.');
  const profiles = normalized.map(profile => ({ ...profile, hostAlias: managedAlias(profile) }));
  const aliases = new Set();
  const blocks = [];
  for (const profile of profiles) {
    if (aliases.has(profile.hostAlias.toLowerCase())) throw new Error(`SSH alias ${profile.hostAlias} is used more than once.`);
    aliases.add(profile.hostAlias.toLowerCase());
    const inheritsExistingAlias = profile.authMethod === 'config' && profile.hostname === profile.hostAlias;
    if (inheritsExistingAlias && !profile.username && !profile.portForwarding.length) continue;
    const lines = [`Host ${profile.hostAlias}`];
    if (!inheritsExistingAlias) lines.push(`  HostName ${quoted(profile.hostname)}`);
    if (profile.username) lines.push(`  User ${quoted(profile.username)}`);
    if (profile.authMethod === 'key') lines.push(`  IdentityFile ${quoted(profile.identityFile)}`, '  IdentitiesOnly yes');
    if (profile.authMethod === 'password') lines.push('  PreferredAuthentications keyboard-interactive,password', '  PubkeyAuthentication yes');
    for (const rule of profile.portForwarding) lines.push(`  LocalForward 127.0.0.1:${rule.localPort} ${rule.remoteHost}:${rule.remotePort}`);
    lines.push('  ExitOnForwardFailure yes');
    blocks.push(lines.join('\n'));
  }
  return { profiles, content: ['# Managed by CloudCode. Edit the profile in CloudCode Settings.', ...blocks].join('\n\n') + '\n' };
}

async function writeAtomic(file, content) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, file);
}

export async function saveManagedSshConfig(values, homeDirectory) {
  const rendered = renderManagedSshConfig(values);
  const sshDirectory = path.join(homeDirectory, '.ssh');
  const includeDirectory = path.join(sshDirectory, 'config.d');
  const configFile = path.join(sshDirectory, 'config');
  const managedFile = path.join(includeDirectory, 'cloudcode.conf');
  await mkdir(includeDirectory, { recursive: true, mode: 0o700 });
  let config = '';
  try { config = await readFile(configFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const includesManagedDirectory = config.split(/\r?\n/).some(line => line.trim().toLowerCase() === includeLine.toLowerCase());
  if (!includesManagedDirectory) await writeAtomic(configFile, `${includeLine}\n${config}`);
  await writeAtomic(managedFile, rendered.content);
  return { profiles: rendered.profiles, aliases: rendered.profiles.map(profile => profile.hostAlias), configFile, managedFile };
}
