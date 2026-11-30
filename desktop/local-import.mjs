import path from 'node:path';
import { readdir, readFile, stat } from 'node:fs/promises';

const maximumFileBytes = 1024 * 1024;
const maximumTotalBytes = 2 * 1024 * 1024;
const maximumFiles = 100;

async function selectedFiles(selectedPaths) {
  const files = [];
  const visit = async (target, root = path.dirname(target)) => {
    if (files.length >= maximumFiles) return;
    const details = await stat(target);
    if (details.isSymbolicLink()) return;
    if (details.isDirectory()) {
      const children = await readdir(target, { withFileTypes: true });
      for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
        if (child.isSymbolicLink()) continue;
        await visit(path.join(target, child.name), root);
        if (files.length >= maximumFiles) break;
      }
      return;
    }
    if (details.isFile()) files.push({ path: target, name: path.relative(root, target) || path.basename(target), size: details.size });
  };
  for (const selected of selectedPaths.slice(0, 32)) {
    const target = path.resolve(selected);
    const details = await stat(target);
    await visit(target, details.isDirectory() ? target : path.dirname(target));
  }
  return files;
}

export async function readSelectedLocalItems(selectedPaths) {
  if (!Array.isArray(selectedPaths) || selectedPaths.some(value => typeof value !== 'string' || !path.isAbsolute(value))) throw new Error('The selected local paths are invalid.');
  const candidates = await selectedFiles(selectedPaths);
  const entries = [];
  const skipped = [];
  let total = 0;
  for (const candidate of candidates) {
    if (candidate.size > maximumFileBytes || total + candidate.size > maximumTotalBytes) {
      skipped.push(`${candidate.name}: size limit`);
      continue;
    }
    const data = await readFile(candidate.path);
    if (data.includes(0)) { skipped.push(`${candidate.name}: binary file`); continue; }
    total += data.length;
    entries.push({ name: candidate.name.slice(0, 512), content: data.toString('utf8') });
  }
  return { entries, skipped, limits: { maximumFiles, maximumFileBytes, maximumTotalBytes } };
}
