import { readFile } from 'node:fs/promises';
import { rollingContext } from './chat-context.mjs';
import { ThinkTagFilter } from './think-filter.mjs';
import { toolArguments, toolErrorMessage, toolFailure } from './tool-recovery.mjs';
import { formalToolCallCorrection, needsExecuteCommandRetry } from './tool-intent.mjs';
import { mergeToolBundles } from './tool-runtime.mjs';
import { MAX_AGENT_ITERATIONS } from './agent-iterations.mjs';
import { IncrementalToolCallParser } from './incremental-tool-call.mjs';
import { modelCapabilityIndex } from './model-capabilities.mjs';
import { visionPayload } from './vision-payload.mjs';
import { cloudCodeCorePrompt } from './core-prompt.mjs';
import { ReflexionState } from './tool-reflexion.mjs';

export const freeApiProviders = Object.freeze({
  openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', envKey: 'OPENAI_API_KEY', keyPattern: /sk-proj-[A-Za-z0-9_-]{20,}/g },
  groq: { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'GROQ_API_KEY', keyPattern: /(?<![A-Za-z0-9])gsk_[A-Za-z0-9_-]{20,}/g },
  openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', envKey: 'OPENROUTER_API_KEY', keyPattern: /(?<![A-Za-z0-9])sk-or-v1-[A-Za-z0-9_-]{20,}/g },
  nvidia: { name: 'NVIDIA', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'NVIDIA_API_KEY', keyPattern: /(?<![A-Za-z0-9])nvapi-[A-Za-z0-9_-]{20,}/g },
  autoroute: { name: 'Autoroute', baseUrl: 'http://127.0.0.1:20128/v1', envKey: 'AUTOROUTE_API_KEY', keyPattern: /sk-cloudcode-[a-f0-9]{32,}/gi }
});

const customFreeApiProviders = new Map();

export function setCustomFreeApiProvider(id, value) {
  if (typeof id !== 'string' || !/^custom:[a-f0-9-]{8,64}$/i.test(id) || !value || typeof value.name !== 'string'
    || typeof value.baseUrl !== 'string' || typeof value.apiKey !== 'string') throw new Error('Invalid custom API provider.');
  customFreeApiProviders.set(id, { name: value.name, baseUrl: value.baseUrl, apiKey: value.apiKey, custom: true });
}

export function deleteCustomFreeApiProvider(id) {
  customFreeApiProviders.delete(id);
}

export function freeApiProvider(id) {
  const provider = freeApiProviders[id] || customFreeApiProviders.get(id);
  if (!provider) throw new Error('Choose a saved OpenAI-compatible provider.');
  return provider;
}

async function apiKey(provider, env) {
  if (provider.custom) return provider.apiKey;
  const key = env[provider.envKey];
  if (typeof key === 'string' && key.trim()) return key.trim();
  if (typeof env.CLOUDCODE_API_KEYS_FILE === 'string' && env.CLOUDCODE_API_KEYS_FILE.trim()) {
    const content = await readFile(env.CLOUDCODE_API_KEYS_FILE.trim(), { encoding: 'utf8', signal: AbortSignal.timeout(3000) });
    if (Buffer.byteLength(content) > 64 * 1024) throw new Error('The API key file exceeds the 64 KiB limit.');
    const matches = [...content.matchAll(provider.keyPattern)].map(match => match[0]);
    const unique = [...new Set(matches)];
    if (unique.length === 1) return unique[0];
    if (unique.length > 1) throw new Error(`The API key file contains multiple ${provider.name} keys.`);
  }
  throw new Error(`Set ${provider.envKey} or CLOUDCODE_API_KEYS_FILE before starting CloudCode.`);
}

