import { ArrowUp, Check, ChevronDown, ChevronRight, FileUp, LayoutDashboard, Pause, Play, Plus, ShieldAlert, Square, X } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PageState } from '@/agent/autofill';
import { type Approval, type StoredMessage, type Task, approvals, messages, onAgentEvent, tasks } from '@/agent/tasks';
import { providers } from '@/ai/registry';
import { requestHostAccess } from '@/core/net';
import { ingestFile } from '@/documents/library';
import { setCredential } from '@/integrations/registry';
import { AssistantText } from '@/ui/RichText';
import { errorMessage, hostOf } from '@/ui/format';
import { useSettings, useStoreList } from '@/ui/hooks';
import { Badge, Button, IconButton, ICON, Notice, PasswordInput, Spinner, cx, useToast } from '@/ui/kit';
import { openDashboard, send } from '@/ui/rpc';

const CONVERSATION_KEY = 'panel.conversation';

function useActiveTab(): number | undefined {
  const [tabId, setTabId] = useState<number>();
  useEffect(() => {
    const read = () => chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => setTabId(t?.id), () => undefined);
    void read();
    const onActivated = () => void read();
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.windows?.onFocusChanged?.addListener(onActivated);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.windows?.onFocusChanged?.removeListener(onActivated);
    };
  }, []);
  return tabId;
}

