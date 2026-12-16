import { completeJson } from '@/ai/router';
import { audit } from '@/core/audit';
import { kv } from '@/core/kv';
import { type Base, Store } from '@/core/store';
import {
  type CatalogueEntry,
  type FieldMatch,
  applyModelMatches,
  buildModelMatchPrompt,
  formatForField,
  matchDeterministic,
  modelMatchSchema,
} from '@/browser/match';
import type { ContentReplies, FieldInfo, FillOutcome, FormSnapshot, ToContent } from '@/browser/protocol';
import { recordEpisode } from '@/memory/facts';
import { catalogue } from '@/memory/search';

/**
 * Form filling pipeline, cheapest method first:
 *
 *   1. autocomplete attributes and label synonyms   (no AI, instant)
 *   2. what worked on this exact form before        (no AI)
 *   3. a model, for whatever is still unmatched     (sees field labels and
 *      the names of saved details, never the values)
 *
 * Values are looked up and typed on this device. After typing, every field
 * is read back; only fields whose value actually stuck are reported as filled.
 */

// --- Talking to the page ------------------------------------------------------

export class PageUnavailableError extends Error {
  constructor(message = 'AutoPilot cannot reach this page. Browser pages, the extension store and some protected sites do not allow extensions.') {
    super(message);
    this.name = 'PageUnavailableError';
  }
}

export async function sendToTab<K extends ToContent['type']>(
  tabId: number,
  msg: Extract<ToContent, { type: K }>,
  frameId = 0,
): Promise<ContentReplies[K]> {
  let reply: ContentReplies[K] | { error: string } | undefined;
  try {
    reply = await chrome.tabs.sendMessage(tabId, msg, { frameId });
  } catch {
    throw new PageUnavailableError();
  }
  if (reply === undefined) throw new PageUnavailableError();
  if (reply && typeof reply === 'object' && 'error' in reply) throw new Error(String(reply.error));
  return reply as ContentReplies[K];
}

// --- What we know about open tabs ----------------------------------------------

export interface FrameState {
  signature: string;
  purpose: FormSnapshot['purpose'];
  fields: number;
  at: number;
}
export interface PageState {
  tabId: number;
  url: string;
  origin: string;
  title: string;
  frames: Record<number, FrameState>;
  /** How many fields the quick, no-AI pass could fill. Shown in the popup and chip. */
  ready?: number;
}

const PAGES_KEY = 'pages';
let pages: Record<number, PageState> | undefined;

async function loadPages(): Promise<Record<number, PageState>> {
  pages ??= (await kv('session').get<Record<number, PageState>>(PAGES_KEY)) ?? {};
  return pages;
}

async function savePages(): Promise<void> {
  if (pages) await kv('session').set(PAGES_KEY, pages);
}

export async function notePage(tabId: number, frameId: number, snap: FormSnapshot, topUrl?: string): Promise<PageState> {
  const all = await loadPages();
  const url = frameId === 0 ? snap.url : (topUrl ?? all[tabId]?.url ?? snap.url);
  const prev = all[tabId];
  const sameDoc = prev && prev.url === url;
  const state: PageState = {
    tabId,
    url,
    origin: safeOrigin(url),
    title: frameId === 0 ? snap.title : (prev?.title ?? snap.title),
    frames: { ...(sameDoc ? prev.frames : {}), [frameId]: { signature: snap.signature, purpose: snap.purpose, fields: snap.fields.length, at: Date.now() } },
    ready: sameDoc ? prev.ready : undefined,
  };
  all[tabId] = state;
  await savePages();
  return state;
}

export async function getPage(tabId: number): Promise<PageState | undefined> {
  return (await loadPages())[tabId];
}

export async function setReady(tabId: number, ready: number): Promise<void> {
  const all = await loadPages();
  if (all[tabId]) {
    all[tabId].ready = ready;
    await savePages();
  }
}

