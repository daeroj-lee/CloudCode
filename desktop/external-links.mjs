export const providerLoginUrls = Object.freeze({
  antigravity: 'https://accounts.google.com/',
  codex: 'https://chatgpt.com/auth/login'
});

export function providerLoginUrl(provider) {
  const url = providerLoginUrls[provider];
  if (!url) throw new Error('Unsupported sign-in provider.');
  return url;
}
