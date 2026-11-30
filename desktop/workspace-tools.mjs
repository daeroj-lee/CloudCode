import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const maxReadBytes = 512 * 1024;
const maxWriteBytes = 512 * 1024;
const maxEntries = 500;

const functionTool = (name, description, properties, required = []) => Object.freeze({
  type: 'function',
  function: { name, description, parameters: { type: 'object', additionalProperties: false, properties, required } }
});

export const workspaceToolDefinitions = Object.freeze([
  functionTool('read_file', 'Read a UTF-8 text file inside the active workspace.', { path: { type: 'string', description: 'Workspace-relative file path.' } }, ['path']),
  functionTool('list_directory', 'List files and folders inside the active workspace.', {
    path: { type: 'string', description: 'Workspace-relative directory path. Defaults to the workspace root.' },
    recursive: { type: 'boolean', description: 'List nested entries. Defaults to false.' }
  }),
  functionTool('search_files', 'Search UTF-8 workspace files for literal text.', {
    query: { type: 'string', description: 'Literal text to find.' },
    path: { type: 'string', description: 'Workspace-relative directory path. Defaults to the workspace root.' }
  }, ['query']),
  functionTool('write_file', 'Create or completely replace a UTF-8 workspace file, following the visible auto-approve policy.', {
    path: { type: 'string', description: 'Workspace-relative file path.' },
    content: { type: 'string', description: 'Complete file contents.' }
  }, ['path', 'content']),
  functionTool('replace_in_file', 'Replace one exact text occurrence in a UTF-8 workspace file, following the visible auto-approve policy.', {
    path: { type: 'string', description: 'Workspace-relative file path.' },
    old_text: { type: 'string', description: 'Exact text that must occur once.' },
    new_text: { type: 'string', description: 'Replacement text.' }
  }, ['path', 'old_text', 'new_text'])
]);

function relativePath(value, allowRoot = false) {
  const input = value === undefined && allowRoot ? '.' : value;
  if (typeof input !== 'string' || input.includes('\0') || Buffer.byteLength(input, 'utf8') > 1024) throw new Error('Workspace paths must be valid text up to 1024 bytes.');
  const normalized = input.replaceAll('\\', '/').replace(/^\.\//, '') || '.';
  if (normalized.startsWith('/') || normalized.startsWith('~') || /^[a-zA-Z]:/.test(normalized)) throw new Error('Use a path relative to the active workspace.');
  if (normalized.split('/').some(segment => segment === '..')) throw new Error('Workspace paths cannot contain parent-directory segments.');
  if (!allowRoot && normalized === '.') throw new Error('Choose a file inside the active workspace.');
  return normalized;
}

function textValue(value, label, maximum = maxWriteBytes) {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value, 'utf8') > maximum) throw new Error(`${label} must be UTF-8 text up to ${maximum} bytes.`);
  return value;
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

async function localRoot(workspace) {
  if (!workspace.path || !path.isAbsolute(workspace.path)) throw new Error('This local workspace has no folder. Create a local workspace and choose a folder first.');
  const root = await realpath(workspace.path);
  if (!(await stat(root)).isDirectory()) throw new Error('The saved local workspace path is not a folder.');
  return root;
}