export async function forgetPage(tabId: number): Promise<void> {
  const all = await loadPages();
  delete all[tabId];
  await savePages();
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

// --- Remembering what worked on a form --------------------------------------------

export interface SiteKnowledge extends Base {
  origin: string;
  signature: string;
  /** `${normalised label}|${kind}` -> which saved detail belongs there. Keys, not values. */
  map: Record<string, { category: string; key: string; entityName?: string }>;
  uses: number;
  createdAt: number;
}

export const siteKnowledge = new Store<SiteKnowledge>('siteKnowledge', ['origin']);

const fieldKey = (f: FieldInfo) => `${f.label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|${f.kind}`;
const knowledgeId = (origin: string, signature: string) => `${origin}|${signature}`;

function matchFromSiteMemory(known: SiteKnowledge | undefined, unmatched: FieldInfo[], cat: CatalogueEntry[]): { matches: FieldMatch[]; rest: FieldInfo[] } {
  if (!known) return { matches: [], rest: unmatched };
  const matches: FieldMatch[] = [];
  const rest: FieldInfo[] = [];
  for (const field of unmatched) {
    const hint = known.map[fieldKey(field)];
    const entry = hint && cat.find((c) => c.category === hint.category && c.key === hint.key && (c.entityName ?? '') === (hint.entityName ?? ''));
    const value = entry ? formatForField(entry.value, entry.valueType, field) : null;
    if (entry && value !== null) matches.push({ fieldRef: field.ref, factRef: entry.ref, confidence: 0.9, method: 'site_memory', value });
    else rest.push(field);
  }
  return { matches, rest };
}

async function learnSite(snap: FormSnapshot, matches: FieldMatch[], outcomes: FillOutcome[], cat: CatalogueEntry[]): Promise<void> {
  if (!snap.origin) return;
  const ok = new Set(outcomes.filter((o) => o.ok).map((o) => o.ref));
  const id = knowledgeId(snap.origin, snap.signature);
  const existing = await siteKnowledge.get(id);
  const map = { ...(existing?.map ?? {}) };
  let changed = false;
  for (const m of matches) {
    if (!ok.has(m.fieldRef)) continue;
    const field = snap.fields.find((f) => f.ref === m.fieldRef);
    const entry = cat.find((c) => c.ref === m.factRef);
    if (!field || !entry) continue;
    map[fieldKey(field)] = { category: entry.category, key: entry.key, entityName: entry.entityName };
    changed = true;
  }
  if (!changed && !existing) return;
  await siteKnowledge.put({ id, updatedAt: 0, origin: snap.origin, signature: snap.signature, map, uses: (existing?.uses ?? 0) + 1, createdAt: existing?.createdAt ?? Date.now() });
  // A changed form gets a new signature, so old mappings are never reused on it. Keep a few per site.
  const stale = (await siteKnowledge.where('origin', snap.origin)).sort((a, b) => b.updatedAt - a.updatedAt).slice(5);
  for (const s of stale) await siteKnowledge.remove(s.id);
}

// --- Planning ---------------------------------------------------------------------

export interface FramePlan {
  frameId: number;
  snapshot: FormSnapshot;
  matches: FieldMatch[];
  unmatched: FieldInfo[];
}

export interface FillPlan {
  origin: string;
  purpose: FormSnapshot['purpose'];
  frames: FramePlan[];
  catalogue: CatalogueEntry[];
  /** Matches that would type a sensitive detail (ID numbers, salary). */
  sensitive: { label: string; fieldRef: string }[];
  total: number;
  notes: string[];
}

const NEVER_FILL = new Set<FieldInfo['kind']>(['password', 'file']);

export async function planFill(tabId: number, opts: { useModel: boolean; signal?: AbortSignal }): Promise<FillPlan> {
  const page = await getPage(tabId);
  const frameIds = page && Object.keys(page.frames).length ? Object.keys(page.frames).map(Number) : [0];
  const cat = await catalogue();
  const notes: string[] = [];
  const frames: FramePlan[] = [];

  for (const frameId of frameIds) {
    let snapshot: FormSnapshot;
    try {
      snapshot = await sendToTab(tabId, { type: 'snapshot' }, frameId);
    } catch (e) {
      if (frameId === 0) throw e;
      continue; // a frame that went away
    }
    if (!snapshot.fields.length) continue;
    if (snapshot.hasPaymentFields) notes.push('Payment fields are on this page. AutoPilot never fills card details.');
    const det = matchDeterministic(snapshot, cat);
    const known = snapshot.origin ? await siteKnowledge.get(knowledgeId(snapshot.origin, snapshot.signature)) : undefined;
    const mem = matchFromSiteMemory(known, det.unmatched, cat);
    let matches = [...det.matches, ...mem.matches];
    let unmatched = mem.rest.filter((f) => !NEVER_FILL.has(f.kind) && f.visible);

    if (opts.useModel && unmatched.length && cat.length) {
      try {
        const { system, prompt } = buildModelMatchPrompt(snapshot, unmatched, cat);
        const { value } = await completeJson('classification', system, prompt, modelMatchSchema, { signal: opts.signal });
        const extra = applyModelMatches(value, unmatched, cat).filter((m) => m.confidence >= 0.6);
        const taken = new Set(extra.map((m) => m.fieldRef));
        matches = [...matches, ...extra];
        unmatched = unmatched.filter((f) => !taken.has(f.ref));
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        notes.push(`The AI matching step did not run (${e instanceof Error ? e.message : 'unknown reason'}), so only the obvious fields were matched.`);
      }
    }
    frames.push({ frameId, snapshot, matches, unmatched });
  }

  const sensitive: FillPlan['sensitive'] = [];
  for (const fr of frames) {
    for (const m of fr.matches) {
      if (cat.find((c) => c.ref === m.factRef)?.sensitivity === 'sensitive') {
        sensitive.push({ label: fr.snapshot.fields.find((f) => f.ref === m.fieldRef)?.label ?? 'field', fieldRef: m.fieldRef });
      }
    }
  }
  const first = frames[0]?.snapshot;
  return {
    origin: page?.origin || first?.origin || '',
    purpose: first?.purpose ?? 'unknown',
    frames,
    catalogue: cat,
    sensitive,
    total: frames.reduce((n, f) => n + f.matches.length, 0),
    notes,
  };
}

// --- Executing ----------------------------------------------------------------------

export interface FillReport {
  origin: string;
  purpose: FormSnapshot['purpose'];
  filled: { label: string; method: FieldMatch['method'] }[];
  failed: { label: string; reason: string }[];
  /** Fields nothing in memory could answer. */
  unanswered: { ref: string; label: string; kind: FieldInfo['kind']; required: boolean; options?: string[] }[];
  skippedSensitive: string[];
  notes: string[];
}

export async function executeFill(tabId: number, plan: FillPlan, opts: { includeSensitive: boolean }): Promise<FillReport> {
  const report: FillReport = { origin: plan.origin, purpose: plan.purpose, filled: [], failed: [], unanswered: [], skippedSensitive: [], notes: [...plan.notes] };
  const sensitiveRefs = new Set(plan.sensitive.map((s) => s.fieldRef));

  for (const fr of plan.frames) {
    const label = (ref: string) => fr.snapshot.fields.find((f) => f.ref === ref)?.label || 'Unlabelled field';
    const todo = fr.matches.filter((m) => {
      if (sensitiveRefs.has(m.fieldRef) && !opts.includeSensitive) {
        report.skippedSensitive.push(label(m.fieldRef));
        return false;
      }
      return true;
    });
    let outcomes: FillOutcome[] = [];
    if (todo.length) {
      outcomes = await sendToTab(tabId, { type: 'fill', items: todo.map((m) => ({ ref: m.fieldRef, value: m.value })) }, fr.frameId);
    }
    for (const m of todo) {
      const o = outcomes.find((x) => x.ref === m.fieldRef);
      if (o?.ok) report.filled.push({ label: label(m.fieldRef), method: m.method });
      else report.failed.push({ label: label(m.fieldRef), reason: o?.reason ?? 'The page did not confirm the value.' });
    }
    for (const f of fr.unmatched) {
      if (f.value) continue; // already has something in it
      report.unanswered.push({ ref: f.ref, label: f.label || f.name || 'Unlabelled field', kind: f.kind, required: f.required, options: f.options?.slice(0, 12).map((o) => o.label) });
    }
    await learnSite(fr.snapshot, todo, outcomes, plan.catalogue).catch(() => undefined);
  }

  if (report.filled.length) {
    await recordEpisode({
      kind: 'form_fill',
      ts: Date.now(),
      title: `Filled a form on ${hostname(plan.origin)}`,
      summary: `${report.filled.length} fields filled, ${report.failed.length} failed, ${report.unanswered.length} left for you.`,
      entityIds: [],
      url: plan.origin,
    }).catch(() => undefined);
  }
  await audit('fill.done', `Filled ${report.filled.length} fields on ${hostname(plan.origin)} (${report.failed.length} failed)`);
  return report;
}

function hostname(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return 'this page';
  }
}

export function describeReport(r: FillReport): string {
  const lines: string[] = [];
  lines.push(r.filled.length ? `Filled and verified ${r.filled.length} field${r.filled.length === 1 ? '' : 's'}: ${r.filled.map((f) => f.label).join(', ')}.` : 'No fields were filled.');
  if (r.failed.length) lines.push(`Could not fill: ${r.failed.map((f) => `${f.label} (${f.reason})`).join('; ')}.`);
  if (r.skippedSensitive.length) lines.push(`Left alone because they are sensitive and need the user's approval: ${r.skippedSensitive.join(', ')}.`);
  if (r.unanswered.length) {
    lines.push(
      `Nothing saved for: ${r.unanswered
        .slice(0, 25)
        .map((f) => `${f.label}${f.required ? ' (required)' : ''} [ref ${f.ref}${f.options?.length ? `; options: ${f.options.join(' / ')}` : ''}]`)
        .join('; ')}.`,
    );
  }
  lines.push(...r.notes);
  return lines.join('\n');
}
