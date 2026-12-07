import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectionModels, connectedRoutePlan, localProvider, managedAutorouteRoutes, routeOwner } from './autoroute-policy.mjs';

const defaultPort = 20128;
const managedNodeVersion = '24.19.0';
const supportedImports = Object.freeze({ openai: 'openai', groq: 'groq', openrouter: 'openrouter', nvidia: 'nvidia' });

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function providerConnections(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ['connections', 'providers', 'data', 'items']) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  return [];
}

function providerIsReady(provider) {
  if (!provider || provider.isActive === false || provider.is_active === false) return false;
  const status = String(provider.testStatus || provider.test_status || '').trim().toLowerCase();
  return !status || ['active', 'ok', 'passed', 'ready', 'success'].includes(status);
}

function cliPath(resourcesPath = process.resourcesPath, runtimeRoot = '') {
  const managed = runtimeRoot ? path.join(runtimeRoot, 'node_modules', 'omniroute', 'bin', 'omniroute.mjs') : '';
  const development = fileURLToPath(new URL('../node_modules/omniroute/bin/omniroute.mjs', import.meta.url));
  const packaged = resourcesPath ? path.join(resourcesPath, 'app.asar.unpacked', 'node_modules', 'omniroute', 'bin', 'omniroute.mjs') : '';
  const resolved = [managed, packaged, development].find(candidate => candidate && existsSync(candidate));
  if (!resolved) throw new Error('Autoroute is not installed yet. Select Start Autoroute to install the managed runtime.');
  return resolved;
}

export class AutorouteService extends EventEmitter {
  #child = null;
  #state = 'stopped';
  #logs = [];
  #version = '';
  #providers = [];
  #startPromise = null;
  #error = '';
  #routingPromise = null;
  #routing = null;
  #routingAt = 0;
  #catalogErrors = new Set();

