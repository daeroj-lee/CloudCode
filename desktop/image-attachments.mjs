import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { validWorkspaceId } from './workspace-chat.mjs';
import { writeJsonAtomic } from './atomic-json.mjs';
import { imageReferences, maxStoredImageBytes, validImageId } from '../server/image-reference.mjs';

export function imageInputBytes(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 14 * 1024 * 1024) throw new Error('Choose a PNG, JPEG, or WebP image up to 10 MiB.');
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) throw new Error('Only PNG, JPEG, and WebP image attachments are supported.');
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 10 * 1024 * 1024 || bytes.toString('base64') !== match[2]) throw new Error('Image data is invalid or exceeds 10 MiB.');
  const mime = match[1];
  const valid = mime === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : mime === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new Error('The attachment does not contain the declared image format.');
  return bytes;
}

export function normalizeNativeImage(nativeImage, bytes) {
  let image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) throw new Error('The image could not be decoded.');
  let { width, height } = image.getSize();
  if (width * height > 40 * 1024 * 1024) throw new Error('The image resolution is too large. Choose an image below 40 megapixels.');
  if (Math.max(width, height) > 2048) image = image.resize(width >= height ? { width: 2048, quality: 'best' } : { height: 2048, quality: 'best' });
  ({ width, height } = image.getSize());
  let data = image.toPNG();
  let mime = 'image/png';
  if (data.length > maxStoredImageBytes) { data = image.toJPEG(88); mime = 'image/jpeg'; }
  if (data.length > maxStoredImageBytes) throw new Error('The processed image exceeds 2 MiB. Crop the image and retry.');
  const thumbnail = image.resize(width >= height ? { width: Math.min(width, 192) } : { height: Math.min(height, 192) }).toPNG();
  return { data, thumbnail, mime, width, height };
}

export class ImageAttachmentStore {
  constructor({ root, normalize }) {
    if (!path.isAbsolute(root) || typeof normalize !== 'function') throw new Error('Image storage requires a local root and image decoder.');
    this.root = root;
    this.normalize = normalize;
  }

  directory(workspaceId) {
    if (!validWorkspaceId(workspaceId)) throw new Error('Invalid image workspace.');
    return path.join(this.root, 'workspaces', workspaceId, 'attachments');
  }

  add(workspaceId, input) {
    const directory = this.directory(workspaceId);
    const normalized = this.normalize(imageInputBytes(input?.dataUrl));
    const reference = imageReferences([{ id: randomUUID(), name: String(input?.name || 'Screenshot.png').replace(/[\x00-\x1f]/g, '').slice(0, 128),
      mime: normalized.mime, bytes: normalized.data.length, width: normalized.width, height: normalized.height }])[0];
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, `${reference.id}.image`), normalized.data, { mode: 0o600 });
    writeFileSync(path.join(directory, `${reference.id}.thumb.png`), normalized.thumbnail, { mode: 0o600 });
    writeJsonAtomic(path.join(directory, `${reference.id}.json`), reference);
    return reference;
  }

  read(workspaceId, id, thumbnail = false) {
    if (!validImageId(id)) throw new Error('Invalid image attachment identifier.');
    const directory = this.directory(workspaceId);
    let reference, data;
    try {
      reference = imageReferences([JSON.parse(readFileSync(path.join(directory, `${id}.json`), 'utf8'))])[0];
      data = readFileSync(path.join(directory, `${id}${thumbnail ? '.thumb.png' : '.image'}`));
    } catch { throw new Error('This workspace image is missing or unreadable. Reattach it to continue.'); }
    if (reference.id !== id || data.length > maxStoredImageBytes || (!thumbnail && data.length !== reference.bytes)) throw new Error('The saved image does not match its attachment record.');
    return { ...reference, dataUrl: `data:${thumbnail ? 'image/png' : reference.mime};base64,${data.toString('base64')}` };
  }
}
