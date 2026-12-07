export type AgentContextSelection = { agent: string; skills: string[]; web: boolean };
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
export type NativeProvider = { id: string; name: string; kind: 'ollama' | 'compatible' | 'claude-api' | 'grok-api' | 'codex' | 'antigravity' | 'claude' | 'grok' | 'autoroute'; baseUrl: string; model: string };
export type NativeAuth = { providerId: string; sessionId: string; status: string; url: string; code: string; needsCode: boolean; message: string };
export type NativeTarget = { kind: 'local' } | { kind: 'ssh'; alias: string; root: string; forwards: { localPort: number; remotePort: number }[] };
export type NativeSession = { id: string; target: NativeTarget; exited: boolean };
export type NativeActivity={unity?:{tier:"Worker"|"Expert";paidTurnsUsed:number;maxPaidTurns:number};durationMs:number;state:string;steps:{id:string;kind:string;title:string;status:string;durationMs:number;result:string;tier?:string;model?:string}[]};
export type TaskCheckpoint = {
  objective: string;
  instructions: string;
  chosenModels: string[];
  workflowStage?: string | null;
  completedActions: string[];
  failures: string[];
  verifiedTestResults: string[];
  workspace: string;
  target: string;
  unpublishedPrDraft?: string | null;
  outstandingWork: string[];
  blockers: string[];
  compactedMessages: number;
  preservedTurns: number;
  privateContext: boolean;
  createdAt: number;
  summary: string;
};
export type CheckpointState = { checkpoint: TaskCheckpoint; compactBeforeIndex: number; automatic: boolean };
export type ContextStatus = {
  usedTokens: number;
  budgetTokens: number;
  percent: number;
  thresholdPercent: number;
  estimated: boolean;
  autoCompact: boolean;
  compacted: boolean;
  compactBeforeIndex?: number;
  retainedTurns?: number;
  outputReserve?: number;
  toolTokens?: number;
  reportedInputTokens?: number | null;
  reportedOutputTokens?: number | null;
  model?: string | null;
  checkpoint?: TaskCheckpoint | null;
};
export type NativeRun = { context?:AgentContextSelection; checkpoint?:CheckpointState; id: string; workspaceId: string; chatId?: string; providerId: string; model: string; target: NativeTarget; plan: boolean; status: string; activity?:NativeActivity; messages: { role: string; content?: string; imageAttachments?:{id:string;workspaceId:string;name:string;mime:string}[] }[] };
export type NativeRunSummary = Pick<NativeRun, 'id' | 'chatId' | 'status' | 'context' | 'checkpoint' | 'activity' | 'messages' | 'providerId' | 'model' | 'target' | 'plan'> & { promptPreview: string; failedActions?: NativeActivity['steps'] };
export type NativeEvent = { activity?:NativeActivity; kind: string; tier?: "Worker" | "Expert"; auth?: NativeAuth; sessionId?: string; runId?: string; text?: string; bytes?: number[]; state?: string; tool?: string; approvalId?: string; expiresAt?: number; arguments?: Record<string, unknown>; target?: NativeTarget; automatic?: boolean; status?: ContextStatus };
export type ApprovalReview = { workspaceId: string; chatId: string | null; runId: string; approvalId: string; expiresAt: number };
export type NativeRouteConfig = { providerIds: string[]; localOnly: boolean; expertProviderIds: string[]; maxEscalationsPerTask: number; confirmBeforeEscalation: boolean; firstResponderEnabled?: boolean; firstResponderId?: string | null };
export type NativeSkillDraft = {id: null; tag: string; prompt: string; description: string; revision: null};
export type WorkflowBinding = {providerId: string; model: string};
export type WorkflowDefinition = {instructions: string; planner: WorkflowBinding; worker: WorkflowBinding; reviewer: WorkflowBinding; finisher: WorkflowBinding; maxCycles: number};
export type WorkspaceWorkflow = {revision: number; enabled: boolean; definition: WorkflowDefinition | null};
export type WorkflowMessage = {role: 'user' | 'assistant'; content: string};
export const nativeRuntime = {
  workflow: (workspaceId: string) => invoke<WorkspaceWorkflow>('workflow_get', {workspaceId}),
  proposeWorkflow: (workspaceId: string, messages: WorkflowMessage[]) => invoke<{revision: number; message: string; workflow: WorkflowDefinition | null}>('workflow_propose', {workspaceId, messages}),
  saveWorkflow: (workspaceId: string, saved: WorkspaceWorkflow) => invoke<WorkspaceWorkflow>('workflow_save', {workspaceId, saved}),
  cancelWorkflow: (workspaceId: string) => invoke<void>('workflow_cancel', {workspaceId}),
  distillSkill: (workspaceId: string, chatId: string | undefined, runId: string) => invoke<NativeSkillDraft>('agent_distill_skill', {workspaceId, chatId: chatId || null, runId}),
  cancelProbe: (providerId: string) => invoke<void>('runtime_cancel_probe', { providerId }),
  autoroute: (config?: NativeRouteConfig) => invoke<NativeRouteConfig>('runtime_autoroute', { config: config || null }),
  authStart: (providerId: string) => invoke<NativeAuth>('cli_auth_start', { providerId }),
  authState: (providerId: string) => invoke<NativeAuth | null>('cli_auth_state', { providerId }),
  authSubmit: (providerId: string, sessionId: string, code: string) => invoke<void>('cli_auth_submit', { providerId, sessionId, code }),
  authCancel: (providerId: string, sessionId: string) => invoke<void>('cli_auth_cancel', { providerId, sessionId }),
  authOpen: (providerId: string, sessionId: string) => invoke<void>('cli_auth_open', { providerId, sessionId }),
  listen: (callback: (event: NativeEvent) => void) => listen<NativeEvent>('rust-runtime', event => callback(event.payload)),
  active: (workspaceId: string) => invoke<{ runId: string; chatId?: string; sessionId: string; approval: NativeEvent | null;activity?:NativeActivity } | null>('runtime_active', { workspaceId }),
  providers: () => invoke<NativeProvider[]>('runtime_providers'),
  saveProvider: (provider: NativeProvider, key?: string) => invoke<void>('runtime_save_provider', { provider, key: key === undefined ? null : key }),
  models: (providerId: string) => invoke<string[]>('runtime_models', { providerId }),
  probe: (providerId: string) => invoke<boolean>('runtime_probe', { providerId }),
  sshConfigHosts: () => invoke<string[]>('ssh_config_hosts'),
  terminals: (workspaceId: string) => invoke<NativeSession[]>('terminal_list', { workspaceId }),
  open: (workspaceId: string, target: NativeTarget) => invoke<string>('terminal_open', { workspaceId, target }),
  write: (sessionId: string, data: string) => invoke<void>('terminal_write', { sessionId, data }),
  resize: (sessionId: string, rows: number, cols: number) => invoke<void>('terminal_resize', { sessionId, rows, cols }),
  close: (sessionId: string) => invoke<void>('terminal_close', { sessionId }),
  history: (workspaceId:string,chatId:string|undefined,offset:number)=>invoke<{messages:(NativeRun['messages'][number]&{runId:string;index:number;activity?:NativeActivity;canDistill?:boolean;pullRequestDraft?:{title:string;body:string}})[];total:number;offset:number}>('agent_chat_history',{workspaceId,chatId:chatId||null,offset}),
  records: (workspaceId: string, chatId?: string) => invoke<NativeRunSummary[]>('agent_records', { workspaceId, chatId: chatId || null, compact: true }),
  contextStatus: (workspaceId: string, chatId?: string, runId?: string, providerId?: string) => invoke<ContextStatus>('agent_context_status', { workspaceId, chatId: chatId || null, runId: runId || null, providerId: providerId || null }),
  compactConversation: (workspaceId: string, chatId?: string, runId?: string, providerId?: string) => invoke<ContextStatus>('agent_compact', { workspaceId, chatId: chatId || null, runId: runId || null, providerId: providerId || null }),
  record: async (workspaceId: string, chatId: string | undefined, recordId: string) => {
    const [record] = await invoke<NativeRun[]>('agent_records', { workspaceId, chatId: chatId || null, recordId });
    return record;
  },
  start: (workspaceId: string, sessionId: string, providerId: string, prompt: string, plan: boolean, resumeId?: string, chatId?: string, images?:{name:string;data:string}[], context?:AgentContextSelection) => invoke<string>('agent_start', { workspaceId, sessionId, providerId, prompt, plan, resumeId: resumeId || null, chatId: chatId || null, images:images||[], context:context||null }),
  cancel: (runId: string) => invoke<void>('agent_cancel', { runId }),
  steer: (runId: string, text: string) => invoke<void>('agent_steer', { runId, text }),
  approve: (runId: string, approvalId: string, approved: boolean) => invoke<void>('agent_approve', { runId, approvalId, approved })
};
