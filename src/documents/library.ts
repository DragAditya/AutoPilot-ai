import { audit } from '@/core/audit';
import { fromB64, sha256Hex, toB64, uid } from '@/core/crypto';
import { NoProviderError } from '@/ai/router';
import { facts, sources } from '@/memory/model';
import { type SaveResult, type Understanding, saveUnderstanding, understandDocument } from './extract';
import {
  BLOB_PART_BYTES,
  CHUNK_OVERLAP,
  CHUNK_SIZE,
  type ChunkRecord,
  type DocKind,
  type DocumentRecord,
  DocumentError,
  MAX_UPLOAD_BYTES,
  blobPartIds,
  blobs,
  chunks,
  documents,
} from './model';
import { type ParsedDocument, parseDocument, sanitiseName, validateUpload } from './parsers';

/**
 * The document library: ingestion (validate, de-duplicate, version, store
 * encrypted, understand) and the reads the rest of AutoPilot needs.
 */

// --- Text similarity -----------------------------------------------------------

const STOPWORDS = new Set(
  'a an and are as at be by for from has have in is it its of on or that the this to was were will with your you our we i me my'.split(' '),
);

export function tokenise(text: string): string[] {
  return (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#.]*[\p{L}\p{N}+#]|[\p{L}\p{N}]/gu) ?? []).filter((t) => !STOPWORDS.has(t));
}

export function shingles(text: string, size = 3): Set<string> {
  const tokens = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  if (tokens.length < size) {
    if (tokens.length) out.add(tokens.join(' '));
    return out;
  }
  for (let i = 0; i + size <= tokens.length; i++) out.add(tokens.slice(i, i + size).join(' '));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const x of small) if (large.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function textSimilarity(a: string, b: string): number {
  return jaccard(shingles(a), shingles(b));
}

const VERSION_WORDS = /\b(v\s?\d+(\.\d+)*|version\s?\d+|ver\s?\d+|final|finalv?\d*|draft|copy|updated?|latest|new|old|revised|rev\s?\d*|edit(ed)?|\d+)\b/g;

/** "Jane_Doe-Resume v3 (final).pdf" -> "jane doe resume" */
export function nameStem(name: string): string {
  return sanitiseName(name)
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .toLowerCase()
    .replace(/[_\-.()[\]{}]+/g, ' ')
    .replace(VERSION_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function editSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length]! / Math.max(a.length, b.length);
}

export function similarNames(a: string, b: string): boolean {
  const x = nameStem(a);
  const y = nameStem(b);
  if (x.length < 3 || y.length < 3) return false;
  return editSimilarity(x, y) >= 0.85;
}

// --- Chunks ------------------------------------------------------------------------

/** Fixed windows, so the text can be rebuilt exactly from its chunks. */
export function chunkText(text: string, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  if (!text) return [];
  const step = size - overlap;
  const out: string[] = [];
  for (let start = 0; start < text.length; start += step) {
    out.push(text.slice(start, start + size));
    if (start + size >= text.length) break;
  }
  return out;
}

function joinChunks(parts: ChunkRecord[], overlap = CHUNK_OVERLAP): string {
  const sorted = [...parts].sort((a, b) => a.index - b.index);
  return sorted.map((c, i) => (i === 0 ? c.text : c.text.slice(overlap))).join('');
}

// --- Kind guess (used until, or instead of, model understanding) ------------------------

const KIND_HINTS: [DocKind, RegExp, RegExp][] = [
  ['resume', /\b(resume|résumé|cv|curriculum)\b/i, /\b(work experience|professional experience|employment history|education|skills)\b/gi],
  ['cover_letter', /\bcover[\s_-]?letter\b/i, /\b(dear hiring|dear sir|i am writing to apply|sincerely|yours faithfully)\b/gi],
  ['offer_letter', /\boffer[\s_-]?letter\b/i, /\b(pleased to offer|offer of employment|joining date|annual compensation|ctc)\b/gi],
  ['certificate', /\bcertific/i, /\b(this is to certify|certificate of|has successfully completed|awarded to)\b/gi],
  ['transcript', /\b(transcript|marksheet|mark sheet|grade ?card)\b/i, /\b(cgpa|gpa|semester|credits|grade point|marks obtained)\b/gi],
  ['identity', /\b(passport|aadhaa?r|licen[cs]e|national[\s_-]?id|pan[\s_-]?card)\b/i, /\b(passport no|date of birth|nationality|place of issue|date of expiry)\b/gi],
  ['job_description', /\b(jd|job[\s_-]?description)\b/i, /\b(responsibilities|requirements|qualifications|what you will do|about the role|we are looking for)\b/gi],
];

export function guessKind(name: string, parsed: Pick<ParsedDocument, 'text' | 'format' | 'method'>): DocKind {
  let best: DocKind | undefined;
  let bestScore = 0;
  const sample = parsed.text.slice(0, 20_000);
  for (const [kind, nameRe, textRe] of KIND_HINTS) {
    const score = (nameRe.test(name) ? 3 : 0) + Math.min(4, sample.match(textRe)?.length ?? 0);
    if (score > bestScore) {
      bestScore = score;
      best = kind;
    }
  }
  if (best && bestScore >= 2) return best;
  if (parsed.format === 'xlsx' || parsed.format === 'csv') return 'spreadsheet';
  if (parsed.method === 'vision' && ['png', 'jpg', 'webp', 'gif'].includes(parsed.format)) return 'image';
  if (parsed.format === 'md' || parsed.format === 'txt') return 'notes';
  return 'other';
}

// --- Ingestion ----------------------------------------------------------------------------

export type IngestInput = File | { name: string; type: string; bytes: Uint8Array };

export interface IngestResult {
  doc: DocumentRecord;
  /** Set when the exact same file was already stored; nothing new was saved. */
  duplicateOf?: DocumentRecord;
  /** The older document this upload replaced as the latest version. */
  supersedes?: DocumentRecord;
  outcome?: SaveResult['counts'];
  understanding?: Pick<Understanding, 'droppedUngrounded' | 'warnings' | 'chunks'>;
  warnings: string[];
}

function hasBytes(file: IngestInput): file is { name: string; type: string; bytes: Uint8Array } {
  return (file as { bytes?: unknown }).bytes instanceof Uint8Array;
}

async function readInput(file: IngestInput): Promise<{ name: string; type: string; bytes: Uint8Array }> {
  if (hasBytes(file)) return file;
  if (file.size > MAX_UPLOAD_BYTES) throw new DocumentError(`This file is ${(file.size / 1048576).toFixed(1)} MB; the limit is 25 MB.`);
  return { name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) };
}

async function storeBlob(docId: string, bytes: Uint8Array): Promise<void> {
  const ids = blobPartIds(docId, bytes.length);
  for (let n = 0; n < ids.length; n++) {
    const part = bytes.subarray(n * BLOB_PART_BYTES, (n + 1) * BLOB_PART_BYTES);
    await blobs.put({ id: ids[n]!, updatedAt: 0, bytesB64: toB64(part) });
  }
}

async function findPreviousVersion(doc: DocumentRecord, text: string): Promise<DocumentRecord | undefined> {
  const candidates = (await documents.where('kind', doc.kind)).filter((d) => d.id !== doc.id && d.isLatest);
  if (!candidates.length) return undefined;
  const mine = shingles(text);
  let best: { doc: DocumentRecord; score: number } | undefined;
  for (const c of candidates) {
    let score = similarNames(c.name, doc.name) ? 0.9 : 0;
    if (score === 0 && text && c.textChars) {
      const sim = jaccard(mine, shingles(await getDocumentText(c.id)));
      if (sim >= 0.8) score = sim;
    }
    if (score > 0 && (!best || score > best.score || (score === best.score && c.createdAt > best.doc.createdAt))) best = { doc: c, score };
  }
  return best?.doc;
}

/**
 * Add a file to the library. Duplicate uploads return the stored record.
 * When no AI provider is available, or the model call fails, the document
 * is still stored and searchable, marked 'parsed' with a note saying why.
 */
export async function ingestFile(
  file: IngestInput,
  opts: { onProgress?: (s: string) => void; understand?: boolean; signal?: AbortSignal } = {},
): Promise<IngestResult> {
  const progress = opts.onProgress ?? (() => {});
  const input = await readInput(file);
  const name = sanitiseName(input.name);

  progress('Checking the file');
  const check = validateUpload({ name: input.name, type: input.type, size: input.bytes.length }, input.bytes);
  if (!check.ok) {
    await audit('documents.rejected', `Upload refused (.${name.split('.').pop()?.slice(0, 8) ?? '?'})`, 'warn');
    throw new DocumentError(check.reason);
  }

  const hash = await sha256Hex(input.bytes);
  const existing = (await documents.where('hash', hash))[0];
  if (existing) {
    progress('This file is already in your library');
    return { doc: existing, duplicateOf: existing, warnings: ['This exact file is already in your library, so nothing new was saved.'] };
  }

  progress('Reading the document');
  let parsed: ParsedDocument | undefined;
  let parseError: string | undefined;
  try {
    parsed = await parseDocument({ name: input.name, type: input.type, bytes: input.bytes });
  } catch (e) {
    // Safety refusals (zip bombs, DOCTYPEs, macros) are not stored at all.
    if (e instanceof DocumentError && /refused/.test(e.message)) throw e;
    parseError = e instanceof DocumentError ? e.message : 'This document could not be read.';
  }

  const now = Date.now();
  const text = parsed?.text ?? '';
  const readable = !!parsed && (parsed.method === 'vision' || text.trim().length > 0);
  let doc: DocumentRecord = {
    id: uid(),
    updatedAt: now,
    createdAt: now,
    name,
    mime: check.mime,
    ext: check.ext,
    size: input.bytes.length,
    hash,
    kind: parsed ? guessKind(name, parsed) : 'other',
    sensitivity: 'personal',
    title: name.replace(/\.[a-z0-9]{1,8}$/i, ''),
    summary: '',
    textChars: text.length,
    pages: parsed?.pages,
    status: readable ? 'parsed' : 'unreadable',
    error: readable ? undefined : (parseError ?? parsed?.warnings[0] ?? 'No readable content was found in this document.'),
    isLatest: true,
    extractedFactIds: [],
    method: parsed?.method ?? 'none',
  };

  progress('Saving the original, encrypted');
  await storeBlob(doc.id, input.bytes);
  const parts = chunkText(text);
  if (parts.length) await chunks.putMany(parts.map((t, index) => ({ id: `${doc.id}:${index}`, updatedAt: 0, docId: doc.id, index, text: t })));
  doc = await documents.put(doc);

  const warnings = [...(parsed?.warnings ?? [])];
  const result: IngestResult = { doc, warnings };

  if (parsed && readable && opts.understand !== false) {
    progress('Understanding the document');
    try {
      const u = await understandDocument(parsed, { name, signal: opts.signal });
      progress('Proposing what it says for you to confirm');
      const saved = await saveUnderstanding(doc, u);
      doc = {
        ...doc,
        kind: u.kind === 'other' ? doc.kind : u.kind,
        title: u.title || doc.title,
        summary: u.summary,
        sensitivity: u.sensitivity,
        status: 'understood',
        error: undefined,
        sourceId: saved.sourceId,
        extractedFactIds: saved.factIds,
        method: u.method,
      };
      result.outcome = saved.counts;
      result.understanding = { droppedUngrounded: u.droppedUngrounded, warnings: u.warnings, chunks: u.chunks };
      warnings.push(...u.warnings);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      doc.error =
        e instanceof NoProviderError
          ? 'Saved and searchable, but not analysed: no AI provider that can read it is set up.'
          : `Saved and searchable, but the analysis did not finish (${e instanceof Error ? e.message : 'unknown error'}). You can try again later.`;
      warnings.push(doc.error);
    }
  }

  progress('Checking for earlier versions');
  const previous = await findPreviousVersion(doc, text);
  if (previous) {
    await documents.put({ ...previous, isLatest: false });
    doc.versionOf = previous.id;
    result.supersedes = previous;
  }
  doc = await documents.put(doc);
  result.doc = doc;

  await audit('documents.ingested', `Document added (${doc.kind}, ${doc.status}${previous ? ', new version' : ''})`);
  progress('Done');
  return result;
}

// --- Reads ------------------------------------------------------------------------------

async function requireDoc(id: string): Promise<DocumentRecord> {
  const doc = await documents.get(id);
  if (!doc) throw new DocumentError('That document is no longer in your library.');
  return doc;
}

/** The original file bytes, checked against the stored hash. */
export async function getDocumentBytes(id: string): Promise<Uint8Array> {
  const doc = await requireDoc(id);
  const ids = blobPartIds(doc.id, doc.size);
  const out = new Uint8Array(doc.size);
  let offset = 0;
  for (const partId of ids) {
    const row = await blobs.get(partId);
    if (!row) throw new DocumentError('Part of the original file is missing from storage.');
    const bytes = fromB64(row.bytesB64);
    if (offset + bytes.length > out.length) throw new DocumentError('The stored original file is damaged.');
    out.set(bytes, offset);
    offset += bytes.length;
  }
  if (offset !== doc.size || (await sha256Hex(out)) !== doc.hash) throw new DocumentError('The stored original file is damaged.');
  return out;
}

export async function getDocumentText(id: string): Promise<string> {
  return joinChunks(await chunks.where('docId', id));
}

/**
 * Delete a document: original, chunks and record. With `forgetFacts`, facts
 * whose only source is this document go too; facts also backed by other
 * sources just lose this one.
 */
export async function removeDocument(id: string, opts: { forgetFacts?: boolean } = {}): Promise<{ removedFacts: number }> {
  const doc = await requireDoc(id);
  for (const partId of blobPartIds(doc.id, doc.size)) await blobs.remove(partId);
  for (const c of await chunks.where('docId', id)) await chunks.remove(c.id);

  // Keep the version chain intact.
  const all = await documents.list();
  for (const d of all) if (d.versionOf === id) await documents.put({ ...d, versionOf: doc.versionOf });
  if (doc.isLatest && doc.versionOf) {
    const prev = all.find((d) => d.id === doc.versionOf);
    if (prev) await documents.put({ ...prev, isLatest: true });
  }

  let removedFacts = 0;
  if (opts.forgetFacts) {
    const docSources = new Set((await sources.where('docId', id)).map((s) => s.id));
    if (doc.sourceId) docSources.add(doc.sourceId);
    if (docSources.size) {
      for (const f of await facts.list()) {
        if (!f.sourceIds.some((s) => docSources.has(s))) continue;
        const others = f.sourceIds.filter((s) => !docSources.has(s));
        if (others.length === 0) {
          await facts.remove(f.id);
          removedFacts++;
        } else {
          await facts.put({ ...f, sourceIds: others });
        }
      }
      for (const s of docSources) await sources.remove(s);
    }
  }
  await documents.remove(id);
  await audit('documents.removed', `Document removed${opts.forgetFacts ? ` with ${removedFacts} facts` : ''}`);
  return { removedFacts };
}

export interface DocumentComparison {
  similarity: number;
  added: string[];
  removed: string[];
  summary: string;
}

export async function compareDocuments(aId: string, bId: string): Promise<DocumentComparison> {
  await requireDoc(aId);
  await requireDoc(bId);
  const [a, b] = await Promise.all([getDocumentText(aId), getDocumentText(bId)]);
  const lines = (t: string) => t.split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean);
  const la = lines(a);
  const lb = lines(b);
  const sa = new Set(la);
  const sb = new Set(lb);
  const added = [...new Set(lb.filter((l) => !sa.has(l)))];
  const removed = [...new Set(la.filter((l) => !sb.has(l)))];
  const similarity = Math.round(textSimilarity(a, b) * 100) / 100;
  const summary =
    added.length || removed.length
      ? `${added.length} line${added.length === 1 ? '' : 's'} added, ${removed.length} removed; ${Math.round(similarity * 100)}% similar.`
      : 'The text of the two documents is the same.';
  return { similarity, added: added.slice(0, 50), removed: removed.slice(0, 50), summary };
}

