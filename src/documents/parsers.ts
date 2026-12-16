import { toB64 } from '@/core/crypto';
import { DocumentError, MAX_UPLOAD_BYTES } from './model';
import { extractPdfText } from './pdf';
import { type ZipReader, ZipError, isZip, listZip, openZip } from './zip';

/**
 * Upload checks and format parsers.
 *
 * Nothing about an upload is trusted on its own: the extension, the declared
 * MIME type and the bytes must all say the same thing before a file is
 * accepted, and every parser treats its input as hostile (size caps, no
 * DOCTYPEs, no external references, no formula evaluation).
 */

export type FileFormat = 'pdf' | 'docx' | 'xlsx' | 'png' | 'jpg' | 'webp' | 'gif' | 'txt' | 'md' | 'csv' | 'json';

export interface ParsedDocument {
  text: string;
  pages?: number;
  tables?: string[][][];
  images?: { mime: string; data: string }[];
  method: 'text' | 'vision' | 'none';
  warnings: string[];
  format: FileFormat;
}

export type UploadCheck =
  | { ok: true; format: FileFormat; ext: string; mime: string }
  | { ok: false; reason: string };

/** Text beyond this is not kept; it protects storage and every later step. */
export const MAX_TEXT_CHARS = 2_000_000;
const MAX_SHEET_ROWS = 5000;
const MAX_SHEET_COLS = 200;

interface FormatSpec {
  exts: string[];
  mimes: string[];
  /** Text formats may arrive with no declared MIME (common for .md and .csv). */
  allowEmptyMime?: boolean;
  outMime: string;
}

