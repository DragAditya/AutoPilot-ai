/**
 * Small key-value layer over chrome.storage, with an in-memory fallback so
 * core modules run unchanged in unit tests.
 *
 *  - local:   survives restarts. Non-sensitive settings only.
 *  - session: memory only, cleared when the browser closes. Holds the
 *             unlocked vault key so a suspended service worker can wake up
 *             without asking for the passphrase again.
 */
export interface Kv {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  onChange(cb: (key: string, value: unknown) => void): () => void;
}

type Area = 'local' | 'session';

class MemoryKv implements Kv {
  private data = new Map<string, unknown>();
  private listeners = new Set<(key: string, value: unknown) => void>();
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
    this.listeners.forEach((l) => l(key, value));
  }
  async remove(key: string) {
    this.data.delete(key);
    this.listeners.forEach((l) => l(key, undefined));
  }
  onChange(cb: (key: string, value: unknown) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

class ChromeKv implements Kv {
  constructor(private area: Area) {}
  private get store() {
    return chrome.storage[this.area];
  }
  async get<T>(key: string) {
    const out = await this.store.get(key);
    return out[key] as T | undefined;
  }
  async set(key: string, value: unknown) {
    await this.store.set({ [key]: value });
  }
  async remove(key: string) {
    await this.store.remove(key);
  }
  onChange(cb: (key: string, value: unknown) => void) {
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== this.area) return;
      for (const [k, c] of Object.entries(changes)) cb(k, c.newValue);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }
}

const hasChromeStorage = () => typeof chrome !== 'undefined' && !!chrome.storage?.local;

const cache: Partial<Record<Area, Kv>> = {};

export function kv(area: Area): Kv {
  cache[area] ??= hasChromeStorage() ? new ChromeKv(area) : new MemoryKv();
  return cache[area]!;
}

export function resetKvForTests(): void {
  delete cache.local;
  delete cache.session;
}
