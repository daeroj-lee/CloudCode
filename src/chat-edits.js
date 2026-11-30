export function extractFileReplacement(content) {
  if (typeof content !== 'string') return null;
  const blocks = [...content.matchAll(/```[^\r\n]*\r?\n([\s\S]*?)```/g)];
  if (!blocks.length) return null;
  const replacement = blocks.at(-1)[1].replace(/\r\n/g, '\n');
  return replacement.length <= 1024 * 1024 ? replacement : null;
}
