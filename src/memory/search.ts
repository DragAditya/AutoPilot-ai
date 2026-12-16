import MiniSearch from 'minisearch';
import { onVaultChange } from '@/core/vault';
import {
  type Edge,
  type Entity,
  type EntityType,
  type Episode,
  type Fact,
  type Procedure,
  type Sensitivity,
  type ValueType,
  edges,
  entities,
  episodes,
  facts,
  procedures,
} from './model';

/**
 * The read side of the personal brain: a catalogue for deterministic use,
 * full-text search with relationship-aware expansion, and prompt rendering
 * that keeps sensitive values on this device.
 */

export interface CatalogueEntry {
  ref: string /* fact id */;
  key: string;
  label: string;
  category: string;
  valueType: ValueType;
  sensitivity: Sensitivity;
  entityId?: string;
  entityName?: string;
  entityType?: EntityType;
  value: string;
  updatedAt: number;
}

export interface MemoryHit {
  kind: 'fact' | 'entity' | 'episode' | 'procedure';
  id: string;
  score: number;
  title: string;
  text: string;
  fact?: Fact;
  entity?: Entity;
  via?: string /* why it matched, e.g. "related to Acme Corp" */;
}

export async function catalogue(opts: { categories?: string[] } = {}): Promise<CatalogueEntry[]> {
  const wanted = opts.categories?.length ? new Set(opts.categories) : undefined;
  const [active, allEntities] = await Promise.all([facts.where('status', 'active'), entities.list()]);
  const byId = new Map(allEntities.map((e) => [e.id, e]));
  return active
    .filter((f) => !wanted || wanted.has(f.category))
    .map((f) => {
      const entity = f.entityId ? byId.get(f.entityId) : undefined;
      return {
        ref: f.id,
        key: f.key,
        label: f.label,
        category: f.category,
        valueType: f.valueType,
        sensitivity: f.sensitivity,
        entityId: f.entityId,
        entityName: entity?.name,
        entityType: entity?.type,
        value: f.value,
        updatedAt: f.updatedAt,
      };
    })
    .sort((a, b) => a.category.localeCompare(b.category) || (a.entityName ?? '').localeCompare(b.entityName ?? '') || a.label.localeCompare(b.label));
}

export async function resolveRef(ref: string): Promise<string | undefined> {
  const fact = await facts.get(ref);
  return fact?.status === 'active' ? fact.value : undefined;
}

// ---------------------------------------------------------------------------
// Index. Held in memory only and dropped on any change or when the vault
// locks: a plaintext index on disk would undo the encryption.

interface Doc {
  id: string; // `${kind}:${refId}`
  kind: MemoryHit['kind'];
  refId: string;
  title: string;
  text: string;
  category: string;
  key: string;
  entityName: string;
  aliases: string;
  type: string;
}

interface Index {
  ms: MiniSearch<Doc>;
  facts: Map<string, Fact>;
  entities: Map<string, Entity>;
  episodes: Map<string, Episode>;
  procedures: Map<string, Procedure>;
  factsByEntity: Map<string, Fact[]>;
  episodesByEntity: Map<string, Episode[]>;
  adjacency: Map<string, { other: string; edge: Edge }[]>;
}

let index: Index | undefined;
let building: Promise<Index> | undefined;
let version = 0;
let hooked = false;

export function invalidateSearchIndex(): void {
  version++;
  index = undefined;
  building = undefined;
}

function hook(): void {
  if (hooked) return;
  hooked = true;
  for (const store of [facts, entities, edges, episodes, procedures]) store.subscribe(invalidateSearchIndex);
  onVaultChange((s) => {
    if (s !== 'unlocked') invalidateSearchIndex();
  });
}

// Question words and fillers carry no meaning for recall and drown real matches.
const STOPWORDS = new Set(
  'a an and are as at be by did do does for from had has have how i in is it me my of on or our the to was were what when where which who why with you your'.split(' '),
);

function processTerm(term: string): string | null {
  const t = term.toLowerCase();
  return STOPWORDS.has(t) ? null : t;
}

