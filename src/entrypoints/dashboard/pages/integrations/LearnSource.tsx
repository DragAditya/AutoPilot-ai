import { type DragEvent, useId, useRef, useState } from 'react';
import { Check, CircleAlert, Square } from 'lucide-react';
import { Button, Field, ICON, Input, Notice, Spinner, Textarea, cx } from '@/ui/kit';
import { type Learner, URL_INPUT, checkDocsUrl } from './useLearn';
import { openExternal } from './shared';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FILE_TYPES = '.json,.yaml,.yml,application/json';

export const SOURCE_LABEL_TEXT = 'Paste a documentation link, an OpenAPI or Postman file, or a cURL example';

/**
 * The box a person pastes into, plus live progress and failures. Once the
 * learner has a result, the parent shows it for review.
 */
export function LearnSource({
  learner,
  initial = '',
  placeholder,
  submitLabel = 'Understand this API',
}: {
  learner: Learner;
  initial?: string;
  placeholder?: string;
  submitLabel?: string;
}) {
  const [input, setInput] = useState(initial);
  const [fileNote, setFileNote] = useState('');
  const [dragging, setDragging] = useState(false);
  const [textMode, setTextMode] = useState<{ url: string } | null>(null);
  const [pageText, setPageText] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const progressId = useId();

  const text = input.trim();
  const isUrl = URL_INPUT.test(text);
  const urlCheck = isUrl ? checkDocsUrl(text) : null;
  const { busy, steps, failure } = learner;

  const readFile = async (file: File) => {
    if (file.size > MAX_FILE_BYTES) {
      setFileNote(`${file.name} is larger than 5 MB, so it was not read.`);
      return;
    }
    try {
      const content = await file.text();
      setInput(content);
      setFileNote(`Read ${file.name}.`);
    } catch {
      setFileNote(`${file.name} could not be read.`);
    }
  };

  const onDrop = (e: DragEvent<HTMLTextAreaElement>) => {
    const file = e.dataTransfer.files[0];
    setDragging(false);
    if (!file) return;
    e.preventDefault();
    void readFile(file);
  };

  const submit = () => {
    setFileNote('');
    void learner.run(input);
  };

  const submitText = () => {
    if (!textMode) return;
    void learner.runText(pageText, textMode.url);
  };

  return (
    <div className="flex flex-col gap-4">
      {!textMode ? (
        <>
          <Field
            label={SOURCE_LABEL_TEXT}
            hint={
              <>
                You can also drop a .json file onto the box, or{' '}
                <button type="button" className="text-ink underline underline-offset-2 hover:text-accent" onClick={() => fileRef.current?.click()}>
                  choose a file
                </button>
                .
              </>
            }
          >
            <Textarea
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setFileNote('');
              }}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('Files')) {
                  e.preventDefault();
                  setDragging(true);
                }
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              placeholder={placeholder}
              spellCheck={false}
              disabled={busy}
              rows={isUrl || !text ? 3 : 8}
              className={cx('font-mono text-xs', dragging && 'border-accent')}
            />
          </Field>
          <input
            ref={fileRef}
            type="file"
            accept={FILE_TYPES}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void readFile(f);
              e.target.value = '';
            }}
          />
          {urlCheck && (
            <p className={cx('-mt-2 text-xs leading-5', urlCheck.ok ? 'text-ink-soft' : 'text-danger')}>
              {urlCheck.ok ? (
                <>
                  AutoPilot will read pages on <span className="font-mono text-ink">{urlCheck.origin}</span>. Your browser will ask you to allow this.
                </>
              ) : (
                urlCheck.reason
              )}
            </p>
          )}
          {fileNote && <p className="-mt-2 text-xs text-ink-soft">{fileNote}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={submit} loading={busy} disabled={!text || (urlCheck !== null && !urlCheck.ok)} aria-describedby={progressId}>
              {submitLabel}
            </Button>
            {busy && (
              <Button variant="ghost" icon={Square} onClick={learner.cancel}>
                Stop
              </Button>
            )}
          </div>
        </>
      ) : (
        <>
          <Notice tone="neutral" title="Paste the page text">
            <p>
              Open the documentation in a tab, select all the text on the page (Ctrl+A or Cmd+A), copy it, and paste it below. AutoPilot reads only what you paste.
            </p>
          </Notice>
          <Field label="Documentation link" hint="Used to check the result against the documentation. Nothing is fetched from it.">
            <Input value={textMode.url} onChange={(e) => setTextMode({ url: e.target.value })} spellCheck={false} className="font-mono" disabled={busy} />
          </Field>
          <Field label="Page text">
            <Textarea value={pageText} onChange={(e) => setPageText(e.target.value)} rows={10} disabled={busy} className="text-xs" />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={submitText} loading={busy} disabled={!pageText.trim() || !textMode.url.trim()} aria-describedby={progressId}>
              Understand this text
            </Button>
            {busy ? (
              <Button variant="ghost" icon={Square} onClick={learner.cancel}>
                Stop
              </Button>
            ) : (
              <Button
                variant="ghost"
                onClick={() => {
                  setTextMode(null);
                  learner.reset();
                }}
              >
                Back to the link
              </Button>
            )}
          </div>
        </>
      )}

      <div id={progressId} aria-live="polite" className="flex flex-col gap-3">
        {steps.length > 0 && (
          <ol className="flex flex-col gap-1 text-[13px]" aria-label="Progress">
            {steps.map((s, i) => {
              const current = busy && i === steps.length - 1;
              return (
                <li key={i} className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-ink-soft">
                    {current ? <Spinner /> : <Check {...ICON} size={14} aria-hidden="true" className="text-ok" />}
                  </span>
                  <span className="min-w-0">
                    <span className={current ? 'text-ink' : 'text-ink-soft'}>{s.step}</span>
                    {s.detail && <span className="ml-2 font-mono text-xs break-all text-ink-faint">{s.detail}</span>}
                  </span>
                </li>
              );
            })}
          </ol>
        )}

        {failure && failure.code === 'needs_rendered_text' ? (
          <Notice tone="warn" icon={CircleAlert} title="This page builds its content in the browser">
            <p>{failure.message}</p>
            <p className="mt-2">You have two options:</p>
            <ul className="mt-1 list-disc pl-5">
              <li>Paste the page text here. AutoPilot works it out from what you paste.</li>
              <li>Open the page, then open AutoPilot in the side panel and ask it to add this API. The side panel can read the page as your browser shows it.</li>
            </ul>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setTextMode({ url: failure.url ?? text });
                  setPageText('');
                  learner.reset();
                }}
              >
                Paste the page text
              </Button>
              {failure.url && (
                <Button size="sm" onClick={() => openExternal(failure.url!)}>
                  Open the page in a tab
                </Button>
              )}
            </div>
          </Notice>
        ) : failure ? (
          <Notice tone="danger" icon={CircleAlert} title="That did not work">
            <p>{failure.message}</p>
          </Notice>
        ) : null}
      </div>
    </div>
  );
}
