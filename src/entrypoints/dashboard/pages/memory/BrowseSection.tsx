import { useMemo } from 'react';
import { CATEGORIES, type Entity, type Fact } from '@/memory/model';
import { cx } from '@/ui/kit';
import { FactBadges, FactValue, categoryLabel, entityTypeLabel } from './shared';

/** Facts shown when browsing: current ones, plus temporary ones that ran out (so they can be cleaned up). */
export function browsable(f: Fact): boolean {
  return f.status === 'active' || f.status === 'expired';
}

export function categoryCounts(facts: Fact[]): { id: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const f of facts) if (browsable(f)) counts.set(f.category, (counts.get(f.category) ?? 0) + 1);
  const known = CATEGORIES.filter((c) => counts.has(c));
  const custom = [...counts.keys()].filter((c) => !(CATEGORIES as readonly string[]).includes(c)).sort((a, b) => a.localeCompare(b));
  return [...known, ...custom].map((id) => ({ id, count: counts.get(id) ?? 0 }));
}

export function BrowseSection({
  facts,
  entities,
  category,
  onCategory,
  onOpen,
}: {
  facts: Fact[];
  entities: Entity[];
  category: string;
  onCategory: (c: string) => void;
  onOpen: (id: string) => void;
}) {
  const cats = useMemo(() => categoryCounts(facts), [facts]);
  const current = cats.some((c) => c.id === category) ? category : (cats[0]?.id ?? '');

  const groups = useMemo(() => {
    const entityById = new Map(entities.map((e) => [e.id, e]));
    const inCat = facts.filter((f) => browsable(f) && f.category === current).sort((a, b) => a.label.localeCompare(b.label));
    const user = inCat.filter((f) => !f.entityId || !entityById.has(f.entityId));
    const byEntity = new Map<string, Fact[]>();
    for (const f of inCat) {
      if (!f.entityId || !entityById.has(f.entityId)) continue;
      byEntity.set(f.entityId, [...(byEntity.get(f.entityId) ?? []), f]);
    }
    const entityGroups = [...byEntity.entries()]
      .map(([id, rows]) => ({ entity: entityById.get(id)!, rows }))
      .sort((a, b) => a.entity.name.localeCompare(b.entity.name));
    return { user, entityGroups };
  }, [facts, entities, current]);

  if (!cats.length) {
    return <p className="text-[13px] text-ink-soft">No confirmed details yet. Anything waiting for review is listed above.</p>;
  }

  return (
    <div className="grid gap-6 md:grid-cols-[200px_minmax(0,1fr)]">
      <nav aria-label="Categories">
        <ul className="flex flex-row flex-wrap gap-1 md:flex-col">
          {cats.map((c) => {
            const active = c.id === current;
            return (
              <li key={c.id}>
                <button
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onCategory(c.id)}
                  className={cx(
                    'flex h-8 w-full items-center justify-between gap-3 rounded-md px-2.5 text-left text-[13px] transition-colors duration-150 motion-reduce:transition-none',
                    active ? 'bg-raised font-medium text-ink' : 'text-ink-soft hover:bg-surface hover:text-ink',
                  )}
                >
                  <span className="truncate">{categoryLabel(c.id)}</span>
                  <span className="text-xs text-ink-soft tabular-nums">{c.count}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="flex min-w-0 flex-col gap-6">
        {groups.user.length > 0 && <FactGroup title="About you" rows={groups.user} onOpen={onOpen} />}
        {groups.entityGroups.map((g) => (
          <FactGroup key={g.entity.id} title={g.entity.name} kind={entityTypeLabel(g.entity.type)} rows={g.rows} onOpen={onOpen} />
        ))}
      </div>
    </div>
  );
}

function FactGroup({ title, kind, rows, onOpen }: { title: string; kind?: string; rows: Fact[]; onOpen: (id: string) => void }) {
  return (
    <section aria-label={kind ? `${title}, ${kind}` : title}>
      <h3 className="mb-2 flex items-baseline gap-2 text-[13px] font-semibold text-ink">
        <span className="min-w-0 break-words">{title}</span>
        {kind && <span className="text-xs font-normal text-ink-soft">{kind}</span>}
      </h3>
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {rows.map((f) => (
          <li key={f.id} className="grid gap-x-4 gap-y-1 px-3 py-2.5 text-[13px] sm:grid-cols-[minmax(140px,200px)_minmax(0,1fr)_auto] sm:items-start">
            <button type="button" onClick={() => onOpen(f.id)} className="min-w-0 text-left break-words text-ink-soft hover:text-ink hover:underline" aria-label={`${f.label}: open details`}>
              {f.label}
            </button>
            <FactValue fact={f} />
            <FactBadges fact={f} />
          </li>
        ))}
      </ul>
    </section>
  );
}
