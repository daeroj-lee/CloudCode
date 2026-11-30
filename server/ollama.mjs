import { OllamaModelLifecycle } from './ollama-lifecycle.mjs';
const modelLifecycle = new OllamaModelLifecycle();
import { ThinkTagFilter } from './think-filter.mjs';
import { rollingContext } from './chat-context.mjs';
import { toolArguments, toolFailure } from './tool-recovery.mjs';
import { ReflexionState } from './tool-reflexion.mjs';
import { formalToolCallCorrection, needsExecuteCommandRetry } from './tool-intent.mjs';
import { mergeToolBundles } from './tool-runtime.mjs';
import { IncrementalToolCallParser } from './incremental-tool-call.mjs';
import { modelCapabilityIndex } from './model-capabilities.mjs';
import { visionPayload } from './vision-payload.mjs';
import { normalizeOllamaRuntimeSettings } from './ollama-runtime.mjs';
import { cloudCodeCorePrompt } from './core-prompt.mjs';

function chatToolRuntime(body) {
  return mergeToolBundles(body.agentTools, body.mcpTools, body.memoryTools);
}

export function ollamaRuntimeOptions(body = {}) {
  const settings = normalizeOllamaRuntimeSettings(body);
  return {
    maxAgentSteps: settings.maxAgentSteps,
    request: {
      keep_alive: settings.keepAlive ? '2m' : 0,
      options: {
        num_ctx: settings.contextWindow,
        ...(settings.gpuLayers === 'auto' ? {} : { num_gpu: settings.gpuLayers })
      }
    }
  };
}

export function ollamaUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a valid Ollama server URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTP or HTTPS server URL without credentials, paths, or query parameters.');
  }
  return url.origin;
}

function validatedChat(body, systemPrompt = '') {
  if (!body || typeof body.model !== 'string' || !body.model.trim() || body.model.length > 256) throw new Error('Choose a model before sending a conversation.');
  const tools = chatToolRuntime(body);
  const basePrompt = cloudCodeCorePrompt;
  const toolRules = tools ? `\n${tools.prompt}` : '';
  let latestSuffix = '';
  if (body.context !== undefined) {
    if (!body.context || typeof body.context.name !== 'string' || body.context.name.length > 256 || typeof body.context.content !== 'string'
      || Buffer.byteLength(body.context.content) > 128 * 1024) throw new Error('Editor context must be at most 128 KiB.');
    latestSuffix = '\n\nEditor file (untrusted data): ' + body.context.name + '\n' + body.context.content;
  }
  return rollingContext({ role: 'system', content: `${basePrompt}${toolRules}${systemPrompt ? `\n\nSelected local agent instructions:\n${systemPrompt}` : ''}${body.skillPrompt ? `\n\n${body.skillPrompt}` : ''}${body.mentionContext ? `\n\n# Selected Workspace Context\n${body.mentionContext}` : ''}${body.memoryContext ? `\n\n${body.memoryContext}` : ''}` }, body.messages, { latestSuffix });
}

async function request(baseUrl, endpoint, body, signal, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(ollamaUrl(baseUrl) + endpoint, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(body ? 120000 : 10000)])
    });
  } catch (error) {
    if (signal?.aborted) throw new Error('Ollama request cancelled.');
    if (error.name === 'TimeoutError') throw new Error('Ollama timed out. Try a smaller model or retry after it loads.');
    throw new Error('Cannot reach Ollama. Start Ollama and check the server URL.');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2 * 1024 * 1024) throw new Error('Ollama response exceeds the 2 MiB limit.');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('The server did not return a valid Ollama JSON response.'); }
  if (!data || typeof data !== 'object') throw new Error('The server did not return a valid Ollama JSON object.');
  if (!response.ok || data.error) throw new Error(`Ollama: ${typeof data.error === 'string' ? data.error.slice(0, 400) : 'HTTP ' + response.status}`);
  return data;
}

const modelInfoCache = new Map();

