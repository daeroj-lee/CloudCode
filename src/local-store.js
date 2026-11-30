import { appStorage } from './storage.js';

// Local-only persistence, partitioned by CloudCode workspace.
const legacyKey = 'cloudcode-local-files-v1';
const storageKey = 'cloudcode-workspace-files-v2';
const listeners = new Map();
let activeWorkspace = 'default';
let workspaces = { default: { files: [], chat: [], connections: [] } };

function validFile(file) {
  return file && typeof file.id === 'string' && typeof file.name === 'string' && typeof file.content === 'string';
}

try {
  const saved = JSON.parse(appStorage.getItem(storageKey) || 'null');
  if (saved && typeof saved === 'object' && saved.workspaces && typeof saved.workspaces === 'object') {
    workspaces = Object.fromEntries(Object.entries(saved.workspaces).map(([id, state]) => [id, {
      files: Array.isArray(state?.files) ? state.files.filter(validFile) : [], chat: [], connections: []
    }]));
  } else {
    const legacy = JSON.parse(appStorage.getItem(legacyKey) || '[]');
    if (Array.isArray(legacy)) workspaces.default.files = legacy.filter(validFile);
  }
} catch { /* Invalid browser storage starts with a clean default workspace. */ }

function currentState() {
  if (!workspaces[activeWorkspace]) workspaces[activeWorkspace] = { files: [], chat: [], connections: [] };
  return workspaces[activeWorkspace];
}

function persist() {
  appStorage.setItem(storageKey, JSON.stringify({ workspaces }));
}

export function setLocalWorkspace(id) {
  activeWorkspace = typeof id === 'string' && id ? id : 'default';
  currentState();
  for (const [type, callbacks] of listeners) for (const callback of callbacks) callback(snapshot(type));
}

export function deleteLocalWorkspace(id) {
  if (typeof id !== 'string' || !id || id === 'default') throw new Error('The default workspace cannot be deleted.');
  delete workspaces[id];
  if (activeWorkspace === id) activeWorkspace = 'default';
  currentState();
  persist();
  for (const [type, callbacks] of listeners) for (const callback of callbacks) callback(snapshot(type));
}

export const db = {};
export const appId = 'local';
export const auth = {};
export const collection = (_db, ...parts) => ({ type: parts.at(-1) });
export const doc = (_db, ...parts) => ({ type: parts.at(-2), id: parts.at(-1) });
export const serverTimestamp = () => ({ seconds: Date.now() / 1000 });
export const signInAnonymously = async () => {};
export const signInWithCustomToken = async () => {};
export const onAuthStateChanged = (_auth, callback) => { callback({ uid: 'local' }); return () => {}; };
function snapshot(type) { return { docs: currentState()[type].map(value => ({ id: value.id, data: () => value })) }; }
function commit(type, next) {
  currentState()[type] = next;
  if (type === 'files') persist();
  for (const callback of listeners.get(type) || []) callback(snapshot(type));
}
export function onSnapshot(ref, callback) {
  const callbacks = listeners.get(ref.type) || new Set();
  listeners.set(ref.type, callbacks); callbacks.add(callback); callback(snapshot(ref.type));
  return () => callbacks.delete(callback);
}
export async function addDoc(ref, value) {
  const id = crypto.randomUUID(); commit(ref.type, [...currentState()[ref.type], { ...value, id }]); return { id };
}
export async function updateDoc(ref, value) { commit(ref.type, currentState()[ref.type].map(item => item.id === ref.id ? { ...item, ...value } : item)); }
export async function deleteDoc(ref) { commit(ref.type, currentState()[ref.type].filter(item => item.id !== ref.id)); }

