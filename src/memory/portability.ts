import { z } from 'zod';
import { audit } from '@/core/audit';
import { ENTITY_TYPES, edges, entities, episodes, facts, procedures, sources } from './model';
import { createSource, linkEntities, normaliseName, proposeFact, recordEpisode, saveProcedure, upsertEntity } from './facts';

/**
 * The user's own data, out and back in. Export is a faithful, decrypted dump.
 * Import trusts nothing in the file: entities are re-matched, facts go through
 * proposeFact like any document extraction, and ids are never reused.
 */

export const EXPORT_FORMAT = 'autopilot-memory';
export const EXPORT_VERSION = 1;
const MAX_IMPORT_CHARS = 50 * 1024 * 1024;

export async function exportMemory(): Promise<string> {
  const [f, e, ed, s, ep, p] = await Promise.all([facts.list(), entities.list(), edges.list(), sources.list(), episodes.list(), procedures.list()]);
  const byCreated = <T extends { updatedAt: number; createdAt?: number }>(rows: T[]) =>
    rows.sort((a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt));
  const payload = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    facts: byCreated(f),
    entities: byCreated(e),
    edges: byCreated(ed),
    sources: byCreated(s),
    episodes: byCreated(ep),
    procedures: byCreated(p),
  };
  await audit('memory.export', `Exported memory: ${f.length} facts, ${e.length} entities`, 'info');
  return JSON.stringify(payload, null, 2);
}

const id = z.string().min(1).max(200);
const ts = z.number().finite().nonnegative();
const sensitivity = z.enum(['public', 'personal', 'sensitive']);

const FactSchema = z.object({
  id,
  category: z.string().min(1).max(64),
  key: z.string().max(200).optional(),
  label: z.string().min(1).max(500),
  value: z.string(),
  valueType: z.enum(['text', 'date', 'number', 'email', 'phone', 'url', 'list', 'longtext']).optional(),
  entityId: id.optional(),
  status: z.enum(['active', 'pending', 'conflict', 'superseded', 'expired']),
  sensitivity: sensitivity.optional(),
  permanence: z.enum(['stable', 'temporary']).optional(),
  validFrom: ts.optional(),
  validTo: ts.optional(),
  confidence: z.number().min(0).max(1).optional(),
  note: z.string().max(5000).optional(),
});

const EntitySchema = z.object({ id, type: z.enum(ENTITY_TYPES), name: z.string().min(1).max(500), aliases: z.array(z.string().max(500)).max(100).default([]) });
const EdgeSchema = z.object({ id, from: id, to: id, type: z.string().min(1).max(64), validFrom: ts.optional(), validTo: ts.optional() });
const EpisodeSchema = z.object({
  id,
  kind: z.enum(['conversation', 'application', 'form_fill', 'document', 'decision', 'integration', 'task']),
  ts,
  title: z.string().min(1).max(500),
  summary: z.string().max(20_000),
  entityIds: z.array(id).max(500).default([]),
  url: z.string().max(4000).optional(),
});
const ProcedureSchema = z.object({
  id,
  kind: z.enum(['instruction', 'answer', 'workflow']),
  title: z.string().min(1).max(500),
  when: z.string().max(2000),
  body: z.string().min(1).max(20_000),
});

// Rows are validated one by one so a single bad record is skipped, not fatal.
const FileSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.number().int().min(1).max(EXPORT_VERSION),
  facts: z.array(z.unknown()).default([]),
  entities: z.array(z.unknown()).default([]),
  edges: z.array(z.unknown()).default([]),
  episodes: z.array(z.unknown()).default([]),
  procedures: z.array(z.unknown()).default([]),
});

export async function importMemory(json: string): Promise<{ imported: number; skipped: number }> {
  if (json.length > MAX_IMPORT_CHARS) throw new Error('That file is too large to import.');
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) throw new Error('That file is not an AutoPilot memory export.');
  const file = parsed.data;

  const source = await createSource({ kind: 'import', title: `Memory import (${new Date().toISOString().slice(0, 10)})` });
  let imported = 0;
  let skipped = 0;
  const entityIds = new Map<string, string>();

  for (const row of file.entities) {
    const r = EntitySchema.safeParse(row);
    if (!r.success) {
      skipped++;
      continue;
    }
    try {
      const entity = await upsertEntity({ type: r.data.type, name: r.data.name, aliases: r.data.aliases }, source.id);
      entityIds.set(r.data.id, entity.id);
      // Only this import's source on it means it did not exist before.
      if (entity.sourceIds.length === 1) imported++;
      else skipped++;
    } catch {
      skipped++;
    }
  }

  for (const row of file.edges) {
    const r = EdgeSchema.safeParse(row);
    const from = r.success ? entityIds.get(r.data.from) : undefined;
    const to = r.success ? entityIds.get(r.data.to) : undefined;
    if (!r.success || !from || !to || from === to) {
      skipped++;
      continue;
    }
    try {
      const edge = await linkEntities(from, to, r.data.type, source.id, { validFrom: r.data.validFrom, validTo: r.data.validTo });
      if (edge.sourceIds.length === 1) imported++;
      else skipped++;
    } catch {
      skipped++;
    }
  }

  for (const row of file.facts) {
    const r = FactSchema.safeParse(row);
    // History and lapsed values are not current knowledge; they stay in the file.
    if (!r.success || r.data.status === 'superseded' || r.data.status === 'expired') {
      skipped++;
      continue;
    }
    const f = r.data;
    const entityId = f.entityId ? entityIds.get(f.entityId) : undefined;
    if (f.entityId && !entityId) {
      skipped++;
      continue;
    }
    try {
      const { outcome } = await proposeFact(
        {
          category: f.category,
          key: f.key,
          label: f.label,
          value: f.value,
          valueType: f.valueType,
          entityId,
          sensitivity: f.sensitivity,
          permanence: f.permanence,
          validFrom: f.validFrom,
          validTo: f.validTo,
          confidence: f.confidence,
          note: f.note,
        },
        'extracted',
        source.id,
      );
      if (outcome === 'merged') skipped++;
      else imported++;
    } catch {
      skipped++;
    }
  }

  const knownEpisodes = new Set((await episodes.list()).map((e) => `${e.kind}|${e.ts}|${e.title}`));
  for (const row of file.episodes) {
    const r = EpisodeSchema.safeParse(row);
    if (!r.success || knownEpisodes.has(`${r.data.kind}|${r.data.ts}|${r.data.title}`)) {
      skipped++;
      continue;
    }
    const e = r.data;
    await recordEpisode({
      kind: e.kind,
      ts: e.ts,
      title: e.title,
      summary: e.summary,
      url: e.url,
      entityIds: e.entityIds.flatMap((x) => entityIds.get(x) ?? []),
    });
    knownEpisodes.add(`${e.kind}|${e.ts}|${e.title}`);
    imported++;
  }

  const procKey = (p: { kind: string; title: string; body: string }) => `${p.kind}|${normaliseName(p.title)}|${p.body.trim()}`;
  const knownProcedures = new Set((await procedures.list()).map(procKey));
  for (const row of file.procedures) {
    const r = ProcedureSchema.safeParse(row);
    if (!r.success || knownProcedures.has(procKey(r.data))) {
      skipped++;
      continue;
    }
    try {
      await saveProcedure({ kind: r.data.kind, title: r.data.title, when: r.data.when, body: r.data.body });
      knownProcedures.add(procKey(r.data));
      imported++;
    } catch {
      skipped++;
    }
  }

  await audit('memory.import', `Imported memory: ${imported} imported, ${skipped} skipped`, 'info');
  return { imported, skipped };
}
