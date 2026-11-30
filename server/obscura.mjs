import path from 'node:path';
import net from 'node:net';
import { access } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

const execFileAsync = promisify(execFile);
const maximumDownloadBytes = 2 * 1024 * 1024;
const maximumResultCharacters = 96 * 1024;
const maximumRedirects = 5;
const defaultSearchEndpoint = 'https://html.duckduckgo.com/html/';
const turndown = new TurndownService({ codeBlockStyle: 'fenced', headingStyle: 'atx', bulletListMarker: '-' });

function privateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const normalized = address.toLowerCase().split('%')[0];
  return normalized === '::1' || normalized === '::' || normalized.startsWith('fc') || normalized.startsWith('fd')
    || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')
    || normalized.startsWith('ff') || normalized.startsWith('::ffff:127.') || normalized.startsWith('::ffff:10.')
    || normalized.startsWith('::ffff:192.168.');
}

export async function publicWebUrl(value, lookupImpl = lookup) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a valid web URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname) {
    throw new Error('Web tools require an HTTP or HTTPS URL without embedded credentials.');
  }
  if (url.hostname === 'localhost' || url.hostname.endsWith('.local')) throw new Error('Web tools cannot access local or private network addresses.');
  const addresses = net.isIP(url.hostname) ? [{ address: url.hostname }] : await lookupImpl(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => privateAddress(item.address))) throw new Error('Web tools cannot access local or private network addresses.');
  url.hash = '';
  return url.toString();
}

export async function resolveObscuraExecutable(env = process.env, accessImpl = access) {
  const candidates = [
    env.CLOUDCODE_OBSCURA_PATH,
    process.resourcesPath ? path.join(process.resourcesPath, 'obscura', process.platform === 'win32' ? 'obscura.exe' : 'obscura') : '',
    process.platform === 'win32' ? path.resolve('vendor', 'obscura', 'win32-x64', 'obscura.exe') : '',
    path.resolve('bin', process.platform === 'win32' ? 'obscura.exe' : 'obscura')
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { await accessImpl(candidate); return candidate; } catch { /* Try the next fixed location. */ }
  }
  try {
    const command = process.platform === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(command, [process.platform === 'win32' ? 'obscura.exe' : 'obscura'], { windowsHide: true, timeout: 3000 });
    const found = stdout.split(/\r?\n/).find(Boolean);
    if (found) return found.trim();
  } catch { /* The native reader remains available without Obscura. */ }
  throw new Error('Obscura is not installed. Set CLOUDCODE_OBSCURA_PATH or place it in CloudCode\\bin.');
}

function boundedText(value) {
  const normalized = String(value || '').replace(/\0/g, '').replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maximumResultCharacters) return { markdown: normalized, truncated: false };
  return { markdown: `${normalized.slice(0, maximumResultCharacters)}\n\n[Content truncated by CloudCode]`, truncated: true };
}

function combinedSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function responseText(response) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maximumDownloadBytes) throw new Error('The web page exceeds CloudCode’s 2 MiB download limit.');
  if (!response.body) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maximumDownloadBytes) throw new Error('The web page exceeds CloudCode’s 2 MiB download limit.');
    chunks.push(chunk);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(merged);
}

