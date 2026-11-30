export const panelIds = ['explorer', 'editor', 'assistant', 'terminal'];
export const positions = ['left', 'center', 'right', 'bottom'];
export const defaultPanelSizes = Object.freeze({ leftWidth: 280, rightWidth: 280, bottomHeight: 192 });

export function validLayout(layout) {
  return Boolean(layout)
    && panelIds.every(id => positions.includes(layout[id]))
    && new Set(panelIds.map(id => layout[id])).size === positions.length;
}

export function normalizePanelSizes(value) {
  const legacySideWidth = Number.isFinite(Number(value?.sideWidth)) ? Number(value.sideWidth) : undefined;
  const leftWidth = Number.isFinite(Number(value?.leftWidth)) ? Number(value.leftWidth) : legacySideWidth ?? defaultPanelSizes.leftWidth;
  const rightWidth = Number.isFinite(Number(value?.rightWidth)) ? Number(value.rightWidth) : legacySideWidth ?? defaultPanelSizes.rightWidth;
  const bottomHeight = Number.isFinite(Number(value?.bottomHeight)) ? Number(value.bottomHeight) : defaultPanelSizes.bottomHeight;
  return {
    leftWidth: Math.round(Math.min(480, Math.max(140, leftWidth))),
    rightWidth: Math.round(Math.min(480, Math.max(140, rightWidth))),
    bottomHeight: Math.round(Math.min(420, Math.max(140, bottomHeight)))
  };
}

export function resizePanelSizes(startValue, position, deltaX, deltaY) {
  const start = normalizePanelSizes(startValue);
  if (position === 'left') return normalizePanelSizes({ ...start, leftWidth: start.leftWidth + deltaX });
  if (position === 'right') return normalizePanelSizes({ ...start, rightWidth: start.rightWidth - deltaX });
  if (position === 'bottom') return normalizePanelSizes({ ...start, bottomHeight: start.bottomHeight - deltaY });
  return start;
}

export function normalizePresets(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const preset of value) {
    const name = typeof preset?.name === 'string' ? preset.name.trim().slice(0, 32) : '';
    const key = name.toLowerCase();
    if (!name || seen.has(key) || !validLayout(preset.layout) || !Array.isArray(preset.hiddenPanels)) continue;
    const hiddenPanels = [...new Set(preset.hiddenPanels.filter(id => panelIds.includes(id)))].slice(0, panelIds.length - 1);
    result.push({ name, layout: Object.fromEntries(panelIds.map(id => [id, preset.layout[id]])), hiddenPanels, sizes: normalizePanelSizes(preset.sizes) });
    seen.add(key);
    if (result.length === 8) break;
  }
  return result;
}

export function filterByQuery(items, query, getText = item => String(item)) {
  const needle = String(query || '').trim().toLocaleLowerCase();
  if (!needle) return items;
  return items.filter(item => getText(item).toLocaleLowerCase().includes(needle));
}

const omittedTerminalLines = /^\[\.\.\. (\d+) earlier terminal lines omitted \.\.\.\]$/;

export function appendTerminalLines(current, incoming, { maxLines = 5000, headLines = 1, maxBytes = 1024 * 1024 } = {}) {
  if (!Array.isArray(current) || !Array.isArray(incoming) || !Number.isInteger(maxLines) || maxLines < 4
    || !Number.isInteger(headLines) || headLines < 1 || headLines > maxLines - 2) return [];
  let previouslyOmitted = 0;
  const existing = current.filter(line => {
    const match = omittedTerminalLines.exec(String(line));
    if (!match) return true;
    previouslyOmitted += Number(match[1]);
    return false;
  }).map(String);
  const combined = [...existing, ...incoming.map(String)];
  const encoded = new TextEncoder().encode(combined.join('\n'));
  if (encoded.length > maxBytes) {
    const tail = new TextDecoder().decode(encoded.slice(-(maxBytes - 160))).split('\n').slice(-(maxLines - 1));
    return ['[... earlier terminal output omitted: scrollback limit reached ...]', ...tail];
  }
  if (combined.length <= maxLines && !previouslyOmitted) return combined;
  if (combined.length <= maxLines - 1) return [...combined.slice(0, headLines), `[... ${previouslyOmitted} earlier terminal lines omitted ...]`, ...combined.slice(headLines)];
  const keptLines = maxLines - 1;
  const tailLines = keptLines - headLines;
  const omitted = previouslyOmitted + combined.length - keptLines;
  return [...combined.slice(0, headLines), `[... ${omitted} earlier terminal lines omitted ...]`, ...combined.slice(-tailLines)];
}

export function boundedTerminalContext(lines, { maxLines = 300, maxChars = 48000 } = {}) {
  if (!Array.isArray(lines) || !Number.isInteger(maxLines) || maxLines < 4 || !Number.isInteger(maxChars) || maxChars < 100) return '';
  const normalized = lines.map(line => String(line));
  let selected = normalized;
  if (normalized.length > maxLines) {
    const headCount = Math.ceil(maxLines / 3);
    const tailCount = maxLines - headCount;
    selected = [...normalized.slice(0, headCount), `[... ${normalized.length - maxLines} terminal lines omitted ...]`, ...normalized.slice(-tailCount)];
  }
  const text = selected.join('\n');
  if (text.length <= maxChars) return text;
  const headLimit = Math.ceil(maxChars / 2);
  const tailLimit = maxChars - headLimit;
  return `${text.slice(0, headLimit)}\n[... terminal context truncated: ${text.length} characters total ...]\n${text.slice(-tailLimit)}`;
}