const FIELDS = ['title', 'text', 'category', 'key', 'entityName', 'aliases', 'type'] as const;

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

async function build(): Promise<Index> {
  const [allFacts, allEntities, allEdges, allEpisodes, allProcedures] = await Promise.all([
    facts.list(),
    entities.list(),
    edges.list(),
    episodes.list(),
    procedures.list(),
  ]);
  const entityMap = new Map(allEntities.map((e) => [e.id, e]));
  const ms = new MiniSearch<Doc>({
    fields: [...FIELDS],
    storeFields: ['kind', 'refId'],
    processTerm,
    searchOptions: { prefix: true, fuzzy: 0.2, boost: { title: 2, entityName: 1.5 }, combineWith: 'OR', processTerm },
  });
  const docs: Doc[] = [];
  const blank = { category: '', key: '', entityName: '', aliases: '', type: '' };
  const factsByEntity = new Map<string, Fact[]>();
  for (const f of allFacts) {
    const entity = f.entityId ? entityMap.get(f.entityId) : undefined;
    if (f.entityId) push(factsByEntity, f.entityId, f);
    docs.push({
      ...blank,
      id: `fact:${f.id}`,
      kind: 'fact',
      refId: f.id,
      title: f.label,
      text: f.value,
      category: f.category,
      key: f.key.replace(/_/g, ' '),
      entityName: entity ? [entity.name, ...entity.aliases].join(' ') : '',
    });
  }
  for (const e of allEntities) {
    docs.push({ ...blank, id: `entity:${e.id}`, kind: 'entity', refId: e.id, title: e.name, text: '', aliases: e.aliases.join(' '), type: e.type });
  }
  const episodesByEntity = new Map<string, Episode[]>();
  for (const ep of allEpisodes) {
    for (const id of ep.entityIds) push(episodesByEntity, id, ep);
    docs.push({ ...blank, id: `episode:${ep.id}`, kind: 'episode', refId: ep.id, title: ep.title, text: ep.summary, type: ep.kind });
  }
  for (const p of allProcedures) {
    docs.push({ ...blank, id: `procedure:${p.id}`, kind: 'procedure', refId: p.id, title: p.title, text: `${p.when} ${p.body}`, type: p.kind });
  }
  ms.addAll(docs);
  const adjacency = new Map<string, { other: string; edge: Edge }[]>();
  for (const edge of allEdges) {
    push(adjacency, edge.from, { other: edge.to, edge });
    push(adjacency, edge.to, { other: edge.from, edge });
  }
  return {
    ms,
    facts: new Map(allFacts.map((f) => [f.id, f])),
    entities: entityMap,
    episodes: new Map(allEpisodes.map((e) => [e.id, e])),
    procedures: new Map(allProcedures.map((p) => [p.id, p])),
    factsByEntity,
    episodesByEntity,
    adjacency,
  };
}

async function getIndex(): Promise<Index> {
  hook();
  if (index) return index;
  if (!building) {
    const started = version;
    const pending = build().then((built) => {
      // A change during the build makes this snapshot stale: serve it once, do not cache it.
      if (version === started) index = built;
      return built;
    });
    building = pending;
    pending.finally(() => {
      if (building === pending) building = undefined;
    }).catch(() => undefined);
  }
  return building;
}

// Expansion decays with distance so direct matches still lead.
const OWN_FACT_DECAY = 0.6;
const NEIGHBOUR_DECAY = 0.5;
const NEIGHBOUR_FACT_DECAY = 0.45;
const FACT_SEED_DECAY = 0.5;
const MAX_SEEDS = 10;

