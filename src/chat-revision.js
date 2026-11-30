export function revisedConversation(messages, index, text) {
  if (!Number.isInteger(index) || messages[index]?.role !== 'user') throw new Error('Choose a user message to edit.');
  const content = text.trim();
  if (!content) throw new Error('Enter a message.');
  if (new TextEncoder().encode(content).length > 256 * 1024) throw new Error('The edited message is too large.');
  return [...messages.slice(0, index), { ...messages[index], content }];
}
