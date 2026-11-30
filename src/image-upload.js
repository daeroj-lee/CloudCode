export async function imageUploadData(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
    throw new Error('Choose PNG, JPEG, or WebP images up to 10 MiB each.');
  }
  let bitmap;
  try { bitmap = await createImageBitmap(file); }
  catch { throw new Error(`Could not decode ${file.name}. Choose a valid image.`); }
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 40 * 1024 * 1024) {
      throw new Error('The image resolution is too large. Choose an image below 40 megapixels.');
    }
    const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The image could not be prepared.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    let dataUrl = canvas.toDataURL('image/png');
    const byteSize = value => Math.ceil((value.length - value.indexOf(',') - 1) * 3 / 4);
    if (byteSize(dataUrl) > 2 * 1024 * 1024) dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    if (byteSize(dataUrl) > 2 * 1024 * 1024) throw new Error('The processed image exceeds 2 MiB. Crop the image and retry.');
    return dataUrl;
  } finally { bitmap.close(); }
}
