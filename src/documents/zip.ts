import { Inflate } from 'fflate';

/**
 * A minimal, defensive ZIP reader for DOCX and XLSX.
 *
 * It reads the central directory itself so it can refuse a hostile archive
 * before decompressing anything, then inflates only the entries asked for,
 * counting real output bytes as they are produced. Declared sizes are never
 * trusted on their own: an entry that inflates past its declared size, or
 * past the caps below, stops the read.
 */

export const ZIP_LIMITS = {
  maxEntries: 2000,
  maxTotalBytes: 60 * 1024 * 1024,
  maxEntryBytes: 20 * 1024 * 1024,
  /** Uncompressed : compressed. Office XML is usually 5-30x; bombs are 1000x. */
  maxRatio: 200,
  /** Entries smaller than this skip the ratio check (tiny repetitive XML compresses very well). */
  ratioFloorBytes: 1024 * 1024,
} as const;

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  encrypted: boolean;
}

const td = new TextDecoder('utf-8');
const tdLatin = new TextDecoder('latin1');

function u16(b: Uint8Array, o: number): number {
  if (o + 2 > b.length) throw new ZipError('This file is damaged: it ends in the middle of its contents list.');
  return b[o]! | (b[o + 1]! << 8);
}
function u32(b: Uint8Array, o: number): number {
  if (o + 4 > b.length) throw new ZipError('This file is damaged: it ends in the middle of its contents list.');
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** Reject names that could escape a folder if anything ever wrote them to disk, or that hide their real target. */
export function isSafeEntryName(name: string): boolean {
  if (!name || name.length > 512) return false;
  if (name.startsWith('/') || name.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  if (/[\u0000-\u001f]/.test(name)) return false;
  return !name.split(/[\\/]/).some((seg) => seg === '..');
}

function findEndOfCentralDirectory(b: Uint8Array): number {
  // The record is 22 bytes plus a comment of at most 65,535 bytes.
  const stop = Math.max(0, b.length - 22 - 0xffff);
  for (let i = b.length - 22; i >= stop; i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) return i;
  }
  throw new ZipError('This file is damaged or is not a real Office document (no contents list found).');
}

/** List the archive's entries and enforce the archive-wide limits. Decompresses nothing. */
export function listZip(bytes: Uint8Array): ZipEntry[] {
  if (!isZip(bytes)) throw new ZipError('This is not a ZIP-based document.');
  const eocd = findEndOfCentralDirectory(bytes);
  const count = u16(bytes, eocd + 10);
  const cdSize = u32(bytes, eocd + 12);
  const cdOffset = u32(bytes, eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new ZipError('This document uses an oversized archive format that is not supported.');
  }
  if (count > ZIP_LIMITS.maxEntries) {
    throw new ZipError(`This document contains ${count} internal files, more than the ${ZIP_LIMITS.maxEntries} allowed.`);
  }
  if (cdOffset + cdSize > bytes.length) throw new ZipError('This file is damaged: its contents list points outside the file.');

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let declaredTotal = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (u32(bytes, p) !== 0x02014b50) throw new ZipError('This file is damaged: its contents list is corrupt.');
    const flags = u16(bytes, p + 8);
    const method = u16(bytes, p + 10);
    const compressedSize = u32(bytes, p + 20);
    const size = u32(bytes, p + 24);
    const nameLen = u16(bytes, p + 28);
    const extraLen = u16(bytes, p + 30);
    const commentLen = u16(bytes, p + 32);
    const localHeaderOffset = u32(bytes, p + 42);
    if (p + 46 + nameLen > bytes.length) throw new ZipError('This file is damaged: its contents list is cut short.');
    const rawName = bytes.subarray(p + 46, p + 46 + nameLen);
    const name = (flags & 0x800 ? td : tdLatin).decode(rawName);
    p += 46 + nameLen + extraLen + commentLen;

    if (!isSafeEntryName(name)) {
      throw new ZipError('This document contains an internal file with an unsafe name (such as "../"), so it was refused.');
    }
    if (seen.has(name)) throw new ZipError('This document lists the same internal file twice, which is a sign of tampering.');
    seen.add(name);
    if (compressedSize === 0xffffffff || size === 0xffffffff) {
      throw new ZipError('This document uses an oversized archive format that is not supported.');
    }
    if (size > ZIP_LIMITS.maxEntryBytes) {
      throw new ZipError('One part of this document is larger than 20 MB when unpacked, so it was refused.');
    }
    if (size > ZIP_LIMITS.ratioFloorBytes && size / Math.max(1, compressedSize) > ZIP_LIMITS.maxRatio) {
      throw new ZipError('This document is compressed suspiciously well (a "zip bomb" pattern), so it was refused.');
    }
    declaredTotal += size;
    if (declaredTotal > ZIP_LIMITS.maxTotalBytes) {
      throw new ZipError('This document unpacks to more than 60 MB, so it was refused.');
    }
    if (localHeaderOffset >= bytes.length) throw new ZipError('This file is damaged: an internal file points outside it.');
    entries.push({ name, method, compressedSize, size, localHeaderOffset, encrypted: (flags & 1) === 1 });
  }
  return entries;
}

