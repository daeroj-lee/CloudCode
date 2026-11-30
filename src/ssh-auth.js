export function needsInteractiveSshAuthentication(message) {
  return /permission denied|authentication failed|no supported authentication methods|password|passphrase|publickey|keyboard-interactive/i.test(String(message || ''));
}
