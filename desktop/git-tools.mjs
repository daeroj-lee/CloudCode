const functionTool = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', additionalProperties: false, properties, required } } });
const file = { file_path: { type: 'string', description: 'Repository-relative file path.' } };
export const gitToolDefinitions = Object.freeze([
  functionTool('git_status', 'Read repository branch, ahead/behind, changed files, and conflicts.', {}),
  functionTool('git_diff', 'Read one bounded page of the patch for one file.', { ...file, staged: { type: 'boolean' }, line_start: { type: 'integer' }, line_end: { type: 'integer' }, snapshot: { type: 'string' } }, ['file_path']),
  functionTool('git_log', 'Read the 30 most recent commits.', {}),
  functionTool('git_create_branch', 'Create and switch to a branch after explicit approval.', { branch: { type: 'string' } }, ['branch']),
  functionTool('git_checkout', 'Switch branches after explicit approval.', { branch: { type: 'string' } }, ['branch']),
  functionTool('git_commit', 'Commit staged changes after explicit approval.', { message: { type: 'string' } }, ['message']),
  functionTool('git_pull', 'Fetch and fast-forward the current branch after explicit approval.', {}),
  functionTool('git_push', 'Push the current branch after explicit approval. Force push is unavailable.', {}),
  functionTool('git_stash', 'List, save, or apply a stash. Save/apply require explicit approval.', { operation: { type: 'string', enum: ['list', 'save', 'apply'] }, stash: { type: 'string' } }, ['operation']),
  functionTool('git_abort', 'Abort an active merge or rebase after explicit approval.', {}),
  functionTool('git_rebase_interactive', 'Preview, apply, or continue a structured rebase of proven unpublished local commits. Arbitrary exec and commit dropping are unavailable.', { operation: { type: 'string', enum: ['preview', 'apply', 'continue'] }, previewId: { type: 'string' }, actions: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { sha: { type: 'string' }, action: { type: 'string', enum: ['pick', 'reword', 'squash', 'fixup'] }, message: { type: 'string' } }, required: ['sha', 'action'] } } }, ['operation'])
]);
const actions = { git_status: 'status', git_diff: 'diff', git_log: 'log', git_create_branch: 'create-branch', git_checkout: 'checkout', git_commit: 'commit', git_pull: 'pull', git_push: 'push', git_abort: 'abort' };
export class GitToolService {
  constructor(gitService) { this.git = gitService; }
  toolBundle(windowId, workspaceId) {
    return { definitions: gitToolDefinitions,
      prompt: '# Git tools\nUse Git tools instead of raw terminal commands for repository work. Read status first. Diff requires one file and pagination. Never claim omitted diff content was deleted. Every mutation requires visible approval.',
      has: name => gitToolDefinitions.some(item => item.function.name === name),
      run: (name, args = {}) => this.run(windowId, workspaceId, name, args) };
  }
  run(windowId, workspaceId, name, args) {
    if (name === 'git_stash') return this.git.execute(windowId, workspaceId, args.operation === 'list' ? 'stash-list' : args.operation === 'save' ? 'stash-save' : 'stash-apply', args);
    if (name === 'git_rebase_interactive') return this.git.execute(windowId, workspaceId, args.operation === 'preview' ? 'rebase-preview' : args.operation === 'continue' ? 'rebase-continue' : 'rebase-apply', args);
    const action = actions[name]; if (!action) throw new Error(`Unknown Git tool: ${name}.`);
    return this.git.execute(windowId, workspaceId, action, args);
  }
}
