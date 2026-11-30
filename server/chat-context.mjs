import { imageReferences, maxImagesPerRequest } from './image-reference.mjs';

const MAX_CONTEXT_BYTES = 192 * 1024;
const MAX_CONTEXT_MESSAGES = 40;
const RECENT_CONVERSATION_MESSAGES = 30;
const encoder = new TextEncoder();

export function rollingContext(system, conversation, { maxBytes = MAX_CONTEXT_BYTES, latestSuffix = '' } = {}) {
  if (!system || system.role !== 'system' || typeof system.content !== 'string'
    || !Array.isArray(conversation) || !conversation.length
    || conversation.some(message => !message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string')
    || conversation.at(-1).role !== 'user' || typeof latestSuffix !== 'string') {
    throw new Error('Choose a model and send a valid conversation ending in a user message.');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('The model context budget is too small for this request.');

  const recent = conversation.slice(-Math.min(RECENT_CONVERSATION_MESSAGES, MAX_CONTEXT_MESSAGES - 1))
    .map(({ role, content, attachments }) => {
      const references = imageReferences(attachments);
      if (references.length && role !== 'user') throw new Error('Only user messages can contain image attachments.');
      return { role, content, ...(references.length ? { attachments: references } : {}) };
    });
  while (recent[0]?.role === 'assistant') recent.shift();
  recent.at(-1).content += latestSuffix;

  const size = () => encoder.encode(JSON.stringify([system, ...recent])).byteLength;
  while (size() > maxBytes || recent.reduce((total, message) => total + (message.attachments?.length || 0), 0) > maxImagesPerRequest) {
    const nextUser = recent.findIndex((message, index) => index > 0 && message.role === 'user');
    if (nextUser < 0) throw new Error('The latest message and required instructions exceed the model context limit. Shorten the message or remove the attached editor file.');
    recent.splice(0, nextUser);
  }
  return [system, ...recent];
}

export function rollingPrompt(systemText, conversation, extras = {}) {
  const emptyPayloadBytes = encoder.encode(JSON.stringify({ messages: [], ...extras })).byteLength;
  const messages = rollingContext({ role: 'system', content: systemText }, conversation, {
    maxBytes: MAX_CONTEXT_BYTES - emptyPayloadBytes + 2
  });
  return JSON.stringify({ messages, ...extras });
}

