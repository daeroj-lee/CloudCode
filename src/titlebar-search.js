export function formatRelativeAge(timestampMs, nowMs = Date.now()) {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '';
  const ms = timestampMs < 1e12 ? timestampMs * 1000 : timestampMs;
  const diffSeconds = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSeconds < 60) return 'now';
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}

/**
 * @param {{
 *   chats?: Array<{ id: string; title?: string; updatedAt?: number; createdAt?: number; active?: boolean }>;
 *   files?: Array<{ id: string; name?: string; path?: string }>;
 *   scope?: 'conversations' | 'files' | 'all';
 *   query?: string;
 *   nowMs?: number;
 * }} options
 * @returns {Array<{ kind: 'chat' | 'file'; id: string; title: string; subtitle: string; age: string }>}
 */
export function filterSearchItems({ chats = [], files = [], scope = 'conversations', query = '', nowMs = Date.now() }) {
  const needle = String(query || '').trim().toLowerCase();
  const items = [];
  if (scope === 'conversations' || scope === 'all') {
    for (const chat of chats) {
      const title = String(chat.title || 'Untitled conversation');
      if (needle && !title.toLowerCase().includes(needle)) continue;
      items.push({
        kind: 'chat',
        id: String(chat.id),
        title,
        subtitle: chat.active ? 'Active' : '',
        age: formatRelativeAge(chat.updatedAt || chat.createdAt, nowMs),
      });
    }
  }
  if (scope === 'files' || scope === 'all') {
    for (const file of files) {
      const title = String(file.name || file.path || '');
      const fullPath = String(file.path || file.name || '');
      if (!title) continue;
      if (needle && !title.toLowerCase().includes(needle) && !fullPath.toLowerCase().includes(needle)) continue;
      items.push({
        kind: 'file',
        id: String(file.id),
        title,
        subtitle: fullPath !== title ? fullPath : '',
        age: '',
      });
    }
  }
  return items.slice(0, 40);
}
