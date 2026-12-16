import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/core/db';
import { createVault } from '@/core/vault';
import { entities, facts } from '@/memory/model';
import {
  activeFacts,
  confirmFact,
  consolidate,
  createSource,
  editFact,
  factHistory,
  forgetCategory,
  forgetEntity,
  forgetEverything,
  forgetFact,
  linkEntities,
  proposeFact,
  recordEpisode,
  rejectFact,
  resolveConflict,
  reviewQueue,
  saveProcedure,
  upsertEntity,
} from '@/memory/facts';
import { catalogue, expandPlaceholders, invalidateSearchIndex, neighbours, renderForModel, resolveRef, searchMemory } from '@/memory/search';
import { exportMemory, importMemory } from '@/memory/portability';

let src: string;

beforeEach(async () => {
  invalidateSearchIndex();
  await createVault('correct horse battery', 1000);
  src = (await createSource({ kind: 'chat', title: 'Test chat' })).id;
});

const email = (value: string) => ({ category: 'contact', label: 'Email', value });

describe('proposeFact', () => {
  it('creates an active fact from a user statement with derived key, type and sensitivity', async () => {
    const { fact, outcome } = await proposeFact(email('me@example.com'), 'user_stated', src);
    expect(outcome).toBe('created');
    expect(fact).toMatchObject({ key: 'email', valueType: 'email', sensitivity: 'personal', status: 'active', verification: 'user_stated' });
    expect(fact.sourceIds).toEqual([src]);
  });

  it('merges the same normalised value without adding a row', async () => {
    const first = await proposeFact(email('me@example.com'), 'extracted', src);
    const other = (await createSource({ kind: 'document', title: 'CV' })).id;
    const second = await proposeFact(email('  ME@Example.com '), 'user_stated', other);
    expect(second.outcome).toBe('merged');
    expect(second.fact.id).toBe(first.fact.id);
    expect(second.fact.sourceIds.sort()).toEqual([src, other].sort());
    expect(second.fact.verification).toBe('user_stated');
    expect(second.fact.status).toBe('active'); // the user saying it settles the waiting value
    expect(second.fact.confidence).toBeGreaterThan(first.fact.confidence);
    expect(await facts.count()).toBe(1);
  });

  it('caps confidence at 1 when merging repeatedly', async () => {
    let fact = (await proposeFact({ ...email('me@example.com'), confidence: 0.99 }, 'user_stated', src)).fact;
    for (let i = 0; i < 3; i++) fact = (await proposeFact(email('me@example.com'), 'user_stated', src)).fact;
    expect(fact.confidence).toBe(1);
  });

  it('supersedes on an explicit user update and keeps the history chain', async () => {
    const a = (await proposeFact(email('old@example.com'), 'user_stated', src)).fact;
    const b = await proposeFact(email('mid@example.com'), 'user_update', src);
    const c = await proposeFact(email('new@example.com'), 'user_update', src);
    expect(b.outcome).toBe('superseded');
    expect(c.fact.supersedes).toBe(b.fact.id);
    const old = await facts.get(a.id);
    expect(old?.status).toBe('superseded');
    expect(old?.validTo).toBeTypeOf('number');
    const history = await factHistory(a.id);
    expect(history.map((f) => f.value)).toEqual(['new@example.com', 'mid@example.com', 'old@example.com']);
    expect((await activeFacts()).map((f) => f.value)).toEqual(['new@example.com']);
  });

  it('records a conflict instead of overwriting when a statement disagrees', async () => {
    const current = (await proposeFact(email('a@example.com'), 'user_stated', src)).fact;
    const res = await proposeFact(email('b@example.com'), 'user_stated', src);
    expect(res.outcome).toBe('conflict');
    expect(res.fact.conflictsWith).toBe(current.id);
    expect((await facts.get(current.id))?.status).toBe('active');
    const extracted = await proposeFact(email('c@example.com'), 'extracted', src);
    expect(extracted.outcome).toBe('conflict');
    expect((await reviewQueue()).length).toBe(2);
  });

  it('keeps extracted and inferred facts pending, inferred with low confidence', async () => {
    const ex = await proposeFact({ category: 'skills', label: 'Primary language', value: 'TypeScript' }, 'extracted', src);
    const inf = await proposeFact({ category: 'interests', label: 'Hobby', value: 'Chess', confidence: 0.9 }, 'inferred', src);
    expect(ex.outcome).toBe('pending');
    expect(inf.outcome).toBe('pending');
    expect(inf.fact.verification).toBe('inferred');
    expect(inf.fact.confidence).toBeLessThanOrEqual(0.5);
    expect(await activeFacts()).toEqual([]);
  });

  it('rejects empty, oversized and unsourced values', async () => {
    await expect(proposeFact(email('   '), 'user_stated', src)).rejects.toThrow(/non-empty/);
    await expect(proposeFact(email('x'.repeat(20_001)), 'user_stated', src)).rejects.toThrow(/20000/);
    await expect(proposeFact(email('me@example.com'), 'user_stated', 'no-such-source')).rejects.toThrow(/source/);
  });

  it('enforces the sensitivity floor: a caller cannot lower a passport number', async () => {
    const { fact } = await proposeFact(
      { category: 'identity', label: 'Passport number', value: 'K1234567', sensitivity: 'public' },
      'user_stated',
      src,
    );
    expect(fact.sensitivity).toBe('sensitive');
    const raised = await proposeFact({ category: 'skills', label: 'Skill', value: 'Go', sensitivity: 'personal' }, 'user_stated', src);
    expect(raised.fact.sensitivity).toBe('personal');
    const edited = await editFact(fact.id, { sensitivity: 'public' });
    expect(edited.sensitivity).toBe('sensitive');
  });

  it('gives temporary facts a default expiry and consolidate expires them', async () => {
    const before = Date.now();
    const { fact } = await proposeFact({ category: 'preferences', label: 'Current mood', value: 'Focused', permanence: 'temporary' }, 'user_stated', src);
    expect(fact.validTo).toBeGreaterThanOrEqual(before + 30 * 24 * 3600 * 1000);
    expect((await consolidate()).expired).toBe(0);
    const res = await consolidate(fact.validTo! + 1);
    expect(res.expired).toBe(1);
    expect((await facts.get(fact.id))?.status).toBe('expired');
  });
});