  constructor({ dataRoot, apiKey, env = process.env, fetchImpl = fetch, spawnImpl = spawn, resourcesPath = process.resourcesPath, runtimeResolver,
    port = defaultPort, dataDirectory, getProviderRecords = () => [] } = {}) {
    super();
    if (typeof dataRoot !== 'string' || !dataRoot) throw new Error('Autoroute needs a private data directory.');
    if (typeof apiKey !== 'string' || !/^sk-cloudcode-[a-f0-9]{32,}$/i.test(apiKey)) throw new Error('Autoroute needs a private runtime key.');
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Autoroute needs a valid local port.');
    this.dataRoot = dataRoot;
    this.apiKey = apiKey;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.spawnImpl = spawnImpl;
    this.resourcesPath = resourcesPath;
    this.port = port;
    this.baseUrl = `http://127.0.0.1:${port}`;
    this.runtimeRoot = path.join(dataRoot, 'runtime');
    this.dataDirectory = dataDirectory || path.join(dataRoot, 'data');
    this.resolveRuntime = runtimeResolver || (() => this.#installNodeRuntime());
    this.getProviderRecords = getProviderRecords;
  }

  snapshot() {
    return {
      state: this.#state,
      error: this.#error,
      runtimeVersion: managedNodeVersion,
      installed: (() => { try { cliPath(this.resourcesPath, this.runtimeRoot); return true; } catch { return false; } })(),
      baseUrl: `${this.baseUrl}/v1`,
      version: this.#version,
      providerCount: this.#providers.length,
      activeProviderCount: this.#providers.filter(provider => providerIsReady(provider) && !this.#catalogErrors.has(provider.id)).length,
      providers: this.#providers.map(provider => ({
        id: String(provider.id || ''),
        provider: String(provider.provider || ''),
        name: String(provider.name || provider.provider || 'Provider'),
        active: providerIsReady(provider) && !this.#catalogErrors.has(provider.id),
        testStatus: this.#catalogErrors.has(provider.id) ? 'Model catalog unavailable — check credentials or server' : String(provider.testStatus || provider.test_status || '')
      })),
      logs: [...this.#logs]
    };
  }

  #log(level, value) {
    const text = String(value || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replaceAll(this.apiKey, '[redacted]').trim().slice(0, 3000);
    if (!text) return;
    const entry = { level, text, at: Date.now() };
    this.#logs = [...this.#logs, entry].slice(-100);
    this.emit('log', entry);
    this.emit('status', this.snapshot());
  }

  async #request(endpoint, options = {}) {
    const response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
      ...options,
      headers: { Authorization: `Bearer ${this.apiKey}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
      signal: AbortSignal.timeout(options.timeout || 15000)
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* Report the bounded raw response below. */ }
    if (!response.ok) throw new Error(`Autoroute HTTP ${response.status}: ${String(data?.error?.message || data?.error || text || response.statusText).slice(0, 500)}`);
    return data;
  }

  async #refresh() {
    const [health, providers] = await Promise.all([this.#request('/api/monitoring/health'), this.#request('/api/providers')]);
    this.#version = String(health?.version || '');
    this.#providers = providerConnections(providers);
    return this.snapshot();
  }

  async start() {
    if (this.#state === 'ready') return this.#refresh();
    if (this.#startPromise) return this.#startPromise;
    this.#startPromise = this.#start();
    try { return await this.#startPromise; }
    finally { this.#startPromise = null; }
  }

  async #start() {
    this.#state = 'starting';
    this.#error = '';
    this.#log('info', 'Starting Autoroute.');
    try {
      try {
        const existing = await this.#refresh();
        this.#state = 'ready';
        this.#log('info', 'Autoroute is already running for CloudCode.');
        return { ...existing, state: 'ready' };
      } catch { /* Start the managed runtime. */ }

      let executable;
      try { executable = cliPath(this.resourcesPath, this.runtimeRoot); }
      catch { executable = await this.install(); }
      const runtime = await this.resolveRuntime();
      this.#state = 'starting';
      const env = { ...this.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
      env[pathKey] = `${path.dirname(runtime.executable)}${path.delimiter}${env[pathKey] || ''}`;
      const port = String(this.port);
      const child = this.spawnImpl(runtime.executable, [executable, 'serve', '--headless', '--no-open', '--port', port], {
        windowsHide: true,
        shell: false,
        cwd: path.dirname(executable),
        env: {
          ...env,
          DATA_DIR: this.dataDirectory,
          OMNIROUTE_CLI_SKIP_DEFAULT_DATA_ENV: '1',
          OMNIROUTE_SERVER_HOST: '127.0.0.1',
          REQUIRE_API_KEY: 'true',
          OMNIROUTE_API_KEY: this.apiKey,
          ROUTER_API_KEY: this.apiKey,
          PORT: port,
          API_PORT: port,
          DASHBOARD_PORT: port
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      this.#child = child;
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', value => this.#log('info', value));
      child.stderr?.on('data', value => this.#log('error', value));
      child.once('error', error => { this.#state = 'error'; this.#error = error.message; this.#log('error', error.message); });
      child.once('exit', code => {
        if (this.#child === child) this.#child = null;
        if (this.#state !== 'stopping' && this.#state !== 'stopped') {
          this.#state = 'error';
          const detail = this.#logs.filter(entry => entry.level === 'error').slice(-2).map(entry => entry.text).join('\n');
          this.#error = `Autoroute stopped with exit code ${code ?? 'unknown'}.${detail ? `\n${detail}` : ''}`;
          this.#log('error', this.#error);
        }
      });

      const deadline = Date.now() + 90000;
      let lastError;
      while (Date.now() < deadline) {
        if (this.#child !== child || this.#state === 'error') throw new Error(this.#error || 'Autoroute exited during startup.');
        try {
          const snapshot = await this.#refresh();
          this.#state = 'ready';
          this.#log('info', 'Autoroute is ready.');
          return { ...snapshot, state: 'ready' };
        } catch (error) { lastError = error; }
        await wait(750);
      }
      throw new Error(`Autoroute did not become ready within 90 seconds. ${lastError?.message || ''}`.trim());
    } catch (error) {
      this.#state = 'error';
      this.#error = error.message;
      this.#log('error', error.message);
      await this.stop();
      this.#state = 'error';
      this.emit('status', this.snapshot());
      throw error;
    }
  }

  async install() {
    try { return cliPath(this.resourcesPath, this.runtimeRoot); }
    catch { /* Install the pinned official runtime into CloudCode's user-data directory. */ }
    this.#state = 'installing';
    this.#log('info', 'Installing the managed Autoroute runtime. This first-time step can take several minutes.');
    await mkdir(this.runtimeRoot, { recursive: true });
    const runner = await this.resolveRuntime();
    await new Promise((resolve, reject) => {
      const args = [runner.npmCli, 'install', '--prefix', this.runtimeRoot, '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--save-exact', 'omniroute@3.8.52'];
      const child = this.spawnImpl(runner.executable, args, {
        windowsHide: true, shell: false, cwd: this.runtimeRoot, env: { ...this.env }, stdio: ['ignore', 'pipe', 'pipe']
      });
      let output = '';
      const append = (level, value) => { output = (output + String(value || '')).slice(-64 * 1024); this.#log(level, value); };
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on?.('data', value => append('info', value));
      child.stderr?.on?.('data', value => append('error', value));
      const timer = setTimeout(() => { child.kill?.(); reject(new Error('Autoroute installation timed out after ten minutes.')); }, 10 * 60 * 1000);
      child.once('error', error => { clearTimeout(timer); reject(new Error(`Could not start the Autoroute installer: ${error.message}`)); });
      child.once('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(output.trim().slice(-2000) || `Autoroute installation exited with code ${code}.`));
      });
    });
    const installed = cliPath(this.resourcesPath, this.runtimeRoot);
    this.#log('info', 'Autoroute installation completed.');
    return installed;
  }

  async #installNodeRuntime() {
    if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
      throw new Error('Automatic Autoroute installation currently supports 64-bit Windows. Install Node.js with npm, restart CloudCode, and try again.');
    }
    const version = managedNodeVersion;
    const archiveName = `node-v${version}-win-${process.arch}.zip`;
    const runtimeDirectory = path.join(this.dataRoot, 'node-runtime');
    const extractedDirectory = path.join(runtimeDirectory, `node-v${version}-win-${process.arch}`);
    const executable = path.join(extractedDirectory, 'node.exe');
    const npmCli = path.join(extractedDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(executable) && existsSync(npmCli)) return { executable, npmCli };
    this.#log('info', `Downloading the verified Node.js ${version} runtime required by Autoroute.`);
    await mkdir(runtimeDirectory, { recursive: true });
    const baseUrl = `https://nodejs.org/dist/v${version}`;
    const checksumsResponse = await this.fetchImpl(`${baseUrl}/SHASUMS256.txt`, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!checksumsResponse.ok) throw new Error(`Could not verify the Node.js runtime (HTTP ${checksumsResponse.status}).`);
    const checksums = await checksumsResponse.text();
    if (Buffer.byteLength(checksums) > 1024 * 1024) throw new Error('The Node.js checksum file is unexpectedly large.');
    const escapedName = archiveName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expected = checksums.match(new RegExp(`^([a-f0-9]{64})\\s+${escapedName}$`, 'mi'))?.[1]?.toLowerCase();
    if (!expected) throw new Error(`Node.js did not publish a checksum for ${archiveName}.`);
    const archiveResponse = await this.fetchImpl(`${baseUrl}/${archiveName}`, { redirect: 'error', signal: AbortSignal.timeout(120000) });
    if (!archiveResponse.ok) throw new Error(`Could not download the Node.js runtime (HTTP ${archiveResponse.status}).`);
    const declaredSize = Number(archiveResponse.headers.get('content-length') || 0);
    if (declaredSize > 120 * 1024 * 1024) throw new Error('The Node.js runtime download is unexpectedly large.');
    const bytes = Buffer.from(await archiveResponse.arrayBuffer());
    if (!bytes.length || bytes.length > 120 * 1024 * 1024) throw new Error('The Node.js runtime download is invalid.');
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expected) throw new Error('The Node.js runtime checksum did not match the official release.');
    const archivePath = path.join(runtimeDirectory, archiveName);
    await writeFile(archivePath, bytes, { mode: 0o600 });
    try {
      const tar = path.join(this.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      await new Promise((resolve, reject) => {
        const child = this.spawnImpl(tar, ['-xf', archivePath, '-C', runtimeDirectory], { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
        let errorOutput = '';
        child.stderr?.on?.('data', value => { errorOutput = (errorOutput + String(value || '')).slice(-4000); });
        child.once('error', error => reject(new Error(`Could not extract the Node.js runtime: ${error.message}`)));
        child.once('close', code => code === 0 ? resolve() : reject(new Error(errorOutput.trim() || `Node.js runtime extraction exited with code ${code}.`)));
      });
    } finally { await rm(archivePath, { force: true }); }
    if (!existsSync(executable) || !existsSync(npmCli)) throw new Error('The verified Node.js runtime was downloaded but could not be extracted.');
    return { executable, npmCli };
  }

  async status() {
    if (this.#state !== 'ready') return this.snapshot();
    try {
      const snapshot = await this.#refresh();
      this.#state = 'ready';
      return { ...snapshot, state: 'ready' };
    } catch (error) {
      this.#state = 'error';
      this.#error = error.message;
      this.#log('error', error.message);
      return this.snapshot();
    }
  }

  async syncProviders(records = [], { includeOllama = true } = {}) {
    await this.start();
    await this.#refresh();
    const existing = new Set(this.#providers.map(provider => `${provider.provider}:${String(provider.name || '').toLowerCase()}`));
    const imported = [];
    const skipped = [];
    const candidates = records.flatMap(record => supportedImports[record?.service] && typeof record.key === 'string' && record.key
      ? [{ provider: supportedImports[record.service], apiKey: record.key, name: `CloudCode ${record.name || record.service}` }] : []);
    if (includeOllama) candidates.unshift({
      provider: 'ollama', apiKey: 'ollama-local', name: 'CloudCode Local Ollama',
      providerSpecificData: { baseUrl: 'http://127.0.0.1:11434' }
    });
    for (const candidate of candidates) {
      const identity = `${candidate.provider}:${candidate.name.toLowerCase()}`;
      if (existing.has(identity)) { skipped.push(candidate.name); continue; }
      try {
        await this.#request('/api/providers', { method: 'POST', body: JSON.stringify(candidate), timeout: 30000 });
        existing.add(identity);
        imported.push(candidate.name);
      } catch (error) {
        skipped.push(`${candidate.name}: ${error.message}`);
      }
    }
    await this.#refresh();
    this.#routingAt = 0;
    return { ...this.snapshot(), imported, skipped };
  }

  async routing({ force = false } = {}) {
    if (!force && this.#routing && Date.now() - this.#routingAt < 60000) return this.#routing;
    if (this.#routingPromise) return this.#routingPromise;
    this.#routingPromise = this.#configureRouting();
    try { return await this.#routingPromise; }
    finally { this.#routingPromise = null; }
  }

  async #configureRouting() {
    await this.start();
    const records = this.getProviderRecords();
    const candidates = [];
    for (const connection of this.#providers.filter(providerIsReady)) {
      const endpoint = `/api/providers/${encodeURIComponent(connection.id)}/models?excludeHidden=true`;
      let catalog;
      try { catalog = await this.#request(endpoint); }
      catch (error) {
        // Re-import only a matching CloudCode-owned credential. Never guess another account.
        const record = records.find(item => supportedImports[item.service] === connection.provider && connection.name === `CloudCode ${item.name || item.service}`);
        const local = localProvider(connection.provider);
        if (!/storage_encryption|cannot be decrypted/i.test(error.message) || (!record && !local)) {
          this.#catalogErrors.add(connection.id); this.#log('warn', `${connection.name || connection.provider}: model catalog unavailable; excluded from routing.`); continue;
        }
        try {
          await this.#request(`/api/providers/${encodeURIComponent(connection.id)}`, { method: 'PUT', body: JSON.stringify({ apiKey: local ? 'ollama-local' : record.key }) });
          catalog = await this.#request(endpoint);
        } catch {
          this.#catalogErrors.add(connection.id); this.#log('warn', `${connection.name || connection.provider}: credential repair failed; excluded from routing.`); continue;
        }
      }
      if (localProvider(connection.provider)) {
        try {
          const base = new URL(connection.providerSpecificData?.baseUrl || 'http://127.0.0.1:11434');
          if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('Invalid Ollama endpoint');
          const response = await this.fetchImpl(new URL('/api/tags', base), { redirect: 'error', signal: AbortSignal.timeout(5000) });
          if (!response.ok) throw new Error('Ollama is unavailable');
          const text = await response.text();
          if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('Ollama catalog too large');
          const loaded = (JSON.parse(text).models || []).slice(0, 32);
          const models = [];
          // Inspect capabilities without generating tokens; cap concurrent local requests.
          for (let index = 0; index < loaded.length; index += 4) {
            const batch = await Promise.all(loaded.slice(index, index + 4).map(async item => {
              try {
                const inspected = await this.fetchImpl(new URL('/api/show', base), { method: 'POST', redirect: 'error',
                  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: item.name }), signal: AbortSignal.timeout(5000) });
                if (!inspected.ok) return null;
                const metadata = await inspected.json();
                const capabilities = metadata.capabilities;
                if (!Array.isArray(capabilities) || !capabilities.includes('tools')) return null;
                return { id: item.name, supportsTools: true, supportsVision: capabilities.includes('vision') };
              } catch { return null; }
            }));
            models.push(...batch.filter(Boolean));
          }
          catalog = { models };
        } catch {
          this.#catalogErrors.add(connection.id); this.#log('warn', `${connection.name || connection.provider}: loaded Ollama models unavailable; excluded from routing.`); continue;
        }
      }
      candidates.push(...connectionModels(connection, catalog));
      this.#catalogErrors.delete(connection.id);
    }
    const existingPayload = await this.#request('/api/combos');
    const existing = existingPayload?.combos || [];
    const routes = new Map();
    for (const route of managedAutorouteRoutes) {
      const plan = connectedRoutePlan(route, candidates);
      for (const probe of [false, true]) {
        const value = probe ? { ...plan, name: `${plan.name}-probe`, config: { ...plan.config,
          responseValidation: { jsonPathPredicates: [{ path: 'choices[0].message.tool_calls[0].function.name', condition: 'equals', value: 'capability_probe' }] } } } : plan;
        const saved = existing.find(item => item.name === value.name);
        if (saved && saved.description !== routeOwner) throw new Error(`Autoroute name ${value.name} belongs to a custom route. Rename it before enabling managed routing.`);
        // Remove stale managed routes so an empty pool can never use an old connection.
        if (!value.models.length) {
          if (saved) await this.#request(`/api/combos/${encodeURIComponent(saved.id)}`, { method: 'DELETE' });
          continue;
        }
        await this.#request(saved ? `/api/combos/${encodeURIComponent(saved.id)}` : '/api/combos', {
          method: saved ? 'PUT' : 'POST', body: JSON.stringify(value)
        });
      }
      if (plan.models.length) routes.set(route, plan);
    }
    this.#routing = routes;
    this.#routingAt = Date.now();
    return routes;
  }

  async routeModel(route, { probe = false } = {}) {
    const plan = (await this.routing()).get(route);
    if (!plan) throw new Error(`No eligible connected models for ${route}. Check provider credentials, loaded models, and route restrictions.`);
    return `${plan.name}${probe ? '-probe' : ''}`;
  }

  async routeModels() {
    const routes = await this.routing();
    return { models: [...routes.keys()], service: 'autoroute', modelCapabilities: {} };
  }

  async stop() {
    const child = this.#child;
    this.#state = 'stopping';
    if (child?.pid) {
      if (process.platform === 'win32') {
        await new Promise(resolve => {
          const killer = this.spawnImpl('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
          killer.once('error', resolve);
          killer.once('close', resolve);
        });
      } else if (typeof child.kill === 'function') child.kill('SIGTERM');
    }
    this.#child = null;
    this.#state = 'stopped';
    this.#log('info', 'Autoroute stopped.');
    return this.snapshot();
  }
}

export const autorouteCliPath = cliPath;