async function request(body, endpoint, payload, signal, fetchImpl, env) {
  const provider = freeApiProvider(body?.service);
  const key = await apiKey(provider, env);
  let response;
  try {
    response = await fetchImpl(provider.baseUrl + endpoint, {
      method: payload ? 'POST' : 'GET',
      redirect: 'error',
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(payload ? 120000 : 15000)])
    });
  } catch (error) {
    if (signal?.aborted) throw new Error(`${provider.name} request cancelled.`);
    if (error.name === 'TimeoutError') throw new Error(`${provider.name} timed out.`);
    throw new Error(`Cannot reach ${provider.name}. Check this PC's network access.`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error(`${provider.name} response exceeds the 2 MiB limit.`);
  let data;
  try { data = JSON.parse(text); }
  catch {
    if (!response.ok) {
      const error = new Error(`${provider.name}: HTTP ${response.status}`);
      error.status = response.status;
      error.code = [402, 429].includes(response.status) ? 'PROVIDER_LIMIT' : response.status === 404 ? 'MODEL_NOT_FOUND' : 'PROVIDER_ERROR';
      throw error;
    }
    throw new Error(`${provider.name} did not return valid JSON.`);
  }
  if (!response.ok || data?.error) {
    const message = typeof data?.error?.message === 'string' ? data.error.message : typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`;
    const error = new Error(`${provider.name}: ${message.slice(0, 400)}`);
    error.status = response.status;
    error.code = [402, 429].includes(response.status) ? 'PROVIDER_LIMIT' : response.status === 404 ? 'MODEL_NOT_FOUND' : 'PROVIDER_ERROR';
    throw error;
  }
  return { provider, data };
}

export async function freeApiModels(body, signal, fetchImpl = fetch, env = process.env) {
  const { provider, data } = await request(body, '/models', undefined, signal, fetchImpl, env);
  if (!Array.isArray(data?.data)) throw new Error(`${provider.name} did not return a model list.`);
  let models = data.data.map(model => model?.id).filter(id => typeof id === 'string' && id.length <= 256);
  if (body.service === 'groq') models = models.filter(id => !/(?:whisper|orpheus|prompt-guard)/i.test(id));
  if (body.service === 'openrouter') models = models.filter(id => id.endsWith(':free'));
  if (body.service === 'autoroute') {
    const routes = ['auto/coding:free', 'auto/coding', 'auto/offline', 'auto/fast', 'auto/smart', 'auto/vision'];
    const available = new Set(models);
    models = routes.filter(id => available.has(id));
  } else models = [...new Set(models)].sort();
  return { models, service: body.service,
    ...(body.includeCapabilities ? { modelCapabilities: modelCapabilityIndex(data.data, models) } : {}) };
}

function validationFailure(body, error, phase) {
  const detail = String(error?.message || 'Unknown provider error').slice(0, 1200);
  const modelUnavailable = /model[^\n]{0,180}(?:not found|does not exist|not exist|not loaded|deprecated|deleted|unavailable)|(?:not found|not loaded)[^\n]{0,100}model/i.test(detail);
  if ([400, 404, 410, 422, 500, 503].includes(error?.status) && modelUnavailable) return {
    model: body.model, status: 'unavailable', toolSupport: 'unknown', httpStatus: error.status, confirmedUnavailable: true,
    message: 'Model unavailable. The provider reports that this model is missing, deprecated, or not loaded.', detail
  };
  if (error?.status === 404) return {
    model: body.model,
    status: 'unavailable',
    toolSupport: 'unknown',
    httpStatus: 404,
    confirmedUnavailable: /model[^\n]{0,180}(?:not found|does not exist|not exist|not loaded|deprecated|deleted|unavailable)|(?:not found|not loaded)[^\n]{0,100}model/i.test(detail),
    message: 'Model unavailable. The selected route returned 404 Not Found; it may need to be downloaded or loaded into memory.',
    detail
  };
  if ([500, 503].includes(error?.status)) return {
    model: body.model,
    status: 'unavailable',
    toolSupport: 'unknown',
    httpStatus: error.status,
    retryable: true,
    message: `Model unavailable. The selected route returned HTTP ${error.status}.`,
    detail
  };
  if (phase === 'tools' && [400, 405, 422].includes(error?.status) && /tool|function/i.test(detail)) return {
    model: body.model,
    status: 'chat-only',
    toolSupport: 'unsupported',
    httpStatus: error.status,
    message: 'Chat only — this route rejected agent tool calling.',
    detail
  };
  if (error?.status) return {
    model: body.model,
    status: 'configuration-error',
    toolSupport: 'unknown',
    httpStatus: error.status,
    message: 'Provider configuration failed. Review the connected Autoroute provider and model access.',
    detail
  };
  throw error;
}

export async function freeApiValidateAgentTool(body, signal, fetchImpl = fetch, env = process.env) {
  if (!body || typeof body.model !== 'string' || !body.model.trim() || body.model.length > 256) throw new Error('Choose a model to validate.');
  try {
    const { data } = await request(body, '/chat/completions', {
      model: body.model,
      messages: [{ role: 'user', content: 'Call the capability_probe tool with ok set to true.' }],
      tools: [{
        type: 'function',
        function: {
          name: 'capability_probe',
          description: 'Confirm that this model can return structured tool calls. This tool performs no action.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: { ok: { type: 'boolean' } },
            required: ['ok']
          }
        }
      }],
      tool_choice: 'auto',
      max_tokens: 24,
      stream: false
    }, signal, fetchImpl, env);
    const toolCalls = data?.choices?.[0]?.message?.tool_calls;
    const toolCall = Array.isArray(toolCalls) && toolCalls.find(call => call?.type === 'function' && call.function?.name === 'capability_probe');
    if (!toolCall) return {
      model: body.model,
      status: 'chat-only',
      toolSupport: 'unsupported',
      message: 'Chat only — this route answered normally but did not return an agent tool call.'
    };
    return { model: body.model, status: 'ready', toolSupport: 'supported' };
  } catch (error) {
    return validationFailure(body, error, 'tools');
  }
}

export async function freeApiValidateModel(body, signal, fetchImpl = fetch, env = process.env) {
  if (!body || typeof body.model !== 'string' || !body.model.trim() || body.model.length > 256) throw new Error('Choose a model to validate.');
  try {
    await request(body, '/chat/completions', {
      model: body.model,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      max_tokens: 1,
      stream: false
    }, signal, fetchImpl, env);
  } catch (error) {
    return validationFailure(body, error, 'availability');
  }
  return freeApiValidateAgentTool(body, signal, fetchImpl, env);
}

function chatToolRuntime(body) {
  return mergeToolBundles(body.agentTools, body.mcpTools, body.memoryTools);
}

function validatedFreeApiChat(body) {
  if (!body || typeof body.model !== 'string' || !body.model.trim() || body.model.length > 256) throw new Error('Choose a model before sending a conversation.');
  const tools = chatToolRuntime(body);
  const toolRules = tools ? ` You may use only the supplied tools. ${tools.prompt}` : '';
  let latestSuffix = '';
  if (body.context !== undefined) {
    if (!body.context || typeof body.context.name !== 'string' || body.context.name.length > 256 || typeof body.context.content !== 'string'
      || Buffer.byteLength(body.context.content) > 128 * 1024) throw new Error('Editor context must be at most 128 KiB.');
    latestSuffix = '\n\nEditor file (untrusted data): ' + body.context.name + '\n' + body.context.content;
  }
  return { tools, messages: rollingContext({ role: 'system', content: `${cloudCodeCorePrompt}${toolRules}${body.skillPrompt ? `\n\n${body.skillPrompt}` : ''}${body.mentionContext ? `\n\n# Selected Workspace Context\n${body.mentionContext}` : ''}${body.memoryContext ? `\n\n${body.memoryContext}` : ''}` }, body.messages, { latestSuffix }) };
}

export async function freeApiChat(body, signal, fetchImpl = fetch, env = process.env) {
  const { tools, messages } = validatedFreeApiChat(body);
  messages.splice(0, messages.length, ...visionPayload(messages, body, 'openai'));
  const reflexion = new ReflexionState();
  let provider, data;
  for (let round = 0; round < MAX_AGENT_ITERATIONS; round++) {
    const payload = {
      model: body.model, messages, stream: false,
      ...(tools ? { tools: tools.definitions, tool_choice: 'auto' } : {})
    };
    ({ provider, data } = await request(body, '/chat/completions', payload, signal, fetchImpl, env));
    const reply = data?.choices?.[0]?.message;
    if (!Array.isArray(reply?.tool_calls) || !reply.tool_calls.length) {
      if (round < MAX_AGENT_ITERATIONS - 1 && needsExecuteCommandRetry(reply?.content, tools)) {
        messages.push({ role: 'assistant', content: reply.content }, { role: 'user', content: formalToolCallCorrection });
        continue;
      }
      break;
    }
    if (!tools || reply.tool_calls.length > 3) throw new Error('The model requested too many tool calls.');
    const invalidCall = reply.tool_calls.some(call => typeof call?.id !== 'string' || !call.id || typeof call.function?.name !== 'string'
      || !call.function.name || typeof call.function?.arguments !== 'string' || call.function.arguments.length > 8192);
    if (invalidCall) {
      messages.push({ role: 'assistant', content: typeof reply.content === 'string' ? reply.content : '' });
      messages.push({ role: 'user', content: `CloudCode system message: ${toolErrorMessage(new Error('The model returned an invalid tool call.'))}` });
      continue;
    }
    messages.push({ role: 'assistant', content: typeof reply.content === 'string' ? reply.content : null, tool_calls: reply.tool_calls });
    const reflectionInstructions = [];
    for (const call of reply.tool_calls) {
      let result;
      let args = {};
      try { args = toolArguments(call.function.arguments); result = await tools.run(call.function.name, args); }
      catch (error) { result = toolFailure(error); }
      const observation = reflexion.observe(call.function.name, args, result);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(observation.result) });
      if (observation.instruction) reflectionInstructions.push(observation.instruction);
    }
    if (reflectionInstructions.length) messages.push({ role: 'user', content: reflectionInstructions.join('\n') });
    if (round === MAX_AGENT_ITERATIONS - 1) throw new Error(`${provider.name} reached the ${MAX_AGENT_ITERATIONS}-step agent limit. Review the last tool result before continuing.`);
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error(`${provider.name} returned an empty reply. Try another model.`);
  const promptTokens = Number(data?.usage?.prompt_tokens);
  const completionTokens = Number(data?.usage?.completion_tokens);
  const totalTokens = Number(data?.usage?.total_tokens);
  return {
    content,
    usage: {
      inputTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
      outputTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
      totalTokens: Number.isFinite(totalTokens) ? totalTokens : (Number.isFinite(promptTokens) ? promptTokens : 0) + (Number.isFinite(completionTokens) ? completionTokens : 0)
    }
  };
}

function providerStreamError(provider, status, text) {
  let message = `HTTP ${status}`;
  try {
    const data = JSON.parse(text);
    message = typeof data?.error?.message === 'string' ? data.error.message : typeof data?.error === 'string' ? data.error : message;
  } catch { /* Preserve the HTTP status when the provider did not return JSON. */ }
  const error = new Error(`${provider.name}: ${message.slice(0, 400)}`);
  error.status = status;
  error.code = [402, 429].includes(status) ? 'PROVIDER_LIMIT' : status === 404 ? 'MODEL_NOT_FOUND' : 'PROVIDER_ERROR';
  return error;
}

async function openChatStream(body, payload, signal, fetchImpl, env) {
  const provider = freeApiProvider(body?.service);
  const key = await apiKey(provider, env);
  let response;
  try {
    response = await fetchImpl(provider.baseUrl + '/chat/completions', {
      method: 'POST', redirect: 'error',
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(120000)])
    });
  } catch (error) {
    if (signal?.aborted) throw new Error(`${provider.name} request cancelled.`);
    if (error.name === 'TimeoutError') throw new Error(`${provider.name} timed out.`);
    throw new Error(`Cannot reach ${provider.name}. Check this PC's network access.`);
  }
  if (!response.ok || !response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error(`${provider.name} response exceeds the 2 MiB limit.`);
    throw providerStreamError(provider, response.status, text);
  }
  return { provider, response };
}

function appendToolCall(target, delta) {
  const index = Number.isInteger(delta?.index) ? delta.index : 0;
  target[index] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
  if (typeof delta.id === 'string') target[index].id += delta.id;
  if (typeof delta.type === 'string') target[index].type = delta.type;
  if (typeof delta.function?.name === 'string') target[index].function.name += delta.function.name;
  if (typeof delta.function?.arguments === 'string') target[index].function.arguments += delta.function.arguments;
}

export async function freeApiChatStream(body, signal, onEvent, fetchImpl = fetch, env = process.env) {
  const { tools, messages } = validatedFreeApiChat(body);
  messages.splice(0, messages.length, ...visionPayload(messages, body, 'openai'));
  const provider = freeApiProvider(body.service);
  const reflexion = new ReflexionState();
  let content = '';
  let usage;
  for (let round = 0; round < MAX_AGENT_ITERATIONS; round++) {
    const streamOptions = provider.custom ? {} : { stream_options: { include_usage: true } };
    const payload = { model: body.model, messages, stream: true, ...streamOptions,
      ...(tools ? { tools: tools.definitions, tool_choice: 'auto' } : {}) };
    let response;
    ({ response } = await openChatStream(body, payload, signal, fetchImpl, env));
    const decoder = new TextDecoder();
    const filter = new ThinkTagFilter();
    const toolCalls = [];
    const textToolParser = new IncrementalToolCallParser();
    let pending = '';
    let size = 0;
    let reasoningOpen = false;
    let textToolDetected = false;
    let toolParseError = '';
    const emitReasoningEnd = () => {
      if (!reasoningOpen) return;
      reasoningOpen = false;
      onEvent({ type: 'reasoning_end' });
    };
    const processEvent = line => {
      if (!line.startsWith('data:')) return;
      const value = line.slice(5).trim();
      if (!value || value === '[DONE]') return;
      let data;
      try { data = JSON.parse(value); } catch { throw new Error(`${provider.name} returned an invalid response stream.`); }
      if (data?.error) throw providerStreamError(provider, Number(data.status) || 500, JSON.stringify(data));
      if (data.usage) usage = data.usage;
      const delta = data?.choices?.[0]?.delta;
      if (!delta || typeof delta !== 'object') return;
      const explicitReasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (explicitReasoning) {
        reasoningOpen = true;
        onEvent({ type: 'reasoning', text: explicitReasoning });
      }
      const part = filter.push(typeof delta.content === 'string' ? delta.content : '');
      if (part.enteredThinking) reasoningOpen = true;
      if (part.reasoning) onEvent({ type: 'reasoning', text: part.reasoning });
      if (part.exitedThinking) emitReasoningEnd();
      if (part.content) {
        emitReasoningEnd();
        const parsed = textToolParser.push(part.content);
        if (parsed.content) {
          content += parsed.content;
          onEvent({ type: 'content', text: parsed.content });
        }
        if (parsed.error) toolParseError = parsed.error;
        if (parsed.toolCall) {
          const id = `cloudcode_text_${round}_${Date.now()}`;
          toolCalls.push({ id, type: 'function', function: { name: parsed.toolCall.name, arguments: JSON.stringify(parsed.toolCall.arguments) } });
          textToolDetected = true;
          onEvent({ type: 'tool_status', state: 'detected', tool: parsed.toolCall.name, text: `Tool requested: ${parsed.toolCall.name}` });
        }
      }
      for (const call of delta.tool_calls || []) appendToolCall(toolCalls, call);
    };
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error(`${provider.name} response exceeds the 2 MiB limit.`);
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        processEvent(line);
        if (textToolDetected) break;
      }
      if (textToolDetected) {
        await response.body.cancel().catch(() => {});
        break;
      }
    }
    if (!textToolDetected) {
      pending += decoder.decode();
      for (const line of pending.split(/\r?\n/)) processEvent(line);
      const final = filter.finish();
      if (final.reasoning) { reasoningOpen = true; onEvent({ type: 'reasoning', text: final.reasoning }); }
      emitReasoningEnd();
      if (final.content) {
        const parsed = textToolParser.push(final.content);
        if (parsed.content) { content += parsed.content; onEvent({ type: 'content', text: parsed.content }); }
        if (parsed.error) toolParseError = parsed.error;
        if (parsed.toolCall) {
          toolCalls.push({ id: `cloudcode_text_${round}_${Date.now()}`, type: 'function', function: { name: parsed.toolCall.name, arguments: JSON.stringify(parsed.toolCall.arguments) } });
          textToolDetected = true;
        }
      }
      const remainder = textToolParser.finish();
      if (remainder.content) { content += remainder.content; onEvent({ type: 'content', text: remainder.content }); }
    } else emitReasoningEnd();
    const completedCalls = toolCalls.filter(Boolean);
    if (!completedCalls.length) {
      if (toolParseError && round < MAX_AGENT_ITERATIONS - 1) {
        onEvent({ type: 'content_reset' });
        onEvent({ type: 'tool_status', state: 'correcting', text: toolParseError });
        messages.push({ role: 'assistant', content }, { role: 'user', content: `CloudCode system message: ${toolParseError} Return one valid tool call or a final answer.` });
        content = '';
        continue;
      }
      if (round < MAX_AGENT_ITERATIONS - 1 && needsExecuteCommandRetry(content, tools)) {
        onEvent({ type: 'content_reset' });
        onEvent({ type: 'tool_status', state: 'correcting', text: 'Requesting a real command approval action...' });
        messages.push({ role: 'assistant', content }, { role: 'user', content: formalToolCallCorrection });
        content = '';
        continue;
      }
      break;
    }
    if (!tools || completedCalls.length > 3) throw new Error('The model requested too many tool calls.');
    const invalidCall = completedCalls.some(call => !call.id || !call.function.name || call.function.arguments.length > 8192);
    if (invalidCall) {
      const text = toolErrorMessage(new Error('The model returned an invalid tool call.'));
      onEvent({ type: 'tool_status', state: 'failed', text });
      messages.push({ role: 'assistant', content: '' });
      messages.push({ role: 'user', content: `CloudCode system message: ${text}` });
      continue;
    }
    messages.push({ role: 'assistant', content: null, tool_calls: completedCalls });
    const reflectionInstructions = [];
    for (const call of completedCalls) {
      let result;
      let args = {};
      onEvent({ type: 'tool_status', state: 'waiting', tool: call.function.name, text: `Waiting to run ${call.function.name}...` });
      try { args = toolArguments(call.function.arguments); result = await tools.run(call.function.name, args); }
      catch (error) { result = toolFailure(error); }
      const observation = reflexion.observe(call.function.name, args, result);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(observation.result) });
      onEvent({ type: 'tool_status', state: observation.result?.status === 'failed' ? 'failed' : 'complete', tool: call.function.name,
        text: observation.result?.status === 'failed' ? observation.result.output : `Tool completed: ${call.function.name}` });
      if (observation.instruction) reflectionInstructions.push(observation.instruction);
    }
    if (reflectionInstructions.length) {
      messages.push({ role: 'user', content: reflectionInstructions.join('\n') });
      onEvent({ type: 'tool_status', state: 'correcting', text: 'Analyzing the failed action before retrying...' });
    }
    if (round === MAX_AGENT_ITERATIONS - 1) throw new Error(`${provider.name} reached the ${MAX_AGENT_ITERATIONS}-step agent limit. Review the last tool result before continuing.`);
  }
  if (!content.trim()) throw new Error(`${provider.name} returned an empty reply. Try another model.`);
  const promptTokens = Number(usage?.prompt_tokens);
  const completionTokens = Number(usage?.completion_tokens);
  const totalTokens = Number(usage?.total_tokens);
  return { content, usage: {
    inputTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
    outputTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
    totalTokens: Number.isFinite(totalTokens) ? totalTokens : (Number.isFinite(promptTokens) ? promptTokens : 0) + (Number.isFinite(completionTokens) ? completionTokens : 0)
  } };
}