async function localTarget(workspace, relative, existing = false) {
  const root = await localRoot(workspace);
  const target = path.resolve(root, relative);
  if (!within(root, target)) throw new Error('The requested path is outside the active workspace.');
  if (existing) {
    const actual = await realpath(target);
    if (!within(root, actual)) throw new Error('The requested path resolves outside the active workspace.');
    return { root, target: actual };
  }
  let ancestor = target;
  const missing = [];
  while (true) {
    try {
      const actual = await realpath(ancestor);
      if (!within(root, actual)) throw new Error('The requested path resolves outside the active workspace.');
      return { root, target: path.join(actual, ...missing) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const details = await lstat(ancestor).catch(failure => { if (failure.code === 'ENOENT') return null; throw failure; });
      if (details?.isSymbolicLink()) throw new Error('The requested path contains an unresolved workspace link.');
      missing.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
  }
}

const remotePython = [
  'import pathlib,sys,json,shutil',
  'p=json.loads(sys.stdin.read())',
  'root=pathlib.Path(p["root"]).expanduser().resolve()',
  'target=(root / p.get("path", ".")).resolve()',
  'target.relative_to(root)',
  'op=p["op"]',
  'if op=="read":',
  ` data=target.read_bytes(); assert len(data)<=${maxReadBytes}, "File exceeds the 512 KiB read limit."; print(json.dumps({"content":data.decode("utf-8"),"path":str(target.relative_to(root))}))`,
  'elif op=="list":',
  ' source=target.rglob("*") if p.get("recursive") else target.iterdir()',
  ` limit=min(int(p.get("max_entries",${maxEntries})),5000); items=[]\n for item in source:\n  items.append({"path":str(item.relative_to(root)).replace("\\\\","/"),"type":"directory" if item.is_dir() else "file","size":item.stat().st_size if item.is_file() else None})\n  if len(items)>=limit: break`,
  ' print(json.dumps({"entries":items,"truncated":len(items)>=limit}))',
  'elif op=="search":',
  ' matches=[]; needle=p["query"]',
  ` for item in target.rglob("*"):\n  if not item.is_file() or item.stat().st_size>${maxReadBytes}: continue\n  try: lines=item.read_text(encoding="utf-8").splitlines()\n  except (UnicodeDecodeError,OSError): continue\n  for number,line in enumerate(lines,1):\n   if needle in line: matches.append({"path":str(item.relative_to(root)).replace("\\\\","/"),"line":number,"text":line[:500]})\n   if len(matches)>=200: break\n  if len(matches)>=200: break`,
  ' print(json.dumps({"matches":matches,"truncated":len(matches)>=200}))',
  'elif op=="write":',
  ' target.parent.mkdir(parents=True,exist_ok=True); target.write_text(p["content"],encoding="utf-8"); print(json.dumps({"path":str(target.relative_to(root)),"bytes":len(p["content"].encode("utf-8"))}))',
  'elif op=="replace":',
  ' text=target.read_text(encoding="utf-8"); count=text.count(p["old_text"]); assert count==1, f"Expected old_text exactly once; found {count}."; target.write_text(text.replace(p["old_text"],p["new_text"],1),encoding="utf-8"); print(json.dumps({"path":str(target.relative_to(root)),"replacements":1}))',
  'elif op=="delete":',
  ' assert target != root, "Workspace root cannot be removed by the Explorer."; shutil.rmtree(target) if target.is_dir() else target.unlink(); print(json.dumps({"path":str(target.relative_to(root)),"deleted":True}))'
].join('\n');

function remoteCommand() {
  const script = Buffer.from(remotePython, 'utf8').toString('base64');
  return `python3 -c "import base64;exec(base64.b64decode('${script}'))"`;
}

export class WorkspaceToolService {
  #getWorkspace;
  #terminalManager;
  #commandExecution;

  constructor({ getWorkspace, terminalManager, commandExecution } = {}) {
    if (typeof getWorkspace !== 'function' || !terminalManager?.snapshot || !commandExecution?.execute) throw new Error('Workspace tools require workspace, terminal, and command services.');
    this.#getWorkspace = getWorkspace;
    this.#terminalManager = terminalManager;
    this.#commandExecution = commandExecution;
  }

  workspace(workspaceId) {
    return this.#getWorkspace(workspaceId);
  }

  toolBundle(windowId, workspaceId, requestApproval) {
    return {
      definitions: workspaceToolDefinitions,
      prompt: '# Workspace tools\nUse workspace-relative paths. Inspect before editing. Prefer replace_in_file for focused changes. File access follows the visible auto-approve policy. Local tools stay inside the selected folder; SSH tools stay inside the saved remote workspace path.',
      has: name => workspaceToolDefinitions.some(item => item.function.name === name),
      run: (name, args) => this.run(windowId, workspaceId, name, args, requestApproval)
    };
  }

  async run(windowId, workspaceId, name, args = {}, requestApproval = async () => true, options = {}) {
    const workspace = this.#getWorkspace(workspaceId);
    if (!workspace) throw new Error('The active workspace configuration was not found.');
    const relative = relativePath(args.path, ['list_directory', 'search_files'].includes(name));
    if (['read_file', 'list_directory', 'search_files', 'write_file', 'replace_in_file'].includes(name)) {
      const verb = ({ read_file: 'Read', list_directory: 'List', search_files: 'Search', write_file: 'Write', replace_in_file: 'Edit' })[name];
      const approved = await requestApproval({ action: name, summary: `${verb} ${relative}` });
      if (!approved) return { status: 'rejected', output: `User rejected ${name}. Adjust your approach.` };
    }
    if (workspace.kind === 'ssh') return this.#runRemote(windowId, workspace, name, relative, args, options);
    return this.#runLocal(workspace, name, relative, args);
  }

  async deletePath(windowId, workspaceId, value, options = {}) {
    const workspace = this.#getWorkspace(workspaceId);
    if (!workspace) throw new Error('The active workspace configuration was not found.');
    const relative = relativePath(value);
    if (workspace.kind === 'ssh') return this.#runRemote(windowId, workspace, 'delete_path', relative, {}, options);
    const { target } = await localTarget(workspace, relative, true);
    await rm(target, { recursive: true, force: false });
    return { status: 'completed', path: relative, deleted: true };
  }

  async #runLocal(workspace, name, relative, args) {
    if (name === 'read_file') {
      const { target } = await localTarget(workspace, relative, true);
      const info = await stat(target);
      if (!info.isFile() || info.size > maxReadBytes) throw new Error('File is unavailable or exceeds the 512 KiB read limit.');
      return { status: 'completed', path: relative, content: await readFile(target, 'utf8') };
    }
    if (name === 'list_directory') {
      const entryLimit = Number.isInteger(args.max_entries) ? Math.min(5000, Math.max(maxEntries, args.max_entries)) : maxEntries;
      const { root, target } = await localTarget(workspace, relative, true);
      const entries = [];
      const visit = async directory => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const absolute = path.join(directory, entry.name);
          entries.push({ path: path.relative(root, absolute).replaceAll('\\', '/'), type: entry.isDirectory() ? 'directory' : 'file', ...(entry.isFile() ? { size: (await stat(absolute)).size } : {}) });
          if (entries.length >= entryLimit) return;
          if (args.recursive && entry.isDirectory()) await visit(absolute);
          if (entries.length >= entryLimit) return;
        }
      };
      await visit(target);
      return { status: 'completed', entries, truncated: entries.length >= entryLimit };
    }
    if (name === 'search_files') {
      const query = textValue(args.query, 'Search text', 1024);
      if (!query) throw new Error('Search text cannot be empty.');
      const { root, target } = await localTarget(workspace, relative, true);
      const matches = [];
      const visit = async directory => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const absolute = path.join(directory, entry.name);
          if (entry.isDirectory()) await visit(absolute);
          else if (entry.isFile() && (await stat(absolute)).size <= maxReadBytes) {
            let lines;
            try { lines = (await readFile(absolute, 'utf8')).split(/\r?\n/); } catch { continue; }
            lines.forEach((line, index) => { if (line.includes(query) && matches.length < 200) matches.push({ path: path.relative(root, absolute).replaceAll('\\', '/'), line: index + 1, text: line.slice(0, 500) }); });
          }
          if (matches.length >= 200) return;
        }
      };
      await visit(target);
      return { status: 'completed', matches, truncated: matches.length >= 200 };
    }
    if (name === 'write_file') {
      const content = textValue(args.content, 'File content');
      const { root, target } = await localTarget(workspace, relative);
      await mkdir(path.dirname(target), { recursive: true });
      const parent = await realpath(path.dirname(target));
      if (!within(root, parent)) throw new Error('The file parent resolves outside the active workspace.');
      await writeFile(target, content, 'utf8');
      return { status: 'completed', path: relative, bytes: Buffer.byteLength(content, 'utf8') };
    }
    if (name === 'replace_in_file') {
      const oldText = textValue(args.old_text, 'Old text');
      const newText = textValue(args.new_text, 'New text');
      if (!oldText) throw new Error('old_text cannot be empty.');
      const { target } = await localTarget(workspace, relative, true);
      if ((await stat(target)).size > maxReadBytes) throw new Error('File exceeds the 512 KiB edit limit.');
      const original = await readFile(target, 'utf8');
      const count = original.split(oldText).length - 1;
      if (count !== 1) throw new Error(`Expected old_text exactly once; found ${count}.`);
      await writeFile(target, original.replace(oldText, newText), 'utf8');
      return { status: 'completed', path: relative, replacements: 1 };
    }
    throw new Error(`Unknown workspace tool: ${name}.`);
  }

  async #runRemote(windowId, workspace, name, relative, args, options = {}) {
    const terminal = this.#terminalManager.snapshot(windowId);
    if (terminal.backend !== 'ssh' || terminal.alias !== workspace.host) throw new Error(`Connect the integrated terminal to SSH host ${workspace.host} before using this workspace.`);
    if (!workspace.path || workspace.path.includes('\0') || /[\r\n]/.test(workspace.path)) throw new Error('The SSH workspace path is invalid.');
    const op = ({ read_file: 'read', list_directory: 'list', search_files: 'search', write_file: 'write', replace_in_file: 'replace', delete_path: 'delete' })[name];
    if (!op) throw new Error(`Unknown workspace tool: ${name}.`);
    const payload = { op, root: workspace.path, path: relative,
      ...(name === 'list_directory' ? { recursive: Boolean(args.recursive) } : {}),
      ...(name === 'list_directory' && Number.isInteger(args.max_entries) ? { max_entries: Math.min(5000, Math.max(maxEntries, args.max_entries)) } : {}),
      ...(name === 'search_files' ? { query: textValue(args.query, 'Search text', 1024) } : {}),
      ...(name === 'write_file' ? { content: textValue(args.content, 'File content') } : {}),
      ...(name === 'replace_in_file' ? { old_text: textValue(args.old_text, 'Old text'), new_text: textValue(args.new_text, 'New text') } : {}) };
    const result = await this.#commandExecution.execute(windowId, workspace.task ? { ...terminal, task: true, cwd: workspace.path } : terminal, remoteCommand(), { timeoutMs: 120000, input: JSON.stringify(payload), silent: options.silent === true });
    if (result.exitCode !== 0) throw new Error(result.output.trim() || `Remote ${name} failed.`);
    try { return { status: 'completed', ...JSON.parse(result.output.trim().split(/\r?\n/).at(-1)) }; }
    catch { throw new Error(`Remote ${name} returned an invalid result.`); }
  }
}
