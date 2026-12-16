import { useState } from 'react';
import { Download, Eye, GitCompare, Trash2 } from 'lucide-react';
import { type DocumentComparison, compareDocuments, getDocumentText, removeDocument } from '@/documents/library';
import type { DocumentRecord } from '@/documents/model';
import { absoluteTime, errorMessage, formatNumber, plural, shortDate } from '@/ui/format';
import { useAsync } from '@/ui/hooks';
import { Badge, Button, ConfirmDialog, Dialog, Field, KeyValue, LiveText, Notice, Select, Spinner, useToast } from '@/ui/kit';
import { KIND_LABEL, displayName, downloadOriginal, formatSize } from './shared';

type Open = { what: 'details' | 'compare' | 'remove'; doc: DocumentRecord } | null;

function StatusBadge({ doc }: { doc: DocumentRecord }) {
  if (doc.status === 'understood') return <Badge tone="ok">Understood</Badge>;
  if (doc.status === 'unreadable') return <Badge tone="danger">Unreadable</Badge>;
  return <Badge>Stored, not read yet</Badge>;
}

export function DocumentList({ docs, allDocs, showOlder }: { docs: DocumentRecord[]; allDocs: DocumentRecord[]; showOlder: boolean }) {
  const toast = useToast();
  const [open, setOpen] = useState<Open>(null);
  const [downloading, setDownloading] = useState('');
  const [forgetFacts, setForgetFacts] = useState(false);
  const byId = new Map(allDocs.map((d) => [d.id, d]));

  const download = async (doc: DocumentRecord) => {
    setDownloading(doc.id);
    try {
      await downloadOriginal(doc);
    } catch (e) {
      toast.show(`${doc.name}: ${errorMessage(e, 'The original could not be opened.')}`, 'danger');
    } finally {
      setDownloading('');
    }
  };

  return (
    <>
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {docs.map((doc) => {
          const prev = doc.versionOf ? byId.get(doc.versionOf) : undefined;
          return (
            <li key={doc.id} className="flex flex-col gap-2 px-4 py-3 text-[13px]">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 break-words font-medium text-ink">{displayName(doc)}</span>
                    {showOlder && (doc.isLatest ? <Badge tone="accent">Latest version</Badge> : <Badge>Older version</Badge>)}
                  </p>
                  <p className="mt-0.5 text-xs text-ink-soft">
                    {doc.title && doc.title !== doc.name && <span className="break-all">{doc.name} · </span>}
                    {KIND_LABEL[doc.kind]} · {formatSize(doc.size)} ·{' '}
                    <time dateTime={new Date(doc.createdAt).toISOString()} title={absoluteTime(doc.createdAt)}>
                      added {shortDate(doc.createdAt)}
                    </time>
                    {prev && <> · replaces “{displayName(prev)}”</>}
                  </p>
                </div>
                <span className="flex flex-wrap items-center gap-1">
                  <StatusBadge doc={doc} />
                  <Badge tone={doc.sensitivity === 'sensitive' ? 'warn' : 'neutral'}>{doc.sensitivity === 'sensitive' ? 'Sensitive' : 'Personal'}</Badge>
                </span>
              </div>
              {doc.status !== 'understood' && doc.error && <p className="text-xs leading-5 text-ink-soft">{doc.error}</p>}
              <div className="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" icon={Eye} onClick={() => setOpen({ what: 'details', doc })}>
                  View details
                </Button>
                <Button size="sm" variant="ghost" icon={Download} loading={downloading === doc.id} onClick={() => void download(doc)}>
                  Download original
                </Button>
                <Button size="sm" variant="ghost" icon={GitCompare} disabled={allDocs.length < 2} onClick={() => setOpen({ what: 'compare', doc })}>
                  Compare
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Trash2}
                  className="ml-auto hover:text-danger"
                  onClick={() => {
                    setForgetFacts(false);
                    setOpen({ what: 'remove', doc });
                  }}
                >
                  Remove
                </Button>
              </div>
            </li>
          );
        })}
      </ul>

      {open?.what === 'details' && <DetailsDialog doc={open.doc} onClose={() => setOpen(null)} />}
      {open?.what === 'compare' && <CompareDialog doc={open.doc} allDocs={allDocs} onClose={() => setOpen(null)} />}
      <ConfirmDialog
        open={open?.what === 'remove'}
        onClose={() => setOpen(null)}
        title={open ? `Remove ${displayName(open.doc)}?` : 'Remove document?'}
        tone="danger"
        confirmLabel="Remove"
        body={
          <>
            <p>The original file and its text are deleted from this device. Details you already confirmed in Memory stay unless you tick the box below.</p>
            <label className="flex items-start gap-2 text-ink">
              <input type="checkbox" checked={forgetFacts} onChange={(e) => setForgetFacts(e.target.checked)} className="mt-[3px] size-3.5 accent-[var(--color-accent)]" />
              <span>Also forget details that only came from this document</span>
            </label>
          </>
        }
        onConfirm={async () => {
          if (!open) return;
          const { removedFacts } = await removeDocument(open.doc.id, { forgetFacts });
          toast.show(forgetFacts ? `Removed ${open.doc.name} and forgot ${plural(removedFacts, 'detail')}.` : `Removed ${open.doc.name}.`);
        }}
      />
    </>
  );
}

const PREVIEW_CHARS = 20_000;

