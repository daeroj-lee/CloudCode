export function activeAtMention(value, cursor) {
  if (typeof value !== 'string' || !Number.isInteger(cursor) || cursor < 0 || cursor > value.length) return null;
  const prefix = value.slice(0, cursor);
  const match = prefix.match(/(^|\s)@([A-Za-z0-9-]*)$/);
  if (!match) return null;
  return { start: cursor - match[2].length - 1, end: cursor, query: match[2].toLowerCase() };
}

export function applyAtMention(value, mention, tag) {
  if (!mention || typeof tag !== 'string') return { value, cursor: value.length };
  const next = `${value.slice(0, mention.start)}@${tag} ${value.slice(mention.end).replace(/^\s+/, '')}`;
  return { value: next, cursor: mention.start + tag.length + 2 };
}
