import { useId, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, Play, Square, Trash2 } from 'lucide-react';
import { type Approval, type StepLog, type Task, type TaskStatus, approvals, tasks } from '@/agent/tasks';
import { requestHostAccess } from '@/core/net';
import { absoluteTime, errorMessage, hostOf, plural, relativeTime } from '@/ui/format';
import { useStoreList } from '@/ui/hooks';
import { send } from '@/ui/rpc';
import { Badge, Button, Card, ConfirmDialog, EmptyState, KeyValue, LiveText, Notice, PageHeader, Spinner, Tabs, type Tone, cx, tabPanelProps, useToast } from '@/ui/kit';

type TabId = 'active' | 'waiting' | 'finished' | 'failed';

const STATUS: Record<TaskStatus, { label: string; tone: Tone }> = {
  running: { label: 'Working', tone: 'accent' },
  waiting_approval: { label: 'Waiting for you', tone: 'warn' },
  paused: { label: 'Paused', tone: 'neutral' },
  interrupted: { label: 'Interrupted', tone: 'warn' },
  done: { label: 'Done', tone: 'ok' },
  cancelled: { label: 'Stopped', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
};

const TAB_OF: Record<TaskStatus, TabId> = {
  running: 'active',
  waiting_approval: 'active',
  paused: 'active',
  interrupted: 'active',
  done: 'finished',
  cancelled: 'finished',
  failed: 'failed',
};

const WEEK_MS = 7 * 86_400_000;
const FINAL: TaskStatus[] = ['done', 'failed', 'cancelled'];

function Time({ ts }: { ts: number }) {
  return (
    <time dateTime={new Date(ts).toISOString()} title={absoluteTime(ts)}>
      {relativeTime(ts)}
    </time>
  );
}

export function TasksPage() {
  const taskList = useStoreList(tasks);
  const approvalList = useStoreList(approvals);
  const [tab, setTab] = useState<TabId>('active');
  const [confirmClear, setConfirmClear] = useState(false);
  const idBase = useId();

  const sorted = useMemo(() => [...taskList.items].sort((a, b) => b.createdAt - a.createdAt), [taskList.items]);
  const byTab = useMemo(() => {
    const out: Record<Exclude<TabId, 'waiting'>, Task[]> = { active: [], finished: [], failed: [] };
    for (const t of sorted) {
      const k = TAB_OF[t.status];
      if (k !== 'waiting') out[k].push(t);
    }
    return out;
  }, [sorted]);
  const pending = useMemo(() => approvalList.items.filter((a) => a.status === 'pending').sort((a, b) => a.createdAt - b.createdAt), [approvalList.items]);
  const titles = useMemo(() => new Map(taskList.items.map((t) => [t.id, t.title])), [taskList.items]);

  const old = useMemo(() => {
    const cutoff = Date.now() - WEEK_MS;
    return taskList.items.filter((t) => FINAL.includes(t.status) && (t.finishedAt ?? t.updatedAt ?? t.createdAt) < cutoff);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskList.items, confirmClear]);

  const loading = taskList.loading || approvalList.loading;
  const error = taskList.error ?? approvalList.error;

  return (
    <>
      <PageHeader
        title="Agent tasks"
        description="What AutoPilot is working on, what is waiting for your answer, and what it has finished. Every step it took is listed."
        actions={
          <Button icon={Trash2} onClick={() => setConfirmClear(true)} disabled={loading}>
            Clear finished tasks older than 7 days
          </Button>
        }
      />
      <Tabs
        label="Task lists"
        idBase={idBase}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'active', label: 'Active', count: byTab.active.length },
          { id: 'waiting', label: 'Waiting for you', count: pending.length },
          { id: 'finished', label: 'Finished', count: byTab.finished.length },
          { id: 'failed', label: 'Failed', count: byTab.failed.length },
        ]}
      />
      <div {...tabPanelProps(idBase, tab)} className="pt-6 focus-visible:outline-none">
        {loading ? (
          <div className="py-6 text-ink-soft">
            <Spinner label="Loading tasks" />
          </div>
        ) : error ? (
          <Notice tone="danger" icon={CircleAlert} title="Tasks could not be read">
            <p>{error}</p>
          </Notice>
        ) : tab === 'waiting' ? (
          pending.length === 0 ? (
            <EmptyState title="Nothing is waiting for you" body="When AutoPilot needs your yes or no before it fills, clicks, sends or deletes something, the question appears here and in the side panel." />
          ) : (
            <ul className="flex flex-col gap-2">
              {pending.map((a) => (
                <ApprovalRow key={a.id} a={a} taskTitle={titles.get(a.taskId)} />
              ))}
            </ul>
          )
        ) : byTab[tab].length === 0 ? (
          <EmptyState
            title={tab === 'active' ? 'Nothing is running' : tab === 'finished' ? 'No finished tasks' : 'No failed tasks'}
            body={
              tab === 'active'
                ? 'Tasks start when you ask AutoPilot something in the side panel, or when one of your automations runs.'
                : tab === 'finished'
                  ? 'Tasks that completed or that you stopped appear here.'
                  : 'Tasks that could not be completed appear here with the reason.'
            }
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {byTab[tab].map((t) => (
              <TaskRow key={t.id} t={t} />
            ))}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title="Clear old tasks?"
        body={
          old.length === 0 ? (
            <p>There are no finished, failed or stopped tasks older than 7 days.</p>
          ) : (
            <p>{plural(old.length, 'finished, failed or stopped task')} older than 7 days will be removed with their step lists. Your conversations are kept.</p>
          )
        }
        confirmLabel={old.length === 0 ? 'Close' : 'Clear'}
        tone={old.length === 0 ? 'primary' : 'danger'}
        onConfirm={async () => {
          for (const t of old) await tasks.remove(t.id);
        }}
      />
    </>
  );
}