const FORMATS: Record<FileFormat, FormatSpec> = {
  pdf: { exts: ['pdf'], mimes: ['application/pdf'], outMime: 'application/pdf' },
  docx: {
    exts: ['docx'],
    mimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    outMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  xlsx: {
    exts: ['xlsx'],
    mimes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    outMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  png: { exts: ['png'], mimes: ['image/png'], outMime: 'image/png' },
  jpg: { exts: ['jpg', 'jpeg'], mimes: ['image/jpeg', 'image/jpg', 'image/pjpeg'], outMime: 'image/jpeg' },
  webp: { exts: ['webp'], mimes: ['image/webp'], outMime: 'image/webp' },
  gif: { exts: ['gif'], mimes: ['image/gif'], outMime: 'image/gif' },
  txt: { exts: ['txt', 'text'], mimes: ['text/plain'], allowEmptyMime: true, outMime: 'text/plain' },
  md: { exts: ['md', 'markdown'], mimes: ['text/markdown', 'text/x-markdown', 'text/plain'], allowEmptyMime: true, outMime: 'text/markdown' },
  csv: {
    exts: ['csv', 'tsv'],
    // Windows reports .csv as the old Excel type.
    mimes: ['text/csv', 'text/tab-separated-values', 'application/csv', 'application/vnd.ms-excel', 'text/plain'],
    allowEmptyMime: true,
    outMime: 'text/csv',
  },
  json: { exts: ['json'], mimes: ['application/json', 'text/json', 'text/plain'], allowEmptyMime: true, outMime: 'application/json' },
};

const EXT_TO_FORMAT = new Map<string, FileFormat>();
for (const [fmt, spec] of Object.entries(FORMATS) as [FileFormat, FormatSpec][]) for (const e of spec.exts) EXT_TO_FORMAT.set(e, fmt);

const REFUSED: [RegExp, string][] = [
  [/^(docm|dotm|xlsm|xltm|xlam|pptm|potm|ppsm)$/, 'This file type can contain macros, which can run harmful code. Save it as a normal .docx or .xlsx and try again.'],
  [/^(exe|dll|msi|com|scr|bat|cmd|ps1|psm1|sh|bash|zsh|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|jar|apk|app|dmg|pkg|deb|rpm|bin|run|py|rb|pl|php|lnk|reg|hta|cpl|msc)$/, 'Programs and scripts cannot be added as documents.'],
  [/^(html?|xhtml|svg|svgz|xml|mht|mhtml)$/, 'Web pages and SVG images can carry scripts, so they cannot be added. Save it as PDF instead.'],
  [/^(zip|rar|7z|tar|gz|tgz|bz2|xz|iso)$/, 'Archives cannot be added. Unpack it and add the documents inside one by one.'],
  [/^(doc|xls|ppt|rtf|odt|ods|pages|numbers|key|pptx)$/, 'This document format is not supported yet. Save it as PDF, DOCX or XLSX and try again.'],
  [/^(heic|heif|tiff?|bmp|avif|ico)$/, 'This image format is not supported. Use PNG, JPG, WebP or GIF.'],
];

export const SUPPORTED_EXTENSIONS = [...EXT_TO_FORMAT.keys()];

const td = new TextDecoder('utf-8');

/**
 * Make a user-supplied file name safe to display and store: no path parts,
 * no control or direction-override characters, no leading dots, bounded length.
 */
export function sanitiseName(raw: string, maxLength = 120): string {
  let name = String(raw ?? '');
  name = name.split(/[\\/]/).pop() ?? '';
  name = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (name.length > maxLength) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
    name = name.slice(0, maxLength - ext.length).trimEnd() + ext;
  }
  return name || 'document';
}

export function extensionOf(name: string): string {
  const base = sanitiseName(name);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function startsWith(b: Uint8Array, sig: number[], offset = 0): boolean {
  if (b.length < offset + sig.length) return false;
  return sig.every((v, i) => b[offset + i] === v);
}

function ascii(b: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...b.subarray(start, Math.min(end, b.length)));
}

/** What the bytes actually are, independent of name and declared type. */
export function sniffBytes(b: Uint8Array): 'pdf' | 'zip' | 'png' | 'jpg' | 'webp' | 'gif' | 'exe' | 'elf' | 'ole' | 'text' | 'unknown' {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'jpg';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
  if (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a') return 'gif';
  if (isZip(b)) return 'zip';
  if (startsWith(b, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
  if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole';
  if (ascii(b, 0, 5) === '%PDF-') return 'pdf';
  const text = looksLikeText(b, true);
  // A real program has NUL bytes; a note that happens to start with "MZ" does not.
  if (!text && startsWith(b, [0x4d, 0x5a])) return 'exe';
  // Some PDF writers put a little junk before the header; readers accept up to 1 KB.
  if (!text && ascii(b, 0, 1024).includes('%PDF-')) return 'pdf';
  return text ? 'text' : 'unknown';
}

/** UTF-8 with no NUL bytes. `partial` tolerates a multi-byte character cut off at the end of a head sample. */
export function looksLikeText(b: Uint8Array, partial = false): boolean {
  if (b.includes(0)) return false;
  const strict = new TextDecoder('utf-8', { fatal: true });
  for (let trim = 0; trim <= (partial ? 3 : 0); trim++) {
    try {
      strict.decode(b.subarray(0, b.length - trim));
      return true;
    } catch {
      /* try trimming a cut character */
    }
  }
  return false;
}

function stripBom(b: Uint8Array): Uint8Array {
  return startsWith(b, [0xef, 0xbb, 0xbf]) ? b.subarray(3) : b;
}

function checkOfficeParts(head: Uint8Array, format: 'docx' | 'xlsx'): string | null {
  let names: string[];
  try {
    names = listZip(head).map((e) => e.name);
  } catch (e) {
    return e instanceof ZipError ? e.message : 'This file is damaged.';
  }
  const lower = names.map((n) => n.toLowerCase());
  if (lower.some((n) => n.endsWith('vbaproject.bin') || n.endsWith('vbadata.xml'))) {
    return 'This document contains macros, which can run harmful code, so it was refused.';
  }
  if (lower.some((n) => n.endsWith('.exe') || n.endsWith('.dll') || n.endsWith('.js') || n.endsWith('.vbs') || n.endsWith('.bat'))) {
    return 'This document has a program hidden inside it, so it was refused.';
  }
  if (!names.includes('[Content_Types].xml')) return 'This is a ZIP file, not a real Office document.';
  const main = format === 'docx' ? 'word/document.xml' : 'xl/workbook.xml';
  if (!names.includes(main)) {
    const other = names.includes('word/document.xml') ? 'Word document' : names.includes('xl/workbook.xml') ? 'Excel workbook' : names.some((n) => n.startsWith('ppt/')) ? 'PowerPoint file' : 'different kind of file';
    return `The file name says .${format}, but it is actually a ${other}.`;
  }
  return null;
}

/**
 * Decide whether an upload may be accepted. `head` is the start of the file;
 * pass the whole file to also check DOCX/XLSX internals (their contents list
 * is at the end of the file). Never throws.
 */
export function validateUpload(file: { name: string; type: string; size: number }, head: Uint8Array): UploadCheck {
  const ext = extensionOf(file.name);
  const mime = (file.type || '').toLowerCase().split(';')[0]!.trim();
  const sniff = sniffBytes(head);

  if (sniff === 'exe' || sniff === 'elf') return { ok: false, reason: 'This file is a program, not a document, even though its name may say otherwise.' };
  if (!ext) return { ok: false, reason: 'This file has no extension, so its type cannot be confirmed. Supported: PDF, DOCX, XLSX, PNG, JPG, WebP, GIF, TXT, MD, CSV, JSON.' };
  for (const [re, reason] of REFUSED) if (re.test(ext)) return { ok: false, reason };
  const format = EXT_TO_FORMAT.get(ext);
  if (!format) return { ok: false, reason: `.${ext} files are not supported. Supported: PDF, DOCX, XLSX, PNG, JPG, WebP, GIF, TXT, MD, CSV, JSON.` };

  if (!Number.isFinite(file.size) || file.size <= 0) return { ok: false, reason: 'This file is empty.' };
  if (file.size > MAX_UPLOAD_BYTES) return { ok: false, reason: `This file is ${(file.size / 1048576).toFixed(1)} MB; the limit is 25 MB.` };

  const spec = FORMATS[format];
  if (mime ? !spec.mimes.includes(mime) : !spec.allowEmptyMime) {
    return { ok: false, reason: `The file name says .${ext}, but the browser reports it as "${mime || 'unknown type'}". The file may have been renamed.` };
  }

  const bytesSay: Record<FileFormat, boolean> = {
    pdf: sniff === 'pdf',
    docx: sniff === 'zip',
    xlsx: sniff === 'zip',
    png: sniff === 'png',
    jpg: sniff === 'jpg',
    webp: sniff === 'webp',
    gif: sniff === 'gif',
    txt: sniff === 'text',
    md: sniff === 'text',
    csv: sniff === 'text',
    json: sniff === 'text',
  };
  if (!bytesSay[format]) {
    if (['txt', 'md', 'csv', 'json'].includes(format)) {
      return { ok: false, reason: 'This file is not plain text (it contains binary data or is not UTF-8), so it was refused.' };
    }
    const actual = sniff === 'zip' ? 'an archive' : sniff === 'ole' ? 'an old Office file' : sniff === 'text' ? 'plain text' : sniff === 'unknown' ? 'not recognisable' : `a ${sniff.toUpperCase()} file`;
    return { ok: false, reason: `The file name says .${ext}, but its contents are ${actual}. It may have been renamed.` };
  }
  if (format === 'json') {
    const first = td.decode(stripBom(head.subarray(0, 64))).trimStart()[0];
    if (first !== '{' && first !== '[') return { ok: false, reason: 'This .json file does not contain JSON data.' };
  }
  if ((format === 'docx' || format === 'xlsx') && head.length >= file.size) {
    const problem = checkOfficeParts(head, format);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true, format, ext, mime: spec.outMime };
}

// --- Text --------------------------------------------------------------------

export function decodeText(bytes: Uint8Array): string {
  if (startsWith(bytes, [0xff, 0xfe]) || startsWith(bytes, [0xfe, 0xff])) {
    return new TextDecoder(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(bytes.subarray(2));
  }
  return td.decode(stripBom(bytes));
}

function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- CSV (RFC 4180) ------------------------------------------------------------

/** Pick the delimiter that splits the first lines most consistently. Quoted text is ignored. */
export function sniffDelimiter(text: string): string {
  const sample = text.slice(0, 20_000);
  const candidates = [',', ';', '\t', '|'];
  let best = ',';
  let bestScore = -1;
  for (const d of candidates) {
    const counts: number[] = [];
    let n = 0;
    let inQuotes = false;
    for (let i = 0; i < sample.length && counts.length < 10; i++) {
      const ch = sample[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (!inQuotes && ch === d) n++;
      else if (!inQuotes && ch === '\n') {
        counts.push(n);
        n = 0;
      }
    }
    if (counts.length < 10 && n > 0) counts.push(n);
    if (!counts.length || counts[0] === 0) continue;
    const first = counts[0]!;
    const consistent = counts.filter((c) => c === first).length / counts.length;
    const score = consistent * 100 + Math.min(first, 50);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/** RFC 4180: quoted fields, doubled quotes, delimiters and newlines inside quotes, CRLF or LF. */
export function parseCsv(text: string, delimiter = sniffDelimiter(text)): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  while (i < s.length) {
    const ch = s[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      i++;
    } else if (ch === '\r' || ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += ch === '\r' && s[i + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      i++;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** "Header: value" per record, so meaning survives without the grid. */
export function renderTable(rows: string[][], opts: { header?: boolean } = {}): string {
  if (!rows.length) return '';
  const useHeader = opts.header ?? rows.length > 1;
  if (!useHeader) return rows.map((r) => r.map((c) => c.trim()).filter(Boolean).join(' | ')).join('\n');
  const header = rows[0]!.map((h, i) => h.trim() || `Column ${i + 1}`);
  const lines = [header.join(' | ')];
  for (const r of rows.slice(1)) {
    const parts: string[] = [];
    r.forEach((cell, i) => {
      const v = cell.trim();
      if (v) parts.push(`${header[i] ?? `Column ${i + 1}`}: ${v.replace(/\s*\n\s*/g, ' / ')}`);
    });
    if (parts.length) lines.push(parts.join(' | '));
  }
  return lines.join('\n');
}

// --- XML -------------------------------------------------------------------------

/** The smallest XML tree the Office parsers need. Names keep their prefix, e.g. `w:p`. */
export interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: (XNode | string)[];
}

const MAX_XML_DEPTH = 256;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[body] ?? m;
  });
}

/** Tolerant scanner for well-formed-ish XML. No DTDs, no entity expansion beyond the five built-ins. */
export function scanXml(xml: string): XNode {
  const root: XNode = { name: '#document', attrs: {}, children: [] };
  const stack: XNode[] = [root];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      const text = xml.slice(i);
      if (text) stack[stack.length - 1]!.children.push(decodeEntities(text));
      break;
    }
    if (lt > i) stack[stack.length - 1]!.children.push(decodeEntities(xml.slice(i, lt)));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      stack[stack.length - 1]!.children.push(xml.slice(lt + 9, end < 0 ? n : end));
      i = end < 0 ? n : end + 3;
    } else if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end < 0 ? n : end + 2;
    } else if (xml.startsWith('<!', lt)) {
      throw new DocumentError('This document contains a DOCTYPE declaration, which Office files never need, so it was refused.');
    } else if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt);
      const name = xml.slice(lt + 2, end < 0 ? n : end).trim();
      // Pop to the matching element; ignore stray closers.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.name === name) {
          stack.length = k;
          break;
        }
      }
      i = end < 0 ? n : end + 1;
    } else {
      // Find the end of the tag, respecting quoted attribute values.
      let j = lt + 1;
      let quote = '';
      while (j < n) {
        const ch = xml[j]!;
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
        j++;
      }
      let body = xml.slice(lt + 1, j);
      const selfClosing = body.endsWith('/');
      if (selfClosing) body = body.slice(0, -1);
      const nameMatch = /^[^\s/>]+/.exec(body);
      if (!nameMatch) {
        stack[stack.length - 1]!.children.push('<');
        i = lt + 1;
        continue;
      }
      const node: XNode = { name: nameMatch[0], attrs: {}, children: [] };
      const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      const rest = body.slice(nameMatch[0].length);
      let m: RegExpExecArray | null;
      while ((m = attrRe.exec(rest))) node.attrs[m[1]!] = decodeEntities(m[2] ?? m[3] ?? '');
      stack[stack.length - 1]!.children.push(node);
      if (!selfClosing) {
        if (stack.length > MAX_XML_DEPTH) throw new DocumentError('This document is nested too deeply to read safely.');
        stack.push(node);
      }
      i = j + 1;
    }
  }
  return root;
}