export interface RelevantDocument {
  doc: DocumentRecord;
  score: number;
  snippet: string;
}

/** Token scoring over title, summary and text. Only the latest version of each document is considered. */
export async function findRelevantDocuments(query: string, kinds?: DocKind[], limit = 5): Promise<RelevantDocument[]> {
  const terms = [...new Set(tokenise(query))];
  if (!terms.length) return [];
  const docs = (await documents.list()).filter((d) => d.isLatest && (!kinds?.length || kinds.includes(d.kind)));
  if (!docs.length) return [];
  const byDoc = new Map<string, ChunkRecord[]>();
  for (const c of await chunks.list()) {
    const list = byDoc.get(c.docId);
    if (list) list.push(c);
    else byDoc.set(c.docId, [c]);
  }
  const out: RelevantDocument[] = [];
  for (const doc of docs) {
    const title = new Set(tokenise(`${doc.title} ${doc.name}`));
    const summary = new Set(tokenise(doc.summary));
    let score = 0;
    let bestChunk: { text: string; hits: number } | undefined;
    for (const c of byDoc.get(doc.id) ?? []) {
      const counts = new Map<string, number>();
      for (const t of tokenise(c.text)) counts.set(t, (counts.get(t) ?? 0) + 1);
      let hits = 0;
      for (const t of terms) hits += Math.min(3, counts.get(t) ?? 0);
      if (hits && (!bestChunk || hits > bestChunk.hits)) bestChunk = { text: c.text, hits };
    }
    for (const t of terms) {
      if (title.has(t)) score += 3;
      if (summary.has(t)) score += 2;
    }
    score += bestChunk?.hits ?? 0;
    if (score > 0) out.push({ doc, score, snippet: (bestChunk?.text ?? doc.summary).slice(0, 240) });
  }
  return out.sort((a, b) => b.score - a.score || b.doc.createdAt - a.doc.createdAt).slice(0, limit);
}

export async function latestOfKind(kind: DocKind): Promise<DocumentRecord | undefined> {
  return (await documents.where('kind', kind)).filter((d) => d.isLatest).sort((a, b) => b.createdAt - a.createdAt)[0];
}

export async function listDocuments(opts: { includeOlderVersions?: boolean } = {}): Promise<DocumentRecord[]> {
  return (await documents.list()).filter((d) => opts.includeOlderVersions || d.isLatest).sort((a, b) => b.createdAt - a.createdAt);
}
