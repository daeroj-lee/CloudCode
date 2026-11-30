export class ServiceLifecycle {
  constructor({ idleMs = 300000, onError = () => {} } = {}) {
    this.idleMs = idleMs; this.onError = onError; this.services = new Map(); this.closed = false;
  }
  register(name, { start, stop }) {
    if (this.services.has(name)) throw new Error(`Service already registered: ${name}`);
    this.services.set(name, { start, stop, users: 0, running: false, pending: null, timer: null });
    return this;
  }
  async acquire(name, signal) {
    const entry = this.services.get(name);
    if (!entry || this.closed) throw new Error('Service is unavailable.');
    signal?.throwIfAborted();
    clearTimeout(entry.timer); entry.users++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true; entry.users--;
      if (!entry.users && !this.closed) {
        entry.timer = setTimeout(() => { void this.stopIdle(name).catch(this.onError); }, this.idleMs);
        entry.timer.unref?.();
      }
    };
    try {
      while (true) {
        if (this.closed) throw new Error('Service manager is shutting down.');
        if (entry.pending) { await entry.pending; continue; }
        if (entry.running) break;
        const pending = Promise.resolve().then(entry.start).then(() => { entry.running = true; }).catch(async error => { await Promise.resolve().then(entry.stop).catch(this.onError); throw error; });
        entry.pending = pending;
        try { await pending; } finally { if (entry.pending === pending) entry.pending = null; }
      }
      signal?.throwIfAborted();
      if (this.closed) throw new Error('Service manager is shutting down.');
      return release;
    } catch (error) { release(); throw error; }
  }
  async use(name, run, signal) {
    const release = await this.acquire(name, signal);
    try { return await run(); } finally { release(); }
  }
  async stopIdle(name) {
    const entry = this.services.get(name);
    if (!entry || entry.users || entry.pending || !entry.running) return;
    clearTimeout(entry.timer);
    entry.pending = Promise.resolve().then(entry.stop).then(() => { entry.running = false; });
    try { await entry.pending; } finally { entry.pending = null; }
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.services.values()].map(async entry => {
      clearTimeout(entry.timer); await entry.pending?.catch(() => {});
      if (entry.running) { await entry.stop(); entry.running = false; }
    }));
  }
}