function fromDom(node: Element, depth = 0): XNode {
  if (depth > MAX_XML_DEPTH) throw new DocumentError('This document is nested too deeply to read safely.');
  const out: XNode = { name: node.tagName, attrs: {}, children: [] };
  for (const a of Array.from(node.attributes)) out.attrs[a.name] = a.value;
  for (const c of Array.from(node.childNodes)) {
    if (c.nodeType === 1) out.children.push(fromDom(c as Element, depth + 1));
    else if (c.nodeType === 3 || c.nodeType === 4) out.children.push(c.nodeValue ?? '');
  }
  return out;
}

/** Parse with DOMParser where the platform has one, otherwise with the scanner. Same tree either way. */
export function parseXml(xml: string): XNode {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml.slice(0, 4096))) {
    throw new DocumentError('This document contains a DOCTYPE declaration, which Office files never need, so it was refused.');
  }
  const DP = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser;
  if (DP) {
    try {
      const dom = new DP().parseFromString(xml, 'application/xml');
      const el = dom.documentElement;
      if (el && !dom.getElementsByTagName('parsererror').length) return { name: '#document', attrs: {}, children: [fromDom(el)] };
    } catch (e) {
      if (e instanceof DocumentError) throw e;
    }
  }
  return scanXml(xml);
}

