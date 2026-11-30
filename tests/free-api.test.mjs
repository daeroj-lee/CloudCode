import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteCustomFreeApiProvider, freeApiChat, freeApiChatStream, freeApiModels, freeApiProvider, freeApiValidateAgentTool, freeApiValidateModel, setCustomFreeApiProvider } from '../server/free-api.mjs';

function response(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

test('repeated tool requests stop with an actionable iteration-limit error', async () => {
  let calls = 0;
  const tools = { definitions: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    has: () => true, run: async () => { calls++; return { status: 'completed', content: 'file' }; } };
  const fetchImpl = async () => response({ choices: [{ message: { content: 'Working', tool_calls: [
    { id: 'call-1', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }
  ] } }] });
  await assert.rejects(freeApiChat({ service: 'groq', model: 'fixture', messages: [{ role: 'user', content: 'inspect' }], agentTools: tools },
    undefined, fetchImpl, { GROQ_API_KEY: 'fixture' }), /10-step agent limit/);
  assert.equal(calls, 10);
});

test('requires fixed or explicitly saved providers and requires fixed-provider environment keys', async () => {
  assert.equal(freeApiProvider('groq').baseUrl, 'https://api.groq.com/openai/v1');
  assert.equal(freeApiProvider('nvidia').baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.throws(() => freeApiProvider('https://evil.example'), /Choose a saved OpenAI-compatible provider/);
  await assert.rejects(freeApiModels({ service: 'groq' }, undefined, async () => response({ data: [] }), {}), /Set GROQ_API_KEY or CLOUDCODE_API_KEYS_FILE/);
});

test('lists all NVIDIA models returned by the provider', async () => {
  const data = { data: [{ id: 'nvidia/nemotron-3.5-super-vl-120b-a12b' }, { id: 'other/model' }] };
  assert.deepEqual(await freeApiModels({ service: 'nvidia' }, undefined, async () => response(data), { NVIDIA_API_KEY: 'nvapi-cloudcode_test_fixture_843b3a4cd7f269a5' }), {
    models: ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'other/model'], service: 'nvidia'
  });
});

test('lists Groq models and filters OpenRouter to explicitly free model ids', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => { requests.push({ url, options }); return response({ data: [{ id: 'paid/model' }, { id: 'free/model:free' }] }); };
  assert.deepEqual(await freeApiModels({ service: 'openrouter' }, undefined, fetchImpl, { OPENROUTER_API_KEY: 'secret' }), { models: ['free/model:free'], service: 'openrouter' });
  assert.equal(requests[0].url, 'https://openrouter.ai/api/v1/models');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer secret');
});

test('Autoroute exposes only curated automatic routes and keeps the runtime key internal', async () => {
  const requests = [];
  const data = { data: [
    { id: 'provider/raw-model' }, { id: 'auto/smart' }, { id: 'auto/coding' },
    { id: 'auto/coding:free' }, { id: 'auto/offline' }, { id: 'auto/vision' }, { id: 'auto/fast' }
  ] };
  const result = await freeApiModels({ service: 'autoroute' }, undefined, async (url, options) => {
    requests.push({ url, options });
    return response(data);
  }, { AUTOROUTE_API_KEY: 'sk-cloudcode_test_fixture_f0504105638cebd0' });
  assert.deepEqual(result.models, ['auto/coding:free', 'auto/coding', 'auto/offline', 'auto/fast', 'auto/smart', 'auto/vision']);
  assert.equal(requests[0].url, 'http://127.0.0.1:20128/v1/models');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer sk-cloudcode_test_fixture_f0504105638cebd0');
});

test('fetching capability metadata preserves image-output declarations without generating or pinging', async () => {
  const calls = [];
  const result = await freeApiModels({ service: 'openrouter', includeCapabilities: true }, undefined, async (url, options) => {
    calls.push({ url, method: options.method });
    return response({ data: [
      { id: 'fixture/image:free', architecture: { output_modalities: ['text', 'image'] } },
      { id: 'fixture/vision:free', architecture: { input_modalities: ['image'], output_modalities: ['text'] } }
    ] });
  }, { OPENROUTER_API_KEY: 'fixture' });
  assert.equal(result.modelCapabilities['fixture/image:free'].imageGeneration, true);
  assert.equal(result.modelCapabilities['fixture/vision:free'].imageGeneration, false);
  assert.deepEqual(calls, [{ url: 'https://openrouter.ai/api/v1/models', method: 'GET' }]);
});

