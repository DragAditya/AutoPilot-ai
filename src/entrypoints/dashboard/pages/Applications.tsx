import { useMemo, useState } from 'react';
import { CircleAlert, Info, Lock, Plus } from 'lucide-react';
import { APPLICATION_STATUSES, type Application, type ApplicationStatus, applications, saveApplication, weeklySummary } from '@/apps/tracker';
import { documents } from '@/documents/model';
import { errorMessage, shortDate } from '@/ui/format';
import { useAsync, useStoreList, useStoreVersion, useVaultStatus } from '@/ui/hooks';
import { Button, Card, EmptyState, Field, Input, Notice, PageHeader, Section, Select, Spinner, TBody, TD, TH, THead, TR, Table, useToast } from '@/ui/kit';
import { ApplicationDetail } from './applications/ApplicationDetail';
import { ApplicationDialog } from './applications/ApplicationDialog';
import { FollowUp, SOURCE_TEXT, STATUS_LABEL } from './applications/shared';

type SortKey = 'updated' | 'applied' | 'followup';

/** Missing values always sort last. */
function byOptional(a: number | undefined, b: number | undefined, dir: 1 | -1): number {
  if (a === undefined && b === undefined) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  return (a - b) * dir;
}

export function ApplicationsPage() {
  const vault = useVaultStatus();
  const { items, loading, error } = useStoreList(applications);
  const docs = useStoreList(documents);
  const version = useStoreVersion(applications);
  const summary = useAsync(() => weeklySummary(), [version]);

  const [statusFilter, setStatusFilter] = useState<ApplicationStatus | 'all'>('all');
  const [sort, setSort] = useState<SortKey>('updated');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<{ app?: Application } | null>(null);
  const [editKey, setEditKey] = useState(0);
  const [viewId, setViewId] = useState<string | null>(null);

  const resumes = useMemo(() => docs.items.filter((d) => d.kind === 'resume'), [docs.items]);
  const viewing = viewId ? items.find((a) => a.id === viewId) : undefined;

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = items.filter(
      (a) =>
        (statusFilter === 'all' || a.status === statusFilter) &&
        (!q || [a.organization, a.position, a.source ?? '', a.notes].some((s) => s.toLowerCase().includes(q))),
    );
    return filtered.sort((a, b) => {
      if (sort === 'applied') return byOptional(a.appliedAt, b.appliedAt, -1) || b.updatedAt - a.updatedAt;
      if (sort === 'followup') return byOptional(a.followUpAt, b.followUpAt, 1) || b.updatedAt - a.updatedAt;
      return b.updatedAt - a.updatedAt;
    });
  }, [items, statusFilter, sort, query]);

  const openEditor = (app?: Application) => {
    setEditKey((k) => k + 1);
    setEditing({ app });
  };

  if (vault === 'locked') {
    return (
      <>
        <PageHeader title="Applications" />
        <Notice tone="neutral" icon={Lock} title="Your vault is locked">
          <p>Your applications are stored encrypted. Unlock your vault to see them.</p>
        </Notice>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Applications"
        description="Keep track of the jobs and programmes you have applied to: where each one stands, when to follow up, and which resume you sent."
        actions={
          items.length > 0 && (
            <Button variant="primary" icon={Plus} onClick={() => openEditor()}>
              Add application
            </Button>
          )
        }
      />

      <Notice tone="neutral" icon={Info} className="mb-8">
        <p>
          Statuses here are only what you recorded, or what was noted when AutoPilot filled in an application form for you. AutoPilot does not check company portals or
          your email, so it cannot know if something changed on their side.
        </p>
      </Notice>

      {loading ? (
        <div className="py-6 text-ink-soft">
          <Spinner label="Loading applications" />
        </div>
      ) : error ? (
        <Notice tone="danger" icon={CircleAlert} title="Your applications could not be read">
          <p>{error}</p>
        </Notice>
      ) : items.length === 0 ? (
        <EmptyState
          title="No applications yet"
          body="Add the applications you have sent so you can see where each one stands and when to follow up. When AutoPilot fills in an application form for you, it can record it here too."
          action={
            <Button variant="primary" icon={Plus} onClick={() => openEditor()}>
              Add application
            </Button>
          }
        />
      ) : (
        <>
          <Section title="This week">
            <Card aria-live="polite">
              {summary.loading && summary.data === undefined ? (
                <Spinner label="Loading the summary" />
              ) : summary.error ? (
                <p className="text-[13px] text-danger">{summary.error}</p>
              ) : (
                <pre className="font-sans text-[13px] leading-[1.55] whitespace-pre-wrap text-ink">{summary.data ?? ''}</pre>
              )}
            </Card>
          </Section>

          <Section title="All applications">
            <div className="mb-4 grid gap-3 sm:grid-cols-[1fr_auto_auto]">
              <Field label="Search" hideLabel>
                <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by organisation, position or notes" />
              </Field>
              <Field label="Status" hideLabel>
                <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as ApplicationStatus | 'all')} className="sm:w-40">
                  <option value="all">All statuses</option>
                  {APPLICATION_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Sort by" hideLabel>
                <Select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="sm:w-48">
                  <option value="updated">Recently changed</option>
                  <option value="applied">Applied date, newest first</option>
                  <option value="followup">Follow-up date, soonest first</option>
                </Select>
              </Field>
            </div>
            <p aria-live="polite" className="mb-2 text-xs text-ink-soft">
              {shown.length === items.length ? `${items.length} application${items.length === 1 ? '' : 's'}` : `Showing ${shown.length} of ${items.length}`}
            </p>
            {shown.length === 0 ? (
              <EmptyState title="Nothing matches" body="No applications match the search or status filter." />
            ) : (
              <Table label="Applications">
                <THead>
                  <TR>
                    <TH>Position</TH>
                    <TH>Organisation</TH>
                    <TH>Status</TH>
                    <TH>Applied</TH>
                    <TH>Follow up</TH>
                  </TR>
                </THead>
                <TBody>
                  {shown.map((a) => (
                    <ApplicationRow key={a.id} a={a} onOpen={() => setViewId(a.id)} />
                  ))}
                </TBody>
              </Table>
            )}
          </Section>
        </>
      )}

      {viewing && (
        <ApplicationDetail
          key={viewing.id}
          app={viewing}
          docs={docs.items}
          onClose={() => setViewId(null)}
          onEdit={() => {
            setViewId(null);
            openEditor(viewing);
          }}
        />
      )}
      {editing && (
        <ApplicationDialog
          key={editKey}
          existing={editing.app}
          resumes={resumes}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            if (editing.app) setViewId(saved.id);
          }}
        />
      )}
    </>
  );
}