function kids(node: XNode, name?: string): XNode[] {
  return node.children.filter((c): c is XNode => typeof c !== 'string' && (!name || c.name === name));
}

function find(node: XNode, name: string): XNode | undefined {
  const stack = [...kids(node)].reverse();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.name === name) return cur;
    stack.push(...kids(cur).reverse());
  }
  return undefined;
}

function findAll(node: XNode, name: string): XNode[] {
  const out: XNode[] = [];
  const stack = [...kids(node)].reverse();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.name === name) out.push(cur);
    else stack.push(...kids(cur).reverse());
  }
  return out;
}

function textContent(node: XNode): string {
  return node.children.map((c) => (typeof c === 'string' ? c : textContent(c))).join('');
}

// --- DOCX ---------------------------------------------------------------------------

/** Inline content of a paragraph. Deleted text, field codes and VML fallbacks are skipped. */
function runText(node: XNode, out: { text: string; nested: XNode[] }): void {
  for (const c of node.children) {
    if (typeof c === 'string') continue;
    switch (c.name) {
      case 'w:t':
        out.text += textContent(c);
        break;
      case 'w:tab':
      case 'w:ptab':
        out.text += '\t';
        break;
      case 'w:br':
      case 'w:cr':
        out.text += '\n';
        break;
      case 'w:noBreakHyphen':
      case 'w:softHyphen':
        out.text += c.name === 'w:noBreakHyphen' ? '-' : '';
        break;
      case 'w:delText':
      case 'w:instrText':
      case 'w:del':
      case 'mc:Fallback':
      case 'w:rPr':
      case 'w:pPr':
        break;
      case 'w:txbxContent':
        out.nested.push(c);
        break;
      default:
        runText(c, out);
    }
  }
}