export async function searchMemory(
  query: string,
  opts: { limit?: number; categories?: string[]; includeInactive?: boolean } = {},
): Promise<MemoryHit[]> {
  const q = query.trim();
  if (!q) return [];
  const idx = await getIndex();
  const limit = Math.max(1, opts.limit ?? 20);
  const wanted = opts.categories?.length ? new Set(opts.categories) : undefined;
  const factAllowed = (f: Fact) => (opts.includeInactive || f.status === 'active') && (!wanted || wanted.has(f.category));

  const direct = new Map<string, number>();
  for (const r of idx.ms.search(q)) {
    const kind = r.kind as Doc['kind'];
    const refId = r.refId as string;
    if (kind === 'fact') {
      const f = idx.facts.get(refId);
      if (!f || !factAllowed(f)) continue;
    }
    direct.set(r.id, r.score);
  }

  // Seed entities. A directly matched entity speaks for its own facts; an entity
  // reached through a matched fact only lends weight to its neighbours, or a
  // fact would boost itself and its siblings and drown the relational signal.
  const seeds = new Map<string, { score: number; direct: boolean }>();
  for (const [id, score] of direct) {
    const [kind, refId] = splitId(id);
    const entityId = kind === 'entity' ? refId : kind === 'fact' ? idx.facts.get(refId)?.entityId : undefined;
    if (!entityId || !idx.entities.has(entityId)) continue;
    const s = kind === 'entity' ? score : score * FACT_SEED_DECAY;
    const prev = seeds.get(entityId);
    seeds.set(entityId, { score: Math.max(prev?.score ?? 0, s), direct: (prev?.direct ?? false) || kind === 'entity' });
  }

  const expansion = new Map<string, { score: number; via: string }>();
  const offer = (id: string, score: number, via: string) => {
    const prev = expansion.get(id);
    if (!prev || prev.score < score) expansion.set(id, { score, via });
  };
  const topSeeds = [...seeds].sort((a, b) => b[1].score - a[1].score).slice(0, MAX_SEEDS);
  for (const [entityId, { score, direct: matchedByName }] of topSeeds) {
    const entity = idx.entities.get(entityId)!;
    if (matchedByName) {
      for (const f of idx.factsByEntity.get(entityId) ?? []) {
        if (factAllowed(f)) offer(`fact:${f.id}`, score * OWN_FACT_DECAY, `about ${entity.name}`);
      }
      for (const ep of idx.episodesByEntity.get(entityId) ?? []) offer(`episode:${ep.id}`, score * NEIGHBOUR_DECAY, `mentions ${entity.name}`);
    }
    for (const { other } of idx.adjacency.get(entityId) ?? []) {
      if (!idx.entities.has(other)) continue;
      const via = `related to ${entity.name}`;
      offer(`entity:${other}`, score * NEIGHBOUR_DECAY, via);
      for (const f of idx.factsByEntity.get(other) ?? []) {
        if (factAllowed(f)) offer(`fact:${f.id}`, score * NEIGHBOUR_FACT_DECAY, via);
      }
    }
  }

  // Direct and relational evidence add up, so "skills at Acme" ranks Acme's skills above other skills.
  const ids = new Set([...direct.keys(), ...expansion.keys()]);
  const hits: MemoryHit[] = [];
  for (const id of ids) {
    const ex = expansion.get(id);
    const score = (direct.get(id) ?? 0) + (ex?.score ?? 0);
    const hit = toHit(idx, id, score, ex?.via);
    if (hit) hits.push(hit);
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function splitId(id: string): [Doc['kind'], string] {
  const at = id.indexOf(':');
  return [id.slice(0, at) as Doc['kind'], id.slice(at + 1)];
}

function toHit(idx: Index, id: string, score: number, via: string | undefined): MemoryHit | undefined {
  const [kind, refId] = splitId(id);
  if (kind === 'fact') {
    const fact = idx.facts.get(refId);
    if (!fact) return undefined;
    const entity = fact.entityId ? idx.entities.get(fact.entityId) : undefined;
    return { kind, id: refId, score, title: entity ? `${fact.label} (${entity.name})` : fact.label, text: fact.value, fact, entity, via };
  }
  if (kind === 'entity') {
    const entity = idx.entities.get(refId);
    if (!entity) return undefined;
    const text = entity.aliases.length ? `${entity.type}; also known as ${entity.aliases.join(', ')}` : entity.type;
    return { kind, id: refId, score, title: entity.name, text, entity, via };
  }
  if (kind === 'episode') {
    const ep = idx.episodes.get(refId);
    return ep && { kind, id: refId, score, title: ep.title, text: ep.summary, via };
  }
  const p = idx.procedures.get(refId);
  return p && { kind, id: refId, score, title: p.title, text: p.when ? `When ${p.when}: ${p.body}` : p.body, via };
}

export async function neighbours(entityId: string, depth = 1): Promise<{ entities: Entity[]; edges: Edge[]; facts: Fact[] }> {
  const start = await entities.get(entityId);
  if (!start) return { entities: [], edges: [], facts: [] };
  const maxDepth = Math.min(Math.max(0, Math.floor(depth)), 3);
  const seenEntities = new Map([[start.id, start]]);
  const seenEdges = new Map<string, Edge>();
  let frontier = [start.id];
  for (let d = 0; d < maxDepth && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const e of [...(await edges.where('from', id)), ...(await edges.where('to', id))]) {
        seenEdges.set(e.id, e);
        const other = e.from === id ? e.to : e.from;
        if (seenEntities.has(other)) continue;
        const ent = await entities.get(other);
        if (!ent) continue;
        seenEntities.set(other, ent);
        next.push(other);
      }
    }
    frontier = next;
  }
  const active = await facts.where('status', 'active');
  return {
    entities: [...seenEntities.values()],
    edges: [...seenEdges.values()],
    facts: active.filter((f) => f.entityId !== undefined && seenEntities.has(f.entityId)),
  };
}