test('custom OpenAI-compatible providers use their saved endpoint and unrestricted key', async t => {
  const service = 'custom:12345678-abcd';
  setCustomFreeApiProvider(service, { name: 'Reverse proxy', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: 'opaque key without prefix' });
  t.after(() => deleteCustomFreeApiProvider(service));
  const requests = [];
  const fetchImpl = async (url, options) => { requests.push({ url, options }); return response({ data: [{ id: 'proxy/model' }] }); };
  assert.deepEqual(await freeApiModels({ service }, undefined, fetchImpl, {}), { models: ['proxy/model'], service });
  assert.equal(requests[0].url, 'http://127.0.0.1:8080/v1/models');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer opaque key without prefix');
  assert.equal(freeApiProvider(service).name, 'Reverse proxy');
});

test('validates that a selected model returns tool calls and marks provider failures unavailable', async () => {
  const sent = [];
  const readyFetch = async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body) });
    if (sent.length === 1) return response({ choices: [{ message: { content: 'OK' } }] });
    return response({ choices: [{ message: { content: null, tool_calls: [
      { id: 'probe-1', type: 'function', function: { name: 'capability_probe', arguments: '{"ok":true}' } }
    ] } }] });
  };
  assert.deepEqual(await freeApiValidateModel({ service: 'groq', model: 'ready-model' }, undefined, readyFetch, { GROQ_API_KEY: 'secret' }), {
    model: 'ready-model', status: 'ready', toolSupport: 'supported'
  });
  assert.equal(sent[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(sent[0].body.model, 'ready-model');
  assert.equal(sent[0].body.max_tokens, 1);
  assert.equal(sent[0].body.tools, undefined);
  assert.equal(sent[1].body.stream, false);
  assert.equal(sent[1].body.max_tokens, 24);
  assert.equal(sent[1].body.tools[0].function.name, 'capability_probe');
  assert.equal(sent[1].body.tool_choice, 'auto');
  const unavailable = await freeApiValidateModel({ service: 'groq', model: 'missing-model' }, undefined, async () => response({ error: { message: 'not found' } }, 404), { GROQ_API_KEY: 'secret' });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.httpStatus, 404);
  assert.match(unavailable.message, /downloaded or loaded into memory/);
  const loading = await freeApiValidateModel({ service: 'groq', model: 'loading-model' }, undefined, async () => new Response('', { status: 503 }), { GROQ_API_KEY: 'secret' });
  assert.equal(loading.status, 'unavailable');
  assert.equal(loading.httpStatus, 503);
});

test('rejects models that return plain text or explicitly reject tool calls', async () => {
  const plainText = await freeApiValidateAgentTool({ service: 'groq', model: 'text-only' }, undefined,
    async () => response({ choices: [{ message: { content: 'I cannot call tools.' } }] }), { GROQ_API_KEY: 'secret' });
  assert.equal(plainText.status, 'chat-only');
  assert.equal(plainText.toolSupport, 'unsupported');
  assert.match(plainText.message, /Chat only/);

  const rejected = await freeApiValidateAgentTool({ service: 'groq', model: 'no-functions' }, undefined,
    async () => response({ error: { message: 'Tool use is not supported by this model' } }, 400), { GROQ_API_KEY: 'secret' });
  assert.equal(rejected.status, 'chat-only');
  assert.equal(rejected.toolSupport, 'unsupported');
  assert.equal(rejected.httpStatus, 400);
});

test('reports Autoroute configuration failures concisely and retains bounded diagnostics', async () => {
  const result = await freeApiValidateModel({ service: 'autoroute', model: 'auto/coding:free' }, undefined,
    async () => response({ error: { message: 'candidate one failed; candidate two failed; provider account is invalid' } }, 400),
    { AUTOROUTE_API_KEY: 'sk-cloudcode_test_fixture_f0504105638cebd0' });
  assert.equal(result.status, 'configuration-error');
  assert.match(result.message, /Provider configuration failed/);
  assert.match(result.detail, /candidate one failed/);
  assert.ok(result.detail.length <= 1200);
});

test('model-specific failures can be hidden while generic endpoint failures remain retryable', async () => {
  const validate = (message, status) => freeApiValidateModel({ service: 'groq', model: 'fixture' }, undefined,
    async () => response({ error: { message } }, status), { GROQ_API_KEY: 'secret' });
  assert.equal((await validate('Model fixture not found', 404)).confirmedUnavailable, true);
  assert.equal((await validate('Model weights are not loaded', 503)).confirmedUnavailable, true);
  assert.equal((await validate('Endpoint not found', 404)).confirmedUnavailable, false);
  assert.equal((await validate('Server overloaded', 503)).retryable, true);
  assert.notEqual((await validate('Quota exceeded', 429)).confirmedUnavailable, true);
});