async function fetchPublicDocument(urlValue, { fetchImpl = fetch, lookupImpl = lookup, signal, method = 'GET' } = {}) {
  let url = await publicWebUrl(urlValue, lookupImpl);
  for (let redirect = 0; redirect <= maximumRedirects; redirect++) {
    let response;
    try {
      response = await fetchImpl(url, {
        method, redirect: 'manual', signal: combinedSignal(signal, 20000),
        headers: { Accept: 'text/html, text/plain, application/json;q=0.9, application/xhtml+xml;q=0.8', 'User-Agent': 'CloudCode-WebReader/1.0' }
      });
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') throw new Error('Web request cancelled.');
      if (error.name === 'TimeoutError') throw new Error('Web request timed out after 20 seconds.');
      throw new Error(`Could not reach the web page: ${error.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`Web server returned redirect ${response.status} without a destination.`);
      if (redirect === maximumRedirects) throw new Error('Web page exceeded the five-redirect limit.');
      url = await publicWebUrl(new URL(location, url).toString(), lookupImpl);
      continue;
    }
    if (!response.ok) {
      const error = new Error(`Web server returned HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!/(text\/|application\/(json|xhtml\+xml|xml))/.test(contentType)) throw new Error(`Unsupported web content type: ${contentType || 'unknown'}.`);
    return { url, contentType, text: await responseText(response) };
  }
  throw new Error('Web page exceeded the redirect limit.');
}

function absoluteLinks(document, url) {
  for (const element of document.querySelectorAll('[href], [src]')) {
    for (const attribute of ['href', 'src']) {
      const value = element.getAttribute(attribute);
      if (!value || /^(data:|javascript:|mailto:|tel:|#)/i.test(value)) continue;
      try { element.setAttribute(attribute, new URL(value, url).toString()); } catch { element.removeAttribute(attribute); }
    }
  }
}

export function extractReadableContent(text, url, contentType = 'text/html') {
  if (!contentType.includes('html') && !contentType.includes('xml')) {
    const content = contentType.includes('json') ? (() => { try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; } })() : text;
    const bounded = boundedText(content);
    return { title: new URL(url).hostname, ...bounded };
  }
  const { document } = parseHTML(text);
  absoluteLinks(document, url);
  const article = new Readability(document, { charThreshold: 80, keepClasses: false }).parse();
  const title = String(article?.title || document.title || new URL(url).hostname).trim().slice(0, 300);
  const html = article?.content || document.body?.innerHTML || '';
  const bounded = boundedText(turndown.turndown(html));
  if (!bounded.markdown) throw new Error('The page did not contain readable text.');
  return { title, byline: String(article?.byline || '').trim().slice(0, 300), ...bounded };
}

async function runObscura(urlValue, waitUntil, { env = process.env, lookupImpl = lookup, execute = execFileAsync, accessImpl = access, signal } = {}) {
  const url = await publicWebUrl(urlValue, lookupImpl);
  const executable = await resolveObscuraExecutable(env, accessImpl);
  const args = ['fetch', url, '--dump', 'markdown', '--quiet', '--timeout', '45'];
  if (waitUntil) args.push('--wait-until', waitUntil);
  let result;
  try {
    result = await execute(executable, args, { windowsHide: true, timeout: 60000, maxBuffer: maximumDownloadBytes, env, signal });
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') throw new Error('Web request cancelled.');
    if (error.killed || error.code === 'ETIMEDOUT') throw new Error('Obscura timed out after 60 seconds.');
    throw new Error(`Obscura could not read this page: ${String(error.stderr || error.message || 'unknown error').trim().slice(0, 400)}`);
  }
  const bounded = boundedText(result.stdout);
  if (!bounded.markdown) throw new Error('Obscura returned no readable page content.');
  return { url, title: new URL(url).hostname, ...bounded, engine: 'obscura' };
}

async function nativeRead(url, options = {}) {
  const page = await fetchPublicDocument(url, options);
  return { url: page.url, ...extractReadableContent(page.text, page.url, page.contentType), engine: 'native' };
}

export async function readUrl(body, options = {}) {
  if (!body || typeof body.url !== 'string') throw new Error('read_url requires a URL.');
  try { return await nativeRead(body.url, options); }
  catch (nativeError) {
    if (options.signal?.aborted) throw nativeError;
    try { return { ...await runObscura(body.url, 'networkidle0', options), fallbackReason: nativeError.message }; }
    catch (fallbackError) {
      if (/Obscura is not installed/.test(fallbackError.message)) throw nativeError;
      throw new Error(`${nativeError.message} Rendered fallback also failed: ${fallbackError.message}`);
    }
  }
}

export async function browsePage(body, options = {}) {
  if (!body || typeof body.url !== 'string') throw new Error('browse_page requires a URL.');
  try { return await nativeRead(body.url, options); }
  catch (nativeError) {
    if (options.signal?.aborted) throw nativeError;
    return { ...await runObscura(body.url, 'networkidle0', options), fallbackReason: nativeError.message };
  }
}

function searchResultUrl(value) {
  try {
    const parsed = new URL(value, defaultSearchEndpoint);
    const redirected = parsed.hostname.endsWith('duckduckgo.com') ? parsed.searchParams.get('uddg') : '';
    const target = new URL(redirected || parsed.toString());
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return '';
    target.hash = '';
    return target.toString();
  } catch { return ''; }
}

export async function searchWeb(body, options = {}) {
  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  const limit = Number.isInteger(body?.limit) ? Math.min(10, Math.max(1, body.limit)) : 5;
  if (!query || query.length > 500 || /[\r\n\0]/.test(query)) throw new Error('search_web requires a query of at most 500 characters.');
  const endpoint = options.env?.CLOUDCODE_SEARCH_ENDPOINT || process.env.CLOUDCODE_SEARCH_ENDPOINT || defaultSearchEndpoint;
  const url = new URL(await publicWebUrl(endpoint, options.lookupImpl || lookup));
  url.searchParams.set('q', query);
  const page = await fetchPublicDocument(url.toString(), options);
  const { document } = parseHTML(page.text);
  const results = [];
  for (const row of document.querySelectorAll('.result')) {
    const link = row.querySelector('.result__a');
    const resultUrl = searchResultUrl(link?.getAttribute('href') || '');
    if (!link || !resultUrl) continue;
    results.push({ title: link.textContent.trim().slice(0, 300), url: resultUrl,
      snippet: String(row.querySelector('.result__snippet')?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 700) });
    if (results.length >= limit) break;
  }
  if (!results.length) throw new Error('Search returned no readable results. Try a more specific query or configure another search endpoint.');
  return { query, provider: new URL(endpoint).hostname, results };
}

export async function webToolStatus(options = {}) {
  let obscura = { available: false, path: '' };
  try { obscura = { available: true, path: await resolveObscuraExecutable(options.env || process.env, options.accessImpl || access) }; }
  catch { /* Obscura is an optional rendered-page fallback. */ }
  const searchEndpoint = options.env?.CLOUDCODE_SEARCH_ENDPOINT || process.env.CLOUDCODE_SEARCH_ENDPOINT || defaultSearchEndpoint;
  return { nativeReader: { available: true }, obscura, search: { available: true, endpoint: new URL(searchEndpoint).origin } };
}

export const scrapeUrl = readUrl;
export const browseWeb = browsePage;
