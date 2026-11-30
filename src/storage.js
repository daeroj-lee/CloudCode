const desktopStorage = globalThis.cloudCodeStorage;

export const appStorage = {
  getItem(key) {
    if (!desktopStorage) return localStorage.getItem(key);
    const saved = desktopStorage.getItem(key);
    if (saved !== null) return saved;
    const legacy = localStorage.getItem(key);
    if (legacy !== null) desktopStorage.setItem(key, legacy);
    return legacy;
  },
  setItem(key, value) {
    if (desktopStorage) desktopStorage.setItem(key, String(value));
    else localStorage.setItem(key, value);
  },
  removeItem(key) {
    if (desktopStorage) desktopStorage.removeItem(key);
    else localStorage.removeItem(key);
  }
};