describe('review and editing', () => {
  it('confirms a pending fact and rejects another', async () => {
    const a = (await proposeFact({ category: 'skills', label: 'Skill', value: 'Rust' }, 'extracted', src)).fact;
    const b = (await proposeFact({ category: 'skills', label: 'Framework', value: 'React' }, 'extracted', src)).fact;
    const confirmed = await confirmFact(a.id);
    expect(confirmed).toMatchObject({ status: 'active', verification: 'user_confirmed' });
    await rejectFact(b.id);
    expect(await facts.get(b.id)).toBeUndefined();
    await expect(rejectFact(a.id)).rejects.toThrow();
  });

  it('resolves a conflict with use_new', async () => {
    const cur = (await proposeFact(email('a@example.com'), 'user_stated', src)).fact;
    const neu = (await proposeFact(email('b@example.com'), 'extracted', src)).fact;
    await resolveConflict(neu.id, 'use_new');
    expect((await facts.get(cur.id))?.status).toBe('superseded');
    expect(await facts.get(neu.id)).toMatchObject({ status: 'active', supersedes: cur.id, verification: 'user_confirmed' });
    expect(await reviewQueue()).toEqual([]);
  });

  it('resolves a conflict with keep_current', async () => {
    const cur = (await proposeFact(email('a@example.com'), 'user_stated', src)).fact;
    const neu = (await proposeFact(email('b@example.com'), 'extracted', src)).fact;
    await resolveConflict(neu.id, 'keep_current');
    expect(await facts.get(neu.id)).toBeUndefined();
    expect(await facts.get(cur.id)).toMatchObject({ status: 'active', verification: 'user_confirmed' });
  });

  it('resolves a conflict with keep_both by giving the new value its own slot', async () => {
    await proposeFact({ category: 'contact', label: 'Phone', value: '+44 20 7946 0000' }, 'user_stated', src);
    const neu = (await proposeFact({ category: 'contact', label: 'Phone', value: '+44 20 7946 1111' }, 'extracted', src)).fact;
    await resolveConflict(neu.id, 'keep_both');
    const active = await activeFacts();
    expect(active.map((f) => f.key).sort()).toEqual(['phone', 'phone_2']);
    await expect(resolveConflict(neu.id, 'use_new')).rejects.toThrow(/not in conflict/);
  });

  it('edits labels in place but turns a value change into a superseding manual fact', async () => {
    const orig = (await proposeFact({ category: 'employment', label: 'Current job title', value: 'Engineer' }, 'user_stated', src)).fact;
    const relabelled = await editFact(orig.id, { label: 'Job title', note: 'from LinkedIn' });
    expect(relabelled.id).toBe(orig.id);
    expect(relabelled.label).toBe('Job title');
    const next = await editFact(orig.id, { value: 'Senior Engineer' });
    expect(next.id).not.toBe(orig.id);
    expect(next).toMatchObject({ supersedes: orig.id, verification: 'user_confirmed', status: 'active', label: 'Job title' });
    expect((await facts.get(orig.id))?.status).toBe('superseded');
    const [srcId] = next.sourceIds;
    expect((await db().rows('sources').get(srcId!))?.kind).toBe('manual');
  });
});

