import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ToolRegistry } from './tool-registry.mjs';
import { cloudCodeCorePrompt } from '../server/core-prompt.mjs';

const commandTool = Object.freeze({
  type: 'function',
  function: {
    name: 'execute_command',
    description: 'Execute one command in the active CloudCode terminal. The visible auto-approve policy controls whether an approval card appears. When the terminal is connected to SSH, execution occurs on that remote host.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: { type: 'string', description: 'The exact non-interactive shell command to execute.' },
        timeout_seconds: { type: 'integer', minimum: 5, maximum: 600, description: 'Maximum execution time. Defaults to 120 seconds.' }
      },
      required: ['command']
    }
  }
});

const approvalPolicyKeys = Object.freeze(['readFiles', 'editFiles', 'executeCommands', 'webFetch', 'mcp']);
const actionPolicy = Object.freeze({
  read_file: 'readFiles', list_directory: 'readFiles', search_files: 'readFiles',
  write_file: 'editFiles', replace_in_file: 'editFiles', execute_command: 'executeCommands',
  web_fetch: 'webFetch', mcp_tool: 'mcp'
});

function validatedWindowId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error('The agent command is not associated with an active CloudCode window.');
  return id;
}

function validatedCommand(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value, 'utf8') > 8192) {
    throw new Error('Agent commands must contain 1 to 8192 bytes and cannot contain null characters.');
  }
  return value.trim();
}

export class AgentLoop extends EventEmitter {
  #terminalManager;
  #commandExecution;
  #comfyTools;
  #workspaceTools;
  #gitTools;
  #forgeTools;
  #pending = new Map();
  #policies = new Map();
  #approvalTimeoutMs;

  constructor({ terminalManager, commandExecution, comfyTools = null, workspaceTools = null, gitTools = null, forgeTools = null, approvalTimeoutMs = 60000 } = {}) {
    super();
    if (!terminalManager?.snapshot || !commandExecution?.execute) throw new Error('Agent loop requires terminal state and command execution services.');
    if (!Number.isInteger(approvalTimeoutMs) || approvalTimeoutMs < 10 || approvalTimeoutMs > 5 * 60 * 1000) throw new Error('Agent approval timeout is invalid.');
    this.#terminalManager = terminalManager;
    this.#commandExecution = commandExecution;
    this.#comfyTools = comfyTools;
    this.#workspaceTools = workspaceTools;
    this.#gitTools = gitTools;
    this.#forgeTools = forgeTools;
    this.#approvalTimeoutMs = approvalTimeoutMs;
  }

  toolBundle(windowId, workspaceId) {
    const id = validatedWindowId(windowId);
    const comfy = this.#comfyTools?.toolBundle?.(workspaceId);
    const workspace = this.#workspaceTools?.toolBundle?.(id, workspaceId,
      request => this.#requestApproval(id, this.#terminalManager.snapshot(id), request));
    const git = this.#gitTools?.toolBundle?.(id, workspaceId);
    const forge = this.#forgeTools?.toolBundle?.(id, workspaceId);
    return new ToolRegistry()
      .register(commandTool, args => this.executeCommand(id, args, workspaceId))
      .addBundle(workspace)
      .addBundle(git)
      .addBundle(forge)
      .addBundle(comfy)
      .bundle(`# CloudCode behavior\n${cloudCodeCorePrompt}`);
  }

  requestApproval(windowId, request) {
    const id = validatedWindowId(windowId);
    return this.#requestApproval(id, this.#terminalManager.snapshot(id), request);
  }

  setApprovalPolicy(windowId, value) {
    const id = validatedWindowId(windowId);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Auto-approve settings are invalid.');
    const policy = Object.fromEntries(approvalPolicyKeys.map(key => [key, value[key] === true]));
    this.#policies.set(id, policy);
    return policy;
  }

  approvalPolicy(windowId) {
    const id = validatedWindowId(windowId);
    return this.#policies.get(id) || Object.fromEntries(approvalPolicyKeys.map(key => [key, false]));
  }

  guardBundle(windowId, bundle, action) {
    const id = validatedWindowId(windowId);
    if (!bundle?.definitions || typeof bundle.run !== 'function') return bundle;
    return {
      ...bundle,
      run: async (name, args, options) => {
        const terminal = this.#terminalManager.snapshot(id);
        const approved = await this.#requestApproval(id, terminal, { action, summary: `${action === 'mcp_tool' ? 'Use MCP tool' : 'Fetch web content'}: ${name}`, command: name });
        if (!approved) return { status: 'rejected', output: `User rejected ${name}. Adjust your approach.` };
        return bundle.run(name, args, options);
      }
    };
  }

