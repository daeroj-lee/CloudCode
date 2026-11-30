import { imageReferences, maxImagesPerRequest } from './image-reference.mjs';

export function hasImageAttachments(messages) {
  return Array.isArray(messages) && messages.some(message => Array.isArray(message?.attachments) && message.attachments.length > 0);
}

export function visionPayload(messages, body, provider) {
  let count = 0;
  return messages.map(message => {
    const { attachments, ...plain } = message;
    const references = imageReferences(attachments);
    if (!references.length) return plain;
    if (message.role !== 'user' || typeof body.resolveImage !== 'function') throw new Error('Image attachments require a supported model and workspace image storage.');
    count += references.length;
    if (count > maxImagesPerRequest) throw new Error('The request exceeds the four-image vision budget.');
    const images = references.map(reference => body.resolveImage(reference.id));
    if (provider === 'ollama') return { ...plain, images: images.map(image => image.dataUrl.split(',')[1]) };
    return { ...plain, content: [{ type: 'text', text: message.content || 'Describe the attached image.' },
      ...images.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl } }))] };
  });
}