function TaskRow({ t }: { t: Task }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'stop' | 'resume' | null>(null);
  const stepsId = useId();
  const st = STATUS[t.status];
  const model = t.servedBy ?? t.model;
  const canStop = t.status === 'running' || t.status === 'waiting_approval' || t.status === 'paused' || t.status === 'interrupted';
  const canResume = t.status === 'paused' || t.status === 'interrupted';

  const act = async (kind: 'stop' | 'resume') => {
    setBusy(kind);
    try {
      await send(kind === 'stop' ? { type: 'agent.cancel', taskId: t.id } : { type: 'agent.resume', taskId: t.id });
      toast.show(kind === 'stop' ? 'Stopping the task.' : 'Resuming the task.', 'neutral');
    } catch (e) {
      toast.show(errorMessage(e), 'danger');
    } finally {
      setBusy(null);
    }
  };

  return (
    <li>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-3xl">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="min-w-0 text-sm font-semibold break-words text-ink">{t.title || 'Untitled task'}</h3>
              <Badge tone={st.tone}>{st.label}</Badge>
              {!t.userInitiated && <Badge>From an automation</Badge>}
            </div>
            <p className="mt-1 text-xs leading-5 text-ink-soft">
              Started <Time ts={t.createdAt} />
              {t.finishedAt && (
                <>
                  {' '}
                  · ended <Time ts={t.finishedAt} />
                </>
              )}
              {' · '}
              {model ? <span className="font-mono">{model}</span> : 'no model used yet'}
              {' · '}
              {plural(t.steps.length, 'step')}
              {t.origin && (
                <>
                  {' · '}
                  <span className="font-mono">{hostOf(t.origin)}</span>
                </>
              )}
            </p>
            {t.error && <p className="mt-1.5 text-[13px] leading-[1.55] text-danger">{t.error}</p>}
          </div>
          <div className="flex gap-1">
            {canResume && (
              <Button size="sm" icon={Play} onClick={() => void act('resume')} loading={busy === 'resume'} disabled={busy !== null}>
                Resume
              </Button>
            )}
            {canStop && (
              <Button size="sm" variant="danger" icon={Square} onClick={() => void act('stop')} loading={busy === 'stop'} disabled={busy !== null}>
                Stop
              </Button>
            )}
          </div>
        </div>
        {t.steps.length > 0 && (
          <div>
            <Button size="sm" variant="ghost" icon={open ? ChevronDown : ChevronRight} aria-expanded={open} aria-controls={stepsId} onClick={() => setOpen((o) => !o)}>
              {open ? 'Hide steps' : 'Show steps'}
            </Button>
            <div id={stepsId} hidden={!open}>
              {open && <StepList steps={t.steps} />}
            </div>
          </div>
        )}
      </Card>
    </li>
  );
}

const KIND_LABEL: Record<StepLog['kind'], string> = { model: 'AI', tool: 'Tool', approval: 'Approval', recovery: 'Recovery', note: 'Note' };

