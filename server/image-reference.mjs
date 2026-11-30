export const maxImagesPerRequest = 4;
export const maxStoredImageBytes = 2 * 1024 * 1024;
export const validImageId = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);

export function imageReferences(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxImagesPerRequest) throw new Error('Attach up to four images per message.');
  return value.map(item => {
    if (!item || !validImageId(item.id) || typeof item.name !== 'string' || item.name.length > 128
      || !['image/png', 'image/jpeg', 'image/webp'].includes(item.mime)
      || !Number.isInteger(item.bytes) || item.bytes < 1 || item.bytes > maxStoredImageBytes
      || ![item.width, item.height].every(size => Number.isInteger(size) && size > 0 && size <= 2048)) throw new Error('Invalid image attachment reference.');
    return { id: item.id, name: item.name, mime: item.mime, bytes: item.bytes, width: item.width, height: item.height };
  });
}