test('agent chat never retries without tools when a provider rejects tool use', async () => {
  let calls = 0;
  const tools = {
    definitions: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    has: () => true,
    run: async () => ({ status: 'completed', content: 'unused' })
  };
  await assert.rejects(
    freeApiChat({ service: 'groq', model: 'no-tools', messages: [{ role: 'user', content: 'Inspect the project.' }], agentTools: tools }, undefined,
      async (_url, options) => {
        calls++;
        assert.equal(JSON.parse(options.body).tools[0].function.name, 'read_file');
        return response({ error: { message: 'Tool use is not supported by this model' } }, 400);
      }, { GROQ_API_KEY: 'secret' }),
    error => error.code === 'PROVIDER_ERROR' && error.status === 400
  );
  assert.equal(calls, 1);
});

test('chat preserves a provider 404 as a model-not-found error', async () => {
  await assert.rejects(
    freeApiChat({ service: 'groq', model: 'missing-model', messages: [{ role: 'user', content: 'hello' }] }, undefined,
      async () => response({ error: { message: 'not found' } }, 404), { GROQ_API_KEY: 'secret' }),
    error => error.code === 'MODEL_NOT_FOUND' && error.status === 404
  );
});

test('sends bounded OpenAI-compatible chat with autonomous executor rules and no undeclared tools', async () => {
  let sent;
  const fetchImpl = async (_url, options) => { sent = JSON.parse(options.body); return response({ choices: [{ message: { content: 'Free reply' } }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }); };
  const body = { service: 'groq', model: 'fixture', messages: [{ role: 'user', content: 'Explain this' }] };
  assert.deepEqual(await freeApiChat(body, undefined, fetchImpl, { GROQ_API_KEY: 'secret' }), { content: 'Free reply', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } });
  assert.equal(sent.stream, false);
  assert.equal(sent.tools, undefined);
  assert.match(sent.messages[0].content, /autonomous executor/);
});

test('streaming chat separates provider reasoning_content and think tags from the final answer', async () => {
  const events = [];
  const chunks = [
    { choices: [{ delta: { reasoning_content: 'Inspecting context. ' } }] },
    { choices: [{ delta: { content: '<think>Checking edge cases.</think>Final ' } }] },
    { choices: [{ delta: { content: 'answer.' } }], usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 } }
  ];
  const fetchImpl = async (_url, options) => {
    assert.equal(JSON.parse(options.body).stream, true);
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' }
    });
  };
  const result = await freeApiChatStream({ service: 'nvidia', model: 'fixture', messages: [{ role: 'user', content: 'Solve it' }] }, undefined, event => events.push(event), fetchImpl, { NVIDIA_API_KEY: 'secret' });
  assert.deepEqual(result, { content: 'Final answer.', usage: { inputTokens: 8, outputTokens: 5, totalTokens: 13 } });
  assert.equal(events.filter(event => event.type === 'reasoning').map(event => event.text).join(''), 'Inspecting context. Checking edge cases.');
  assert.equal(events.filter(event => event.type === 'content').map(event => event.text).join(''), 'Final answer.');
  assert.equal(events.some(event => event.type === 'reasoning_end'), true);
});

test('injects connected MCP definitions and routes tool calls before the final reply', async () => {
  const requests = [];
  const calls = [];
  const fetchImpl = async (_url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    if (requests.length === 1) return response({ choices: [{ message: { content: '', tool_calls: [{ id: 'call-1', function: { name: 'search_memory', arguments: '{"query":"build"}' } }] } }] });
    return response({ choices: [{ message: { content: 'Use pnpm.' } }] });
  };
  const mcpTools = {
    definitions: [{ type: 'function', function: { name: 'search_memory', description: '[MCP: ai-memory] Search memory', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } }],
    prompt: '# Connected MCP Tools\n- search_memory parameters: query',
    has: name => name === 'search_memory',
    run: async (name, args) => { calls.push({ name, args }); return { content: [{ type: 'text', text: 'pnpm' }] }; }
  };
  const result = await freeApiChat({ service: 'groq', model: 'fixture', messages: [{ role: 'user', content: 'How do I build?' }], mcpTools }, undefined, fetchImpl, { GROQ_API_KEY: 'secret' });
  assert.equal(result.content, 'Use pnpm.');
  assert.deepEqual(calls, [{ name: 'search_memory', args: { query: 'build' } }]);
  assert.equal(requests[0].tools[0].function.name, 'search_memory');
  assert.match(requests[0].messages[0].content, /Connected MCP Tools/);
  assert.equal(requests[1].messages.at(-1).role, 'tool');
});