function StepList({ steps }: { steps: StepLog[] }) {
  return (
    <ol className="mt-2 flex flex-col divide-y divide-line rounded-md border border-line">
      {steps.map((s, i) => {
        const recovery = s.kind === 'recovery';
        return (
          <li key={i} className={cx('flex flex-col gap-1 px-3 py-2 text-[13px]', recovery && 'border-l-2 border-l-warn bg-warn/5')}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-6 text-xs text-ink-faint tabular-nums">{i + 1}</span>
              <Badge tone={recovery ? 'warn' : 'neutral'}>{recovery ? 'Recovery step' : KIND_LABEL[s.kind]}</Badge>
              <span className="min-w-0 flex-1 break-words text-ink">{s.title}</span>
              {s.ok === true && <Badge tone="ok">OK</Badge>}
              {s.ok === false && <Badge tone="danger">Failed</Badge>}
              <span className="text-xs text-ink-soft">
                <Time ts={s.at} />
              </span>
            </div>
            {s.detail && <p className="pl-8 text-xs leading-5 break-words whitespace-pre-wrap text-ink-soft">{s.detail}</p>}
          </li>
        );
      })}
    </ol>
  );
}

function ApprovalRow({ a, taskTitle }: { a: Approval; taskTitle?: string }) {
  const [busy, setBusy] = useState<'approve' | 'decline' | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: Tone }>({ text: '', tone: 'neutral' });

  const approve = async () => {
    setBusy('approve');
    setStatus({ text: '', tone: 'neutral' });
    try {
      // The browser only shows its permission prompt during a click, so ask first, before anything else is awaited.
      if (a.grantOrigin) {
        const granted = await requestHostAccess(a.grantOrigin);
        if (!granted) {
          setStatus({ text: `The browser did not get access to ${hostOf(a.grantOrigin)}, so nothing was approved. You can try again or decline.`, tone: 'danger' });
          return;
        }
      }
      await send({ type: 'agent.approve', approvalId: a.id, approved: true });
      setStatus({ text: 'Approved. AutoPilot is continuing.', tone: 'ok' });
    } catch (e) {
      setStatus({ text: errorMessage(e), tone: 'danger' });
    } finally {
      setBusy(null);
    }
  };

  const decline = async () => {
    setBusy('decline');
    setStatus({ text: '', tone: 'neutral' });
    try {
      await send({ type: 'agent.approve', approvalId: a.id, approved: false });
      setStatus({ text: 'Declined. Nothing was done.', tone: 'neutral' });
    } catch (e) {
      setStatus({ text: errorMessage(e), tone: 'danger' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <li>
      <Card className={cx('flex flex-col gap-3', a.severity === 'high' && 'border-danger/40')}>
        <div className="min-w-0 max-w-3xl">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold break-words text-ink">{a.title}</h3>
            {a.severity === 'high' && <Badge tone="danger">Check carefully</Badge>}
          </div>
          <p className="mt-1 text-[13px] leading-[1.55] break-words text-ink-soft">{a.reason}</p>
          <p className="mt-1 text-xs leading-5 text-ink-soft">
            {taskTitle ? <>For the task “{taskTitle}” · </> : null}asked <Time ts={a.createdAt} />
          </p>
        </div>
        {a.details.length > 0 && (
          <KeyValue
            className="rounded-md border border-line bg-raised px-3 py-2.5"
            items={a.details.map((d) => ({ label: d.label, value: <span className="break-words whitespace-pre-wrap">{d.value}</span> }))}
          />
        )}
        {a.grantOrigin && !a.secretFor && (
          <p className="text-xs leading-5 text-ink-soft">
            Approving also asks your browser to let AutoPilot reach <span className="font-mono text-ink">{hostOf(a.grantOrigin)}</span>.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {a.secretFor ? (
            <p className="text-[13px] text-ink">Open the side panel to enter this key.</p>
          ) : (
            <Button variant="primary" onClick={() => void approve()} loading={busy === 'approve'} disabled={busy !== null}>
              Approve
            </Button>
          )}
          <Button onClick={() => void decline()} loading={busy === 'decline'} disabled={busy !== null}>
            Decline
          </Button>
        </div>
        <LiveText tone={status.tone}>{status.text}</LiveText>
      </Card>
    </li>
  );
}
