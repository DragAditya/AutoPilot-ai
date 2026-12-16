import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { type MemoryHit, searchMemory } from '@/memory/search';
import { errorMessage } from '@/ui/format';
import { Badge, ICON, Input, LiveText, Spinner } from '@/ui/kit';
import { FactValue, categoryLabel } from './shared';

const KIND_LABEL: Record<MemoryHit['kind'], string> = { fact: 'Detail', entity: 'Thing', episode: 'Event', procedure: 'Instruction' };

/** The engine's `via` ("related to Acme", "about MCA", "mentions MCA") as a sentence. */
function whyMatched(via: string | undefined): string {
  if (!via) return 'Matches the words you typed';
  return /^(mentions|matches)\b/.test(via) ? `Found because it ${via}` : `Found because it is ${via}`;
}

export function SearchSection({ version, onOpenFact }: { version: number; onOpenFact: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [hits, setHits] = useState<MemoryHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    if (!debounced) {
      setHits([]);
      setError('');
      return;
    }
    let alive = true;
    setBusy(true);
    searchMemory(debounced, { limit: 20 }).then(
      (h) => {
        if (!alive) return;
        setHits(h);
        setError('');
        setBusy(false);
      },
      (e: unknown) => {
        if (!alive) return;
        setHits([]);
        setError(errorMessage(e, 'Search did not work.'));
        setBusy(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [debounced, version]);

  const status = !debounced ? '' : busy ? 'Searching' : error ? '' : hits.length ? `${hits.length} result${hits.length === 1 ? '' : 's'}` : `Nothing saved matches “${debounced}”.`;

  return (
    <section aria-label="Search memory" className="mb-10">
      <div className="relative max-w-xl">
        <Search {...ICON} aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-soft" />
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search your memory, for example “university” or “phone”"
          aria-label="Search your memory"
          className="pl-8"
        />
        {busy && <Spinner className="absolute top-1/2 right-2.5 -translate-y-1/2 text-ink-soft" />}
      </div>
      <LiveText className="mt-1.5">{status}</LiveText>
      {error && <LiveText tone="danger">{error}</LiveText>}
      {hits.length > 0 && (
        <ul className="mt-2 flex flex-col divide-y divide-line rounded-lg border border-line">
          {hits.map((h) => (
            <li key={`${h.kind}:${h.id}`} className="flex flex-col gap-1 px-3 py-2.5 text-[13px]">
              <div className="flex flex-wrap items-center gap-2">
                <Badge>{KIND_LABEL[h.kind]}</Badge>
                {h.kind === 'fact' && h.fact ? (
                  <button type="button" onClick={() => onOpenFact(h.id)} className="text-left font-medium text-ink hover:underline">
                    {h.title}
                  </button>
                ) : (
                  <span className="font-medium text-ink">{h.title}</span>
                )}
                {h.fact && <span className="text-xs text-ink-soft">{categoryLabel(h.fact.category)}</span>}
              </div>
              {h.kind === 'fact' && h.fact ? (
                <FactValue fact={h.fact} />
              ) : (
                h.text && <p className="line-clamp-2 break-words text-ink-soft">{h.text}</p>
              )}
              <p className="text-xs text-ink-soft">{whyMatched(h.via)}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
