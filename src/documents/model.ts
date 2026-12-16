import { type Base, Store } from '@/core/store';

/**
 * Documents the user has given AutoPilot: the parsed record, the original
 * file (encrypted at rest like every other row) and searchable text chunks.
 */

export const DOC_KINDS = [
  'resume',
  'certificate',
  'transcript',
  'identity',
  'offer_letter',
  'cover_letter',
  'job_description',
  'spreadsheet',
  'notes',
  'image',
  'other',
] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export interface DocumentRecord extends Base {
  /** Sanitised display name. Never used as a path. */
  name: string;
  mime: string;
  ext: string;
  size: number;
  /** sha256 of the original bytes, hex. */
  hash: string;
  kind: DocKind;
  sensitivity: 'personal' | 'sensitive';
  title: string;
  summary: string;
  textChars: number;
  pages?: number;
  status: 'parsed' | 'understood' | 'unreadable';
  /** Plain-language note on what went wrong or what is still missing. */
  error?: string;
  /** Id of the document this one supersedes. */
  versionOf?: string;
  isLatest: boolean;
  createdAt: number;
  extractedFactIds: string[];
  sourceId?: string;
  method: 'text' | 'vision' | 'none';
}

/** The original file, base64. Encrypted at rest by the Store like any other row. */
export interface BlobRecord extends Base {
  bytesB64: string;
}

export interface ChunkRecord extends Base {
  docId: string;
  index: number;
  text: string;
}

export const documents = new Store<DocumentRecord>('documents', ['hash', 'kind']);
export const blobs = new Store<BlobRecord>('blobs');
export const chunks = new Store<ChunkRecord>('chunks', ['docId']);

/** Largest slice of the original file kept in one blob row. */
export const BLOB_PART_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const CHUNK_SIZE = 1200;
export const CHUNK_OVERLAP = 150;

/** Blob row ids for a document: part 0 uses the document id itself, later parts `${id}:${n}`. */
export function blobPartIds(docId: string, size: number): string[] {
  const parts = Math.max(1, Math.ceil(size / BLOB_PART_BYTES));
  return Array.from({ length: parts }, (_, n) => (n === 0 ? docId : `${docId}:${n}`));
}

/** An error whose message is safe and meaningful to show the user as is. */
export class DocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentError';
  }
}
