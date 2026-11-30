import { randomUUID } from 'node:crypto';

export class GitBrowserAuth {
  constructor({ runtime, saveToken, openExternal, timeoutMs = 15 * 60 * 1000 }) {
    this.runtime = runtime;
    this.saveToken = saveToken;
    this.openExternal = openExternal;
    this.timeoutMs = timeoutMs;
    this.sessions = new Map();
  }
  async start(owner, connection, progress) {
    if (this.sessions.has(owner)) throw new Error('Finish or cancel the current browser sign-in first.');
    const session = { id: randomUUID(), controller: new AbortController(), connection, url: '' };
    this.sessions.set(owner, session);
    const timer = setTimeout(() => session.controller.abort(new Error('Sign-in expired. Please retry.')), this.timeoutMs);
    try {
      progress({ ...connection, sessionId: session.id, code: '', url: '', state: 'starting' });
      await this.runtime.auth(connection.provider, connection.host, {
        signal: session.controller.signal,
        onProgress: value => {
          if (session.controller.signal.aborted) return;
          const url = value.url || `https://${connection.host}/login/device`;
          const parsed = new URL(url);
          if (parsed.protocol !== 'https:' || parsed.hostname !== connection.host || parsed.port || parsed.username || parsed.password || parsed.pathname !== '/login/device') return;
          session.url = url;
          progress({ ...connection, sessionId: session.id, code: value.code, url, state: 'waiting' });
        },
        saveToken: async token => {
          session.controller.signal.throwIfAborted();
          await this.saveToken(connection, token, session.controller.signal);
        }
      });
      session.controller.signal.throwIfAborted();
      return { ...connection, authenticated: true };
    } catch (error) {
      if (session.controller.signal.aborted) throw new Error(session.controller.signal.reason?.message || 'Sign-in cancelled.');
      throw error;
    } finally {
      clearTimeout(timer);
      this.sessions.delete(owner);
    }
  }
  cancel(owner) { this.sessions.get(owner)?.controller.abort(new Error('Sign-in cancelled.')); }
  async open(owner, sessionId) {
    const session = this.sessions.get(owner);
    if (!session || session.id !== sessionId || !session.url || session.controller.signal.aborted) throw new Error('This sign-in link has expired. Start sign-in again.');
    await this.openExternal(session.url);
  }
  close() { for (const owner of this.sessions.keys()) this.cancel(owner); }
}
