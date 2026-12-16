import { type DependencyList, useCallback, useEffect, useRef, useState } from 'react';
import { type Settings, getSettings, onSettingsChange, updateSettings } from '@/core/settings';
import type { Base, Store } from '@/core/store';
import { type VaultStatus, VaultLockedError, onVaultChange, vaultStatus } from '@/core/vault';

/** Current vault status, kept live across every extension context. `undefined` while loading. */
export function useVaultStatus(): VaultStatus | undefined {
  const [status, setStatus] = useState<VaultStatus>();
  useEffect(() => {
    let alive = true;
    void vaultStatus().then((s) => alive && setStatus(s));
    const off = onVaultChange((s) => alive && setStatus(s));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return status;
}

export type SettingsUpdate = (patch: Partial<Settings> | ((s: Settings) => Partial<Settings>)) => Promise<Settings>;

/** Settings plus an updater. `null` until the first read finishes. */
export function useSettings(): [Settings | null, SettingsUpdate] {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    let alive = true;
    void getSettings().then((s) => alive && setSettings(s));
    const off = onSettingsChange((s) => alive && setSettings(s));
    return () => {
      alive = false;
      off();
    };
  }, []);
  const update = useCallback<SettingsUpdate>(async (patch) => {
    const next = await updateSettings(patch);
    setSettings(next);
    return next;
  }, []);
  return [settings, update];
}

/** A counter that goes up whenever the store (or the vault state) changes. */
export function useStoreVersion(store: { subscribe(cb: () => void): () => void }): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    const off = store.subscribe(bump);
    const offVault = onVaultChange(bump);
    return () => {
      off();
      offVault();
    };
  }, [store]);
  return version;
}

export interface StoreListState<T> {
  items: T[];
  loading: boolean;
  error: string | null;
}

/**
 * Every row of an encrypted store, re-read when the store changes here or in
 * another context. A locked vault gives an empty list, not an error.
 */
export function useStoreList<T extends Base>(store: Store<T>): StoreListState<T> {
  const version = useStoreVersion(store);
  const [state, setState] = useState<StoreListState<T>>({ items: [], loading: true, error: null });
  useEffect(() => {
    let alive = true;
    store.list().then(
      (items) => alive && setState({ items, loading: false, error: null }),
      (e: unknown) => {
        if (!alive) return;
        if (e instanceof VaultLockedError) setState({ items: [], loading: false, error: null });
        else setState({ items: [], loading: false, error: e instanceof Error ? e.message : 'Could not read your data.' });
      },
    );
    return () => {
      alive = false;
    };
  }, [store, version]);
  return state;
}

export interface AsyncState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/** Run an async function when deps change. Stale results are dropped. */
export function useAsync<T>(fn: () => Promise<T>, deps: DependencyList): AsyncState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let alive = true;
    setLoading(true);
    fnRef.current().then(
      (v) => {
        if (!alive) return;
        setData(v);
        setError(null);
        setLoading(false);
      },
      (e: unknown) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : 'Something went wrong.');
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

/** setInterval that always calls the latest callback. Pass null to pause. */
export function useInterval(cb: () => void, ms: number | null): void {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    if (ms === null) return;
    const id = setInterval(() => ref.current(), ms);
    return () => clearInterval(id);
  }, [ms]);
}