function ApplicationRow({ a, onOpen }: { a: Application; onOpen: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const changeStatus = async (status: ApplicationStatus) => {
    if (status === a.status) return;
    setBusy(true);
    try {
      await saveApplication({ id: a.id, organization: a.organization, position: a.position, status, statusSource: 'user' });
      toast.show(`${a.position} at ${a.organization} is now marked as ${STATUS_LABEL[status].toLowerCase()}.`, 'ok');
    } catch (e) {
      toast.show(errorMessage(e, 'The status could not be changed.'), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <TR>
      <TD>
        <button type="button" onClick={onOpen} className="rounded text-left font-medium text-ink hover:text-accent">
          {a.position}
        </button>
      </TD>
      <TD className="text-ink-soft">{a.organization}</TD>
      <TD>
        <div className="flex flex-col items-start gap-1">
          <Select
            value={a.status}
            onChange={(e) => void changeStatus(e.target.value as ApplicationStatus)}
            disabled={busy}
            aria-label={`Status of ${a.position} at ${a.organization}`}
            className="h-7 w-36 text-xs"
          >
            {APPLICATION_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </Select>
          <span className="text-xs text-ink-faint">{SOURCE_TEXT[a.statusSource]}</span>
        </div>
      </TD>
      <TD className="whitespace-nowrap text-ink-soft">{a.appliedAt ? shortDate(a.appliedAt) : '—'}</TD>
      <TD className="whitespace-nowrap">
        <FollowUp a={a} />
      </TD>
    </TR>
  );
}
