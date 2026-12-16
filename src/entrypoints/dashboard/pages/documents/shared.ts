import type { DocKind, DocumentRecord } from '@/documents/model';
import { getDocumentBytes } from '@/documents/library';

export const KIND_LABEL: Record<DocKind, string> = {
  resume: 'Résumé',
  certificate: 'Certificate',
  transcript: 'Transcript or marksheet',
  identity: 'Identity document',
  offer_letter: 'Offer letter',
  cover_letter: 'Cover letter',
  job_description: 'Job description',
  spreadsheet: 'Spreadsheet',
  notes: 'Notes',
  image: 'Image',
  other: 'Other',
};

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export function displayName(doc: Pick<DocumentRecord, 'title' | 'name'>): string {
  return doc.title?.trim() || doc.name;
}

/** Decrypt the original and hand it to the browser as a download with its stored type. */
export async function downloadOriginal(doc: DocumentRecord): Promise<void> {
  const bytes = await getDocumentBytes(doc.id);
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: doc.mime || 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = doc.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const ACCEPT = '.pdf,.docx,.xlsx,.csv,.txt,.md,.json,.png,.jpg,.jpeg,.webp';
