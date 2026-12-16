import { useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { forgetEntity } from '@/memory/facts';
import { ENTITY_TYPES, type Entity, type Fact } from '@/memory/model';
import { neighbours } from '@/memory/search';
import { plural } from '@/ui/format';
import { useAsync } from '@/ui/hooks';
import { Button, ConfirmDialog, useToast } from '@/ui/kit';
import { edgeVerb, entityTypeLabel, withArticle } from './shared';

export function EntitiesSection({ entities, facts, version }: { entities: Entity[]; facts: Fact[]; version: number }) {
  const grouped = useMemo(() => {
    return ENTITY_TYPES.map((t) => ({ type: t, rows: entities.filter((e) => e.type === t).sort((a, b) => a.name.localeCompare(b.name)) })).filter((g) => g.rows.length);
  }, [entities]);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of facts) if (f.entityId && f.status === 'active') m.set(f.entityId, (m.get(f.entityId) ?? 0) + 1);
    return m;
  }, [facts]);

  if (!entities.length) {
    return (
      <p className="text-[13px] leading-[1.55] text-ink-soft">
        Nothing yet. Things such as degrees, employers and projects appear here when AutoPilot reads a document, or when you add a detail that belongs to something.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {grouped.map((g) => (
        <section key={g.type} aria-label={`${entityTypeLabel(g.type)} entries`}>
          <h3 className="mb-2 text-[13px] font-semibold text-ink">
            {entityTypeLabel(g.type).charAt(0).toUpperCase() + entityTypeLabel(g.type).slice(1)}
            <span className="ml-2 text-xs font-normal text-ink-soft tabular-nums">{g.rows.length}</span>
          </h3>
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {g.rows.map((e) => (
              <EntityRow key={e.id} entity={e} factCount={counts.get(e.id) ?? 0} version={version} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function EntityRow({ entity, factCount, version }: { entity: Entity; factCount: number; version: number }) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const near = useAsync(() => neighbours(entity.id, 1), [entity.id, version]);

  const relations = useMemo(() => {
    const data = near.data;
    if (!data) return [];
    const names = new Map(data.entities.map((e) => [e.id, e.name]));
    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    for (const edge of data.edges) {
      if (edge.from === entity.id) {
        const n = names.get(edge.to);
        if (n) outgoing.set(edge.type, [...(outgoing.get(edge.type) ?? []), n]);
      } else if (edge.to === entity.id) {
        const n = names.get(edge.from);
        if (n) incoming.set(edge.type, [...(incoming.get(edge.type) ?? []), n]);
      }
    }
    return [
      ...[...outgoing].map(([type, list]) => `${edgeVerb(type)} ${list.join(', ')}`),
      ...[...incoming].map(([type, list]) => `${list.join(', ')} ${edgeVerb(type)} it`),
    ];
  }, [near.data, entity.id]);

  return (
    <li className="flex flex-wrap items-start justify-between gap-3 px-3 py-2.5 text-[13px]">
      <div className="min-w-0 flex-1">
        <p className="break-words text-ink">
          <span className="font-medium">{entity.name}</span>
          <span className="text-ink-soft">, {withArticle(entityTypeLabel(entity.type))}</span>
          {relations.length > 0 && <span className="text-ink-soft">: {relations.join('; ')}</span>}
        </p>
        <p className="text-xs text-ink-soft">
          {plural(factCount, 'detail')}
          {entity.aliases.length > 0 && <> · also known as {entity.aliases.join(', ')}</>}
          {near.error && <span className="text-danger"> · {near.error}</span>}
        </p>
      </div>
      <Button size="sm" variant="ghost" icon={Trash2} className="hover:text-danger" onClick={() => setConfirm(true)}>
        Forget
      </Button>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Forget ${entity.name}?`}
        tone="danger"
        confirmLabel="Forget"
        body={
          <p>
            This deletes {entity.name}, {factCount ? `its ${plural(factCount, 'detail')} (and any history or waiting values)` : 'any details about it'} and its links to other things. It cannot be undone.
          </p>
        }
        onConfirm={async () => {
          await forgetEntity(entity.id);
          toast.show(`Forgot ${entity.name}.`);
        }}
      />
    </li>
  );
}
