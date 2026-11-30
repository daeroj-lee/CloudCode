const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
history.replaceState(null, '', location.pathname + location.search);
export async function companion(path, body, signal) {
  if (!token) throw new Error('Open the launch URL printed by the local companion, including its token.');
  const response = await fetch(`/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    credentials: 'omit',
    signal
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || 'Companion request failed.');
    if (typeof result.code === 'string') error.code = result.code;
    throw error;
  }
  return result;
}

export async function companionStream(path, body, signal, onEvent) {
  if (!token) throw new Error('Open the launch URL printed by the local companion, including its token.');
  const response = await fetch(`/api/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store', credentials: 'omit', signal
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const error = new Error(result.error || 'Companion stream failed.');
    if (typeof result.code === 'string') error.code = result.code;
    throw error;
  }
  if (!response.body) throw new Error('Companion returned no response stream.');
  const decoder = new TextDecoder();
  let pending = '';
  let content = '';
  let usage;
  let completed = false;
  const handle = line => {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { throw new Error('Companion returned an invalid response stream.'); }
    if (event.type === 'error') {
      const error = new Error(event.error || 'The model stream failed.');
      if (typeof event.code === 'string') error.code = event.code;
      throw error;
    }
    if (event.type === 'content' && typeof event.text === 'string') content += event.text;
    if (event.type === 'content_reset') content = '';
    if (event.type === 'done') { usage = event.usage; completed = true; }
    onEvent?.(event);
  };
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) handle(line);
    }
    pending += decoder.decode();
    if (pending.trim()) handle(pending);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (!completed) throw new Error('The response stream ended before completion. Your prompt is kept for retry.');
  return { content, usage };
}