export interface ZipReader {
  entries: ZipEntry[];
  names: string[];
  has(name: string): boolean;
  /** Bytes of one entry, or undefined if it is not in the archive. */
  read(name: string): Uint8Array | undefined;
  /** UTF-8 text of one entry, or undefined if it is not in the archive. */
  readText(name: string): string | undefined;
}

/**
 * Open an archive for selective reading. The running total of bytes actually
 * inflated is shared by every read on this reader, so reading many entries
 * cannot get round the archive-wide cap.
 */
export function openZip(bytes: Uint8Array): ZipReader {
  const entries = listZip(bytes);
  const byName = new Map(entries.map((e) => [e.name, e]));
  let inflatedTotal = 0;

  const read = (name: string): Uint8Array | undefined => {
    const e = byName.get(name);
    if (!e) return undefined;
    if (e.encrypted) throw new ZipError('This document is password-protected. Remove the password and try again.');
    const lh = e.localHeaderOffset;
    if (u32(bytes, lh) !== 0x04034b50) throw new ZipError('This file is damaged: an internal file header is missing.');
    const start = lh + 30 + u16(bytes, lh + 26) + u16(bytes, lh + 28);
    const end = start + e.compressedSize;
    if (end > bytes.length) throw new ZipError('This file is damaged: an internal file is cut short.');
    const data = bytes.subarray(start, end);

    if (e.method === 0) {
      if (e.compressedSize !== e.size) throw new ZipError('This file is damaged: an internal file has inconsistent sizes.');
      inflatedTotal += e.size;
      if (inflatedTotal > ZIP_LIMITS.maxTotalBytes) throw new ZipError('This document unpacks to more than 60 MB, so it was refused.');
      return data.slice();
    }
    if (e.method !== 8) throw new ZipError('This document uses a compression method that is not supported.');

    const parts: Uint8Array[] = [];
    let produced = 0;
    const limit = Math.min(e.size, ZIP_LIMITS.maxEntryBytes);
    const inflater = new Inflate((chunk) => {
      produced += chunk.length;
      inflatedTotal += chunk.length;
      if (produced > limit) {
        throw new ZipError('One part of this document unpacks to more than it claims (a "zip bomb" pattern), so it was refused.');
      }
      if (inflatedTotal > ZIP_LIMITS.maxTotalBytes) throw new ZipError('This document unpacks to more than 60 MB, so it was refused.');
      parts.push(chunk);
    });
    // Feed small slices so a hostile stream is stopped after a few MB of output, not after all of it.
    const STEP = 4096;
    try {
      if (data.length === 0) inflater.push(new Uint8Array(0), true);
      for (let i = 0; i < data.length; i += STEP) inflater.push(data.subarray(i, i + STEP), i + STEP >= data.length);
    } catch (err) {
      if (err instanceof ZipError) throw err;
      throw new ZipError('This file is damaged: an internal file could not be unpacked.');
    }
    if (produced !== e.size) throw new ZipError('This file is damaged: an internal file has the wrong size.');
    const out = new Uint8Array(produced);
    let o = 0;
    for (const part of parts) {
      out.set(part, o);
      o += part.length;
    }
    return out;
  };

  return {
    entries,
    names: entries.map((e) => e.name),
    has: (name) => byName.has(name),
    read,
    readText: (name) => {
      const b = read(name);
      return b === undefined ? undefined : td.decode(b);
    },
  };
}

/** Read only the named entries (or those a predicate selects). */
export function readZipEntries(bytes: Uint8Array, select: string[] | ((name: string) => boolean)): Map<string, Uint8Array> {
  const zip = openZip(bytes);
  const want = Array.isArray(select) ? select.filter((n) => zip.has(n)) : zip.names.filter(select);
  const out = new Map<string, Uint8Array>();
  for (const name of want) out.set(name, zip.read(name)!);
  return out;
}
