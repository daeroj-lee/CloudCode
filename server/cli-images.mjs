import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { imageReferences, maxImagesPerRequest, maxStoredImageBytes } from './image-reference.mjs';

export async function withCliImages(body, references, workspace, action) {
  const images = imageReferences(references);
  if (!images.length) return action([]);
  if (images.length > maxImagesPerRequest || typeof body.resolveImage !== 'function') throw new Error('Image attachments require desktop workspace storage.');
  const directory = await mkdtemp(path.join(workspace, 'image-input-'));
  try {
    const files = [];
    for (const [index, reference] of images.entries()) {
      const image = body.resolveImage(reference.id);
      const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(image?.dataUrl || '');
      if (!match) throw new Error('The workspace image must be a normalized PNG or JPEG. Reattach it.');
      const data = Buffer.from(match[2], 'base64');
      if (!data.length || data.length > maxStoredImageBytes || data.toString('base64') !== match[2]) throw new Error('The saved image is invalid or exceeds the image budget.');
      const file = path.join(directory, `image-${index + 1}.${match[1] === 'image/png' ? 'png' : 'jpg'}`);
      await writeFile(file, data, { mode: 0o600, flag: 'wx' });
      files.push(file);
    }
    return await action(files);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