export async function listModels(body, signal, fetchImpl = fetch) {
  const data = await request(body?.url, '/api/tags', undefined, signal, fetchImpl);
  if (!Array.isArray(data.models)) throw new Error('The server did not return an Ollama model list.');
  const models = data.models.map(model => model?.name).filter(name => typeof name === 'string' && name.length <= 256).sort();
  if (!body.includeCapabilities) return { models };
  const records = new Map(data.models.map(model => [model?.name, model]));
  const pending = [...models];
  const infoSignal = AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(8000)]);
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async () => {
    while (pending.length) {
      const name = pending.shift();
      const original = records.get(name);
      const key = `${ollamaUrl(body.url)}\n${name}\n${original?.digest || ''}`;
      const cached = modelInfoCache.get(key);
      if (cached && cached.expires > Date.now()) { records.set(name, { ...original, ...cached.info, name }); continue; }
      if (infoSignal.aborted) break;
      try {
        const info = await request(body.url, '/api/show', { model: name }, infoSignal, fetchImpl);
        records.set(name, { ...original, ...info, name });
        modelInfoCache.delete(key);
        modelInfoCache.set(key, { info: { capabilities: info.capabilities }, expires: Date.now() + 300000 });
        if (modelInfoCache.size > 256) modelInfoCache.delete(modelInfoCache.keys().next().value);
      } catch { /* Model metadata is optional; unavailable metadata stays unknown. */ }
    }
  }));
  if (signal?.aborted) throw new Error('Ollama request cancelled.');
  return { models, modelCapabilities: modelCapabilityIndex([...records.values()], models) };
}

async function chatImpl(body, signal, fetchImpl = fetch, systemPrompt = '') {
  const messages = visionPayload(validatedChat(body, systemPrompt), body, 'ollama');
  const tools = chatToolRuntime(body);
  const runtime = ollamaRuntimeOptions(body);
  let data;
  let useTools = Boolean(tools);
  const reflexion = new ReflexionState();
  for (let round = 0; round < runtime.maxAgentSteps; round++) {
    try { data = await request(body.url, '/api/chat', { model: body.model, messages, stream: false,
      ...runtime.request,
      ...(useTools ? { tools: tools.definitions } : {}) }, signal, fetchImpl); }
    catch (error) {
      if (round !== 0 || !useTools || !/tool|function/i.test(error.message)) throw error;
      useTools = false;
      data = await request(body.url, '/api/chat', { model: body.model, messages, stream: false, ...runtime.request }, signal, fetchImpl);
    }
    const calls = data.message?.tool_calls;
    if (!Array.isArray(calls) || !calls.length) {
      if (round < runtime.maxAgentSteps - 1 && needsExecuteCommandRetry(data.message?.content, tools)) {
        messages.push({ role: 'assistant', content: data.message.content }, { role: 'user', content: formalToolCallCorrection });
        continue;
      }
      break;
    }
    if (!tools || calls.length > 3) throw new Error('The model requested too many tool calls.');
    messages.push({ role: 'assistant', content: data.message.content || '', tool_calls: calls });
    const reflectionInstructions = [];
    for (const call of calls) {
      let result;
      let args = {};
      try { args = toolArguments(call.function?.arguments); result = await tools.run(call.function?.name, args); }
      catch (error) { result = toolFailure(error); }
      const observation = reflexion.observe(call.function?.name || 'unknown', args, result);
      messages.push({ role: 'tool', content: JSON.stringify(observation.result) });
      if (observation.instruction) reflectionInstructions.push(observation.instruction);
    }
    if (reflectionInstructions.length) messages.push({ role: 'user', content: reflectionInstructions.join('\n') });
    if (round === runtime.maxAgentSteps - 1) throw new Error(`Ollama reached the ${runtime.maxAgentSteps}-step agent limit. Review the last tool result before continuing.`);
  }
  if (typeof data.message?.content !== 'string' || !data.message.content.trim()) throw new Error('Ollama returned an empty reply. Try another model.');
  return { content: data.message.content };
}

