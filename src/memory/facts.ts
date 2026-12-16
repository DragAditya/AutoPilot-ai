import { audit } from '@/core/audit';
import { uid } from '@/core/crypto';
import {
  type Edge,
  type Entity,
  type EntityType,
  type Episode,
  type Fact,
  type Procedure,
  type Sensitivity,
  type Source,
  type ValueType,
  type Verification,
  classifySensitivity,
  edges,
  entities,
  episodes,
  facts,
  guessValueType,
  normaliseValue,
  procedures,
  slugKey,
  sources,
} from './model';

/**
 * The write side of the personal brain.
 *
 * Invariants kept here:
 *  - a value is never overwritten: a change becomes a new fact that supersedes the old one;
 *  - nothing enters memory without a real source;
 *  - anything not stated by the user waits for confirmation;
 *  - a disagreement is surfaced as a conflict, never resolved silently;
 *  - forgetting deletes rows for real (the store leaves sync tombstones only).
 */

export interface FactInput {
  category: string;
  key?: string;
  label: string;
  value: string;
  valueType?: ValueType;
  entityId?: string;
  sensitivity?: Sensitivity;
  permanence?: 'stable' | 'temporary';
  validFrom?: number;
  validTo?: number;
  confidence?: number;
  note?: string;
}

/** user_update: the user explicitly said to change it -> supersede the old value.
 *  user_stated: the user told us in conversation -> active if new; if it disagrees with an active fact -> conflict.
 *  extracted: read from a document/page -> pending (needs confirmation) if new; conflict if it disagrees.
 *  inferred: model guess -> pending, low confidence. */
export type ProposeMode = 'user_update' | 'user_stated' | 'extracted' | 'inferred';

export interface ProposeResult {
  fact: Fact;
  outcome: 'created' | 'merged' | 'superseded' | 'conflict' | 'pending';
}

export const MAX_VALUE_LENGTH = 20_000;
const MAX_NAME_LENGTH = 500;
const TEMPORARY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LIVE_STATUSES: ReadonlySet<Fact['status']> = new Set(['active', 'pending', 'conflict']);

const VERIFICATION_RANK: Record<Verification, number> = { inferred: 0, extracted: 1, user_stated: 2, user_confirmed: 3 };
const SENSITIVITY_RANK: Record<Sensitivity, number> = { public: 0, personal: 1, sensitive: 2 };

const MODE_VERIFICATION: Record<ProposeMode, Verification> = {
  user_update: 'user_stated',
  user_stated: 'user_stated',
  extracted: 'extracted',
  inferred: 'inferred',
};
const MODE_CONFIDENCE: Record<ProposeMode, number> = { user_update: 0.95, user_stated: 0.9, extracted: 0.7, inferred: 0.4 };
/** A model guess never claims to be more than a coin flip, whatever the caller passes. */
const INFERRED_MAX_CONFIDENCE = 0.5;
const MERGE_CONFIDENCE_STEP = 0.05;

// ---------------------------------------------------------------------------
// Serialisation: slot checks are read-then-write, so two concurrent proposals
// for the same slot could both see it empty. One queue per context prevents that.

let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// Helpers

function strongerVerification(a: Verification, b: Verification): Verification {
  return VERIFICATION_RANK[b] > VERIFICATION_RANK[a] ? b : a;
}

function higherSensitivity(a: Sensitivity, b: Sensitivity): Sensitivity {
  return SENSITIVITY_RANK[b] > SENSITIVITY_RANK[a] ? b : a;
}

function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** Case-, accent- and punctuation-insensitive form used to recognise the same entity. */
export function normaliseName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function checkValue(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('A fact needs a non-empty value.');
  if (value.length > MAX_VALUE_LENGTH) throw new Error(`A fact value cannot be longer than ${MAX_VALUE_LENGTH} characters.`);
  return value.trim();
}

