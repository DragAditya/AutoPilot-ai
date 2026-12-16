import { openJson, sealJson, uid } from './crypto';
import { type Row, type TableName, db } from './db';
import { requireKey } from './vault';

/**
 * Encrypted repository over one table.
 *
 * `index` names the fields copied into plaintext columns so they can be
 * queried. Keep that list to identifiers, types and timestamps: anything in
 * it is readable on disk without the passphrase.
 */
export interface Base {
  id: string;
  updatedAt: number;
}

type Listener = () => void;

/**
 * Tells other extension contexts (worker, side panel, dashboard) that a table
 * changed, so their views refresh. Carries the table name only, never data.
 */
let channel: BroadcastChannel | undefined;
const stores = new Map<string, Store<Base>>();

function getChannel(): BroadcastChannel | undefined {
  if (channel || typeof BroadcastChannel === 'undefined') return channel;
  channel = new BroadcastChannel('autopilot-db');
  (channel as unknown as { unref?: () => void }).unref?.();
  channel.onmessage = (ev: MessageEvent<{ table?: string }>) => {
    const table = ev.data?.table;
    if (table === '*') stores.forEach((s) => s.changedElsewhere());
    else if (table) stores.get(table)?.changedElsewhere();
  };
  return channel;
}

/** Drop every decrypted value held in this context, e.g. when the vault locks. */
export function forgetAllStores(): void {
  stores.forEach((s) => s.forget());
}

export function announceAllChanged(): void {
  stores.forEach((s) => s.changedElsewhere());
  getChannel()?.postMessage({ table: '*' });
}

export class Store<T extends Base> {
  private cache = new Map<string, { rev: string; value: T }>();
  private listeners = new Set<Listener>();

  constructor(
    readonly table: TableName,
    private readonly index: readonly (keyof T & string)[] = [],
  ) {
    stores.set(table, this as unknown as Store<Base>);
    getChannel();
  }

  changedElsewhere(): void {
    this.listeners.forEach((l) => l());
  }

  private aad(id: string) {
    return `${this.table}:${id}`;
  }

  private async decode(row: Row): Promise<T> {
    const hit = this.cache.get(row.id);
    if (hit && hit.rev === row.rev) return hit.value;
    const value = await openJson<T>(await requireKey(), row.enc, this.aad(row.id));
    this.cache.set(row.id, { rev: row.rev, value });
    return value;
  }

  async encode(item: T): Promise<Row> {
    const row: Row = {
      id: item.id,
      updatedAt: item.updatedAt,
      rev: uid(),
      enc: await sealJson(await requireKey(), item, this.aad(item.id)),
    };
    for (const f of this.index) {
      const v = item[f];
      if (v !== undefined && v !== null) row[f] = v as unknown;
    }
    return row;
  }

  /** Insert or replace. Stamps `updatedAt` unless `keepTimestamp` is set. */
  async put(item: T, opts: { keepTimestamp?: boolean } = {}): Promise<T> {
    const next = opts.keepTimestamp ? item : { ...item, updatedAt: Date.now() };
    const row = await this.encode(next);
    await db().rows(this.table).put(row);
    this.cache.set(row.id, { rev: row.rev, value: next });
    this.emit();
    return next;
  }

  async putMany(items: T[]): Promise<void> {
    const now = Date.now();
    const rows = await Promise.all(items.map((i) => this.encode({ ...i, updatedAt: now })));
    await db().rows(this.table).bulkPut(rows);
    this.emit();
  }

  async get(id: string): Promise<T | undefined> {
    const row = await db().rows(this.table).get(id);
    return row ? this.decode(row) : undefined;
  }

  async list(): Promise<T[]> {
    const rows = await db().rows(this.table).toArray();
    return Promise.all(rows.map((r) => this.decode(r)));
  }

  async where<K extends keyof T & string>(field: K, value: T[K]): Promise<T[]> {
    const rows = await db()
      .rows(this.table)
      .where(field)
      .equals(value as never)
      .toArray();
    return Promise.all(rows.map((r) => this.decode(r)));
  }

  async count(): Promise<number> {
    return db().rows(this.table).count();
  }

  /** Delete and leave a tombstone so sync can carry the deletion to other devices. */
  async remove(id: string): Promise<void> {
    const d = db();
    await d.transaction('rw', d.rows(this.table), d.tombstones, async () => {
      await d.rows(this.table).delete(id);
      await d.tombstones.put({ id: `${this.table}:${id}`, table: this.table, rowId: id, deletedAt: Date.now() });
    });
    this.cache.delete(id);
    this.emit();
  }

  async clear(): Promise<void> {
    const ids = (await db().rows(this.table).toCollection().primaryKeys()) as string[];
    for (const id of ids) await this.remove(id);
  }

  subscribe(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Drop decrypted values, e.g. when the vault locks. */
  forget(): void {
    this.cache.clear();
  }

  private emit() {
    this.listeners.forEach((l) => l());
    getChannel()?.postMessage({ table: this.table });
  }
}