function docxBlocks(container: XNode, lines: string[], tables: string[][][]): void {
  for (const c of kids(container)) {
    if (c.name === 'w:p') {
      const acc = { text: '', nested: [] as XNode[] };
      runText(c, acc);
      const isList = !!find(c, 'w:numPr');
      const t = acc.text.replace(/[  ]+$/g, '');
      lines.push(isList && t.trim() ? `• ${t.trim()}` : t);
      for (const n of acc.nested) docxBlocks(n, lines, tables);
    } else if (c.name === 'w:tbl') {
      const table: string[][] = [];
      for (const tr of kids(c, 'w:tr')) {
        const row: string[] = [];
        for (const tc of kids(tr, 'w:tc')) {
          const cellLines: string[] = [];
          docxBlocks(tc, cellLines, tables);
          row.push(cellLines.map((l) => l.trim()).filter(Boolean).join(' / '));
        }
        table.push(row);
      }
      tables.push(table);
      lines.push('', ...table.map((r) => r.join(' | ')), '');
    } else if (c.name === 'w:sdt') {
      const content = kids(c, 'w:sdtContent')[0];
      if (content) docxBlocks(content, lines, tables);
    } else if (c.name !== 'w:sectPr') {
      docxBlocks(c, lines, tables);
    }
  }
}

function docxPartText(xml: string, tables: string[][][]): string {
  const tree = parseXml(xml);
  const lines: string[] = [];
  const body = find(tree, 'w:body') ?? find(tree, 'w:hdr') ?? find(tree, 'w:ftr') ?? find(tree, 'w:footnotes') ?? tree;
  docxBlocks(body, lines, tables);
  return tidy(lines.join('\n'));
}

function partNumber(name: string): number {
  return Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0);
}

