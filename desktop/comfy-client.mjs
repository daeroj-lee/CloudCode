import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { validWorkspaceId } from './workspace-chat.mjs';

const MAX_WORKFLOW_BYTES = 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_OUTPUTS = 16;
const EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm']);
const validUuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);

export function comfyBaseUrl(value = 'http://127.0.0.1:8188') {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a valid local ComfyUI URL.'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('ComfyUI must use a loopback HTTP URL with a port and no credentials or path.');
  }
  return url.origin;
}

export function comfyConnectionError(error, baseUrl) {
  const message = error instanceof Error ? error.message : String(error || 'Unknown connection error');
  const causeCode = error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause
    ? String(error.cause.code)
    : '';
  if (causeCode === 'ECONNREFUSED' || /fetch failed|connection refused|actively refused/i.test(message)) {
    return new Error(`Cannot reach ComfyUI at ${baseUrl}. Start or install ComfyUI, confirm it is listening on this address, then test again.`);
  }
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timed? out/i.test(message)) {
    return new Error(`ComfyUI at ${baseUrl} did not respond within the connection timeout. Confirm the server is running and responsive, then test again.`);
  }
  return error instanceof Error ? error : new Error(message);
}

function validateWorkflow(workflow) {
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow) || !Object.keys(workflow).length) {
    throw new Error('Provide a ComfyUI API-format workflow object.');
  }
  const serialized = JSON.stringify(workflow);
  if (!serialized || Buffer.byteLength(serialized) > MAX_WORKFLOW_BYTES) throw new Error('ComfyUI workflow exceeds 1 MiB.');
  return workflow;
}

async function limitedJson(response, label) {
  if (!response.ok) throw new Error(`${label} failed (HTTP ${response.status}).`);
  let size = 0;
  const chunks = [];
  if (!response.body) throw new Error(`${label} returned no data.`);
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_JSON_BYTES) throw new Error(`${label} response exceeds 1 MiB.`);
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error(`${label} returned invalid JSON.`); }
}

function outputDescriptor(value) {
  if (!value || typeof value.filename !== 'string' || value.filename.length > 255
    || !/^[^\\/\x00-\x1f]+$/.test(value.filename) || value.filename.includes('..')) throw new Error('ComfyUI returned an invalid output filename.');
  const subfolder = value.subfolder || '';
  if (typeof subfolder !== 'string' || subfolder.length > 256 || subfolder.startsWith('/')
    || subfolder.includes('\\') || subfolder.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('ComfyUI returned an invalid output subfolder.');
  }
  if ((value.type || 'output') !== 'output') throw new Error('ComfyUI returned a non-output file.');
  const extension = path.extname(value.filename).toLowerCase();
  if (!EXTENSIONS.has(extension)) throw new Error('ComfyUI returned an unsupported media format.');
  return { filename: value.filename, subfolder, type: 'output', extension };
}

