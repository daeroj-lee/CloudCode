import { cp, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { copyLocalItems } from './workspace-transfer.mjs';

const maxItems = 32;
const maxFiles = 10000;
const maxItemBytes = 512 * 1024 * 1024;
const maxTotalBytes = 1024 * 1024 * 1024;
const maxInlineBytes = 128 * 1024;

function safeName(value) {
  const cleaned = path.basename(String(value || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 180);
  if (!cleaned || ['.', '..'].includes(cleaned)) throw new Error('An attached item has an invalid name.');
  return cleaned;
}

async function describe(target) {
  const details = await stat(target);
  if (details.isFile()) return { type: 'file', size: details.size, files: 1 };
  if (!details.isDirectory()) throw new Error(`${path.basename(target)} is not a regular file or directory.`);
  let size = 0;
  let files = 0;
  const visit = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`${path.basename(target)} contains a symbolic link. Attach the intended files directly.`);
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile()) {
        size += (await stat(child)).size;
        files += 1;
        if (files > maxFiles || size > maxItemBytes) return;
      }
      if (files > maxFiles || size > maxItemBytes) return;
    }
  };
  await visit(target);
  return { type: 'directory', size, files };
}

async function prepare(selectedPaths) {
  if (!Array.isArray(selectedPaths) || !selectedPaths.length || selectedPaths.length > maxItems
    || selectedPaths.some(value => typeof value !== 'string' || !path.isAbsolute(value))) {
    throw new Error(`Attach from 1 to ${maxItems} local files or directories.`);
  }
  const prepared = [];
  let total = 0;
  for (const selected of selectedPaths) {
    const source = await realpath(selected);
    const info = await describe(source);
    if (info.files > maxFiles) throw new Error(`${path.basename(source)} contains more than ${maxFiles} files.`);
    if (info.size > maxItemBytes) throw new Error(`${path.basename(source)} exceeds the 512 MiB attachment limit.`);
    total += info.size;
    if (total > maxTotalBytes) throw new Error('The selected attachments exceed the 1 GiB total limit.');
    prepared.push({ source, name: safeName(source), ...info });
  }
  return prepared;
}

async function inlineText(item, remaining) {
  if (item.type !== 'file' || item.size > remaining || item.size > maxInlineBytes) return '';
  const bytes = await readFile(item.source);
  if (bytes.includes(0)) return '';
  return bytes.toString('utf8');
}

function uniqueNames(items) {
  const used = new Set();
  return items.map(item => {
    const key = item.name.toLowerCase();
    if (used.has(key)) throw new Error(`Attach items with unique names; ${item.name} was selected more than once.`);
    used.add(key);
    return item;
  });
}

export async function stageWorkspaceAttachments({ workspace, selectedPaths, commandExecution, terminal, windowId }) {
  if (!workspace || !['local', 'ssh'].includes(workspace.kind)) throw new Error('Choose a local-folder or SSH workspace before attaching files.');
  const items = uniqueNames(await prepare(selectedPaths));
  const batchId = randomUUID();
  const relativeRoot = `.cloudcode/attachments/${batchId}`;
  if (workspace.kind === 'local') {
    if (!workspace.path || !path.isAbsolute(workspace.path)) throw new Error('Choose a folder for this local workspace first.');
    const root = await realpath(workspace.path);
    const destination = path.join(root, '.cloudcode', 'attachments', batchId);
    await mkdir(destination, { recursive: true });
    try {
      for (const item of items) {
        const destinationInsideSource = path.relative(item.source, destination);
        if (destinationInsideSource === '' || (!destinationInsideSource.startsWith(`..${path.sep}`) && destinationInsideSource !== '..' && !path.isAbsolute(destinationInsideSource))) {
          throw new Error('Attach files or subfolders rather than the active workspace root.');
        }
        await cp(item.source, path.join(destination, item.name), { recursive: item.type === 'directory', errorOnExist: true });
      }
    } catch (error) { await rm(destination, { recursive: true, force: true }); throw error; }
  } else {
    if (terminal?.backend !== 'ssh' || terminal.alias !== workspace.host) throw new Error(`Connect the terminal to SSH host ${workspace.host} before attaching local files.`);
    await copyLocalItems({ sources: items.map(item => item.source), names: items.map(item => item.name), alias: workspace.host,
      destination: `${workspace.path.replace(/\/$/, '')}/${relativeRoot}`, commandExecution, terminal, windowId });
  }
  let inlineRemaining = maxInlineBytes;
  const references = [];
  for (const item of items) {
    const content = await inlineText(item, inlineRemaining);
    if (content) inlineRemaining -= Buffer.byteLength(content, 'utf8');
    references.push({ id: randomUUID(), name: item.name, path: `${relativeRoot}/${item.name}`, type: item.type, size: item.size,
      files: item.files, ...(content ? { content } : {}) });
  }
  return { references, limits: { maxItems, maxItemBytes, maxTotalBytes, maxInlineBytes } };
}