function usePageState(tabId: number | undefined): PageState | null {
  const [page, setPage] = useState<PageState | null>(null);
  useEffect(() => {
    if (tabId === undefined) return setPage(null);
    let alive = true;
    const read = () => send<PageState | null>({ type: 'ui.page_state', tabId }).then((p) => alive && setPage(p), () => alive && setPage(null));
    void read();
    const off = onAgentEvent((ev) => ev.type === 'page' && ev.tabId === tabId && void read());
    const onUpdated = (id: number, info: { status?: string }) => id === tabId && info.status === 'complete' && void read();
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      alive = false;
      off();
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, [tabId]);
  return page;
}

export function Panel() {
  const toastApi = useToast();
  const toast = useMemo(() => ({ error: (m: string) => toastApi.show(m, 'danger'), success: (m: string) => toastApi.show(m, 'ok'), info: (m: string) => toastApi.show(m, 'neutral') }), [toastApi]);
  const tabId = useActiveTab();
  const page = usePageState(tabId);
  const [settings, updateSettings] = useSettings();
  const providerList = useStoreList(providers);
  const allMessages = useStoreList(messages);
  const allTasks = useStoreList(tasks);
  const allApprovals = useStoreList(approvals);

  const [conversationId, setConversationId] = useState<string>();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [stream, setStream] = useState<{ taskId: string; text: string } | null>(null);
  const [filling, setFilling] = useState(false);
  const [uploading, setUploading] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void chrome.storage.session.get(CONVERSATION_KEY).then((v) => setConversationId(v[CONVERSATION_KEY] as string | undefined));
  }, []);

  useEffect(
    () =>
      onAgentEvent((ev) => {
        if (ev.type === 'delta' && ev.conversationId === conversationId) {
          setStream((s) => (s && s.taskId === ev.taskId ? { taskId: s.taskId, text: s.text + ev.text } : { taskId: ev.taskId, text: ev.text }));
        } else if (ev.type === 'task' && ['done', 'failed', 'cancelled'].includes(ev.status)) {
          setStream((s) => (s?.taskId === ev.taskId ? null : s));
        }
      }),
    [conversationId],
  );

  const thread = useMemo(() => allMessages.items.filter((m) => m.conversationId === conversationId).sort((a, b) => a.ts - b.ts), [allMessages.items, conversationId]);
  const activeTask = useMemo(
    () => allTasks.items.filter((t) => t.conversationId === conversationId && ['running', 'waiting_approval', 'paused', 'interrupted'].includes(t.status)).sort((a, b) => b.createdAt - a.createdAt)[0],
    [allTasks.items, conversationId],
  );
  const lastTask = useMemo(() => allTasks.items.filter((t) => t.conversationId === conversationId).sort((a, b) => b.createdAt - a.createdAt)[0], [allTasks.items, conversationId]);
  const pendingApprovals = useMemo(() => allApprovals.items.filter((a) => a.status === 'pending').sort((a, b) => a.createdAt - b.createdAt), [allApprovals.items]);

  // The model streams text before each tool call too; once a step lands, that preamble is already in the step list.
  useEffect(() => {
    if (activeTask?.pending) setStream(null);
  }, [activeTask?.pending]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [thread.length, stream?.text, pendingApprovals.length, activeTask?.steps.length]);

  const submit = useCallback(
    async (text: string) => {
      const value = text.trim();
      if (!value || sending) return;
      setSending(true);
      try {
        const res = await send<{ taskId: string; conversationId: string }>({ type: 'agent.start', text: value, conversationId, tabId });
        setConversationId(res.conversationId);
        await chrome.storage.session.set({ [CONVERSATION_KEY]: res.conversationId });
        setDraft('');
      } catch (e) {
        toast.error(errorMessage(e));
      } finally {
        setSending(false);
        composer.current?.focus();
      }
    },
    [conversationId, sending, tabId, toast],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit(draft);
    }
  };

  const newChat = async () => {
    setConversationId(undefined);
    setStream(null);
    await chrome.storage.session.remove(CONVERSATION_KEY);
    composer.current?.focus();
  };

  const quickFill = async () => {
    if (tabId === undefined) return;
    setFilling(true);
    try {
      const res = await send<{ ok: boolean; message: string }>({ type: 'ui.quick_fill', tabId });
      if (res.ok) toast.success(res.message);
      else toast.info(res.message);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setFilling(false);
    }
  };

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    for (const file of Array.from(files).slice(0, 5)) {
      setUploading(`Reading ${file.name}…`);
      try {
        const res = await ingestFile(file, { onProgress: (s) => setUploading(`${file.name}: ${s}`) });
        if (res.duplicateOf) toast.info(`${file.name} is already in your documents.`);
        else {
          toast.success(`${file.name} added. Anything it found is waiting for you to confirm in Memory.`);
          void send({ type: 'workflow.event', event: { type: 'document_added', kind: res.doc.kind, name: res.doc.name } }).catch(() => undefined);
        }
      } catch (e) {
        toast.error(`${file.name}: ${errorMessage(e)}`);
      }
    }
    setUploading('');
    if (fileInput.current) fileInput.current.value = '';
  };

  const hasProvider = providerList.items.some((p) => p.enabled && p.model);
  const formFields = page ? Object.values(page.frames).reduce((n, f) => n + f.fields, 0) : 0;
  const busy = !!activeTask;
  const empty = !thread.length && !busy;

  return (
    <div className="flex h-full flex-col bg-bg">
      <header className="flex items-center gap-2 border-b border-line px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold text-ink">AutoPilot</p>
          <p className="truncate text-[12px] text-ink-faint" aria-live="polite">
            {page ? `${hostOf(page.url)}${formFields ? ` · ${formFields} form fields` : ''}` : 'No page attached'}
          </p>
        </div>
        {settings && (
          <IconButton
            icon={settings.paused ? Play : Pause}
            label={settings.paused ? 'Resume the agent' : 'Pause the agent'}
            onClick={() => void updateSettings({ paused: !settings.paused })}
          />
        )}
        <IconButton icon={Plus} label="New conversation" onClick={() => void newChat()} />
        <IconButton icon={LayoutDashboard} label="Open dashboard" onClick={() => openDashboard()} />
      </header>

      {settings?.paused && (
        <div className="border-b border-line bg-surface px-3 py-2 text-[12px] text-warn" role="status">
          The agent is paused. Nothing will run until you resume it.
        </div>
      )}

      {page && (page.ready ?? 0) > 0 && !settings?.paused && (
        <div className="flex items-center gap-3 border-b border-line bg-surface px-3 py-2">
          <p className="min-w-0 flex-1 text-[12px] text-ink-soft">
            {page.ready} field{page.ready === 1 ? '' : 's'} on this page match your saved details.
          </p>
          <Button size="sm" variant="primary" loading={filling} onClick={() => void quickFill()}>
            Fill
          </Button>
        </div>
      )}

      <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4" aria-label="Conversation">
        {!providerList.loading && !hasProvider && (
          <Notice tone="warn" title="No AI provider yet" className="mb-4">
            <p>Chat needs a model to talk to. Add a Gemini key or any other provider. Filling forms from saved details works without one.</p>
            <Button size="sm" className="mt-2" onClick={() => openDashboard('providers')}>
              Set up a provider
            </Button>
          </Notice>
        )}

        {empty ? (
          <EmptyChat onPick={(t) => void submit(t)} hasForm={formFields > 0} disabled={!hasProvider} />
        ) : (
          <ol className="space-y-4">
            {thread.map((m) => (
              <MessageRow key={m.id} message={m} />
            ))}
          </ol>
        )}

        {busy && activeTask && <TaskProgress task={activeTask} streaming={stream?.taskId === activeTask.id ? stream.text : ''} />}
        {!busy && lastTask && lastTask.steps.length > 0 && thread.length > 0 && <StepList task={lastTask} collapsed />}

        {pendingApprovals.map((a) => (
          <ApprovalCard key={a.id} approval={a} />
        ))}
        <div ref={bottom} />
      </main>

      <footer className="border-t border-line p-3">
        {uploading && (
          <p className="mb-2 flex items-center gap-2 text-[12px] text-ink-soft" role="status">
            <Spinner /> {uploading}
          </p>
        )}
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void submit(draft);
          }}
          className="flex items-end gap-2 rounded-lg border border-line bg-surface p-2 focus-within:border-line-strong"
        >
          <input ref={fileInput} type="file" multiple hidden accept=".pdf,.docx,.xlsx,.csv,.txt,.md,.json,.png,.jpg,.jpeg,.webp" onChange={(e) => void onFiles(e.target.files)} />
          <IconButton icon={FileUp} label="Add a document to memory" onClick={() => fileInput.current?.click()} />
          <label htmlFor="composer" className="sr-only">
            Message AutoPilot
          </label>
          <textarea
            id="composer"
            ref={composer}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            rows={Math.min(6, Math.max(1, draft.split('\n').length))}
            maxLength={20000}
            placeholder={page && formFields ? 'Ask about this page, or say "fill this form"' : 'Ask, or tell me something to remember'}
            className="max-h-40 min-h-[28px] flex-1 resize-none bg-transparent py-1 text-[13px] leading-snug text-ink placeholder:text-ink-faint focus:outline-none"
          />
          {busy && activeTask ? (
            <IconButton icon={Square} label="Stop" variant="secondary" onClick={() => void send({ type: 'agent.cancel', taskId: activeTask.id }).catch((e) => toast.error(errorMessage(e)))} />
          ) : (
            <IconButton icon={ArrowUp} label="Send" variant="secondary" type="submit" disabled={!draft.trim() || sending} className="bg-accent text-accent-ink hover:bg-accent/90 border-transparent" />
          )}
        </form>
        <p className="mt-1.5 text-[11px] text-ink-faint">Submitting, paying and signing always ask you first.</p>
      </footer>
    </div>
  );
}

