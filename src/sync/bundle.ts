import { z } from 'zod';
import { audit } from '@/core/audit';
import { type Sealed, fromB64, openJson, sealJson, toB64, uid } from '@/core/crypto';
import { LOCAL_ONLY, TABLE_NAMES, type Row, type TableName, type Tombstone, db } from '@/core/db';
import { announceAllChanged } from '@/core/store';
import { type VaultHeader, readHeader, requireKey, writeHeader } from '@/core/vault';

/**
 * Backup and sync format.
 *
 * A bundle is: the vault header (salts and the wrapped key, which are useless
 * without the passphrase or recovery key) plus one sealed payload holding
 * every synced row and deletion marker. The payload is encrypted with the
 * vault key on this device, so whoever stores the file (Google Drive, a USB
 * stick) sees no names, categories or values, only ciphertext.
 *
 * Because the header travels with the data, a second device can open the
 * bundle with the passphrase or the recovery key. The Google account is only
 * a place to put the file; losing its password does not touch the keys.
 */

export const BUNDLE_FORMAT = 'autopilot-bundle';
export const BUNDLE_VERSION = 1;
const PAYLOAD_AAD = 'autopilot/bundle/v1';

const sealedJson = z.object({ iv: z.string(), ct: z.string() });
const rowJson = z.looseObject({ id: z.string(), updatedAt: z.number(), rev: z.string(), enc: sealedJson });
const payloadSchema = z.object({
  tables: z.record(z.string(), z.array(rowJson)),
  tombstones: z.array(z.object({ id: z.string(), table: z.string(), rowId: z.string(), deletedAt: z.number() })),
});
const bundleSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  version: z.literal(BUNDLE_VERSION),
  exportedAt: z.number(),
  deviceId: z.string(),
  header: z.looseObject({ version: z.literal(1), createdAt: z.number() }),
  payload: sealedJson,
});

export type Bundle = z.infer<typeof bundleSchema>;
type Payload = z.infer<typeof payloadSchema>;

export const SYNCED_TABLES: TableName[] = TABLE_NAMES.filter((t) => !LOCAL_ONLY.has(t));

const rowToJson = (r: Row) => ({ ...r, enc: { iv: toB64(r.enc.iv), ct: toB64(r.enc.ct) } });
const rowFromJson = (r: Payload['tables'][string][number]): Row => ({ ...r, enc: { iv: fromB64(r.enc.iv), ct: fromB64(r.enc.ct) } as Sealed }) as Row;

export async function deviceId(): Promise<string> {
  const existing = (await db().meta.get('deviceId'))?.value as string | undefined;
  if (existing) return existing;
  const id = uid();
  await db().meta.put({ key: 'deviceId', value: id });
  return id;
}

export async function exportBundle(): Promise<string> {
  const key = await requireKey();
  const header = await readHeader();
  if (!header) throw new Error('There is no vault to back up yet.');
  const tables: Payload['tables'] = {};
  for (const t of SYNCED_TABLES) tables[t] = (await db().rows(t).toArray()).map(rowToJson);
  const tombstones = (await db().tombstones.toArray()).filter((t) => SYNCED_TABLES.includes(t.table as TableName));
  const sealed = await sealJson(key, { tables, tombstones } satisfies Payload, PAYLOAD_AAD);
  const bundle: Bundle = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: Date.now(),
    deviceId: await deviceId(),
    header: header as unknown as Bundle["header"],
    payload: { iv: toB64(sealed.iv), ct: toB64(sealed.ct) },
  };
  return JSON.stringify(bundle);
}

export function parseBundle(text: string): Bundle {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('That file is not an AutoPilot backup.');
  }
  const parsed = bundleSchema.safeParse(json);
  if (!parsed.success) throw new Error('That file is not an AutoPilot backup, or it is from a newer version.');
  return parsed.data;
}

export interface MergeResult {
  pulled: number;
  kept: number;
  deleted: number;
  /** Facts changed on both devices since the last sync. The other version is kept for review, not dropped. */
  conflicts: number;
}