function DetailsDialog({ doc, onClose }: { doc: DocumentRecord; onClose: () => void }) {
  const text = useAsync(() => getDocumentText(doc.id), [doc.id]);
  const found = doc.extractedFactIds.length;
  const full = text.data ?? '';
  return (
    <Dialog open onClose={onClose} size="lg" title={displayName(doc)} description={doc.name !== displayName(doc) ? doc.name : undefined} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <div className="flex flex-col gap-5 text-[13px]">
        <KeyValue
          items={[
            { label: 'Kind', value: KIND_LABEL[doc.kind] },
            { label: 'Status', value: <span className="flex flex-wrap items-center gap-2"><StatusBadge doc={doc} />{doc.status !== 'understood' && doc.error && <span className="text-ink-soft">{doc.error}</span>}</span> },
            { label: 'Size', value: `${formatSize(doc.size)}${doc.pages ? `, ${plural(doc.pages, 'page')}` : ''}` },
            { label: 'Added', value: absoluteTime(doc.createdAt) },
            { label: 'Read by', value: doc.method === 'vision' ? 'Image reading' : doc.method === 'text' ? 'Text extraction' : 'Not read' },
            {
              label: 'Details found',
              value:
                doc.status === 'understood' ? (
                  <span>
                    {plural(found, 'detail')}
                    {found > 0 && (
                      <>
                        {' · '}
                        <a href="#/memory" className="underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                          Review in Memory
                        </a>
                      </>
                    )}
                  </span>
                ) : (
                  <span className="text-ink-soft">None yet: the document has not been understood.</span>
                ),
            },
          ]}
        />
        <div>
          <h3 className="mb-1.5 text-[13px] font-semibold text-ink">Summary</h3>
          {doc.summary ? <p className="whitespace-pre-wrap break-words text-ink">{doc.summary}</p> : <p className="text-ink-soft">No summary yet. One is written when an AI provider reads the document.</p>}
        </div>
        <div>
          <h3 className="mb-1.5 text-[13px] font-semibold text-ink">Text found in the document</h3>
          {text.loading ? (
            <Spinner label="Loading the text" className="text-ink-soft" />
          ) : text.error ? (
            <Notice tone="danger">{text.error}</Notice>
          ) : !full ? (
            <p className="text-ink-soft">{doc.method === 'vision' ? 'This is an image; there is no extracted text to show.' : 'No text was found.'}</p>
          ) : (
            <>
              <div tabIndex={0} aria-label="Document text" className="max-h-80 overflow-y-auto rounded-md border border-line bg-raised px-3 py-2.5 leading-[1.55] break-words whitespace-pre-wrap text-ink">
                {full.slice(0, PREVIEW_CHARS)}
              </div>
              {full.length > PREVIEW_CHARS && (
                <p className="mt-1 text-xs text-ink-soft">
                  Showing the first {formatNumber(PREVIEW_CHARS)} of {formatNumber(full.length)} characters. Download the original to see all of it.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function CompareDialog({ doc, allDocs, onClose }: { doc: DocumentRecord; allDocs: DocumentRecord[]; onClose: () => void }) {
  const others = allDocs.filter((d) => d.id !== doc.id);
  const suggested = (doc.versionOf && others.find((d) => d.id === doc.versionOf)) || others.find((d) => d.versionOf === doc.id) || others[0];
  const [otherId, setOtherId] = useState(suggested?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ older: DocumentRecord; newer: DocumentRecord; cmp: DocumentComparison } | null>(null);

  const run = async () => {
    const other = others.find((d) => d.id === otherId);
    if (!other) return;
    const [older, newer] = other.createdAt <= doc.createdAt ? [other, doc] : [doc, other];
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult({ older, newer, cmp: await compareDocuments(older.id, newer.id) });
    } catch (e) {
      setError(errorMessage(e, 'The comparison did not work.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} size="lg" busy={busy} title={`Compare ${displayName(doc)}`} description="Compares the text line by line. Formatting and images are not compared." footer={<Button onClick={onClose}>Close</Button>}>
      <div className="flex flex-col gap-4 text-[13px]">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Compare with" className="min-w-0 flex-1">
            <Select value={otherId} onChange={(e) => { setOtherId(e.target.value); setResult(null); }}>
              {others.map((d) => (
                <option key={d.id} value={d.id}>
                  {displayName(d)} ({shortDate(d.createdAt)}{d.isLatest ? '' : ', older version'})
                </option>
              ))}
            </Select>
          </Field>
          <Button variant="primary" onClick={() => void run()} loading={busy} disabled={!otherId}>
            Compare
          </Button>
        </div>
        <LiveText tone="danger">{error}</LiveText>
        <div aria-live="polite">
          {result && (
            <div className="flex flex-col gap-4">
              <p className="text-ink">{result.cmp.summary}</p>
              <p className="text-xs text-ink-soft">
                “Added” means in {displayName(result.newer)} ({shortDate(result.newer.createdAt)}) but not in {displayName(result.older)} ({shortDate(result.older.createdAt)}).
              </p>
              <LineList title="Added" lines={result.cmp.added} empty="No lines added." />
              <LineList title="Removed" lines={result.cmp.removed} empty="No lines removed." />
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function LineList({ title, lines, empty }: { title: string; lines: string[]; empty: string }) {
  return (
    <div>
      <h3 className="mb-1.5 text-[13px] font-semibold text-ink">
        {title}
        {lines.length > 0 && <span className="ml-2 text-xs font-normal text-ink-soft tabular-nums">{lines.length >= 50 ? 'first 50' : lines.length}</span>}
      </h3>
      {lines.length === 0 ? (
        <p className="text-ink-soft">{empty}</p>
      ) : (
        <ul tabIndex={0} aria-label={`${title} lines`} className="max-h-56 overflow-y-auto rounded-md border border-line divide-y divide-line">
          {lines.map((l, i) => (
            <li key={i} className="px-3 py-1.5 break-words text-ink">
              {l}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
