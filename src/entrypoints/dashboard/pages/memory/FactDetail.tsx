import { type FormEvent, useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { editFact, factHistory, forgetFact } from '@/memory/facts';
import { type Entity, type Fact, type Sensitivity, type Source, classifySensitivity } from '@/memory/model';
import { absoluteTime, errorMessage, relativeTime, shortDate } from '@/ui/format';
import { useAsync } from '@/ui/hooks';
import { Button, ConfirmDialog, Dialog, Field, Input, KeyValue, LiveText, Notice, Select, Spinner, Textarea, useToast } from '@/ui/kit';
import {
  FactBadges,
  FactValue,
  SENSITIVITY_HINT,
  SENSITIVITY_LABEL,
  SENSITIVITY_RANK,
  SOURCE_KIND_LABEL,
  categoryLabel,
  confidencePhrase,
  entityTypeLabel,
} from './shared';

const STATUS_LABEL: Record<Fact['status'], string> = {
  active: 'In use',
  pending: 'Waiting for your review',
  conflict: 'Disagrees with a saved value; waiting for your review',
  superseded: 'Replaced by a newer value',
  expired: 'Expired',
};

export function FactDetail({
  factId,
  facts,
  entities,
  sources,
  version,
  onClose,
  onReplaced,
}: {
  factId: string;
  facts: Fact[];
  entities: Entity[];
  sources: Source[];
  version: number;
  onClose: () => void;
  onReplaced: (id: string) => void;
}) {
  const toast = useToast();
  const fact = facts.find((f) => f.id === factId);
  const entity = fact?.entityId ? entities.find((e) => e.id === fact.entityId) : undefined;
  const factSources = fact ? fact.sourceIds.map((id) => sources.find((s) => s.id === id)).filter((s): s is Source => !!s) : [];
  const history = useAsync(() => factHistory(factId), [factId, version]);
  const older = (history.data ?? []).filter((f) => f.id !== factId && f.createdAt <= (fact?.createdAt ?? Infinity));

  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState('');
  const [status, setStatus] = useState<{ tone: 'neutral' | 'ok' | 'danger'; text: string }>({ tone: 'neutral', text: '' });
  const [confirmForget, setConfirmForget] = useState(false);
  const [withHistory, setWithHistory] = useState(false);

  const startEdit = () => {
    if (!fact) return;
    setLabel(fact.label);
    setValue(fact.value);
    setEditing(true);
    setStatus({ tone: 'neutral', text: '' });
  };

  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!fact) return;
    setBusy('edit');
    setStatus({ tone: 'neutral', text: '' });
    try {
      const saved = await editFact(fact.id, { label, value });
      setEditing(false);
      setStatus({ tone: 'ok', text: saved.id !== fact.id ? 'Saved. The previous value is kept in the history below.' : 'Saved.' });
      if (saved.id !== fact.id) onReplaced(saved.id);
    } catch (err) {
      setStatus({ tone: 'danger', text: errorMessage(err, 'The change could not be saved.') });
    } finally {
      setBusy('');
    }
  };

  const floor: Sensitivity = fact ? classifySensitivity(fact.key, fact.label, fact.category) : 'public';

  const changeSensitivity = async (next: Sensitivity) => {
    if (!fact || next === fact.sensitivity) return;
    setBusy('sensitivity');
    setStatus({ tone: 'neutral', text: '' });
    try {
      const saved = await editFact(fact.id, { sensitivity: next });
      if (saved.sensitivity !== next) {
        setStatus({ tone: 'danger', text: `This detail stays ${SENSITIVITY_LABEL[saved.sensitivity].toLowerCase()}: details of this kind cannot be set lower.` });
      } else {
        setStatus({ tone: 'ok', text: `Now treated as ${SENSITIVITY_LABEL[next].toLowerCase()}.` });
      }
      if (saved.id !== fact.id) onReplaced(saved.id);
    } catch (err) {
      setStatus({ tone: 'danger', text: errorMessage(err, 'The change could not be saved.') });
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <Dialog open onClose={onClose} size="lg" busy={!!busy} title={fact ? fact.label : 'Detail'} description={fact ? `${categoryLabel(fact.category)}${entity ? ` · ${entity.name}, ${entityTypeLabel(entity.type)}` : ''}` : undefined}
        footer={
          fact && !editing ? (
            <>
              <Button variant="ghost" icon={Trash2} className="mr-auto hover:text-danger" onClick={() => { setWithHistory(false); setConfirmForget(true); }} disabled={!!busy}>
                Forget
              </Button>
              <Button icon={Pencil} onClick={startEdit} disabled={!!busy || fact.status === 'superseded'}>
                Edit
              </Button>
              <Button variant="primary" onClick={onClose} disabled={!!busy}>
                Done
              </Button>
            </>
          ) : undefined
        }
      >
        {!fact ? (
          <p className="text-[13px] text-ink-soft">This detail is no longer saved. It may have been forgotten or replaced.</p>
        ) : (
          <div className="flex flex-col gap-6 text-[13px]">
            {editing ? (
              <form onSubmit={saveEdit} className="flex flex-col gap-4">
                <Field label="Label">
                  <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={500} />
                </Field>
                <Field label="Value" hint="If you change the value, the old one is not deleted: it stays in this detail's history with the date it was replaced.">
                  <Textarea value={value} onChange={(e) => setValue(e.target.value)} rows={3} data-autofocus />
                </Field>
                <div className="flex gap-2">
                  <Button type="submit" variant="primary" loading={busy === 'edit'} disabled={!value.trim() || !label.trim()}>
                    Save
                  </Button>
                  <Button variant="ghost" onClick={() => setEditing(false)} disabled={!!busy}>
                    Cancel
                  </Button>
                </div>
              </form>
            ) : (
              <div className="rounded-md border border-line bg-raised px-3 py-2.5">
                <FactValue fact={fact} multiline />
              </div>
            )}

            <KeyValue
              items={[
                { label: 'Status', value: STATUS_LABEL[fact.status] },
                { label: 'Marked as', value: <FactBadges fact={fact} /> },
                { label: 'How sure', value: confidencePhrase(fact) },
                { label: 'Saved', value: <time dateTime={new Date(fact.createdAt).toISOString()} title={absoluteTime(fact.createdAt)}>{shortDate(fact.createdAt)} ({relativeTime(fact.createdAt)})</time> },
                { label: 'Last changed', value: <time dateTime={new Date(fact.updatedAt).toISOString()} title={absoluteTime(fact.updatedAt)}>{shortDate(fact.updatedAt)} ({relativeTime(fact.updatedAt)})</time> },
                ...(fact.validTo ? [{ label: fact.status === 'expired' ? 'Expired on' : 'Expires on', value: shortDate(fact.validTo) }] : []),
                ...(fact.note ? [{ label: 'Note', value: <span className="whitespace-pre-wrap break-words">{fact.note}</span> }] : []),
              ]}
            />

            <Field label="Sensitivity" hint={`${SENSITIVITY_HINT[fact.sensitivity]} Details like this one cannot go below ${SENSITIVITY_LABEL[floor].toLowerCase()}.`}>
              <Select value={fact.sensitivity} onChange={(e) => void changeSensitivity(e.target.value as Sensitivity)} disabled={!!busy || editing} className="sm:max-w-xs">
                {(['public', 'personal', 'sensitive'] as const).map((s) => (
                  <option key={s} value={s} disabled={SENSITIVITY_RANK[s] < SENSITIVITY_RANK[floor]}>
                    {SENSITIVITY_LABEL[s]}
                    {SENSITIVITY_RANK[s] < SENSITIVITY_RANK[floor] ? ' (not allowed for this detail)' : ''}
                  </option>
                ))}
              </Select>
            </Field>

            <LiveText tone={status.tone}>{status.text}</LiveText>

            <div>
              <h3 className="mb-2 text-[13px] font-semibold text-ink">Where it came from</h3>
              {factSources.length === 0 ? (
                <p className="text-ink-soft">The record of where this came from has been removed.</p>
              ) : (
                <ul className="flex flex-col divide-y divide-line rounded-md border border-line">
                  {factSources.map((s) => (
                    <li key={s.id} className="flex flex-col gap-0.5 px-3 py-2">
                      <p className="flex flex-wrap items-baseline gap-x-2">
                        <span className="text-xs text-ink-soft">{SOURCE_KIND_LABEL[s.kind]}</span>
                        {s.kind === 'document' && s.docId ? (
                          <a href="#/documents" className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                            {s.title}
                          </a>
                        ) : (
                          <span className="font-medium text-ink">{s.title}</span>
                        )}
                        <time className="text-xs text-ink-soft" dateTime={new Date(s.createdAt).toISOString()} title={absoluteTime(s.createdAt)}>
                          {shortDate(s.createdAt)}
                        </time>
                      </p>
                      {s.excerpt && <p className="break-words text-ink-soft">“{s.excerpt}”</p>}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="mb-2 text-[13px] font-semibold text-ink">History</h3>
              {history.loading && !history.data ? (
                <Spinner label="Loading history" className="text-ink-soft" />
              ) : history.error ? (
                <Notice tone="danger">{history.error}</Notice>
              ) : older.length === 0 ? (
                <p className="text-ink-soft">No earlier values. When this detail changes, the old value is listed here.</p>
              ) : (
                <ol className="flex flex-col divide-y divide-line rounded-md border border-line">
                  {older.map((h) => (
                    <li key={h.id} className="flex flex-col gap-0.5 px-3 py-2">
                      <FactValue fact={h} />
                      <p className="text-xs text-ink-soft">
                        Saved {shortDate(h.createdAt)}
                        {h.validTo ? `, replaced ${shortDate(h.validTo)}` : ''}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </div>
        )}
      </Dialog>

      {fact && (
        <ConfirmDialog
          open={confirmForget}
          onClose={() => setConfirmForget(false)}
          title={`Forget ${fact.label}?`}
          tone="danger"
          confirmLabel="Forget"
          body={
            <>
              <p>This deletes the detail from this device. AutoPilot will no longer use it.</p>
              {older.length > 0 && (
                <label className="flex items-start gap-2 text-ink">
                  <input type="checkbox" checked={withHistory} onChange={(e) => setWithHistory(e.target.checked)} className="mt-[3px] size-3.5 accent-[var(--color-accent)]" />
                  <span>Also delete its history ({older.length} earlier value{older.length === 1 ? '' : 's'})</span>
                </label>
              )}
            </>
          }
          onConfirm={async () => {
            await forgetFact(fact.id, { withHistory });
            toast.show(`Forgot ${fact.label}.`);
            onClose();
          }}
        />
      )}
    </>
  );
}