describe('forgetting', () => {
  it('forgetFact really deletes the fact and its history and leaves tombstones', async () => {
    const a = (await proposeFact(email('old@example.com'), 'user_stated', src)).fact;
    const b = (await proposeFact(email('new@example.com'), 'user_update', src)).fact;
    await forgetFact(b.id);
    expect(await db().rows('facts').get(a.id)).toBeUndefined();
    expect(await db().rows('facts').get(b.id)).toBeUndefined();
    const stones = await db().tombstones.where('table').equals('facts').toArray();
    expect(stones.map((t) => t.rowId).sort()).toEqual([a.id, b.id].sort());
  });

  it('forgetFact without history keeps older versions', async () => {
    const a = (await proposeFact(email('old@example.com'), 'user_stated', src)).fact;
    const b = (await proposeFact(email('new@example.com'), 'user_update', src)).fact;
    await forgetFact(b.id, { withHistory: false });
    expect(await facts.get(a.id)).toBeDefined();
    expect(await facts.get(b.id)).toBeUndefined();
  });

  it('forgetCategory removes every fact in the category and nothing else', async () => {
    await proposeFact({ category: 'skills', label: 'Skill A', value: 'Go' }, 'user_stated', src);
    await proposeFact({ category: 'skills', label: 'Skill B', value: 'Rust' }, 'extracted', src);
    await proposeFact(email('me@example.com'), 'user_stated', src);
    expect(await forgetCategory('skills')).toBe(2);
    expect((await facts.list()).map((f) => f.category)).toEqual(['contact']);
  });

  it('forgetEntity removes the entity, its facts and its edges', async () => {
    const acme = await upsertEntity({ type: 'organization', name: 'Acme Corp' }, src);
    const ts = await upsertEntity({ type: 'skill', name: 'TypeScript' }, src);
    await linkEntities(acme.id, ts.id, 'used_skill', src);
    await proposeFact({ category: 'employment', label: 'Role', value: 'Engineer', entityId: acme.id }, 'user_stated', src);
    await forgetEntity(acme.id);
    expect(await db().rows('entities').get(acme.id)).toBeUndefined();
    expect(await db().rows('edges').count()).toBe(0);
    expect(await facts.count()).toBe(0);
    expect(await db().rows('entities').get(ts.id)).toBeDefined();
  });

  it('forgetEverything empties every memory table', async () => {
    const e = await upsertEntity({ type: 'project', name: 'AutoPilot' }, src);
    await proposeFact(email('me@example.com'), 'user_stated', src);
    await recordEpisode({ kind: 'decision', ts: Date.now(), title: 'Chose TypeScript', summary: 'For safety', entityIds: [e.id] });
    await saveProcedure({ kind: 'instruction', title: 'Cover letters', when: 'writing cover letters', body: 'Keep them short' });
    await forgetEverything();
    for (const t of ['facts', 'entities', 'edges', 'sources', 'episodes', 'procedures'] as const) {
      expect(await db().rows(t).count()).toBe(0);
    }
  });
});