export function parseDocx(zip: ZipReader): ParsedDocument {
  const main = zip.readText('word/document.xml');
  if (main === undefined) throw new DocumentError('This Word document is missing its main text.');
  const tables: string[][][] = [];
  const warnings: string[] = [];
  const body = docxPartText(main, tables);

  const extras: string[] = [];
  const seen = new Set<string>();
  const parts = zip.names
    .filter((n) => /^word\/(header|footer)\d*\.xml$/.test(n))
    .sort((a, b) => Number(a.includes('footer')) - Number(b.includes('footer')) || partNumber(a) - partNumber(b));
  for (const name of [...parts, 'word/footnotes.xml', 'word/endnotes.xml']) {
    const xml = zip.readText(name);
    if (!xml) continue;
    const t = docxPartText(xml, []);
    if (t && !seen.has(t) && !body.includes(t)) {
      seen.add(t);
      extras.push(t);
    }
  }

  let pages: number | undefined;
  const app = zip.readText('docProps/app.xml');
  if (app) {
    const m = /<Pages>(\d+)<\/Pages>/.exec(app);
    if (m) pages = Number(m[1]);
  }
  const text = tidy([body, ...extras].join('\n\n'));
  if (!text) warnings.push('This Word document has no text in it.');
  return { text, pages, tables, method: text ? 'text' : 'none', warnings, format: 'docx' };
}

// --- XLSX -------------------------------------------------------------------------

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0]?.toUpperCase() ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function resolveTarget(target: string): string {
  const t = target.replace(/\\/g, '/');
  const path = t.startsWith('/') ? t.slice(1) : `xl/${t}`;
  const segs: string[] = [];
  for (const s of path.split('/')) {
    if (s === '..') segs.pop();
    else if (s && s !== '.') segs.push(s);
  }
  return segs.join('/');
}

function sharedStringText(si: XNode): string {
  // Rich text runs hold the text in r/t; phonetic hints (rPh) are not content.
  return kids(si)
    .map((c) => (c.name === 't' ? textContent(c) : c.name === 'r' ? kids(c, 't').map(textContent).join('') : ''))
    .join('');
}

export function parseXlsx(zip: ZipReader): ParsedDocument {
  const warnings: string[] = [];
  const workbook = zip.readText('xl/workbook.xml');
  if (workbook === undefined) throw new DocumentError('This spreadsheet is missing its workbook.');

  const strings: string[] = [];
  const sst = zip.readText('xl/sharedStrings.xml');
  if (sst) for (const si of findAll(parseXml(sst), 'si')) strings.push(sharedStringText(si));

  const rels = new Map<string, string>();
  const relXml = zip.readText('xl/_rels/workbook.xml.rels');
  if (relXml) {
    for (const r of findAll(parseXml(relXml), 'Relationship')) {
      if (r.attrs.Id && r.attrs.Target && r.attrs.TargetMode !== 'External') rels.set(r.attrs.Id, resolveTarget(r.attrs.Target));
    }
  }

  const sheets = findAll(parseXml(workbook), 'sheet').map((s, i) => ({
    name: s.attrs.name ?? `Sheet ${i + 1}`,
    path: rels.get(s.attrs['r:id'] ?? '') ?? `xl/worksheets/sheet${i + 1}.xml`,
    hidden: s.attrs.state === 'hidden' || s.attrs.state === 'veryHidden',
  }));

  const tables: string[][][] = [];
  const sections: string[] = [];
  for (const sheet of sheets) {
    const xml = zip.readText(sheet.path);
    if (xml === undefined) {
      warnings.push(`Sheet "${sheet.name}" could not be found.`);
      continue;
    }
    const rows: string[][] = [];
    const rowNodes = findAll(parseXml(xml), 'row');
    if (rowNodes.length > MAX_SHEET_ROWS) warnings.push(`Only the first ${MAX_SHEET_ROWS} rows of "${sheet.name}" were read.`);
    let colsCut = false;
    for (const rowNode of rowNodes.slice(0, MAX_SHEET_ROWS)) {
      const row: string[] = [];
      let next = 0;
      for (const c of kids(rowNode, 'c')) {
        const idx = c.attrs.r ? colIndex(c.attrs.r) : next;
        next = idx + 1;
        if (idx < 0) continue;
        if (idx >= MAX_SHEET_COLS) {
          colsCut = true;
          continue;
        }
        const type = c.attrs.t ?? 'n';
        const v = kids(c, 'v')[0];
        const raw = v ? textContent(v) : '';
        let value = '';
        if (type === 's') value = strings[Number(raw)] ?? '';
        else if (type === 'inlineStr') value = kids(c, 'is').map(sharedStringText).join('');
        else if (type === 'b') value = raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
        else value = raw; // numbers, cached formula strings ('str') and errors are shown as stored; formulas are never evaluated
        while (row.length < idx) row.push('');
        row[idx] = value;
      }
      if (row.some((x) => x.trim())) rows.push(row);
    }
    if (colsCut) warnings.push(`Only the first ${MAX_SHEET_COLS} columns of "${sheet.name}" were read.`);
    if (!rows.length) continue;
    tables.push(rows);
    sections.push(`Sheet: ${sheet.name}${sheet.hidden ? ' (hidden)' : ''}\n${renderTable(rows)}`);
  }
  const text = tidy(sections.join('\n\n'));
  if (!text) warnings.push('This spreadsheet has no data in it.');
  return { text, tables, method: text ? 'text' : 'none', warnings, format: 'xlsx' };
}

