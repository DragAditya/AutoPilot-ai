import { sealJson, openJson } from './crypto';
import { type AuditRow, db } from './db';

/**
 * Append-only activity trail. `summary` is stored in the clear so the trail
 * still records events while the vault is locked (for example failed unlock
 * attempts), so it must never contain personal values, keys or tokens.
 * `details` are encrypted and are skipped when the vault is locked.
 */
export type AuditLevel = AuditRow['level'];

export interface AuditEntry {
  seq: number;
  ts: number;
  kind: string;
  level: AuditLevel;
  summary: string;
  details?: unknown;
}

const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}|eyJ[A-Za-z0-9_-]{20,})/g;

/** Last line of defence against a secret slipping into a log line. */
export function redact(text: string): string {
  return text.replace(SECRET_PATTERN, '[redacted]');
}

export async function audit(
  kind: string,
  summary: string,
  level: AuditLevel = 'info',
  details?: unknown,
): Promise<void> {
  const row: AuditRow = { ts: Date.now(), kind, level, summary: redact(summary).slice(0, 300) };
  if (details !== undefined) {
    try {
      const { requireKey } = await import('./vault');
      const key = await requireKey();
      row.enc = await sealJson(key, JSON.parse(redact(JSON.stringify(details))), `audit:${row.ts}:${kind}`);
    } catch {
      // Locked: keep the event, drop the details.
    }
  }
  try {
    await db().audit.add(row);
  } catch (e) {
    console.warn('[autopilot] audit write failed', kind, e instanceof Error ? e.name : '');
  }
}

export async function readAudit(limit = 200, kindPrefix?: string): Promise<AuditEntry[]> {
  let rows = await db().audit.orderBy('seq').reverse().limit(limit * (kindPrefix ? 5 : 1)).toArray();
  if (kindPrefix) rows = rows.filter((r) => r.kind.startsWith(kindPrefix)).slice(0, limit);
  let key: CryptoKey | undefined;
  try {
    const { requireKey } = await import('./vault');
    key = await requireKey();
  } catch {
    key = undefined;
  }
  return Promise.all(
    rows.map(async (r) => {
      let details: unknown;
      if (r.enc && key) {
        try {
          details = await openJson(key, r.enc, `audit:${r.ts}:${r.kind}`);
        } catch {
          details = undefined;
        }
      }
      return { seq: r.seq!, ts: r.ts, kind: r.kind, level: r.level, summary: r.summary, details };
    }),
  );
}

/** Keep the trail bounded. */
export async function pruneAudit(keep = 5000): Promise<void> {
  const count = await db().audit.count();
  if (count <= keep) return;
  const cutoff = await db().audit.orderBy('seq').offset(count - keep).first();
  if (cutoff?.seq) await db().audit.where('seq').below(cutoff.seq).delete();
}