describe('entities and consolidation', () => {
  it('dedupes entities by type and normalised name or alias, and links idempotently', async () => {
    const a = await upsertEntity({ type: 'organization', name: 'Acme Corp', aliases: ['ACME'] }, src);
    const b = await upsertEntity({ type: 'organization', name: 'acme corp.' }, src);
    const c = await upsertEntity({ type: 'organization', name: 'Acme', aliases: ['Acme Corporation'] }, src);
    const other = await upsertEntity({ type: 'project', name: 'Acme Corp' }, src);
    expect(b.id).toBe(a.id);
    expect(c.id).toBe(a.id);
    expect(c.aliases).toContain('Acme Corporation');
    expect(other.id).not.toBe(a.id);
    const e1 = await linkEntities(a.id, other.id, 'Owns', src);
    const e2 = await linkEntities(a.id, other.id, 'owns', src);
    expect(e2.id).toBe(e1.id);
    expect(e1.type).toBe('owns');
    expect(await db().rows('edges').count()).toBe(1);
  });

  it('consolidate merges duplicate entities and duplicate active facts, re-pointing references', async () => {
    const keep = await upsertEntity({ type: 'organization', name: 'Globex' }, src);
    const skill = await upsertEntity({ type: 'skill', name: 'SQL' }, src);
    // Simulate duplicates written by another device before sync settled.
    const dup = { ...keep, id: 'dup-entity', createdAt: keep.createdAt + 1 };
    await entities.put(dup);
    await linkEntities(dup.id, skill.id, 'used_skill', src);
    const f = (await proposeFact({ category: 'employment', label: 'Role', value: 'Analyst', entityId: dup.id }, 'user_stated', src)).fact;
    await facts.put({ ...f, id: 'dup-fact', entityId: keep.id, createdAt: f.createdAt + 1 });
    const res = await consolidate();
    expect(res.entitiesMerged).toBe(1);
    expect(res.merged).toBe(1);
    const left = await activeFacts();
    expect(left).toHaveLength(1);
    expect(left[0]?.entityId).toBe(keep.id);
    const n = await neighbours(keep.id);
    expect(n.entities.map((e) => e.name).sort()).toEqual(['Globex', 'SQL']);
  });
});

describe('search and rendering', () => {
  async function seedCareer() {
    const acme = await upsertEntity({ type: 'organization', name: 'Acme Corp' }, src);
    const initech = await upsertEntity({ type: 'organization', name: 'Initech' }, src);
    const k8s = await upsertEntity({ type: 'skill', name: 'Kubernetes' }, src);
    const ps = await upsertEntity({ type: 'skill', name: 'Photoshop' }, src);
    await linkEntities(acme.id, k8s.id, 'used_skill', src);
    await linkEntities(initech.id, ps.id, 'used_skill', src);
    await proposeFact({ category: 'skills', label: 'Skill', value: 'Container orchestration', entityId: k8s.id }, 'user_stated', src);
    await proposeFact({ category: 'skills', label: 'Skill', value: 'Image editing', entityId: ps.id }, 'user_stated', src);
    return { acme, k8s, ps };
  }

  it('finds skills linked to an employer through edges (relationship-aware)', async () => {
    const { k8s, ps } = await seedCareer();
    const hits = await searchMemory('which skills did I use at Acme');
    const factHits = hits.filter((h) => h.kind === 'fact');
    expect(factHits[0]?.fact?.entityId).toBe(k8s.id);
    expect(factHits[0]?.via).toBe('related to Acme Corp');
    const k8sRank = factHits.findIndex((h) => h.fact?.entityId === k8s.id);
    const psRank = factHits.findIndex((h) => h.fact?.entityId === ps.id);
    expect(psRank === -1 || k8sRank < psRank).toBe(true);
  });

  it('uses prefix and fuzzy matching and refreshes after writes', async () => {
    await seedCareer();
    expect((await searchMemory('Kuber')).some((h) => h.title === 'Kubernetes')).toBe(true);
    expect((await searchMemory('Photoshp')).some((h) => h.title === 'Photoshop')).toBe(true);
    await saveProcedure({ kind: 'answer', title: 'Relocation question', when: 'asked about relocating', body: 'Open to relocating within the UK' });
    expect((await searchMemory('relocation'))[0]?.kind).toBe('procedure');
  });

  it('hides inactive facts unless asked', async () => {
    await proposeFact({ category: 'goals', label: 'Goal', value: 'Learn Haskell' }, 'extracted', src);
    expect(await searchMemory('Haskell')).toEqual([]);
    expect((await searchMemory('Haskell', { includeInactive: true })).length).toBe(1);
  });

  it('catalogue joins entity names and resolveRef returns only active values', async () => {
    const acme = await upsertEntity({ type: 'organization', name: 'Acme Corp' }, src);
    const role = (await proposeFact({ category: 'employment', label: 'Role', value: 'Engineer', entityId: acme.id }, 'user_stated', src)).fact;
    const pending = (await proposeFact({ category: 'skills', label: 'Skill', value: 'Go' }, 'extracted', src)).fact;
    const cat = await catalogue();
    expect(cat).toHaveLength(1);
    expect(cat[0]).toMatchObject({ ref: role.id, entityName: 'Acme Corp', entityType: 'organization', value: 'Engineer' });
    expect(await resolveRef(role.id)).toBe('Engineer');
    expect(await resolveRef(pending.id)).toBeUndefined();
  });

  it('renderForModel hides sensitive values behind placeholders that expand locally', async () => {
    const passport = (await proposeFact({ category: 'identity', label: 'Passport number', value: 'K1234567' }, 'user_stated', src)).fact;
    await proposeFact({ category: 'skills', label: 'Skill', value: 'Go' }, 'user_stated', src);
    const text = renderForModel(await catalogue());
    expect(text).not.toContain('K1234567');
    expect(text).toContain(`{{fact:${passport.id}}}`);
    expect(text).toContain('Go');
    expect(renderForModel(await catalogue(), { revealSensitive: true })).toContain('K1234567');
    const hits = await searchMemory('passport');
    expect(renderForModel(hits)).not.toContain('K1234567');
    const filled = await expandPlaceholders(`Passport: {{fact:${passport.id}}}, other: {{fact:nope}}`);
    expect(filled).toBe('Passport: K1234567, other: [unknown]');
  });

  it('renderForModel neutralises placeholders inside stored values and respects maxChars', async () => {
    const passport = (await proposeFact({ category: 'identity', label: 'Passport number', value: 'K1234567' }, 'user_stated', src)).fact;
    await proposeFact({ category: 'custom', label: 'Scraped', value: `see {{fact:${passport.id}}}` }, 'user_stated', src);
    const text = renderForModel((await catalogue()).filter((c) => c.category === 'custom'));
    expect(await expandPlaceholders(text)).not.toContain('K1234567');
    for (let i = 0; i < 30; i++) await proposeFact({ category: 'skills', label: `Skill ${i}`, value: `Value ${i}` }, 'user_stated', src);
    const short = renderForModel(await catalogue(), { maxChars: 300 });
    expect(short.length).toBeLessThanOrEqual(300);
    expect(short).toMatch(/more not shown$/);
  });
});

