import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { type AuditEntry, type AuditLevel, readAudit } from '@/core/audit';
import { absoluteTime, relativeTime } from '@/ui/format';
import { useAsync, useInterval } from '@/ui/hooks';
import { Badge, Button, EmptyState, Notice, PageHeader, Spinner, Tabs, type Tone, tabPanelProps } from '@/ui/kit';

type Filter = 'all' | 'security' | 'warn';

const LEVEL: Record<AuditLevel, { label: string; tone: Tone }> = {
  info: { label: 'Info', tone: 'neutral' },
  warn: { label: 'Warning', tone: 'warn' },
  security: { label: 'Security', tone: 'accent' },
};

const PAGE = 200;

export function ActivityPage() {
  const [filter, setFilter] = useState<Filter>('all');
  const [limit, setLimit] = useState(PAGE);
  const [, setNow] = useState(Date.now());
  const audit = useAsync(() => readAudit(limit), [limit]);

  // Keep relative times fresh and pick up new events while the page is open.
  useInterval(() => {
    setNow(Date.now());
    audit.reload();
  }, 15_000);

  const all = audit.data ?? [];
  const shown = all.filter((e) => (filter === 'all' ? true : filter === 'security' ? e.level === 'security' : e.level === 'warn'));
  const counts = { all: all.length, security: all.filter((e) => e.level === 'security').length, warn: all.filter((e) => e.level === 'warn').length };

  return (
    <>
      <PageHeader
        title="Activity"
        description="A record of what AutoPilot did on this device: unlocks, settings changes, provider tests and requests it refused. Short summaries are kept even while the vault is locked; details are encrypted."
        actions={
          <Button icon={RefreshCw} onClick={audit.reload} loading={audit.loading && !!audit.data}>
            Refresh
          </Button>
        }
      />

      <Tabs
        idBase="activity"
        label="Filter activity"
        value={filter}
        onChange={setFilter}
        items={[
          { id: 'all', label: 'All', count: counts.all },
          { id: 'security', label: 'Security', count: counts.security },
          { id: 'warn', label: 'Warnings', count: counts.warn },
        ]}
      />

      <div {...tabPanelProps('activity', filter)} className="pt-4 outline-none">
        {audit.loading && !audit.data ? (
          <div className="py-6 text-ink-soft">
            <Spinner label="Loading activity" />
          </div>
        ) : audit.error ? (
          <Notice tone="danger" title="The activity trail could not be read">
            <p>{audit.error}</p>
          </Notice>
        ) : shown.length === 0 ? (
          <EmptyState
            title={filter === 'all' ? 'No activity yet' : filter === 'security' ? 'No security events' : 'No warnings'}
            body={
              filter === 'all'
                ? 'Events appear here as you use AutoPilot, for example when you unlock the vault or add a provider.'
                : `Nothing in the last ${all.length} events matched this filter.`
            }
          />
        ) : (
          <>
            <ol className="flex flex-col divide-y divide-line rounded-lg border border-line">
              {shown.map((e) => (
                <Row key={e.seq} entry={e} />
              ))}
            </ol>
            {all.length >= limit && (
              <Button variant="ghost" className="mt-3" onClick={() => setLimit((l) => l + PAGE)}>
                Show older events
              </Button>
            )}
          </>
        )}
      </div>
    </>
  );
}

function Row({ entry }: { entry: AuditEntry }) {
  const lvl = LEVEL[entry.level] ?? LEVEL.info;
  const hasDetails = entry.details !== undefined && entry.details !== null;
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Badge tone={lvl.tone}>{lvl.label}</Badge>
        <p className="min-w-0 flex-1 text-[13px] text-ink">{entry.summary}</p>
        <time dateTime={new Date(entry.ts).toISOString()} className="text-xs whitespace-nowrap text-ink-soft" title={absoluteTime(entry.ts)}>
          {relativeTime(entry.ts)} <span className="hidden sm:inline">· {absoluteTime(entry.ts)}</span>
        </time>
      </div>
      <p className="mt-1 font-mono text-[11px] text-ink-soft">{entry.kind}</p>
      {hasDetails && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-ink-soft hover:text-ink">Details</summary>
          <pre className="mt-2 max-h-64 overflow-auto rounded-md border border-line bg-bg p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-ink-soft">
            {safeJson(entry.details)}
          </pre>
        </details>
      )}
    </li>
  );
}

function safeJson(v: unknown): string {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