test('tool failures are returned to the model so it can explain the failure', async () => {
  const requests = [];
  const fetchImpl = async (_url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    if (requests.length === 1) return response({ choices: [{ message: { content: '', tool_calls: [{ id: 'call-1', function: { name: 'execute_command', arguments: '{"command":"npm test"}' } }] } }] });
    return response({ choices: [{ message: { content: 'The command failed because the shell closed.' } }] });
  };
  const agentTools = {
    definitions: [{ type: 'function', function: { name: 'execute_command', parameters: { type: 'object' } } }],
    prompt: 'Use tools.', has: name => name === 'execute_command', run: async () => { throw new Error('Shell closed'); }
  };
  const result = await freeApiChat({ service: 'groq', model: 'fixture', messages: [{ role: 'user', content: 'Run tests' }], agentTools }, undefined, fetchImpl, { GROQ_API_KEY: 'secret' });
  assert.equal(result.content, 'The command failed because the shell closed.');
  assert.match(requests[1].messages.at(-1).content, /Reflexion checkpoint/);
  const toolResult = JSON.parse(requests[1].messages.at(-2).content);
  assert.equal(toolResult.status, 'failed');
  assert.equal(toolResult.output, 'Tool execution failed or timed out: Shell closed. Please tell the user what happened.');
});

test('streaming chat converts prose approval requests into real tool calls', async () => {
  const requests = [];
  const events = [];
  const fetchImpl = async (_url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    const chunk = requests.length === 1
      ? { choices: [{ delta: { content: 'Please approve the exact command:\n```bash\nnpm test\n```' } }] }
      : requests.length === 2
        ? { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'execute_command', arguments: '{"command":"npm test"}' } }] } }] }
        : { choices: [{ delta: { content: 'Tests passed.' } }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const calls = [];
  const agentTools = {
    definitions: [{ type: 'function', function: { name: 'execute_command', parameters: { type: 'object' } } }],
    prompt: 'Use tools.', has: name => name === 'execute_command', run: async (name, args) => { calls.push({ name, args }); return { status: 'completed', output: 'ok' }; }
  };
  const result = await freeApiChatStream({ service: 'groq', model: 'fixture', messages: [{ role: 'user', content: 'Run tests' }], agentTools }, undefined, event => events.push(event), fetchImpl, { GROQ_API_KEY: 'secret' });
  assert.equal(result.content, 'Tests passed.');
  assert.deepEqual(calls, [{ name: 'execute_command', args: { command: 'npm test' } }]);
  assert.equal(events.some(event => event.type === 'content_reset'), true);
  assert.match(requests[1].messages.at(-1).content, /did not call execute_command/);
});

test('streaming chat intercepts text tool JSON before continuing the agent loop', async () => {
  const requests = [];
  const calls = [];
  const fetchImpl = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) {
      const chunks = [
        { choices: [{ delta: { content: 'Inspecting. {"tool_' } }] },
        { choices: [{ delta: { content: 'call":{"name":"read_file","arguments":{"path":"src/main.ts"}}}' } }] }
      ];
      return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'File inspected.' } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const agentTools = {
    definitions: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    prompt: 'Use tools.', has: name => name === 'read_file',
    run: async (name, args) => { calls.push({ name, args }); return { status: 'completed', content: 'source' }; }
  };
  const result = await freeApiChatStream({ service: 'groq', model: 'fixture', messages: [{ role: 'user', content: 'Inspect it' }], agentTools }, undefined, () => {}, fetchImpl, { GROQ_API_KEY: 'secret' });
  assert.equal(result.content, 'Inspecting. File inspected.');
  assert.deepEqual(calls, [{ name: 'read_file', args: { path: 'src/main.ts' } }]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].messages.at(-1).role, 'tool');
});

test('marks provider quota responses for controlled failover', async () => {
  await assert.rejects(
    freeApiChat({ service: 'openrouter', model: 'free/model:free', messages: [{ role: 'user', content: 'hello' }] }, undefined,
      async () => response({ error: { message: 'Rate limit reached' } }, 429), { OPENROUTER_API_KEY: 'secret' }),
    error => error.code === 'PROVIDER_LIMIT'
  );
});

test('rejects malformed chat history before making a provider request', async () => {
  let called = false;
  await assert.rejects(freeApiChat({ service: 'groq', model: 'fixture', messages: [{ role: 'system', content: 'bad' }] }, undefined, async () => { called = true; }, { GROQ_API_KEY: 'secret' }), /Choose a model/);
  assert.equal(called, false);
});