describe('portability', () => {
  it('round-trips through export and import, routing facts through review', async () => {
    const acme = await upsertEntity({ type: 'organization', name: 'Acme Corp' }, src);
    const k8s = await upsertEntity({ type: 'skill', name: 'Kubernetes' }, src);
    await linkEntities(acme.id, k8s.id, 'used_skill', src);
    await proposeFact(email('old@example.com'), 'user_stated', src);
    await proposeFact(email('me@example.com'), 'user_update', src);
    await proposeFact({ category: 'employment', label: 'Role', value: 'Engineer', entityId: acme.id }, 'user_stated', src);
    await saveProcedure({ kind: 'instruction', title: 'Tone', when: 'writing emails', body: 'Be brief' });

    const json = await exportMemory();
    const parsed = JSON.parse(json) as { format: string; version: number; facts: unknown[] };
    expect(parsed).toMatchObject({ format: 'autopilot-memory', version: 1 });
    expect(parsed.facts).toHaveLength(3);

    await forgetEverything();
    const res = await importMemory(json);
    // 2 entities + 1 edge + 2 current facts + 1 procedure; the superseded email is history, not knowledge.
    expect(res).toEqual({ imported: 6, skipped: 1 });
    const queue = await reviewQueue();
    expect(queue.map((f) => f.value).sort()).toEqual(['Engineer', 'me@example.com']);
    expect(queue.every((f) => f.status === 'pending' && f.verification === 'extracted')).toBe(true);
    const role = queue.find((f) => f.value === 'Engineer')!;
    const ent = await db().rows('entities').get(role.entityId!);
    expect(ent).toBeDefined();
    expect(role.entityId).not.toBe(acme.id);

    // Importing again adds nothing new.
    const again = await importMemory(json);
    expect(again.imported).toBe(0);
  });

  it('rejects files that are not memory exports', async () => {
    await expect(importMemory('not json')).rejects.toThrow(/valid JSON/);
    await expect(importMemory(JSON.stringify({ format: 'other', version: 1 }))).rejects.toThrow(/not an AutoPilot/);
  });
});
