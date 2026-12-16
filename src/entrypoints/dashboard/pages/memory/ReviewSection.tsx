import { type FormEvent, useState } from 'react';
import { Check, Pencil, X } from 'lucide-react';
import { confirmFact, editFact, rejectFact, resolveConflict } from '@/memory/facts';
import type { Entity, Fact, Source } from '@/memory/model';
import { errorMessage, relativeTime, absoluteTime } from '@/ui/format';
import { Button, Card, Field, LiveText, Section, Textarea, useToast } from '@/ui/kit';
import { FactBadges, FactValue, SOURCE_KIND_LABEL, categoryLabel, entityTypeLabel } from './shared';

export function ReviewSection({
  queue,
  facts,
  entities,
  sources,
  onOpen,
}: {
  queue: Fact[];
  facts: Fact[];
  entities: Entity[];
  sources: Source[];
  onOpen: (id: string) => void;
}) {
  if (!queue.length) return null;
  const byId = new Map(facts.map((f) => [f.id, f]));
  const entityById = new Map(entities.map((e) => [e.id, e]));
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  return (
    <Section
      title={`Needs your review (${queue.length})`}
      description="Details AutoPilot found but has not used yet. Nothing here is used to fill forms or answer questions until you decide. Nothing is decided for you."
    >
      <ul id="memory-review" className="flex flex-col gap-2">
        {queue.map((f) => (
          <ReviewItem
            key={f.id}
            fact={f}
            current={f.conflictsWith ? byId.get(f.conflictsWith) : undefined}
            entity={f.entityId ? entityById.get(f.entityId) : undefined}
            source={f.sourceIds.map((id) => sourceById.get(id)).find(Boolean)}
            onOpen={() => onOpen(f.id)}
          />
        ))}
      </ul>
    </Section>
  );
}

function ReviewItem({ fact, current, entity, source, onOpen }: { fact: Fact; current?: Fact; entity?: Entity; source?: Source; onOpen: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(fact.value);
  const isConflict = fact.status === 'conflict';

  const run = async (what: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(what);
    setError('');
    try {
      await fn();
      toast.show(done, 'ok');
    } catch (e) {
      setError(errorMessage(e));
      setBusy('');
    }
  };

  const saveEdit = (e: FormEvent) => {
    e.preventDefault();
    void run('edit', () => editFact(fact.id, { value: draft }), `Saved your correction to ${fact.label}.`);
  };

  return (
    <li>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs text-ink-soft">
              {categoryLabel(fact.category)}
              {entity && (
                <>
                  {' '}
                  · {entity.name}, {entityTypeLabel(entity.type)}
                </>
              )}
            </p>
            <button type="button" onClick={onOpen} className="text-left text-sm font-semibold text-ink hover:underline">
              {fact.label}
            </button>
          </div>
          <FactBadges fact={fact} />
        </div>

        {isConflict ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-md border border-line px-3 py-2 text-[13px]">
              <p className="mb-1 text-xs text-ink-soft">Saved now</p>
              {current ? <FactValue fact={current} /> : <span className="text-ink-soft">The saved value is no longer there.</span>}
            </div>
            <div className="rounded-md border border-accent/40 px-3 py-2 text-[13px]">
              <p className="mb-1 text-xs text-ink-soft">New</p>
              <FactValue fact={fact} />
            </div>
          </div>
        ) : editing ? (
          <form onSubmit={saveEdit} className="flex flex-col gap-2">
            <Field label="Correct value" hint="Saving makes this the value AutoPilot uses, marked as confirmed by you.">
              <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={2} data-autofocus />
            </Field>
            <div className="flex gap-2">
              <Button type="submit" size="sm" variant="primary" loading={busy === 'edit'} disabled={!draft.trim() || (!!busy && busy !== 'edit')}>
                Save and confirm
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setDraft(fact.value); }} disabled={!!busy}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="text-[13px]">
            <FactValue fact={fact} />
          </div>
        )}

        {source && (
          <p className="text-xs leading-5 text-ink-soft">
            From {SOURCE_KIND_LABEL[source.kind].toLowerCase()}: <span className="text-ink">{source.title}</span>
            {source.excerpt && <> · “{source.excerpt.slice(0, 160)}{source.excerpt.length > 160 ? '…' : ''}”</>} ·{' '}
            <time dateTime={new Date(fact.updatedAt).toISOString()} title={absoluteTime(fact.updatedAt)}>
              {relativeTime(fact.updatedAt)}
            </time>
          </p>
        )}

        {!editing && (
          <div className="flex flex-wrap gap-2 border-t border-line pt-3">
            {isConflict ? (
              <>
                <Button size="sm" variant="primary" loading={busy === 'new'} disabled={!!busy} onClick={() => void run('new', () => resolveConflict(fact.id, 'use_new'), `${fact.label} now uses the new value. The old one is kept in history.`)}>
                  Use new
                </Button>
                <Button size="sm" loading={busy === 'keep'} disabled={!!busy} onClick={() => void run('keep', () => resolveConflict(fact.id, 'keep_current'), `Kept the saved ${fact.label}.`)}>
                  Keep current
                </Button>
                <Button size="sm" variant="ghost" loading={busy === 'both'} disabled={!!busy} onClick={() => void run('both', () => resolveConflict(fact.id, 'keep_both'), `Kept both values for ${fact.label}.`)}>
                  Keep both
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" variant="primary" icon={Check} loading={busy === 'confirm'} disabled={!!busy} onClick={() => void run('confirm', () => confirmFact(fact.id), `Confirmed ${fact.label}.`)}>
                  Confirm
                </Button>
                <Button size="sm" icon={Pencil} disabled={!!busy} onClick={() => setEditing(true)}>
                  Edit
                </Button>
                <Button size="sm" variant="ghost" icon={X} loading={busy === 'discard'} disabled={!!busy} onClick={() => void run('discard', () => rejectFact(fact.id), `Discarded ${fact.label}.`)}>
                  Discard
                </Button>
              </>
            )}
          </div>
        )}
        <LiveText tone="danger">{error}</LiveText>
      </Card>
    </li>
  );
}

