import { type DragEvent, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, FilePlus, Upload, X } from 'lucide-react';
import { type IngestResult, ingestFile } from '@/documents/library';
import { errorMessage } from '@/ui/format';
import { send } from '@/ui/rpc';
import { Button, ICON, IconButton, Spinner, type Tone, cx } from '@/ui/kit';
import { ACCEPT, displayName, formatSize } from './shared';

interface QueueItem {
  key: number;
  name: string;
  size: number;
  state: 'waiting' | 'working' | 'done' | 'error';
  step: string;
  message: string;
  detail?: string;
  tone: Tone;
  reviewCount?: number;
}

function describe(res: IngestResult, fileName: string): Pick<QueueItem, 'message' | 'detail' | 'tone' | 'reviewCount'> {
  if (res.duplicateOf) {
    const as = res.duplicateOf.name !== fileName ? ` as “${res.duplicateOf.name}”` : '';
    return { message: `Already in your documents${as}. Nothing new was saved.`, tone: 'neutral' };
  }
  const message = res.supersedes ? `Added as a newer version of “${displayName(res.supersedes)}”.` : 'Added.';
  const doc = res.doc;
  if (doc.status === 'understood') {
    const waiting = (res.outcome?.pending ?? 0) + (res.outcome?.conflict ?? 0);
    return {
      message,
      tone: 'ok',
      reviewCount: waiting,
      detail: waiting ? undefined : 'Read and understood. It did not contain any new details to remember.',
    };
  }
  if (doc.status === 'unreadable') return { message, tone: 'warn', detail: `Stored, but it could not be read: ${doc.error ?? 'no readable content was found.'}` };
  return { message, tone: 'warn', detail: doc.error ?? 'Stored and searchable, but not read by an AI provider yet.' };
}

let nextKey = 1;

export function UploadPanel() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<QueueItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const running = useRef<Promise<void>>(Promise.resolve());

  const patch = (key: number, p: Partial<QueueItem>) => setItems((all) => all.map((it) => (it.key === key ? { ...it, ...p } : it)));

  const add = (list: FileList | File[] | null) => {
    const files = list ? Array.from(list) : [];
    if (!files.length) return;
    const queued = files.map((f) => ({ file: f, key: nextKey++ }));
    setItems((all) => [
      ...queued.map(({ file, key }) => ({ key, name: file.name, size: file.size, state: 'waiting' as const, step: 'Waiting', message: '', tone: 'neutral' as Tone })),
      ...all,
    ]);
    for (const { file, key } of queued) {
      running.current = running.current.then(async () => {
        patch(key, { state: 'working', step: 'Starting' });
        try {
          const res = await ingestFile(file, { onProgress: (s) => patch(key, { step: s }) });
          patch(key, { state: 'done', step: '', ...describe(res, file.name) });
          if (!res.duplicateOf) {
            void send({ type: 'workflow.event', event: { type: 'document_added', kind: res.doc.kind, name: res.doc.name.slice(0, 200) } }).catch(() => undefined);
          }
        } catch (e) {
          patch(key, { state: 'error', step: '', tone: 'danger', message: errorMessage(e, 'This file could not be added.') });
        }
      });
    }
    if (inputRef.current) inputRef.current.value = '';
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    add(e.dataTransfer.files);
  };

  const busy = items.some((i) => i.state === 'working' || i.state === 'waiting');

  return (
    <div className="flex flex-col gap-3">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
        className={cx(
          'flex flex-col items-start gap-3 rounded-lg border border-dashed px-5 py-6 transition-colors duration-150 motion-reduce:transition-none sm:flex-row sm:items-center sm:justify-between',
          dragging ? 'border-accent bg-accent/5' : 'border-line-strong',
        )}
      >
        <div className="flex min-w-0 items-start gap-3">
          <FilePlus {...ICON} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-soft" />
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-ink">{dragging ? 'Drop to add' : 'Drop files here, or choose them'}</p>
            <p className="text-xs leading-5 text-ink-soft">PDF, DOCX, XLSX, CSV, TXT, MD, JSON, PNG, JPG or WebP. Up to 25 MB each.</p>
          </div>
        </div>
        <input ref={inputRef} type="file" multiple accept={ACCEPT} className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => add(e.target.files)} />
        <Button icon={Upload} onClick={() => inputRef.current?.click()}>
          Choose files
        </Button>
      </div>

      {items.length > 0 && (
        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-ink-soft">This session's uploads</p>
            {!busy && (
              <Button size="sm" variant="ghost" onClick={() => setItems([])}>
                Clear list
              </Button>
            )}
          </div>
          <ul aria-live="polite" className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {items.map((it) => (
              <li key={it.key} className="flex items-start gap-3 px-3 py-2.5 text-[13px]">
                <span className="mt-0.5 shrink-0">
                  {it.state === 'working' || it.state === 'waiting' ? (
                    <Spinner className={it.state === 'waiting' ? 'text-ink-faint' : 'text-ink-soft'} />
                  ) : it.state === 'error' || it.tone === 'warn' ? (
                    <CircleAlert {...ICON} aria-hidden="true" className={it.state === 'error' ? 'text-danger' : 'text-warn'} />
                  ) : (
                    <CircleCheck {...ICON} aria-hidden="true" className={it.tone === 'ok' ? 'text-ok' : 'text-ink-soft'} />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-baseline gap-x-2">
                    <span className="min-w-0 break-all font-medium text-ink">{it.name}</span>
                    <span className="text-xs text-ink-soft">{formatSize(it.size)}</span>
                  </p>
                  {it.step && <p className="text-xs text-ink-soft">{it.step}</p>}
                  {it.message && <p className={cx(it.state === 'error' ? 'text-danger' : 'text-ink')}>{it.message}</p>}
                  {it.detail && <p className="text-xs leading-5 text-ink-soft">{it.detail}</p>}
                  {!!it.reviewCount && (
                    <p className="text-xs leading-5 text-ink-soft">
                      {it.reviewCount} detail{it.reviewCount === 1 ? '' : 's'} found, waiting for you to check.{' '}
                      <a href="#/memory" className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                        Review in Memory
                      </a>
                    </p>
                  )}
                </div>
                {(it.state === 'done' || it.state === 'error') && (
                  <IconButton size="sm" icon={X} label={`Remove ${it.name} from this list`} onClick={() => setItems((all) => all.filter((x) => x.key !== it.key))} />
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