  async #requestApproval(windowId, terminal, { action = 'execute_command', summary, command = '' } = {}) {
    const policyKey = actionPolicy[action];
    if (policyKey && this.approvalPolicy(windowId)[policyKey]) return true;
    const approvalId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(approvalId);
        reject(new Error(`${action === 'execute_command' ? 'Command' : 'Tool'} approval timed out.`));
      }, this.#approvalTimeoutMs);
      this.#pending.set(approvalId, { windowId, resolve, timer });
      this.emit('approval', { id: approvalId, expiresAt: Date.now() + this.#approvalTimeoutMs, windowId, action, summary: summary || command, command: command || summary,
        backend: terminal.backend, alias: terminal.alias || '' });
    });
  }

  async executeCommand(windowId, args = {}, workspaceId = '') {
    try {
      const id = validatedWindowId(windowId);
      const command = validatedCommand(args?.command);
      const timeoutSeconds = args.timeout_seconds === undefined ? 120 : Number(args.timeout_seconds);
      if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 600) throw new Error('Command timeout must be from 5 to 600 seconds.');
      const terminal = this.#terminalManager.snapshot(id);
      if (!['local', 'ssh'].includes(terminal.backend)) throw new Error('Start the integrated terminal before allowing agent commands.');
      const workspace = this.#workspaceTools?.workspace?.(workspaceId);
      if (workspace?.kind === 'ssh' && (terminal.backend !== 'ssh' || terminal.alias !== workspace.host)) {
        throw new Error(`Connect the integrated terminal to SSH host ${workspace.host} before running commands in this workspace.`);
      }
      if (workspace?.kind === 'local' && terminal.backend !== 'local') throw new Error('Select a local terminal before running commands in this local workspace.');
      const target = { ...terminal, ...(workspace?.path ? { cwd: workspace.path } : {}), ...(workspace?.task ? { task: true } : {}) };
      const approved = await this.#requestApproval(id, target, { ...(workspace?.task ? { action: 'task_command' } : {}), command, summary: command });
      if (!approved) return { status: 'rejected', output: 'User rejected this command. Adjust your approach.' };
      const active = this.#terminalManager.snapshot(id);
      if (active.backend !== terminal.backend || active.alias !== terminal.alias || active.terminalId !== terminal.terminalId) {
        throw new Error('The active terminal changed while waiting for approval. Retry in the intended terminal.');
      }
      const result = await this.#commandExecution.execute(id, target, command, { timeoutMs: timeoutSeconds * 1000 });
      return { status: result.exitCode === 0 ? 'completed' : 'failed', backend: result.backend, alias: result.alias, exitCode: result.exitCode, output: result.output,
        ...(typeof result.outputTruncated === 'boolean' ? { outputTruncated: result.outputTruncated } : {}),
        ...(Number.isInteger(result.totalOutputChars) ? { totalOutputChars: result.totalOutputChars } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown tool error.';
      return { status: 'failed', output: `Tool execution failed or timed out: ${message}. Please tell the user what happened.` };
    }
  }

  resolveApproval(windowId, approvalId, approved) {
    const id = validatedWindowId(windowId);
    const pending = this.#pending.get(approvalId);
    if (!pending || pending.windowId !== id) throw new Error('This command approval is no longer active.');
    if (typeof approved !== 'boolean') throw new Error('Approval response must be true or false.');
    clearTimeout(pending.timer);
    this.#pending.delete(approvalId);
    pending.resolve(approved);
    return { accepted: approved };
  }

  cancelApprovals(windowId) {
    for (const [approvalId, pending] of this.#pending) {
      if (pending.windowId !== windowId) continue;
      clearTimeout(pending.timer);
      this.#pending.delete(approvalId);
      pending.resolve(false);
    }
  }

  cancelRequest(windowId) {
    this.cancelApprovals(windowId);
    this.#commandExecution.cancel?.(windowId);
  }

  cancelWindow(windowId) {
    this.cancelRequest(windowId);
    this.#policies.delete(windowId);
  }

  close() {
    for (const [approvalId, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(approvalId);
      pending.resolve(false);
    }
  }
}
