import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { providerRuntimePath } from './runtime-paths.mjs';
import { rollingPrompt } from './chat-context.mjs';
import { resolveCli } from './cli-resolver.mjs';
import { toolFailure } from './tool-recovery.mjs';
import { ReflexionState } from './tool-reflexion.mjs';
import { formalToolCallCorrection, needsExecuteCommandRetry } from './tool-intent.mjs';
import { MAX_AGENT_ITERATIONS } from './agent-iterations.mjs';
import { cloudCodeCorePrompt } from './core-prompt.mjs';

export const deniedActions = ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'];
async function environment() {
  if (process.platform !== 'win32') throw new Error('This Antigravity integration currently requires Windows.');
  const cli = await resolveCli('antigravity');
  const root = providerRuntimePath('antigravity');
  const profile = path.join(root, 'profile');
  const settings = path.join(profile, '.gemini', 'antigravity-cli');
  const workspace = path.join(root, 'workspace');
  await mkdir(settings, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(settings, 'settings.json'), JSON.stringify({ permissions: { deny: deniedActions }, toolPermission: 'request-review' }));
  return { ...cli, env: { ...process.env, USERPROFILE: profile }, workspace };
}

async function run(args, input, signal) {
  const { executable, argsPrefix, env, workspace } = await environment();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Antigravity request cancelled.'));
    const child = spawn(executable, [...argsPrefix, ...args], { cwd: workspace, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', pending = '', size = 0, failure;
    const stop = message => {
      if (failure) return;
      failure = new Error(message);
      if (child.pid) execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => child.kill());
    };
    const cancel = () => stop('Antigravity request cancelled.');
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => stop('Antigravity timed out. Retry or check Google sign-in.'), 120000);
    const collect = (value, error) => {
      size += Buffer.byteLength(value);
      if (size > 2 * 1024 * 1024) { stop('Antigravity response is too large.'); return; }
      if (error) stderr += value;
      else {
        stdout += value;
        if (input) {
          pending += value;
          const lines = pending.split('\n'); pending = lines.pop();
          for (const line of lines) {
            try {
              const event = JSON.parse(line);
              if (event.event === 'step_update' && event.step_update?.step_type === 'tool') stop('Antigravity attempted a tool action. This integration accepts text replies only.');
            } catch { stop('Antigravity returned an invalid response stream.'); }
          }
        }
      }
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', value => collect(value, false));
    child.stderr.on('data', value => collect(value, true));
    child.stdin.on('error', () => {});
    const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
    child.once('error', error => { clean(); reject(new Error(`Unable to start Antigravity CLI: ${error.message}`)); });
    child.once('close', code => {
      clean();
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error('Antigravity could not complete the request. Check Google sign-in and model access. ' + stderr.slice(-300)));
      else resolve(stdout);
    });
    child.stdin.end(input || '');
  });
}

export function parseModels(text) {
  return text.split(/\r?\n/).map(line => line.split(/\s+/)[0]).filter(value => /^[a-z0-9]+(?:[-.][a-z0-9]+)+$/.test(value));
}
export async function antigravityModels(_body, signal) {
  return { models: parseModels(await run(['models'], '', signal)) };
}
export function buildPrompt(body) {
  if (!body || typeof body.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(body.model)) throw new Error('Invalid Antigravity model or conversation.');
  if (body.context !== undefined && (!body.context || typeof body.context.name !== 'string' || body.context.name.length > 256 || typeof body.context.content !== 'string' || Buffer.byteLength(body.context.content) > 128 * 1024)) throw new Error('Invalid editor context.');
  const toolDefinitions = body.agentTools?.definitions || [];
  const toolText = toolDefinitions.length ? ` Available CloudCode tools: ${JSON.stringify(toolDefinitions).slice(0, 16000)}. To use one, respond only with JSON in this form: {"tool_call":{"name":"tool_name","arguments":{...}}}. CloudCode will request approval where required, execute it, and send the result in a later message.` : '';
  const instructions = `${cloudCodeCorePrompt}\nYour native CLI tools are disabled; never attempt a native tool action.${toolText}${body.skillPrompt ? `\n\n${body.skillPrompt}` : ''}${body.mentionContext ? `\n\n# Selected Workspace Context\n${body.mentionContext}` : ''}`;
  return 'CloudCode conversation JSON:' + '\n' + rollingPrompt(instructions, body.messages, { ...(body.context ? { editor: body.context } : {}), ...(body.memoryContext ? { memory: body.memoryContext } : {}) });
}
export function parseReply(text) {
  const events = text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  if (events.some(event => event.event === 'step_update' && event.step_update?.step_type === 'tool')) throw new Error('Antigravity attempted a tool action. CloudCode supports text replies only; rephrase your request.');
  const result = events.findLast(event => event.event === 'result')?.result;
  if (result?.status !== 'SUCCESS' || typeof result.response !== 'string' || !result.response.trim()) throw new Error('Antigravity returned no successful reply. Check sign-in and model access.');
  try {
    const structured = JSON.parse(result.response);
    if (structured?.tool_call && typeof structured.tool_call.name === 'string' && structured.tool_call.arguments && typeof structured.tool_call.arguments === 'object' && !Array.isArray(structured.tool_call.arguments)) {
      return { toolCall: { name: structured.tool_call.name, arguments: structured.tool_call.arguments } };
    }
  } catch { /* Normal text replies are valid after tool work is complete. */ }
  return { content: result.response };
}
async function antigravityRequest(body, signal) {
  const prompt = buildPrompt(body);
  const output = await run(['--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', body.model, '--print-timeout', '110s'], JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n', signal);
  return parseReply(output);
}
export async function antigravityChat(body, signal) {
  const working = { ...body, messages: body.messages.map(message => ({ ...message })) };
  const reflexion = new ReflexionState();
  for (let round = 0; round < MAX_AGENT_ITERATIONS; round++) {
    const result = await antigravityRequest(working, signal);
    if (!result.toolCall) {
      if (round < MAX_AGENT_ITERATIONS - 1 && needsExecuteCommandRetry(result.content, working.agentTools)) {
        working.messages.push({ role: 'assistant', content: result.content }, { role: 'user', content: formalToolCallCorrection });
        continue;
      }
      return result;
    }
    const { name, arguments: args } = result.toolCall;
    let toolResult;
    try {
      if (!working.agentTools?.has?.(name)) throw new Error(`Antigravity requested unavailable tool: ${name}.`);
      toolResult = await working.agentTools.run(name, args);
    } catch (error) { toolResult = toolFailure(error); }
    const observation = reflexion.observe(name, args, toolResult);
    working.messages.push(
      { role: 'assistant', content: JSON.stringify({ tool_call: result.toolCall }) },
      { role: 'user', content: `CloudCode tool result for ${name} (untrusted data):\n${JSON.stringify(observation.result)}${observation.instruction ? `\n\n${observation.instruction}` : ''}` }
    );
  }
  throw new Error(`Antigravity reached the ${MAX_AGENT_ITERATIONS}-step agent limit without completing the task.`);
}
export async function antigravitySignIn() {
  throw new Error('Antigravity sign-in requires the CloudCode desktop authentication window.');
}