function EmptyChat({ onPick, hasForm, disabled }: { onPick: (text: string) => void; hasForm: boolean; disabled: boolean }) {
  const ideas = hasForm
    ? ['Fill this form from my saved details', 'What does this page need from me?', 'Which of my documents fit this application?']
    : ['What do you know about me?', 'Remember that I prefer remote roles', 'Integrate an API from its documentation link'];
  return (
    <div className="mx-auto mt-6 max-w-sm">
      <h2 className="text-[15px] font-semibold text-ink">What do you need?</h2>
      <p className="mt-1 text-[13px] text-ink-soft">
        Tell me things to remember, drop in a resume or certificate, or ask for help with the page you have open. Everything I learn is stored encrypted on this device.
      </p>
      <ul className="mt-4 space-y-1.5">
        {ideas.map((idea) => (
          <li key={idea}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPick(idea)}
              className="w-full rounded-md border border-line bg-surface px-3 py-2 text-left text-[13px] text-ink-soft transition-colors duration-150 hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
            >
              {idea}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function MessageRow({ message }: { message: StoredMessage }) {
  if (message.role === 'user') {
    return (
      <li className="flex justify-end">
        <div className="max-w-[88%] rounded-lg bg-raised px-3 py-2 text-[13px] whitespace-pre-wrap break-words text-ink">{message.text}</div>
      </li>
    );
  }
  if (message.role === 'note') {
    return (
      <li className="text-[12px] text-warn" role="status">
        {message.text}
      </li>
    );
  }
  return (
    <li className="text-[13px] text-ink-soft">
      <AssistantText text={message.text} />
      {message.servedBy && <p className="mt-1.5 text-[11px] text-ink-faint">{message.servedBy}</p>}
    </li>
  );
}

function TaskProgress({ task, streaming }: { task: Task; streaming: string }) {
  const label = task.status === 'waiting_approval' ? 'Waiting for you' : task.status === 'paused' ? 'Paused' : task.status === 'interrupted' ? 'Picking up where it stopped' : 'Working';
  return (
    <div className="mt-4" aria-live="polite">
      <StepList task={task} />
      {streaming && (
        <div className="mt-3 text-[13px] text-ink-soft">
          <AssistantText text={streaming} />
        </div>
      )}
      <p className="mt-3 flex items-center gap-2 text-[12px] text-ink-faint">
        {task.status === 'running' && <Spinner />}
        {label}
        {task.servedBy ? ` · ${task.servedBy}` : ''}
      </p>
    </div>
  );
}

function StepList({ task, collapsed = false }: { task: Task; collapsed?: boolean }) {
  const [open, setOpen] = useState(!collapsed);
  if (!task.steps.length) return null;
  const failed = task.steps.filter((s) => s.ok === false).length;
  return (
    <div className="mt-3 rounded-md border border-line">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink-faint hover:text-ink-soft">
        {open ? <ChevronDown {...ICON} size={14} aria-hidden="true" /> : <ChevronRight {...ICON} size={14} aria-hidden="true" />}
        {task.steps.length} step{task.steps.length === 1 ? '' : 's'}
        {failed ? ` · ${failed} did not work` : ''}
      </button>
      {open && (
        <ol className="space-y-1 border-t border-line px-2.5 py-2">
          {task.steps.map((s, i) => (
            <li key={`${s.at}-${i}`} className="flex gap-2 text-[12px]">
              <span className={cx('mt-[3px] shrink-0', s.ok === false ? 'text-danger' : s.ok ? 'text-ok' : 'text-ink-faint')} aria-hidden="true">
                {s.ok === false ? <X size={12} /> : s.ok ? <Check size={12} /> : <ChevronRight size={12} />}
              </span>
              <span className="min-w-0 text-ink-soft">
                <span className="sr-only">{s.ok === false ? 'Failed: ' : s.ok ? 'Done: ' : ''}</span>
                {s.title}
                {s.detail && <span className="block text-ink-faint">{s.detail}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function ApprovalCard({ approval }: { approval: Approval }) {
  const toastApi = useToast();
  const toast = { error: (m: string) => toastApi.show(m, 'danger') };
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState('');
  const high = approval.severity === 'high';

  const answer = async (approved: boolean) => {
    setBusy(true);
    try {
      if (approved && approval.grantOrigin) {
        // Must happen inside this click: the browser only shows its permission prompt for a user gesture.
        const granted = await requestHostAccess(approval.grantOrigin);
        if (!granted) {
          toast.error(`The browser did not allow access to ${hostOf(approval.grantOrigin)}, so this cannot continue.`);
          await send({ type: 'agent.approve', approvalId: approval.id, approved: false });
          return;
        }
      }
      if (approved && approval.secretFor) {
        const value = secret.trim();
        if (!value) {
          toast.error('Enter the key first.');
          return;
        }
        const basic = /^[^:\s]+:.+$/.test(value) && /username/.test(approval.secretFor.label);
        // Saved straight into the vault from this field. It is never sent to the worker's task or to a model.
        await setCredential(approval.secretFor.integrationId, basic ? { username: value.slice(0, value.indexOf(':')), password: value.slice(value.indexOf(':') + 1) } : value);
        setSecret('');
      }
      await send({ type: 'agent.approve', approvalId: approval.id, approved });
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={cx('mt-4 rounded-lg border bg-surface p-3', high ? 'border-warn/60' : 'border-line-strong')} aria-label="Approval needed" role="group">
      <div className="flex items-start gap-2">
        {high && <ShieldAlert {...ICON} className="mt-0.5 shrink-0 text-warn" aria-hidden="true" />}
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-ink">{approval.title}</p>
          <p className="mt-0.5 text-[12px] text-ink-soft">{approval.reason}</p>
        </div>
        {high && <Badge tone="warn">Needs your OK</Badge>}
      </div>
      {approval.details.length > 0 && (
        <dl className="mt-2.5 max-h-48 space-y-1 overflow-y-auto rounded-md border border-line bg-bg p-2">
          {approval.details.map((d, i) => (
            <div key={i} className="flex gap-2 text-[12px]">
              <dt className="w-2/5 shrink-0 truncate text-ink-faint">{d.label}</dt>
              <dd className="min-w-0 flex-1 break-words text-ink-soft">{d.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {approval.secretFor && (
        <div className="mt-2.5">
          <label htmlFor={`secret-${approval.id}`} className="mb-1 block text-[12px] text-ink-soft">
            {approval.secretFor.label}
          </label>
          <PasswordInput id={`secret-${approval.id}`} value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" placeholder="Paste it here" />
          <p className="mt-1 text-[11px] text-ink-faint">Stored encrypted in your vault. It is not shown to the AI and is not kept in the chat.</p>
        </div>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <Button size="sm" disabled={busy} onClick={() => void answer(false)}>
          {approval.secretFor ? 'Skip' : 'Decline'}
        </Button>
        <Button size="sm" variant="primary" loading={busy} onClick={() => void answer(true)}>
          {approval.secretFor ? 'Save key' : 'Approve'}
        </Button>
      </div>
    </section>
  );
}