// --- Entry point -------------------------------------------------------------------

function capText(p: ParsedDocument): ParsedDocument {
  if (p.text.length <= MAX_TEXT_CHARS) return p;
  return { ...p, text: p.text.slice(0, MAX_TEXT_CHARS), warnings: [...p.warnings, 'This document is very long; only the first 2 million characters were kept.'] };
}

function wrapZip<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ZipError) throw new DocumentError(e.message);
    throw e;
  }
}

/**
 * Turn an accepted upload into text. Call `validateUpload` first; this
 * re-checks the format from the bytes and refuses anything it cannot confirm.
 */
export async function parseDocument(file: { name: string; type: string; bytes: Uint8Array }): Promise<ParsedDocument> {
  const check = validateUpload({ name: file.name, type: file.type, size: file.bytes.length }, file.bytes);
  if (!check.ok) throw new DocumentError(check.reason);
  const { format } = check;
  const bytes = file.bytes;

  switch (format) {
    case 'txt':
    case 'md': {
      const text = tidy(decodeText(bytes));
      return capText({ text, method: text ? 'text' : 'none', warnings: text ? [] : ['This file is empty.'], format });
    }
    case 'json': {
      const raw = decodeText(bytes);
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        throw new DocumentError('This .json file is not valid JSON.');
      }
      return capText({ text: JSON.stringify(value, null, 2), method: 'text', warnings: [], format });
    }
    case 'csv': {
      const text = decodeText(bytes);
      const delimiter = file.name.toLowerCase().endsWith('.tsv') ? '\t' : sniffDelimiter(text);
      const rows = parseCsv(text, delimiter);
      const rendered = renderTable(rows);
      return capText({ text: rendered, tables: [rows], method: rendered ? 'text' : 'none', warnings: rendered ? [] : ['This file has no rows.'], format });
    }
    case 'docx':
      return capText(wrapZip(() => parseDocx(openZip(bytes))));
    case 'xlsx':
      return capText(wrapZip(() => parseXlsx(openZip(bytes))));
    case 'png':
    case 'jpg':
    case 'webp':
    case 'gif':
      return { text: '', images: [{ mime: check.mime, data: toB64(bytes) }], method: 'vision', warnings: [], format };
    case 'pdf': {
      const pdf = await extractPdfText(bytes);
      try {
        if (!pdf.needsVision) return capText({ text: pdf.text, pages: pdf.pages, method: 'text', warnings: pdf.warnings, format });
        // Self-healing path: a scan has no text layer, so try page images for a vision model.
        try {
          const images = pdf.renderPages ? await pdf.renderPages(3, 1.5) : [];
          if (images.length) {
            return {
              text: pdf.text,
              pages: pdf.pages,
              images,
              method: 'vision',
              warnings: [...pdf.warnings, pdf.pages > 3 ? 'Pages were read as images; only the first 3 are used.' : 'Pages were read as images.'],
              format,
            };
          }
        } catch (e) {
          pdf.warnings.push(e instanceof DocumentError ? e.message : 'The pages could not be turned into images.');
        }
        return capText({ text: pdf.text, pages: pdf.pages, method: pdf.text.trim() ? 'text' : 'none', warnings: pdf.warnings, format });
      } finally {
        await pdf.dispose();
      }
    }
  }
}