function waitForOpen(socket, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (socket.readyState === 1) return resolve();
    const finish = error => { cleanup(); error ? reject(error) : resolve(); };
    const onOpen = () => finish();
    const onError = () => finish(new Error('Cannot open the local ComfyUI WebSocket.'));
    const onClose = () => finish(new Error('ComfyUI WebSocket closed before it opened.'));
    const onAbort = () => finish(new Error('ComfyUI generation cancelled.'));
    const timer = setTimeout(() => finish(new Error('ComfyUI WebSocket connection timed out.')), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function watchPrompt(socket, promptId, signal, timeoutMs, onProgress) {
  let finish;
  const promise = new Promise((resolve, reject) => {
    let started = false;
    const done = error => { cleanup(); error ? reject(error) : resolve(); };
    finish = done;
    const onMessage = event => {
      if (typeof event.data !== 'string' || event.data.length > 64 * 1024) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      const data = message?.data;
      if (!data || typeof data !== 'object' || (data.prompt_id && data.prompt_id !== promptId)) return;
      if (message.type === 'execution_start' && data.prompt_id === promptId) {
        started = true;
        onProgress?.({ stage: 'running', promptId });
      } else if (message.type === 'progress' && (data.prompt_id === promptId || started)) {
        const value = Number(data.value), max = Number(data.max);
        if (Number.isFinite(value) && Number.isFinite(max) && max > 0) onProgress?.({ stage: 'progress', promptId, value, max, percent: Math.min(100, Math.max(0, Math.round(value / max * 100))) });
      } else if (message.type === 'executed' && data.prompt_id === promptId) {
        onProgress?.({ stage: 'node-complete', promptId, nodeId: data.node });
      } else if (message.type === 'execution_error' && data.prompt_id === promptId) {
        done(new Error(`ComfyUI execution failed: ${String(data.exception_message || 'Unknown error').slice(0, 300)}`));
      } else if (message.type === 'execution_interrupted' && data.prompt_id === promptId) {
        done(new Error('ComfyUI execution was interrupted.'));
      } else if (message.type === 'executing' && data.prompt_id === promptId && data.node === null) {
        done();
      }
    };
    const onClose = () => done(new Error('ComfyUI WebSocket closed before generation finished.'));
    const onError = () => done(new Error('ComfyUI WebSocket failed during generation.'));
    const onAbort = () => done(new Error('ComfyUI generation cancelled.'));
    const timer = setTimeout(() => done(new Error('ComfyUI generation timed out.')), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      socket.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    socket.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  promise.catch(() => {});
  return { promise, cancel: () => finish(new Error('ComfyUI generation stopped before queueing.')) };
}

export class ComfyClient {
  constructor({ dataRoot, baseUrl = 'http://127.0.0.1:8188', fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket,
    connectTimeoutMs = 10000, generationTimeoutMs = 30 * 60 * 1000 } = {}) {
    if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot)) throw new Error('ComfyUI requires an absolute local data root.');
    if (typeof fetchImpl !== 'function' || typeof WebSocketImpl !== 'function') throw new Error('ComfyUI HTTP and WebSocket clients are required.');
    this.dataRoot = dataRoot;
    this.baseUrl = comfyBaseUrl(baseUrl);
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 100 || !Number.isInteger(generationTimeoutMs) || generationTimeoutMs < 100) {
      throw new Error('ComfyUI timeouts must be positive millisecond integers.');
    }
    this.connectTimeoutMs = connectTimeoutMs;
    this.generationTimeoutMs = generationTimeoutMs;
  }

  async status(signal) {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/system_stats`, {
        redirect: 'error', signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(this.connectTimeoutMs)])
      });
      await limitedJson(response, 'ComfyUI status');
      return { connected: true, url: this.baseUrl };
    } catch (error) {
      throw comfyConnectionError(error, this.baseUrl);
    }
  }

  async objectInfo(nodeType = 'CheckpointLoaderSimple', signal) {
    if (typeof nodeType !== 'string' || !/^[A-Za-z0-9_]{1,80}$/.test(nodeType)) throw new Error('Invalid ComfyUI node type.');
    const response = await this.fetchImpl(`${this.baseUrl}/object_info/${encodeURIComponent(nodeType)}`, {
      redirect: 'error', signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(this.connectTimeoutMs)])
    });
    return limitedJson(response, 'ComfyUI object information');
  }

  async uploadImage(sourcePath, signal) {
    if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) throw new Error('Choose an absolute source image path.');
    const extension = path.extname(sourcePath).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(extension)) throw new Error('ComfyUI image editing supports PNG, JPEG, and WebP source files.');
    const details = await stat(sourcePath);
    if (!details.isFile() || details.size <= 0 || details.size > 64 * 1024 * 1024) throw new Error('The source image must be a file no larger than 64 MiB.');
    const form = new FormData();
    form.set('image', new Blob([await readFile(sourcePath)]), path.basename(sourcePath));
    form.set('overwrite', 'false');
    const response = await this.fetchImpl(`${this.baseUrl}/upload/image`, {
      method: 'POST', redirect: 'error', body: form,
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(2 * 60 * 1000)])
    });
    const result = await limitedJson(response, 'ComfyUI image upload');
    if (typeof result?.name !== 'string' || !result.name || result.name.length > 255) throw new Error('ComfyUI returned an invalid uploaded image name.');
    return result;
  }

  async queueWorkflow(workflow, { clientId, promptId, signal }) {
    validateWorkflow(workflow);
    if (!validUuid(clientId) || !validUuid(promptId)) throw new Error('Invalid ComfyUI job identifier.');
    const response = await this.fetchImpl(`${this.baseUrl}/prompt`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: clientId, prompt_id: promptId }),
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(this.connectTimeoutMs)])
    });
    const result = await limitedJson(response, 'ComfyUI prompt queue');
    if (result?.prompt_id !== promptId) throw new Error('ComfyUI returned an unexpected prompt identifier.');
    if (result.node_errors && Object.keys(result.node_errors).length) throw new Error('ComfyUI rejected one or more workflow nodes.');
    return result;
  }

  async history(promptId, signal) {
    if (!validUuid(promptId)) throw new Error('Invalid ComfyUI prompt identifier.');
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await this.fetchImpl(`${this.baseUrl}/history/${encodeURIComponent(promptId)}`, {
        redirect: 'error', signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(this.connectTimeoutMs)])
      });
      const result = await limitedJson(response, 'ComfyUI history');
      if (result?.[promptId]) return result[promptId];
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 250);
        const onAbort = () => { clearTimeout(timer); reject(new Error('ComfyUI generation cancelled.')); };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    }
    throw new Error('ComfyUI finished but its output history was not available.');
  }

  async saveOutput(descriptor, workspaceId, promptId, index, signal) {
    if (!validWorkspaceId(workspaceId) || !validUuid(promptId) || !Number.isInteger(index) || index < 1 || index > MAX_OUTPUTS) {
      throw new Error('Invalid ComfyUI output destination.');
    }
    const output = outputDescriptor(descriptor);
    const url = new URL(`${this.baseUrl}/view`);
    url.searchParams.set('filename', output.filename);
    url.searchParams.set('subfolder', output.subfolder);
    url.searchParams.set('type', output.type);
    const response = await this.fetchImpl(url, {
      redirect: 'error', signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(2 * 60 * 1000)])
    });
    if (!response.ok || !response.body) throw new Error(`ComfyUI output download failed (HTTP ${response.status}).`);
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
    if (!contentType.startsWith('image/') && !contentType.startsWith('video/') && contentType !== 'application/octet-stream') {
      throw new Error('ComfyUI returned an unexpected output media type.');
    }
    const isVideo = ['.mp4', '.webm'].includes(output.extension);
    if ((isVideo && contentType.startsWith('image/')) || (!isVideo && contentType.startsWith('video/'))) {
      throw new Error('ComfyUI output type does not match its filename.');
    }
    const directory = path.join(this.dataRoot, 'workspaces', workspaceId, 'generated');
    await mkdir(directory, { recursive: true });
    const resolvedRoot = await realpath(this.dataRoot);
    const resolvedDirectory = await realpath(directory);
    const relativeDirectory = path.relative(resolvedRoot, resolvedDirectory);
    if (!relativeDirectory || relativeDirectory.startsWith('..') || path.isAbsolute(relativeDirectory)) {
      throw new Error('ComfyUI output directory escapes the local data root.');
    }
    const filePath = path.join(directory, `comfy-${promptId}-${index}${output.extension}`);
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    let handle;
    let size = 0;
    try {
      handle = await open(temporary, 'wx', 0o600);
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_OUTPUT_BYTES) throw new Error('ComfyUI output exceeds the 256 MiB limit.');
        await handle.writeFile(chunk);
      }
      if (!size) throw new Error('ComfyUI returned an empty output file.');
      await handle.close();
      handle = null;
      await rename(temporary, filePath);
    } catch (error) {
      await handle?.close().catch(() => {});
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    return { path: filePath, kind: isVideo ? 'video' : 'image', bytes: size, mimeType: contentType };
  }

  async runWorkflow({ workflow, workspaceId, signal, onProgress } = {}) {
    if (!validWorkspaceId(workspaceId)) throw new Error('Choose a valid workspace before generating media.');
    validateWorkflow(workflow);
    const clientId = randomUUID();
    const promptId = randomUUID();
    const report = update => { try { onProgress?.(update); } catch { /* Progress observers must not cancel a queued job. */ } };
    const wsUrl = new URL(this.baseUrl.replace(/^http:/, 'ws:') + '/ws');
    wsUrl.searchParams.set('clientId', clientId);
    const socket = new this.WebSocketImpl(wsUrl.toString());
    try {
      await waitForOpen(socket, signal, this.connectTimeoutMs);
      const watch = watchPrompt(socket, promptId, signal, this.generationTimeoutMs, report);
      try { await this.queueWorkflow(workflow, { clientId, promptId, signal }); }
      catch (error) { watch.cancel(); throw error; }
      report({ stage: 'queued', promptId });
      await watch.promise;
      report({ stage: 'retrieving', promptId });
      const history = await this.history(promptId, signal);
      if (history.status?.status_str === 'error') throw new Error('ComfyUI reported a failed workflow.');
      const descriptors = Object.values(history.outputs || {}).flatMap(output => [
        ...(Array.isArray(output.images) ? output.images : []),
        ...(Array.isArray(output.gifs) ? output.gifs : []),
        ...(Array.isArray(output.videos) ? output.videos : [])
      ]);
      if (!descriptors.length) throw new Error('ComfyUI finished without a saved image or video output.');
      if (descriptors.length > MAX_OUTPUTS) throw new Error('ComfyUI returned too many output files.');
      const files = [];
      for (const descriptor of descriptors) files.push(await this.saveOutput(descriptor, workspaceId, promptId, files.length + 1, signal));
      report({ stage: 'complete', promptId, count: files.length });
      return { promptId, files, filePath: files[0].path };
    } finally {
      socket.close();
    }
  }
}