function checkText(value: string, what: string, max = MAX_NAME_LENGTH): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${what} cannot be empty.`);
  if (value.length > max) throw new Error(`${what} cannot be longer than ${max} characters.`);
  return value.trim();
}

async function requireSource(sourceId: string): Promise<void> {
  if (!sourceId || !(await sources.get(sourceId))) throw new Error('Unknown source: every memory needs real provenance.');
}

async function requireFact(id: string): Promise<Fact> {
  const fact = await facts.get(id);
  if (!fact) throw new Error('That memory no longer exists.');
  return fact;
}

function sameSlot(a: Pick<Fact, 'category' | 'key' | 'entityId'>, b: Pick<Fact, 'category' | 'key' | 'entityId'>): boolean {
  return a.category === b.category && a.key === b.key && (a.entityId ?? '') === (b.entityId ?? '');
}

/** Live (active / pending / conflict) facts sharing the slot. */
async function slotFacts(category: string, key: string, entityId: string | undefined): Promise<Fact[]> {
  const inCategory = await facts.where('category', category);
  return inCategory.filter((f) => LIVE_STATUSES.has(f.status) && sameSlot(f, { category, key, entityId }));
}

/**
 * A new active value now owns the slot: other pending values that disagree
 * become conflicts against it, and conflicts aimed at an older value follow it.
 */
async function realignSlot(active: Fact): Promise<Fact> {
  const norm = normaliseValue(active.value, active.valueType);
  let absorbed: string[] = [];
  for (const f of await slotFacts(active.category, active.key, active.entityId)) {
    if (f.id === active.id || f.status === 'active') continue;
    if (normaliseValue(f.value, f.valueType) === norm) {
      // The same value waiting for review is now settled by the active fact.
      absorbed = union(absorbed, f.sourceIds);
      await facts.remove(f.id);
    } else if (f.status === 'pending' || f.conflictsWith !== active.id) {
      await facts.put({ ...f, status: 'conflict', conflictsWith: active.id });
    }
  }
  const sourceIds = union(active.sourceIds, absorbed);
  return sourceIds.length === active.sourceIds.length ? active : facts.put({ ...active, sourceIds });
}

/** Retire `old` in favour of `next`, keeping the link so history stays inspectable. */
async function supersede(old: Fact, next: Fact, now: number): Promise<Fact> {
  await facts.put({ ...old, status: 'superseded', validTo: now });
  return realignSlot(await facts.put({ ...next, supersedes: old.id }));
}

function auditFact(event: string, fact: Pick<Fact, 'id' | 'category'>): Promise<void> {
  // Category names are structural; values, labels and keys stay in the encrypted details.
  return audit(`memory.${event}`, `Memory fact ${event.replace(/_/g, ' ')} (${fact.category.slice(0, 40)})`, 'info', { factId: fact.id });
}

// ---------------------------------------------------------------------------
// Sources

export async function createSource(input: Omit<Source, 'id' | 'updatedAt' | 'createdAt'>): Promise<Source> {
  const now = Date.now();
  const source: Source = {
    ...input,
    title: checkText(input.title, 'Source title'),
    excerpt: input.excerpt?.slice(0, 1000),
    id: uid(),
    createdAt: now,
    updatedAt: now,
  };
  return sources.put(source);
}

async function manualSource(title: string): Promise<Source> {
  return createSource({ kind: 'manual', title });
}

// ---------------------------------------------------------------------------
// Facts

async function proposeImpl(input: FactInput, mode: ProposeMode, sourceId: string): Promise<ProposeResult> {
  const value = checkValue(input.value);
  const category = checkText(input.category, 'Category', 64);
  const label = checkText(input.label, 'Label');
  const key = input.key?.trim() ? slugKey(input.key) : slugKey(label);
  await requireSource(sourceId);
  if (input.entityId && !(await entities.get(input.entityId))) throw new Error('Unknown entity for this fact.');

  const valueType = input.valueType ?? guessValueType(key, value);
  const sensitivity = classifySensitivity(key, label, category, input.sensitivity);
  const now = Date.now();
  const verification = MODE_VERIFICATION[mode];
  let confidence = clamp01(input.confidence ?? MODE_CONFIDENCE[mode]);
  if (mode === 'inferred') confidence = Math.min(confidence, INFERRED_MAX_CONFIDENCE);
  const permanence = input.permanence ?? 'stable';
  const validTo = input.validTo ?? (permanence === 'temporary' ? now + TEMPORARY_TTL_MS : undefined);

  const slot = await slotFacts(category, key, input.entityId);
  const norm = normaliseValue(value, valueType);
  const active = slot.find((f) => f.status === 'active');

  // Same value already known: strengthen it instead of adding a row.
  const same = slot.find((f) => normaliseValue(f.value, f.valueType) === norm);
  if (same) {
    let merged: Fact = {
      ...same,
      sourceIds: union(same.sourceIds, [sourceId]),
      confidence: Math.min(1, Math.max(same.confidence, confidence) + MERGE_CONFIDENCE_STEP),
      verification: strongerVerification(same.verification, verification),
      sensitivity: higherSensitivity(same.sensitivity, sensitivity),
      note: same.note ?? input.note,
    };
    // The user saying a waiting value out loud settles it.
    const userSaid = mode === 'user_update' || mode === 'user_stated';
    if (userSaid && same.status !== 'active') {
      if (!active) {
        merged = { ...merged, status: 'active', conflictsWith: undefined };
        merged = await realignSlot(await facts.put(merged));
        return { fact: merged, outcome: 'merged' };
      }
      if (mode === 'user_update') {
        merged = await supersede(active, { ...merged, status: 'active', conflictsWith: undefined }, now);
        return { fact: merged, outcome: 'merged' };
      }
    }
    merged = await facts.put(merged);
    return { fact: merged, outcome: 'merged' };
  }

  const base: Fact = {
    id: uid(),
    updatedAt: now,
    createdAt: now,
    category,
    key,
    label,
    value,
    valueType,
    entityId: input.entityId,
    status: 'pending',
    verification,
    confidence,
    sensitivity,
    permanence,
    validFrom: input.validFrom,
    validTo,
    sourceIds: [sourceId],
    note: input.note,
  };

  if (active) {
    if (mode === 'user_update') {
      const fact = await supersede(active, { ...base, status: 'active' }, now);
      await auditFact('superseded', fact);
      return { fact, outcome: 'superseded' };
    }
    const fact = await facts.put({ ...base, status: 'conflict', conflictsWith: active.id });
    await auditFact('conflict', fact);
    return { fact, outcome: 'conflict' };
  }

  if (mode === 'user_update' || mode === 'user_stated') {
    const fact = await realignSlot(await facts.put({ ...base, status: 'active' }));
    await auditFact('created', fact);
    return { fact, outcome: 'created' };
  }

  const fact = await facts.put(base);
  await auditFact('pending', fact);
  return { fact, outcome: 'pending' };
}

export function proposeFact(input: FactInput, mode: ProposeMode, sourceId: string): Promise<ProposeResult> {
  return exclusive(() => proposeImpl(input, mode, sourceId));
}

export function editFact(
  id: string,
  patch: { value?: string; label?: string; sensitivity?: Sensitivity; validTo?: number; note?: string },
): Promise<Fact> {
  return exclusive(async () => {
    const fact = await requireFact(id);
    if (fact.status === 'superseded') throw new Error('This is an old version. Edit the current one instead.');
    const label = patch.label !== undefined ? checkText(patch.label, 'Label') : fact.label;
    // The user may lower a sensitivity they raised, never below the deterministic floor.
    const sensitivity =
      patch.sensitivity !== undefined
        ? classifySensitivity(fact.key, label, fact.category, patch.sensitivity)
        : higherSensitivity(fact.sensitivity, classifySensitivity(fact.key, label, fact.category));
    const inPlace: Fact = {
      ...fact,
      label,
      sensitivity,
      validTo: patch.validTo !== undefined ? patch.validTo : fact.validTo,
      note: patch.note !== undefined ? patch.note || undefined : fact.note,
    };

    const nextValue = patch.value !== undefined ? checkValue(patch.value) : undefined;
    if (nextValue === undefined || normaliseValue(nextValue, fact.valueType) === normaliseValue(fact.value, fact.valueType)) {
      const saved = await facts.put(nextValue === undefined ? inPlace : { ...inPlace, value: nextValue });
      await auditFact('edited', saved);
      return saved;
    }

    const now = Date.now();
    const source = await manualSource('Edited by you');
    const next: Fact = {
      ...inPlace,
      id: uid(),
      value: nextValue,
      status: 'active',
      verification: 'user_confirmed',
      confidence: 1,
      sourceIds: [source.id],
      conflictsWith: undefined,
      supersedes: undefined,
      createdAt: now,
      updatedAt: now,
    };

    let saved: Fact;
    if (fact.status === 'active' || fact.status === 'expired') {
      saved = await supersede(fact, next, now);
    } else {
      // Correcting a value that was never accepted: it was a proposal, not
      // history, so it goes; the correction replaces whatever is current.
      await facts.remove(fact.id);
      const current = (await slotFacts(fact.category, fact.key, fact.entityId)).find((f) => f.status === 'active');
      if (current) saved = await supersede(current, next, now);
      else saved = await realignSlot(await facts.put(next));
    }
    await auditFact('superseded', saved);
    return saved;
  });
}

async function makeActive(fact: Fact, now: number): Promise<Fact> {
  const next: Fact = { ...fact, status: 'active', verification: 'user_confirmed', conflictsWith: undefined };
  const current = (await slotFacts(fact.category, fact.key, fact.entityId)).find((f) => f.status === 'active' && f.id !== fact.id);
  if (current) return supersede(current, next, now);
  return realignSlot(await facts.put(next));
}

export function confirmFact(id: string): Promise<Fact> {
  return exclusive(async () => {
    const fact = await requireFact(id);
    if (fact.status === 'active') {
      return fact.verification === 'user_confirmed' ? fact : facts.put({ ...fact, verification: 'user_confirmed' });
    }
    if (fact.status !== 'pending' && fact.status !== 'conflict') throw new Error('Only waiting memories can be confirmed.');
    const saved = await makeActive(fact, Date.now());
    await auditFact('confirmed', saved);
    return saved;
  });
}

export function rejectFact(id: string): Promise<void> {
  return exclusive(async () => {
    const fact = await requireFact(id);
    if (fact.status !== 'pending' && fact.status !== 'conflict') throw new Error('Only waiting memories can be rejected. Use forget for others.');
    await facts.remove(id);
    await auditFact('rejected', fact);
  });
}

export function resolveConflict(id: string, choice: 'use_new' | 'keep_current' | 'keep_both'): Promise<void> {
  return exclusive(async () => {
    const fact = await requireFact(id);
    if (fact.status !== 'conflict') throw new Error('That memory is not in conflict.');
    const now = Date.now();
    const current = (await slotFacts(fact.category, fact.key, fact.entityId)).find((f) => f.status === 'active');

    if (choice === 'use_new') {
      await makeActive(fact, now);
    } else if (choice === 'keep_current') {
      await facts.remove(fact.id);
      if (current && current.verification !== 'user_confirmed') await facts.put({ ...current, verification: 'user_confirmed' });
    } else {
      // Both are true (two phone numbers, say): give the newcomer its own slot.
      const taken = new Set((await facts.where('category', fact.category)).filter((f) => LIVE_STATUSES.has(f.status) && (f.entityId ?? '') === (fact.entityId ?? '')).map((f) => f.key));
      let n = 2;
      while (taken.has(`${fact.key}_${n}`)) n++;
      await facts.put({ ...fact, key: `${fact.key}_${n}`, status: 'active', verification: 'user_confirmed', conflictsWith: undefined });
      if (current && current.verification !== 'user_confirmed') await facts.put({ ...current, verification: 'user_confirmed' });
    }
    await auditFact(`conflict_${choice}`, fact);
  });
}

async function forgetFactImpl(id: string, withHistory: boolean): Promise<number> {
  const fact = await facts.get(id);
  if (!fact) return 0;
  const doomed = [fact];
  if (withHistory) {
    const seen = new Set([fact.id]);
    let prev = fact.supersedes;
    while (prev && !seen.has(prev)) {
      seen.add(prev);
      const older = await facts.get(prev);
      if (!older) break;
      doomed.push(older);
      prev = older.supersedes;
    }
  }
  for (const f of doomed) await facts.remove(f.id);
  if (fact.status === 'active') {
    // Without the value they disagreed with, conflicts are plain proposals again.
    for (const f of await facts.where('status', 'conflict')) {
      if (f.conflictsWith === fact.id) await facts.put({ ...f, status: 'pending', conflictsWith: undefined });
    }
  }
  return doomed.length;
}

export function forgetFact(id: string, opts: { withHistory?: boolean } = {}): Promise<void> {
  return exclusive(async () => {
    const n = await forgetFactImpl(id, opts.withHistory ?? true);
    if (n) await audit('memory.forget', `Forgot ${n} memory fact row(s)`, 'info');
  });
}

export function forgetCategory(category: string): Promise<number> {
  return exclusive(async () => {
    const rows = await facts.where('category', category);
    for (const f of rows) await facts.remove(f.id);
    await audit('memory.forget_category', `Forgot ${rows.length} memory fact row(s) in one category`, 'info');
    return rows.length;
  });
}

export function forgetEntity(id: string): Promise<void> {
  return exclusive(async () => {
    const about = (await facts.list()).filter((f) => f.entityId === id);
    for (const f of about) await facts.remove(f.id);
    const touching = [...(await edges.where('from', id)), ...(await edges.where('to', id))];
    for (const e of new Map(touching.map((e) => [e.id, e])).values()) await edges.remove(e.id);
    for (const ep of await episodes.list()) {
      if (ep.entityIds.includes(id)) await episodes.put({ ...ep, entityIds: ep.entityIds.filter((x) => x !== id) });
    }
    await entities.remove(id);
    await audit('memory.forget_entity', `Forgot an entity with ${about.length} fact(s) and ${touching.length} link(s)`, 'info');
  });
}

export function forgetEverything(): Promise<void> {
  return exclusive(async () => {
    for (const store of [facts, entities, edges, sources, episodes, procedures] as const) await store.clear();
    await audit('memory.forget_everything', 'Forgot all memory', 'warn');
  });
}

export async function factHistory(id: string): Promise<Fact[]> {
  const start = await facts.get(id);
  if (!start) return [];
  // Walk forward to the newest version so any version gives the full story.
  const sameCategory = await facts.where('category', start.category);
  const successor = new Map(sameCategory.filter((f) => f.supersedes).map((f) => [f.supersedes!, f]));
  let head = start;
  const seen = new Set([head.id]);
  for (let next = successor.get(head.id); next && !seen.has(next.id); next = successor.get(head.id)) {
    seen.add(next.id);
    head = next;
  }
  const byId = new Map(sameCategory.map((f) => [f.id, f]));
  const chain = [head];
  const visited = new Set([head.id]);
  let prev = head.supersedes;
  while (prev && !visited.has(prev)) {
    visited.add(prev);
    const older = byId.get(prev) ?? (await facts.get(prev));
    if (!older) break;
    chain.push(older);
    prev = older.supersedes;
  }
  return chain;
}

export async function activeFacts(): Promise<Fact[]> {
  return facts.where('status', 'active');
}

export async function reviewQueue(): Promise<Fact[]> {
  const rows = [...(await facts.where('status', 'pending')), ...(await facts.where('status', 'conflict'))];
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

// ---------------------------------------------------------------------------
// Entities and edges

async function upsertEntityImpl(input: { type: EntityType; name: string; aliases?: string[] }, sourceId: string): Promise<Entity> {
  const name = checkText(input.name, 'Entity name');
  const aliases = (input.aliases ?? []).map((a) => a.trim()).filter((a) => a && a.length <= MAX_NAME_LENGTH);
  await requireSource(sourceId);
  const wanted = new Set([name, ...aliases].map(normaliseName).filter(Boolean));
  const existing = (await entities.where('type', input.type)).find((e) =>
    [e.name, ...e.aliases].some((n) => wanted.has(normaliseName(n))),
  );
  if (existing) {
    const known = new Set([existing.name, ...existing.aliases].map(normaliseName));
    const extra = [name, ...aliases].filter((n) => {
      const k = normaliseName(n);
      if (known.has(k)) return false;
      known.add(k);
      return true;
    });
    if (!extra.length && existing.sourceIds.includes(sourceId)) return existing;
    return entities.put({ ...existing, aliases: [...existing.aliases, ...extra], sourceIds: union(existing.sourceIds, [sourceId]) });
  }
  const now = Date.now();
  const seen = new Set([normaliseName(name)]);
  const entity = await entities.put({
    id: uid(),
    type: input.type,
    name,
    aliases: aliases.filter((a) => {
      const k = normaliseName(a);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }),
    sourceIds: [sourceId],
    createdAt: now,
    updatedAt: now,
  });
  await audit('memory.entity_created', `Memory entity created (${input.type})`, 'info', { entityId: entity.id });
  return entity;
}

export function upsertEntity(input: { type: EntityType; name: string; aliases?: string[] }, sourceId: string): Promise<Entity> {
  return exclusive(() => upsertEntityImpl(input, sourceId));
}

export function linkEntities(
  fromId: string,
  toId: string,
  type: string,
  sourceId: string,
  opts: { validFrom?: number; validTo?: number } = {},
): Promise<Edge> {
  return exclusive(async () => {
    if (fromId === toId) throw new Error('An entity cannot be linked to itself.');
    if (!(await entities.get(fromId)) || !(await entities.get(toId))) throw new Error('Both entities must exist before they can be linked.');
    await requireSource(sourceId);
    const edgeType = slugKey(checkText(type, 'Link type', 64));
    const existing = (await edges.where('from', fromId)).find((e) => e.to === toId && e.type === edgeType);
    if (existing) {
      const next: Edge = {
        ...existing,
        sourceIds: union(existing.sourceIds, [sourceId]),
        validFrom: opts.validFrom ?? existing.validFrom,
        validTo: opts.validTo ?? existing.validTo,
      };
      const unchanged =
        next.sourceIds.length === existing.sourceIds.length && next.validFrom === existing.validFrom && next.validTo === existing.validTo;
      return unchanged ? existing : edges.put(next);
    }
    const now = Date.now();
    return edges.put({
      id: uid(),
      from: fromId,
      to: toId,
      type: edgeType,
      sourceIds: [sourceId],
      validFrom: opts.validFrom,
      validTo: opts.validTo,
      createdAt: now,
      updatedAt: now,
    });
  });
}

// ---------------------------------------------------------------------------
// Housekeeping

export function consolidate(now: number = Date.now()): Promise<{ merged: number; expired: number; entitiesMerged: number }> {
  return exclusive(async () => {
    let expired = 0;
    for (const f of await facts.list()) {
      if (LIVE_STATUSES.has(f.status) && f.validTo !== undefined && f.validTo < now) {
        await facts.put({ ...f, status: 'expired' });
        expired++;
      }
    }

    // Duplicate entities: keep the oldest, fold the rest into it.
    let entitiesMerged = 0;
    const groups = new Map<string, Entity[]>();
    for (const e of await entities.list()) {
      const k = `${e.type}|${normaliseName(e.name)}`;
      groups.set(k, [...(groups.get(k) ?? []), e]);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => a.createdAt - b.createdAt);
      const [keep, ...dups] = group as [Entity, ...Entity[]];
      const dupIds = new Set(dups.map((d) => d.id));
      const known = new Set([keep.name, ...keep.aliases].map(normaliseName));
      const aliases = [...keep.aliases];
      for (const n of dups.flatMap((d) => [d.name, ...d.aliases])) {
        const k = normaliseName(n);
        if (!known.has(k)) {
          known.add(k);
          aliases.push(n);
        }
      }
      await entities.put({ ...keep, aliases, sourceIds: union(keep.sourceIds, dups.flatMap((d) => d.sourceIds)) });
      for (const f of await facts.list()) {
        if (f.entityId && dupIds.has(f.entityId)) await facts.put({ ...f, entityId: keep.id });
      }
      for (const ep of await episodes.list()) {
        if (ep.entityIds.some((x) => dupIds.has(x))) {
          await episodes.put({ ...ep, entityIds: [...new Set(ep.entityIds.map((x) => (dupIds.has(x) ? keep.id : x)))] });
        }
      }
      for (const d of dups) {
        for (const e of [...(await edges.where('from', d.id)), ...(await edges.where('to', d.id))]) {
          await edges.put({ ...e, from: e.from === d.id ? keep.id : e.from, to: e.to === d.id ? keep.id : e.to });
        }
        await entities.remove(d.id);
        entitiesMerged++;
      }
      // Re-pointing can produce self-links and repeated links; tidy them.
      const seen = new Map<string, Edge>();
      for (const e of [...(await edges.where('from', keep.id)), ...(await edges.where('to', keep.id))]) {
        if (e.from === e.to) {
          await edges.remove(e.id);
          continue;
        }
        const k = `${e.from}|${e.to}|${e.type}`;
        const first = seen.get(k);
        if (!first) seen.set(k, e);
        else if (first.id !== e.id) {
          await edges.put({ ...first, sourceIds: union(first.sourceIds, e.sourceIds) });
          seen.set(k, { ...first, sourceIds: union(first.sourceIds, e.sourceIds) });
          await edges.remove(e.id);
        }
      }
    }

    // Exact duplicate active facts in one slot (left by merges or old imports).
    let merged = 0;
    const slots = new Map<string, Fact[]>();
    for (const f of await facts.where('status', 'active')) {
      const k = `${f.category}|${f.key}|${f.entityId ?? ''}|${normaliseValue(f.value, f.valueType)}`;
      slots.set(k, [...(slots.get(k) ?? []), f]);
    }
    for (const group of slots.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => VERIFICATION_RANK[b.verification] - VERIFICATION_RANK[a.verification] || a.createdAt - b.createdAt);
      const [keep, ...dups] = group as [Fact, ...Fact[]];
      const dupIds = new Set(dups.map((d) => d.id));
      await facts.put({
        ...keep,
        sourceIds: union(keep.sourceIds, dups.flatMap((d) => d.sourceIds)),
        confidence: Math.max(keep.confidence, ...dups.map((d) => d.confidence)),
        sensitivity: dups.reduce((s, d) => higherSensitivity(s, d.sensitivity), keep.sensitivity),
      });
      for (const f of await facts.where('category', keep.category)) {
        const supersedes = f.supersedes && dupIds.has(f.supersedes) ? keep.id : f.supersedes;
        const conflictsWith = f.conflictsWith && dupIds.has(f.conflictsWith) ? keep.id : f.conflictsWith;
        if (!dupIds.has(f.id) && (supersedes !== f.supersedes || conflictsWith !== f.conflictsWith)) {
          await facts.put({ ...f, supersedes, conflictsWith });
        }
      }
      for (const d of dups) await facts.remove(d.id);
      merged += dups.length;
    }

    if (merged || expired || entitiesMerged) {
      await audit('memory.consolidate', `Consolidated memory: ${merged} merged, ${expired} expired, ${entitiesMerged} entities merged`, 'info');
    }
    return { merged, expired, entitiesMerged };
  });
}

// ---------------------------------------------------------------------------
// Episodes and procedures

export async function recordEpisode(input: Omit<Episode, 'id' | 'updatedAt'>): Promise<Episode> {
  const episode: Episode = {
    ...input,
    title: checkText(input.title, 'Episode title'),
    summary: input.summary.slice(0, MAX_VALUE_LENGTH),
    entityIds: [...new Set(input.entityIds)],
    id: uid(),
    updatedAt: Date.now(),
  };
  return episodes.put(episode);
}

export function saveProcedure(input: { kind: Procedure['kind']; title: string; when: string; body: string }): Promise<Procedure> {
  return exclusive(async () => {
    const title = checkText(input.title, 'Procedure title');
    const body = checkText(input.body, 'Procedure body', MAX_VALUE_LENGTH);
    const when = input.when.trim().slice(0, 2000);
    // Learning the same thing again refines it rather than piling up copies.
    const existing = (await procedures.where('kind', input.kind)).find((p) => normaliseName(p.title) === normaliseName(title));
    if (existing) return procedures.put({ ...existing, title, when, body });
    const now = Date.now();
    return procedures.put({ id: uid(), kind: input.kind, title, when, body, uses: 0, createdAt: now, updatedAt: now });
  });
}
