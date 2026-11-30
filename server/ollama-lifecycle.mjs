export class OllamaModelLifecycle {
  constructor({ idleMs = 120000, ownsServer = () => false, unload = async () => {} } = {}) {
    this.idleMs = idleMs; this.ownsServer = ownsServer; this.unload = unload; this.models = new Map();
  }
  async use(url, model, run) {
    const key = JSON.stringify([url, model]);
    let entry = this.models.get(key);
    if (!entry) { entry = { users: 0, timer: null, unloading: null }; this.models.set(key, entry); }
    clearTimeout(entry.timer); entry.users++;
    try { await entry.unloading; return await run(); }
    finally {
      if (--entry.users === 0) {
        entry.timer = setTimeout(async () => {
          if (entry.users) return;
          try {
            if (this.ownsServer(url)) { entry.unloading = Promise.resolve(this.unload(url, model)); await entry.unloading; }
          } catch { /* Idle unload must not break the next request. */ }
          finally { entry.unloading = null; if (!entry.users) this.models.delete(key); }
        }, this.idleMs);
        entry.timer.unref?.();
      }
    }
  }
}