// ---------------------------------------------------------------------------
// Prompt rendering

const PLACEHOLDER = /\{\{fact:([A-Za-z0-9_-]{1,64})\}\}/g;

/** One line, and no way for stored text (say, a scraped page) to smuggle in a placeholder. */
function clean(text: string, max = 600): string {
  const flat = text.replace(/\s+/g, ' ').replace(/\{\{/g, '{ {').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function factLine(category: string, label: string, entityName: string | undefined, value: string, id: string, sensitivity: Sensitivity, reveal: boolean): string {
  const shown = sensitivity === 'sensitive' && !reveal ? `{{fact:${id}}}` : clean(value);
  return `- [${category}] ${clean(label, 120)}${entityName ? ` (${clean(entityName, 120)})` : ''}: ${shown}`;
}

/** Text block for a model prompt. Sensitive facts appear as `{{fact:ID}}` placeholders instead of values unless revealSensitive is true. */
export function renderForModel(hits: CatalogueEntry[] | MemoryHit[], opts: { revealSensitive?: boolean; maxChars?: number } = {}): string {
  const reveal = opts.revealSensitive ?? false;
  const maxChars = opts.maxChars ?? 8000;
  const lines: string[] = [];
  for (const h of hits as (CatalogueEntry | MemoryHit)[]) {
    if ('ref' in h) {
      lines.push(factLine(h.category, h.label, h.entityName, h.value, h.ref, h.sensitivity, reveal));
      continue;
    }
    const via = h.via ? ` — ${clean(h.via, 120)}` : '';
    if (h.kind === 'fact' && h.fact) {
      const f = h.fact;
      lines.push(factLine(f.category, f.label, h.entity?.name, f.value, f.id, f.sensitivity, reveal) + via);
    } else {
      lines.push(`- [${h.kind}] ${clean(h.title, 160)}${h.text ? `: ${clean(h.text)}` : ''}${via}`);
    }
  }
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const omitted = `\n- …${lines.length - i} more not shown`;
    if (out.length + line.length + 1 + omitted.length > maxChars) return out ? out + omitted : '';
    out += (out ? '\n' : '') + line;
  }
  return out;
}

export async function expandPlaceholders(text: string): Promise<string> {
  const ids = [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
  const values = new Map<string, string>();
  for (const id of ids) values.set(id, (await resolveRef(id)) ?? '[unknown]');
  return text.replace(PLACEHOLDER, (_, id: string) => values.get(id) ?? '[unknown]');
}
