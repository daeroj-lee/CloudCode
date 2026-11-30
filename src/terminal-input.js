export function normalizeTerminalDraft(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

export function terminalSubmission(value, passwordMode = false) {
  const normalized = normalizeTerminalDraft(value);
  if (!normalized) return { payload: '', history: [] };
  if (passwordMode) {
    const secret = normalized.split('\n', 1)[0];
    return { payload: secret ? `${secret}\r` : '', history: [] };
  }
  const withoutTrailingLines = normalized.replace(/\n+$/g, '');
  if (!withoutTrailingLines) return { payload: '', history: [] };
  const lines = withoutTrailingLines.split('\n');
  return {
    payload: `${lines.join('\r')}\r`,
    history: lines.filter(line => line.trim()).reverse()
  };
}

export function insertTerminalPaste(value, pastedText, selectionStart, selectionEnd) {
  const current = normalizeTerminalDraft(value);
  const pasted = normalizeTerminalDraft(pastedText);
  const start = Number.isInteger(selectionStart) ? selectionStart : current.length;
  const end = Number.isInteger(selectionEnd) ? selectionEnd : start;
  return {
    value: current.slice(0, start) + pasted + current.slice(end),
    cursor: start + pasted.length,
    lines: pasted.split('\n').length
  };
}
