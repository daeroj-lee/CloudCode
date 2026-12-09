import http from 'node:http';
import { createLiveHarness } from './live-harness.mjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverHosts, validAlias } from './hosts.mjs';
import { createSshConnectionManager, runSsh } from './ssh.mjs';
import { listModels, chat, chatStream } from './ollama.mjs';
import { antigravityModels, antigravityChat, antigravitySignIn } from './antigravity.mjs';
import { codexModels, codexChat, codexSignIn } from './codex.mjs';
import { freeApiModels, freeApiChat, freeApiChatStream, freeApiValidateModel, freeApiValidateAgentTool } from './free-api.mjs';
import { listAgents, readAgent } from './agents.mjs';
import { browsePage, browseWeb, readUrl, scrapeUrl, searchWeb, webToolStatus } from './obscura.mjs';
import { memoryPrompt, memoryToolDefinitions, runMemoryTool } from './memory-tools.mjs';
import { validWorkspaceId } from '../desktop/workspace-chat.mjs';
import { resolveContextMentions } from './context-mentions.mjs';
import { cancellableToolBundle, mergeToolBundles } from './tool-runtime.mjs';
import { modelCapabilityIndex } from './model-capabilities.mjs';
import { hasImageAttachments } from './vision-payload.mjs';

const dist = path.resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const send = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
const streamEvent = (res, event) => res.write(JSON.stringify(event) + '\n');
const webToolDefinitions = Object.freeze([
  { type: 'function', function: { name: 'search_web', description: 'Search the public web and return source titles, URLs, and snippets.', parameters: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', description: 'Specific web search query.' }, limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum results; defaults to 5.' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'read_url', description: 'Read a public HTTP or HTTPS page as clean Markdown using the lightweight native reader, with rendered fallback when available.', parameters: { type: 'object', additionalProperties: false, properties: { url: { type: 'string', description: 'Public HTTP or HTTPS URL.' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'browse_page', description: 'Open a difficult or JavaScript-driven public page, using the native reader first and Obscura when rendering is required.', parameters: { type: 'object', additionalProperties: false, properties: { url: { type: 'string', description: 'Public HTTP or HTTPS URL.' } }, required: ['url'] } } }
]);
const webToolNames = new Set(['search_web', 'read_url', 'browse_page', 'browse_web', 'scrape_url']);

function runWebTool(name, args, options) {
  if (name === 'search_web') return searchWeb(args, options);
  if (name === 'read_url') return readUrl(args, options);
  if (name === 'browse_page') return browsePage(args, options);
  if (name === 'browse_web') return browseWeb(args, options);
  if (name === 'scrape_url') return scrapeUrl(args, options);
  throw new Error(`Unknown web tool: ${name}.`);
}
async function jsonBody(req) {
  let size = 0, chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 512 * 1024) throw new Error('Request is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function resolveAuthToken({ authToken, tokenFile = '', readFile = readFileSync } = {}) {
  const hasAuthToken = authToken !== undefined;
  const resolvedTokenFile = typeof tokenFile === 'string' ? tokenFile.trim() : '';
  if (!hasAuthToken && !resolvedTokenFile) return '';
  const token = (hasAuthToken ? String(authToken) : readFile(resolvedTokenFile, 'utf8')).trim();
  if (!/^[A-Za-z0-9._-]{32,256}$/.test(token)) {
    throw new Error('Configured auth token must be 32-256 URL-safe characters.');
  }
  return token;
}

export function parsePublicOrigin(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return null;
  let parsed;
  try { parsed = new URL(value); }
  catch { throw new Error('Invalid public origin URL.'); }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('Public origin must use https:// (or loopback http://).');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Public origin must be an origin only (for example https://code.jdlsys.com).');
  }
  return { origin: parsed.origin, host: parsed.host };
}

export function createCompanion({ allowed = [], discover = discoverHosts, run = runSsh, connections = createSshConnectionManager(), token = randomBytes(32).toString('hex'), privacyMode = false, publicOrigin = '', memory = null, imageStore = null, mcp = null, agentTools = null, taskExecution = null, autoroute = null, contextSettings = () => ({}), onPrivacyChange = null, acquireResources = null } = {}) {
  const allowlist = new Set(allowed);
  if (![...allowlist].every(validAlias)) throw new Error('Invalid startup allowlist.');
  const parsedPublic = parsePublicOrigin(publicOrigin);
  let busy = false;
  let chatBusy = false;
  const harnesses = new Map();
  const harnessRequest = async (body, controller, invoke, emit) => {
    const finish = await taskExecution?.begin(body, controller);
    let failure;
    try {
    if (!body.harnessId) return await invoke(body, controller.signal, emit);
    if (typeof body.harnessId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.harnessId) || harnesses.has(body.harnessId)) throw new Error('Invalid or duplicate task ID.');
    const session = createLiveHarness(body, controller, invoke, emit);
    harnesses.set(body.harnessId, { ...session, windowId: body.windowId, workspaceId: body.workspaceId, chatId: body.chatId });
    try { return await session.run(); }
    finally { harnesses.delete(body.harnessId); }
    } catch (error) { failure = error; throw error; }
    finally { finish?.(failure); }
  };
  let privacyEnabled = Boolean(privacyMode);
  const withTools = body => {
    let settings = {};
    try { settings = contextSettings() || {}; } catch { settings = {}; }
    const mentions = resolveContextMentions(body, settings);
    let enhanced = { ...mentions.body, toolWorkspaceId: body.workspaceId, taskId: undefined, ...taskExecution?.resolve(body) };
    if (memory && validWorkspaceId(body?.workspaceId)) {
      const workspaceId = body.workspaceId;
      try {
        const query = typeof enhanced.messages?.at(-1)?.content === 'string' ? enhanced.messages.at(-1).content.slice(-1000) : '';
        const matches = memory.search(query, workspaceId, 6);
        const recalled = matches.length ? matches : memory.list(workspaceId).slice(0, 2);
        enhanced = { ...enhanced, memoryContext: memoryPrompt(recalled), memoryTools: {
          definitions: memoryToolDefinitions,
          run: (name, args) => runMemoryTool(memory, workspaceId, name, args)
        } };
      } catch { /* Memory is optional for a chat request. */ }
    }
    const windowId = enhanced?.windowId;
    const rawMcpTools = mcp?.toolBundle?.(mentions.mcpConnectorIds);
    const mcpTools = windowId && rawMcpTools ? agentTools?.guardBundle?.(windowId, rawMcpTools, 'mcp_tool') || rawMcpTools : rawMcpTools;
    const rawWebTools = !privacyEnabled && windowId ? {
      definitions: webToolDefinitions,
      prompt: '# Web tools\nUse search_web to discover sources, read_url for ordinary public pages, and browse_page when a page requires rendering. Cite the returned source URLs. Local and private network addresses are blocked.',
      has: name => webToolNames.has(name),
      run: (name, args, options) => runWebTool(name, args, options)
    } : null;
    const webTools = rawWebTools ? agentTools?.guardBundle?.(windowId, rawWebTools, 'web_fetch') || rawWebTools : null;
    const nativeAgentTools = windowId ? agentTools?.toolBundle?.(windowId, enhanced.toolWorkspaceId) : null;
    const combinedTools = mergeToolBundles(nativeAgentTools, webTools, mcpTools, enhanced.memoryTools);
    const guardedTools = taskExecution?.guard(enhanced, combinedTools) || combinedTools;
    return { ...enhanced, ...(guardedTools ? { agentTools: guardedTools } : {}) };
  };
  const withAgentProfile = async body => {
    if (!body?.agent) return body;
    const instructions = await readAgent(body.agent);
    return { ...body, skillPrompt: [body.skillPrompt, `# Selected Agent Profile\n${instructions}`].filter(Boolean).join('\n\n') };
  };
  const withImages = (body, route) => {
    if (hasImageAttachments(body?.messages)) {
      if (!/^\/api\/(ollama|freeapi|codex)\//.test(route)) throw new Error('Antigravity native headless mode accepts text only. Choose Codex, Ollama, or a compatible API to send images.');
      if (!imageStore || !validWorkspaceId(body.workspaceId)) throw new Error('Image attachments require an active desktop workspace.');
    }
    return { ...body, resolveImage: imageStore && validWorkspaceId(body?.workspaceId) ? id => imageStore.read(body.workspaceId, id) : undefined };
  };
  const bindChatCancellation = (body, controller) => {
    body.agentTools = cancellableToolBundle(body.agentTools, controller.signal);
    return () => {
      controller.abort();
      if (body.windowId) agentTools?.cancelRequest?.(body.windowId);
    };
  };
  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const allowedHosts = new Set([new URL(origin).host, ...(parsedPublic ? [parsedPublic.host] : [])]);
    const allowedOrigins = new Set([origin, ...(parsedPublic ? [parsedPublic.origin] : [])]);
    const sameOriginJson = request => Boolean(request.headers.origin && allowedOrigins.has(request.headers.origin) && request.headers['content-type'] === 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (!allowedHosts.has(req.headers.host) || (req.headers.origin && !allowedOrigins.has(req.headers.origin))) {
      return send(res, 403, { error: 'Untrusted origin or host.' });
    }
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, origin).pathname); }
    catch { return send(res, 400, { error: 'Invalid URL.' }); }
    const isCrossSite = req.headers['sec-fetch-site'] === 'cross-site';
    const isCrossSiteNavigation = isCrossSite
      && !pathname.startsWith('/api/')
      && ['GET', 'HEAD'].includes(req.method)
      && req.headers['sec-fetch-mode'] === 'navigate';
    if (isCrossSite && !isCrossSiteNavigation) {
      return send(res, 403, { error: 'Untrusted origin or host.' });
    }
    if (pathname.startsWith('/api/')) {
      const actual = Buffer.from(req.headers.authorization || '');
      const expected = Buffer.from(`Bearer ${token}`);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return send(res, 401, { error: 'Launch token required.' });
      let releaseResources, providerBody;
      try {
        if (/^\/api\/(ollama|freeapi|autoroute|codex|antigravity)\//.test(pathname) && req.method === 'POST' && sameOriginJson(req)) {
          if (privacyEnabled && !pathname.startsWith('/api/ollama/')) return send(res, 403, { error: 'Local-only mode blocks external AI routing.' });
          providerBody = await jsonBody(req);
          if (pathname.includes('/chat') && chatBusy) return send(res, 409, { error: 'An AI reply is already in progress.' });
          releaseResources = await acquireResources?.(pathname.split('/')[2], { chat: pathname.includes('/chat') });
          if (res.destroyed) return;
        }
        if (pathname === '/api/privacy' && req.method === 'GET') return send(res, 200, { enabled: privacyEnabled, networkPolicy: privacyEnabled ? 'loopback-only' : 'connected', externalProvidersBlocked: privacyEnabled });
        if (pathname === '/api/privacy' && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          const body = await jsonBody(req);
          if (typeof body?.enabled !== 'boolean') return send(res, 400, { error: 'Privacy mode must be true or false.' });
          const previous = privacyEnabled;
          privacyEnabled = body.enabled;
          try { await onPrivacyChange?.(privacyEnabled); }
          catch (error) { privacyEnabled = previous; throw error; }
          return send(res, 200, { enabled: privacyEnabled, networkPolicy: privacyEnabled ? 'loopback-only' : 'connected', externalProvidersBlocked: privacyEnabled });
        }
        if (pathname === '/api/harness/steer' && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          const body = await jsonBody(req), task = harnesses.get(body.harnessId);
          if (!task || task.windowId !== body.windowId || task.workspaceId !== body.workspaceId || task.chatId !== body.chatId) return send(res, 409, { error: 'Task ended or belongs to another chat. Keep your correction and send it as a follow-up.' });
          const accepted = task.harness.steer(body.text);
          agentTools?.cancelApprovals?.(body.windowId);
          return send(res, 200, accepted);
        }
        if (pathname === '/api/agents' && req.method === 'GET') return send(res, 200, { agents: await listAgents() });
        if (memory && pathname === '/api/memory/list' && req.method === 'GET') {
          const workspaceId = new URL(req.url, origin).searchParams.get('workspaceId');
          return send(res, 200, { entries: memory.list(workspaceId) });
        }
        if (memory && ['/api/memory/save', '/api/memory/delete'].includes(pathname) && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          const body = await jsonBody(req);
          return send(res, 200, pathname.endsWith('/save') ? memory.save(body.entry, body.id) : memory.remove(body.id));
        }
        if (pathname === '/api/tools/web/status' && req.method === 'GET') {
          return send(res, 200, { ...(await webToolStatus()), enabled: !privacyEnabled });
        }
        if (['/api/tools/search_web', '/api/tools/read_url', '/api/tools/browse_page', '/api/tools/browse_web', '/api/tools/scrape_url'].includes(pathname) && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          if (privacyEnabled) return send(res, 403, { error: 'Local-only mode blocks web browsing tools.' });
          const body = await jsonBody(req);
          const controller = new AbortController();
          const cancel = () => controller.abort();
          res.once('close', cancel);
          try { return send(res, 200, await runWebTool(pathname.split('/').at(-1), body, { signal: controller.signal })); }
          finally { res.off('close', cancel); }
        }
        if (['/api/ollama/chat/stream', '/api/freeapi/chat/stream', '/api/autoroute/chat/stream', '/api/codex/chat/stream', '/api/antigravity/chat/stream'].includes(pathname) && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          const parsedBody = withImages(await withAgentProfile(withTools({ ...providerBody, requestProvider: pathname.split('/')[2] })), pathname);
          const body = pathname.startsWith('/api/autoroute/') ? { ...parsedBody, service: 'autoroute' } : parsedBody;
          if (body.service === 'autoroute' && !autoroute) return send(res, 503, { error: 'Managed connected-provider routing is unavailable. Start Autoroute in the CloudCode desktop app.' });
          if (privacyEnabled && !pathname.startsWith('/api/ollama/')) return send(res, 403, { error: 'Local-only mode blocks external AI routing.' });
          if (privacyEnabled && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(body?.url || '')) return send(res, 403, { error: 'Local-only mode permits only Ollama on this PC.' });
          if (chatBusy) return send(res, 409, { error: 'An AI reply is already in progress.' });
          const controller = new AbortController();
          const cancel = bindChatCancellation(body, controller);
          res.once('close', cancel);
          chatBusy = true;
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
          try {
            const isOllama = pathname.startsWith('/api/ollama/');
            const cli = pathname.startsWith('/api/codex/') ? codexChat : pathname.startsWith('/api/antigravity/') ? antigravityChat : null;
            const result = await harnessRequest(body, controller, async (next, signal, emit) => {
              if (!cli) return isOllama ? chatStream(next, signal, emit, fetch) : freeApiChatStream(autoroute && body.service === 'autoroute' ? { ...next, model: await autoroute.routeModel(body.model) } : next, signal, emit);
              const value = await cli(next, signal); emit({ type: 'content', text: value.content }); return value;
            }, event => streamEvent(res, event));
            streamEvent(res, { type: 'done', usage: result.usage });
          } catch (error) {
            if (!res.destroyed) streamEvent(res, { type: 'error', error: error.message || 'Model stream failed.', code: error.code });
          } finally {
            chatBusy = false;
            res.off('close', cancel);
            if (!res.destroyed) res.end();
          }
          return;
        }
        if (['/api/ollama/models', '/api/ollama/chat', '/api/antigravity/models', '/api/antigravity/chat', '/api/antigravity/signin', '/api/codex/models', '/api/codex/chat', '/api/codex/signin', '/api/freeapi/models', '/api/freeapi/validate', '/api/freeapi/chat', '/api/autoroute/models', '/api/autoroute/validate', '/api/autoroute/chat'].includes(pathname) && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          const parsedBody = pathname.endsWith('/chat') ? withImages(await withAgentProfile(withTools({ ...providerBody, requestProvider: pathname.split('/')[2] })), pathname) : providerBody;
          const body = pathname.startsWith('/api/autoroute/') ? { ...parsedBody, service: 'autoroute' } : parsedBody;
          if (body.service === 'autoroute' && !autoroute) return send(res, 503, { error: 'Managed connected-provider routing is unavailable. Start Autoroute in the CloudCode desktop app.' });
          if (privacyEnabled && !pathname.startsWith('/api/ollama/')) return send(res, 403, { error: 'Local-only mode blocks external AI providers and account-backed CLIs.' });
          if (privacyEnabled && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(body?.url || '')) return send(res, 403, { error: 'Local-only mode permits only Ollama on this PC.' });
          const isChat = pathname.endsWith('/chat');
          if (isChat && chatBusy) return send(res, 409, { error: 'An AI reply is already in progress.' });
          const controller = new AbortController();
          const cancel = isChat ? bindChatCancellation(body, controller) : () => controller.abort();
          res.once('close', cancel);
          if (isChat) chatBusy = true;
          try {
            if (autoroute && body.service === 'autoroute' && pathname.endsWith('/models')) return send(res, 200, await autoroute.routeModels());
            if (autoroute && body.service === 'autoroute' && pathname.endsWith('/validate')) {
              const model = await autoroute.routeModel(body.model, { probe: true });
              return send(res, 200, { ...await freeApiValidateAgentTool({ ...body, model }, controller.signal), model: body.model });
            }
            const action = pathname === '/api/antigravity/signin' ? antigravitySignIn
              : pathname === '/api/codex/signin' ? codexSignIn
              : pathname.startsWith('/api/antigravity/') ? (isChat ? antigravityChat : antigravityModels)
              : pathname.startsWith('/api/codex/') ? (isChat ? codexChat : codexModels)
              : pathname.startsWith('/api/autoroute/') ? (isChat ? freeApiChat : pathname.endsWith('/validate') ? freeApiValidateModel : freeApiModels)
              : pathname.startsWith('/api/freeapi/') ? (isChat ? freeApiChat : pathname.endsWith('/validate') ? freeApiValidateModel : freeApiModels)
              : (isChat ? chat : listModels);
            const result = isChat ? await harnessRequest(body, controller, async (next, signal) => action(autoroute && body.service === 'autoroute' ? { ...next, model: await autoroute.routeModel(body.model) } : next, signal)) : await action(body, controller.signal);
            if (pathname.endsWith('/models') && body.includeCapabilities && Array.isArray(result.models) && !result.modelCapabilities) {
              result.modelCapabilities = modelCapabilityIndex(result.models, result.models);
            }
            return send(res, 200, result);
          } finally {
            if (isChat) chatBusy = false;
            res.off('close', cancel);
          }
        }
        if (pathname === '/api/hosts' && req.method === 'GET') {
          const { aliases, warnings } = await discover();
          return send(res, 200, { hosts: aliases.map(alias => ({ id: alias, name: alias, enabled: allowlist.has(alias) })), warnings });
        }
        if (pathname === '/api/connections' && req.method === 'GET') return send(res, 200, { hosts: connections.status() });
        if (['/api/connect', '/api/disconnect'].includes(pathname) && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          const body = await jsonBody(req);
          if (!body || !validAlias(body.alias) || body.confirm !== body.alias) return send(res, 400, { error: 'Explicit alias confirmation required.' });
          if (!allowlist.has(body.alias)) return send(res, 403, { error: 'This host is not authorized in the companion startup allowlist.' });
          const { aliases } = await discover();
          if (!aliases.includes(body.alias)) return send(res, 404, { error: 'Alias no longer exists in SSH configuration.' });
          return send(res, 200, pathname === '/api/connect' ? await connections.connect(body.alias) : connections.disconnect(body.alias));
        }
        if (['/api/check', '/api/execute'].includes(pathname) && req.method === 'POST') {
          if (!sameOriginJson(req)) return send(res, 403, { error: 'Same-origin JSON required.' });
          if (busy) return send(res, 409, { error: 'An SSH request is already running.' });
          const body = await jsonBody(req);
          if (!body || !validAlias(body.alias) || body.confirm !== body.alias) return send(res, 400, { error: 'Explicit alias confirmation required.' });
          if (!allowlist.has(body.alias)) return send(res, 403, { error: 'This host is not authorized in the companion startup allowlist.' });
          const { aliases } = await discover();
          if (!aliases.includes(body.alias)) return send(res, 404, { error: 'Alias no longer exists in SSH configuration.' });
          const execute = pathname === '/api/execute';
          if (execute && (!['python', 'javascript'].includes(body.language) || typeof body.source !== 'string'
            || Buffer.byteLength(body.source) > 64 * 1024 || body.source.includes('\0'))) return send(res, 400, { error: 'Invalid source or language (64 KiB maximum).' });
          if (busy) return send(res, 409, { error: 'An SSH request is already running.' });
          busy = true;
          try {
            const result = await run(body.alias, execute ? body.language : undefined, execute ? body.source : '');
            return send(res, 200, { ...result, verified: !execute && result.code === 0 && result.stdout.trim() === 'CLOUDCODE_CONNECTED' });
          } finally { busy = false; }
        }
        return send(res, 404, { error: 'Unknown API route or method.' });
      } catch (error) {
        return send(res, 400, { error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message, ...(error.code ? { code: error.code } : {}) });
      } finally { releaseResources?.(); }
    }
    if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, { error: 'Method not allowed.' });
    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.resolve(dist, relative);
    if (!file.startsWith(dist + path.sep) && file !== path.join(dist, 'index.html')) return send(res, 403, { error: 'Invalid path.' });
    if (relative !== 'index.html' && !relative.startsWith('assets/')) return send(res, 404, { error: 'Not found.' });
    try {
      const content = await readFile(file);
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch { send(res, 404, { error: 'UI not built. Run npm run build first.' }); }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.on('close', () => connections.closeAll());
  return {
    server,
    token,
    authorizeHosts(values = []) {
      for (const value of values) {
        if (!validAlias(value)) throw new Error('Invalid SSH alias.');
        allowlist.add(value);
      }
      return [...allowlist];
    }
  };
}