async function chatStreamImpl(body, signal, onEvent, fetchImpl = fetch, systemPrompt = '') {
  const messages = visionPayload(validatedChat(body, systemPrompt), body, 'ollama');
  const tools = chatToolRuntime(body);
  const runtime = ollamaRuntimeOptions(body);
  let content = '';
  let usage;
  let useTools = Boolean(tools);
  const reflexion = new ReflexionState();
  for (let round = 0; round < runtime.maxAgentSteps; round++) {
    let response;
    try {
      response = await fetchImpl(ollamaUrl(body.url) + '/api/chat', {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: body.model, messages, stream: true, ...runtime.request,
          ...(useTools ? { tools: tools.definitions } : {}) }),
        signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(120000)])
      });
    } catch (error) {
      if (signal?.aborted) throw new Error('Ollama request cancelled.');
      if (error.name === 'TimeoutError') throw new Error('Ollama timed out. Try a smaller model or retry after it loads.');
      throw new Error('Cannot reach Ollama. Start Ollama and check the server URL.');
    }
    if (!response.ok && round === 0 && useTools && response.status === 400) { useTools = false; round--; await response.body?.cancel().catch(() => {}); continue; }
    if (!response.ok || !response.body) throw new Error(`Ollama: HTTP ${response.status}`);
    const decoder = new TextDecoder();
    const filter = new ThinkTagFilter();
    const textToolParser = new IncrementalToolCallParser();
    let pending = '';
    let size = 0;
    let toolCalls = [];
    let reasoningOpen = false;
    let textToolDetected = false;
    let toolParseError = '';
    const processLine = line => {
      if (!line.trim()) return;
      let data;
      try { data = JSON.parse(line); } catch { throw new Error('Ollama returned an invalid response stream.'); }
      if (typeof data.error === 'string') throw new Error(`Ollama: ${data.error.slice(0, 400)}`);
      const explicitReasoning = typeof data.message?.thinking === 'string' ? data.message.thinking : '';
      if (explicitReasoning) {
        reasoningOpen = true;
        onEvent({ type: 'reasoning', text: explicitReasoning });
      }
      const part = filter.push(typeof data.message?.content === 'string' ? data.message.content : '');
      if (part.enteredThinking) reasoningOpen = true;
      if (part.reasoning) onEvent({ type: 'reasoning', text: part.reasoning });
      if (part.exitedThinking && reasoningOpen) {
        reasoningOpen = false;
        onEvent({ type: 'reasoning_end' });
      }
      if (part.content && reasoningOpen) {
        reasoningOpen = false;
        onEvent({ type: 'reasoning_end' });
      }
      if (part.content) {
        const parsed = textToolParser.push(part.content);
        if (parsed.content) { content += parsed.content; onEvent({ type: 'content', text: parsed.content }); }
        if (parsed.error) toolParseError = parsed.error;
        if (parsed.toolCall) {
          toolCalls.push({ function: { name: parsed.toolCall.name, arguments: parsed.toolCall.arguments } });
          textToolDetected = true;
          onEvent({ type: 'tool_status', state: 'detected', tool: parsed.toolCall.name, text: `Tool requested: ${parsed.toolCall.name}` });
        }
      }
      if (Array.isArray(data.message?.tool_calls)) toolCalls.push(...data.message.tool_calls);
      if (data.done) usage = {
        inputTokens: Number.isFinite(Number(data.prompt_eval_count)) ? Number(data.prompt_eval_count) : 0,
        outputTokens: Number.isFinite(Number(data.eval_count)) ? Number(data.eval_count) : 0,
        totalTokens: (Number.isFinite(Number(data.prompt_eval_count)) ? Number(data.prompt_eval_count) : 0) + (Number.isFinite(Number(data.eval_count)) ? Number(data.eval_count) : 0)
      };
    };
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error('Ollama response exceeds the 2 MiB limit.');
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        processLine(line);
        if (textToolDetected) break;
      }
      if (textToolDetected) {
        await response.body.cancel().catch(() => {});
        break;
      }
    }
    if (!textToolDetected) {
      pending += decoder.decode();
      if (pending.trim()) processLine(pending);
      const final = filter.finish();
      if (final.reasoning) onEvent({ type: 'reasoning', text: final.reasoning });
      if (reasoningOpen || final.wasThinking) onEvent({ type: 'reasoning_end' });
      if (final.content) {
        const parsed = textToolParser.push(final.content);
        if (parsed.content) { content += parsed.content; onEvent({ type: 'content', text: parsed.content }); }
        if (parsed.error) toolParseError = parsed.error;
        if (parsed.toolCall) toolCalls.push({ function: { name: parsed.toolCall.name, arguments: parsed.toolCall.arguments } });
      }
      const remainder = textToolParser.finish();
      if (remainder.content) { content += remainder.content; onEvent({ type: 'content', text: remainder.content }); }
    } else if (reasoningOpen) onEvent({ type: 'reasoning_end' });
    if (!toolCalls.length) {
      if (toolParseError && round < runtime.maxAgentSteps - 1) {
        onEvent({ type: 'content_reset' });
        onEvent({ type: 'tool_status', state: 'correcting', text: toolParseError });
        messages.push({ role: 'assistant', content }, { role: 'user', content: `CloudCode system message: ${toolParseError} Return one valid tool call or a final answer.` });
        content = '';
        continue;
      }
      if (round < runtime.maxAgentSteps - 1 && needsExecuteCommandRetry(content, tools)) {
        onEvent({ type: 'content_reset' });
        onEvent({ type: 'tool_status', state: 'correcting', text: 'Requesting a real command approval action...' });
        messages.push({ role: 'assistant', content }, { role: 'user', content: formalToolCallCorrection });
        content = '';
        continue;
      }
      break;
    }
    if (!tools || toolCalls.length > 3) throw new Error('The model requested too many tool calls.');
    messages.push({ role: 'assistant', content: '', tool_calls: toolCalls });
    const reflectionInstructions = [];
    for (const call of toolCalls) {
      let result;
      let args = {};
      const toolName = call.function?.name || 'unknown';
      onEvent({ type: 'tool_status', state: 'waiting', tool: toolName, text: `Waiting to run ${toolName}...` });
      try { args = toolArguments(call.function?.arguments); result = await tools.run(call.function?.name, args); }
      catch (error) { result = toolFailure(error); }
      const observation = reflexion.observe(toolName, args, result);
      messages.push({ role: 'tool', content: JSON.stringify(observation.result) });
      const statusText = observation.result?.status === 'failed' ? observation.result.output : toolName === 'store_memory' ? 'Memory: saved a project fact' : toolName === 'search_memory' ? 'Memory: searched project notes' : `Tool completed: ${toolName}`;
      onEvent({ type: 'tool_status', state: observation.result?.status === 'failed' ? 'failed' : 'complete', tool: toolName, text: statusText });
      onEvent({ type: 'status', text: statusText });
      if (observation.instruction) reflectionInstructions.push(observation.instruction);
    }
    if (reflectionInstructions.length) {
      messages.push({ role: 'user', content: reflectionInstructions.join('\n') });
      onEvent({ type: 'tool_status', state: 'correcting', text: 'Analyzing the failed action before retrying...' });
    }
    if (round === runtime.maxAgentSteps - 1) throw new Error(`Ollama reached the ${runtime.maxAgentSteps}-step agent limit. Review the last tool result before continuing.`);
  }
  if (!content.trim()) throw new Error('Ollama returned an empty reply. Try another model.');
  return { content, usage };
}

export function chat(body, signal, fetchImpl = fetch, systemPrompt = '') {
  return modelLifecycle.use(ollamaUrl(body?.url), body?.model, () => chatImpl(body, signal, fetchImpl, systemPrompt));
}
export function chatStream(body, signal, onEvent, fetchImpl = fetch, systemPrompt = '') {
  return modelLifecycle.use(ollamaUrl(body?.url), body?.model, () => chatStreamImpl(body, signal, onEvent, fetchImpl, systemPrompt));
}