export class DifferentVaultError extends Error {
  constructor() {
    super('That backup belongs to a different vault. To use it here, restore it on a device with no vault yet, or delete this vault first.');
    this.name = 'DifferentVaultError';
  }
}

/**
 * On a device with no vault: adopt the backup's header so the user can unlock
 * it with their passphrase or recovery key. Data is merged after unlocking.
 */
export async function adoptHeader(bundle: Bundle): Promise<void> {
  if (await readHeader()) throw new Error('This device already has a vault.');
  await writeHeader(bundle.header as unknown as VaultHeader);
  await audit('sync.vault_adopted', 'Vault header restored from a backup', 'security');
}

/**
 * Merge a bundle into the local database.
 *
 * Per record, the newer edit wins. Deletions win over older edits. When a
 * fact was edited on both sides since the last sync, the losing version is
 * not discarded: it is saved as a conflict for the user to resolve.
 */
export async function mergeBundle(bundle: Bundle, lastSyncAt: number): Promise<MergeResult> {
  const key = await requireKey();
  const header = await readHeader();
  if (!header || header.createdAt !== bundle.header.createdAt) throw new DifferentVaultError();

  let payload: Payload;
  try {
    payload = payloadSchema.parse(await openJson(key, { iv: fromB64(bundle.payload.iv), ct: fromB64(bundle.payload.ct) }, PAYLOAD_AAD));
  } catch {
    throw new Error('The backup could not be opened with this vault. It may be damaged.');
  }

  const result: MergeResult = { pulled: 0, kept: 0, deleted: 0, conflicts: 0 };
  const d = db();
  const localTombs = new Map((await d.tombstones.toArray()).map((t) => [t.id, t]));
  const remoteTombs = new Map(payload.tombstones.map((t) => [t.id, t as Tombstone]));

  for (const table of SYNCED_TABLES) {
    const rows = d.rows(table);
    for (const raw of payload.tables[table] ?? []) {
      const remote = rowFromJson(raw);
      const tomb = localTombs.get(`${table}:${remote.id}`);
      if (tomb && tomb.deletedAt >= remote.updatedAt) continue; // deleted here after that edit
      const local = await rows.get(remote.id);
      if (!local) {
        await rows.put(remote);
        result.pulled++;
        continue;
      }
      if (local.rev === remote.rev) {
        result.kept++;
        continue;
      }
      const bothChanged = local.updatedAt > lastSyncAt && remote.updatedAt > lastSyncAt;
      const remoteWins = remote.updatedAt > local.updatedAt;
      if (bothChanged && table === 'facts') {
        const loser = remoteWins ? local : remote;
        try {
          const fact = await openJson<Record<string, unknown>>(key, loser.enc, `facts:${loser.id}`);
          const winner = await openJson<Record<string, unknown>>(key, (remoteWins ? remote : local).enc, `facts:${remote.id}`);
          if (fact.value !== winner.value && fact.status === 'active') {
            const id = uid();
            const copy = { ...fact, id, status: 'conflict', conflictsWith: remote.id, updatedAt: Date.now(), note: 'Edited on two devices; this is the other version.' };
            await rows.put({ id, updatedAt: copy.updatedAt, rev: uid(), category: fact.category, key: fact.key, status: 'conflict', enc: await sealJson(key, copy, `facts:${id}`) });
            result.conflicts++;
          }
        } catch {
          /* unreadable loser: nothing to preserve */
        }
      }
      if (remoteWins) {
        await rows.put(remote);
        result.pulled++;
      } else result.kept++;
    }
  }

  for (const t of remoteTombs.values()) {
    if (!SYNCED_TABLES.includes(t.table as TableName)) continue;
    const local = await d.rows(t.table as TableName).get(t.rowId);
    if (local && local.updatedAt <= t.deletedAt) {
      await d.rows(t.table as TableName).delete(t.rowId);
      result.deleted++;
    }
    if (!local || local.updatedAt <= t.deletedAt) await d.tombstones.put(t);
  }

  // Deletion markers older than 90 days have reached every device that syncs.
  await d.tombstones.where('deletedAt').below(Date.now() - 90 * 86_400_000).delete();
  announceAllChanged();
  return result;
}
