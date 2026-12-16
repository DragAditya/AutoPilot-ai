import Dexie, { type Table } from 'dexie';
import type { Sealed } from './crypto';

/**
 * One database for the whole product. Memory, documents, integrations, tasks
 * and the audit trail live side by side so every agent reads the same truth.
 *
 * Every row is an envelope: a few plaintext columns that are needed for
 * indexing (ids, types, timestamps) and an encrypted `enc` payload holding
 * everything else. Values never sit on disk in the clear.
 */
export interface Row {
  id: string;
  updatedAt: number;
  /** Changes on every write. Sync uses it to tell edits apart. */
  rev: string;
  enc: Sealed;
  [index: string]: unknown;
}

export interface MetaRow {
  key: string;
  value: unknown;
}

export interface AuditRow {
  seq?: number;
  ts: number;
  kind: string;
  level: 'info' | 'warn' | 'security';
  /** Short, non-sensitive description. Never contains values or secrets. */
  summary: string;
  enc?: Sealed;
}

export interface Tombstone {
  id: string; // `${table}:${rowId}`
  table: string;
  rowId: string;
  deletedAt: number;
}

export const TABLES = {
  facts: 'id, category, key, status, updatedAt, [category+key]',
  entities: 'id, type, updatedAt',
  edges: 'id, from, to, type, updatedAt',
  sources: 'id, kind, docId, updatedAt',
  documents: 'id, hash, kind, updatedAt',
  blobs: 'id, updatedAt',
  chunks: 'id, docId, updatedAt',
  conversations: 'id, updatedAt',
  messages: 'id, conversationId, ts, updatedAt',
  episodes: 'id, kind, ts, updatedAt',
  procedures: 'id, kind, updatedAt',
  siteKnowledge: 'id, origin, updatedAt',
  applications: 'id, status, updatedAt',
  providers: 'id, updatedAt',
  integrations: 'id, updatedAt',
  credentials: 'id, ownerId, updatedAt',
  skills: 'id, updatedAt',
  workflows: 'id, updatedAt',
  tasks: 'id, status, updatedAt',
  approvals: 'id, taskId, status, updatedAt',
  usage: 'id, day, updatedAt',
} as const;

export type TableName = keyof typeof TABLES;
export const TABLE_NAMES = Object.keys(TABLES) as TableName[];

/** Tables that are device-local and never leave it. */
export const LOCAL_ONLY: ReadonlySet<TableName> = new Set(['tasks', 'approvals', 'usage', 'credentials']);

export class AutoPilotDB extends Dexie {
  meta!: Table<MetaRow, string>;
  audit!: Table<AuditRow, number>;
  tombstones!: Table<Tombstone, string>;

  constructor(name = 'autopilot') {
    super(name);
    this.version(1).stores({
      ...TABLES,
      meta: 'key',
      audit: '++seq, ts, kind',
      tombstones: 'id, table, deletedAt',
    });
  }

  rows(name: TableName): Table<Row, string> {
    return this.table(name);
  }
}

let instance: AutoPilotDB | undefined;

export function db(): AutoPilotDB {
  instance ??= new AutoPilotDB();
  return instance;
}

/** Tests swap in a fresh database. */
export function setDb(next: AutoPilotDB | undefined): void {
  instance = next;
}
