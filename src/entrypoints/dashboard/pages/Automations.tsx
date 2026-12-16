import { type FormEvent, useId, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, Pencil, Plus, ShieldCheck, Trash2, Wand2 } from 'lucide-react';
import { type Skill, allSkills, checkSkill, draftSkill, removeSkill, setSkillEnabled, skills, updateSkill } from '@/skills/skills';
import { type Workflow, type WorkflowDraft, describeWorkflow, draftWorkflow, saveWorkflow, workflowDraftSchema, workflows } from '@/workflows/workflows';
import { absoluteTime, errorMessage, normaliseHostname, plural, relativeTime } from '@/ui/format';
import { useAsync, useStoreList, useStoreVersion } from '@/ui/hooks';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  Input,
  LiveText,
  Notice,
  PageHeader,
  Section,
  Select,
  Spinner,
  Tabs,
  Textarea,
  Toggle,
  tabPanelProps,
  useToast,
} from '@/ui/kit';

type TabId = 'automations' | 'skills';

export function AutomationsPage() {
  const [tab, setTab] = useState<TabId>('automations');
  const idBase = useId();
  return (
    <>
      <PageHeader
        title="Automations"
        description="Rules that start AutoPilot for you when something happens, and skills: written know-how AutoPilot follows for certain kinds of requests."
      />
      <Tabs
        label="Automations and skills"
        idBase={idBase}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'automations', label: 'Automations' },
          { id: 'skills', label: 'Skills' },
        ]}
      />
      <div {...tabPanelProps(idBase, tab)} className="pt-6 focus-visible:outline-none">
        {tab === 'automations' ? <AutomationsTab /> : <SkillsTab />}
      </div>
    </>
  );
}

// =====================================================================================
// Automations
// =====================================================================================

const PURPOSES = [
  { value: 'any', label: 'Any page with a form' },
  { value: 'job_application', label: 'Job application' },
  { value: 'admission', label: 'Admission' },
  { value: 'registration', label: 'Registration or sign-up' },
  { value: 'contact', label: 'Contact form' },
  { value: 'survey', label: 'Survey' },
] as const;
type Purpose = (typeof PURPOSES)[number]['value'];

const DOC_KINDS = [
  { value: '', label: 'Any document' },
  { value: 'resume', label: 'Resume' },
  { value: 'certificate', label: 'Certificate' },
  { value: 'transcript', label: 'Transcript' },
  { value: 'identity', label: 'Identity document' },
];

type TriggerType = WorkflowDraft['trigger']['type'];
type ActionType = WorkflowDraft['action']['type'];

interface WorkflowForm {
  name: string;
  description: string;
  triggerType: TriggerType;
  purpose: Purpose;
  host: string;
  everyHours: string;
  kind: string;
  actionType: ActionType;
  prompt: string;
  message: string;
}

const EMPTY_FORM: WorkflowForm = {
  name: '',
  description: '',
  triggerType: 'page',
  purpose: 'any',
  host: '',
  everyHours: '24',
  kind: '',
  actionType: 'ask_agent',
  prompt: '',
  message: '',
};

function formFrom(d: WorkflowDraft, description: string): WorkflowForm {
  const f: WorkflowForm = { ...EMPTY_FORM, name: d.name, description, triggerType: d.trigger.type, actionType: d.action.type };
  if (d.trigger.type === 'page') {
    f.purpose = d.trigger.purpose;
    f.host = d.trigger.host ?? '';
  } else if (d.trigger.type === 'schedule') f.everyHours = String(d.trigger.everyHours);
  else if (d.trigger.type === 'document_added') f.kind = d.trigger.kind ?? '';
  if (d.action.type === 'ask_agent') f.prompt = d.action.prompt;
  else if (d.action.type === 'notify') f.message = d.action.message;
  return f;
}

/** Turn the form into a rule, or a sentence saying what is missing. */
function draftFrom(f: WorkflowForm): { draft: WorkflowDraft } | { error: string } {
  const name = f.name.trim();
  if (name.length < 2) return { error: 'Give the automation a name of at least 2 characters.' };
  let trigger: WorkflowDraft['trigger'];
  switch (f.triggerType) {
    case 'page': {
      let host: string | undefined;
      if (f.host.trim()) {
        const h = normaliseHostname(f.host);
        if (!h || h.startsWith('*.')) return { error: 'The site does not look like a website address. Try something like example.com, or leave it empty.' };
        host = h;
      }
      trigger = { type: 'page', purpose: f.purpose, ...(host ? { host } : {}) };
      break;
    }
    case 'schedule': {
      const n = Number(f.everyHours);
      if (!Number.isInteger(n) || n < 1 || n > 720) return { error: 'How often must be a whole number of hours between 1 and 720 (30 days).' };
      trigger = { type: 'schedule', everyHours: n };
      break;
    }
    case 'document_added':
      trigger = { type: 'document_added', ...(f.kind ? { kind: f.kind } : {}) };
      break;
    case 'integration_failing':
      trigger = { type: 'integration_failing' };
      break;
  }
  let action: WorkflowDraft['action'];
  switch (f.actionType) {
    case 'ask_agent': {
      const prompt = f.prompt.trim();
      if (prompt.length < 5) return { error: 'Write what AutoPilot should do, in at least a few words.' };
      if (prompt.length > 1500) return { error: 'What AutoPilot should do is too long. Keep it under 1,500 characters.' };
      action = { type: 'ask_agent', prompt };
      break;
    }
    case 'notify': {
      const message = f.message.trim();
      if (message.length < 2) return { error: 'Write the notification text.' };
      if (message.length > 300) return { error: 'The notification text is too long. Keep it under 300 characters.' };
      action = { type: 'notify', message };
      break;
    }
    case 'application_summary':
      action = { type: 'application_summary' };
      break;
  }
  const parsed = workflowDraftSchema.safeParse({ name: name.slice(0, 80), trigger, action });
  if (!parsed.success) return { error: 'Some of the details are not valid. Check each field and try again.' };
  return { draft: parsed.data };
}

type Editing = { form: WorkflowForm; id?: string; source: 'ai' | 'manual' | 'edit' } | null;

function AutomationsTab() {
  const { items, loading, error } = useStoreList(workflows);
  const [describe, setDescribe] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [editing, setEditing] = useState<Editing>(null);
  const [editKey, setEditKey] = useState(0);

  const list = useMemo(() => [...items].sort((a, b) => b.createdAt - a.createdAt), [items]);

  const open = (e: Editing) => {
    setEditKey((k) => k + 1);
    setEditing(e);
  };

  const onDraft = async (e: FormEvent) => {
    e.preventDefault();
    const text = describe.trim();
    if (!text) return;
    setDrafting(true);
    setDraftError('');
    try {
      const d = await draftWorkflow(text);
      open({ form: formFrom(d, text), source: 'ai' });
    } catch (err) {
      setDraftError(errorMessage(err, 'The draft could not be written.'));
    } finally {
      setDrafting(false);
    }
  };

  return (
    <>
      <Notice icon={ShieldCheck} className="mb-8 max-w-3xl">
        <p>
          An automation can do two things: start AutoPilot working on a request, or show you a notification. Anything that fills a form, clicks,
          sends or deletes still stops and asks you first, exactly as if you had asked yourself.
        </p>
      </Notice>

      <Section title="New automation" description="Write what you want in your own words. AutoPilot turns it into a rule you can read and change. Nothing is saved until you press Save.">
        <Card>
          <form onSubmit={onDraft} className="flex flex-col gap-3" noValidate>
            <Field label="Describe what should happen, in your own words" hint="Drafting uses your AI provider. You can also add an automation by hand.">
              <Textarea
                value={describe}
                onChange={(e) => setDescribe(e.target.value)}
                maxLength={800}
                placeholder="When I open a job application, get my latest resume ready"
              />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="primary" icon={Wand2} loading={drafting} disabled={!describe.trim()}>
                Draft it
              </Button>
              <Button icon={Plus} onClick={() => open({ form: { ...EMPTY_FORM, description: describe.trim() }, source: 'manual' })}>
                Add without AI
              </Button>
            </div>
            <LiveText tone={draftError ? 'danger' : 'neutral'}>
              {drafting ? 'Writing a draft…' : draftError ? `The draft could not be written: ${draftError} You can still add it by hand with "Add without AI".` : ''}
            </LiveText>
          </form>
        </Card>
        {editing && (
          <WorkflowEditor
            key={editKey}
            initial={editing.form}
            id={editing.id}
            source={editing.source}
            onDone={() => setEditing(null)}
          />
        )}
      </Section>

      <Section title="Your automations">
        {loading ? (
          <div className="py-6 text-ink-soft">
            <Spinner label="Loading automations" />
          </div>
        ) : error ? (
          <Notice tone="danger" icon={CircleAlert} title="Your automations could not be read">
            <p>{error}</p>
          </Notice>
        ) : list.length === 0 ? (
          <EmptyState title="No automations yet" body="Automations you save appear here. You can switch each one off, change it or delete it at any time." />
        ) : (
          <ul className="flex flex-col gap-2">
            {list.map((w) => (
              <WorkflowRow key={w.id} w={w} onEdit={() => open({ form: formFrom(w, w.description), id: w.id, source: 'edit' })} />
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function WorkflowEditor({ initial, id, source, onDone }: { initial: WorkflowForm; id?: string; source: 'ai' | 'manual' | 'edit'; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState<WorkflowForm>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof WorkflowForm>(k: K, v: WorkflowForm[K]) => setF((cur) => ({ ...cur, [k]: v }));
  const result = draftFrom(f);
  const preview = 'draft' in result ? describeWorkflow(result.draft) : null;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!('draft' in result)) return setError(result.error);
    setSaving(true);
    setError('');
    try {
      const w = await saveWorkflow(result.draft, f.description.trim() || preview || result.draft.name, id);
      toast.show(`Automation "${w.name}" saved.`, 'ok');
      onDone();
    } catch (err) {
      setError(errorMessage(err, 'The automation could not be saved.'));
    } finally {
      setSaving(false);
    }
  };

  const title = source === 'edit' ? 'Edit automation' : source === 'ai' ? 'Check the draft' : 'Add an automation';

  return (
    <Card className="mt-4 flex flex-col gap-5">
      <div>
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">
          {source === 'ai' ? 'This is what AutoPilot understood. Read it, change anything that is wrong, then save. It is not saved yet.' : 'Nothing is saved until you press Save.'}
        </p>
      </div>

      <div className="rounded-md border border-line bg-raised px-3 py-2.5" aria-live="polite">
        <p className="text-xs font-medium text-ink-soft">In plain words</p>
        <p className="mt-1 text-[13px] leading-[1.55] text-ink">{preview ?? 'Fill in the details below to see what this automation will do.'}</p>
      </div>

      <form onSubmit={save} noValidate className="flex flex-col gap-4">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Name">
            <Input value={f.name} onChange={(e) => set('name', e.target.value)} maxLength={80} placeholder="Resume ready for applications" />
          </Field>
          <Field label="Your words" aside="Optional" hint="Kept so you remember why you made it.">
            <Input value={f.description} onChange={(e) => set('description', e.target.value)} maxLength={800} />
          </Field>
        </div>

        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-[13px] font-semibold text-ink">When</legend>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Starts when">
              <Select value={f.triggerType} onChange={(e) => set('triggerType', e.target.value as TriggerType)}>
                <option value="page">I open a page with a form</option>
                <option value="schedule">On a schedule</option>
                <option value="document_added">I add a document</option>
                <option value="integration_failing">An integration stops working</option>
              </Select>
            </Field>
            {f.triggerType === 'page' && (
              <Field label="Kind of page">
                <Select value={f.purpose} onChange={(e) => set('purpose', e.target.value as Purpose)}>
                  {PURPOSES.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {f.triggerType === 'page' && (
              <Field label="Only on this site" aside="Optional" hint="Leave empty for any site.">
                <Input value={f.host} onChange={(e) => set('host', e.target.value)} placeholder="example.com" spellCheck={false} autoCapitalize="off" />
              </Field>
            )}
            {f.triggerType === 'schedule' && (
              <Field label="Every how many hours" hint="24 is once a day, 168 is once a week.">
                <Input type="number" min={1} max={720} step={1} value={f.everyHours} onChange={(e) => set('everyHours', e.target.value)} />
              </Field>
            )}
            {f.triggerType === 'document_added' && (
              <Field label="Kind of document">
                <Select value={f.kind} onChange={(e) => set('kind', e.target.value)}>
                  {DOC_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                  {f.kind && !DOC_KINDS.some((k) => k.value === f.kind) && <option value={f.kind}>{f.kind}</option>}
                </Select>
              </Field>
            )}
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-[13px] font-semibold text-ink">Then</legend>
          <Field label="What happens">
            <Select value={f.actionType} onChange={(e) => set('actionType', e.target.value as ActionType)} className="md:max-w-sm">
              <option value="ask_agent">AutoPilot starts working on a request</option>
              <option value="notify">Show a notification</option>
              <option value="application_summary">Summarise my application activity</option>
            </Select>
          </Field>
          {f.actionType === 'ask_agent' && (
            <Field label="What AutoPilot should do" hint="If this involves filling, clicking, sending or deleting, AutoPilot will stop and ask you first.">
              <Textarea value={f.prompt} onChange={(e) => set('prompt', e.target.value)} maxLength={1500} placeholder="Find my latest resume and have it ready to attach" />
            </Field>
          )}
          {f.actionType === 'notify' && (
            <Field label="Notification text">
              <Input value={f.message} onChange={(e) => set('message', e.target.value)} maxLength={300} />
            </Field>
          )}
        </fieldset>

        <LiveText tone="danger">{error}</LiveText>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" loading={saving}>
            Save
          </Button>
          <Button variant="ghost" onClick={onDone} disabled={saving}>
            {source === 'edit' ? 'Cancel' : 'Discard'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function WorkflowRow({ w, onEdit }: { w: Workflow; onEdit: () => void }) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const toggle = async (enabled: boolean) => {
    try {
      await workflows.put({ ...w, enabled });
    } catch (e) {
      toast.show(errorMessage(e), 'danger');
    }
  };
  return (
    <li>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-3xl">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-ink">{w.name}</h3>
              {!w.enabled && <Badge>Off</Badge>}
            </div>
            <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">{describeWorkflow(w)}</p>
          </div>
          <Toggle checked={w.enabled} onChange={toggle} ariaLabel={`Run ${w.name}`} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs leading-5 text-ink-soft">
            {w.runs === 0 ? (
              'Has not run yet'
            ) : (
              <>
                Ran {plural(w.runs, 'time')}
                {w.lastRunAt && (
                  <>
                    {' '}
                    · last{' '}
                    <time dateTime={new Date(w.lastRunAt).toISOString()} title={absoluteTime(w.lastRunAt)}>
                      {relativeTime(w.lastRunAt)}
                    </time>
                  </>
                )}
                {w.lastResult && <> · {w.lastResult}</>}
              </>
            )}
          </p>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" icon={Pencil} onClick={onEdit}>
              Edit
            </Button>
            <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirm(true)}>
              Delete
            </Button>
          </div>
        </div>
      </Card>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Delete "${w.name}"?`}
        body={<p>It stops running and is removed. Tasks it already started are not affected.</p>}
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => workflows.remove(w.id)}
      />
    </li>
  );
}

// =====================================================================================
// Skills
// =====================================================================================

type ToolInfo = { name: string; description: string };
let toolsPromise: Promise<ToolInfo[]> | undefined;
/** The tool list is loaded only when needed, so the dashboard stays small. */
function loadTools(): Promise<ToolInfo[]> {
  toolsPromise ??= import('@/agent/tools').then(
    (m) => m.TOOLS.map((t) => ({ name: t.name, description: t.description })),
    (e: unknown) => {
      toolsPromise = undefined;
      throw e;
    },
  );
  return toolsPromise;
}

function SkillsTab() {
  const version = useStoreVersion(skills);
  const all = useAsync(() => allSkills(), [version]);
  const [creating, setCreating] = useState(false);
  const [createKey, setCreateKey] = useState(0);
  const list = all.data ?? [];
  const builtins = list.filter((s) => s.builtin);
  const mine = list.filter((s) => !s.builtin);

  return (
    <>
      <p className="mb-8 max-w-3xl text-[13px] leading-[1.55] text-ink-soft">
        A skill is a set of written instructions AutoPilot follows when a request matches it, for example how to fill a job application. It is
        plain text, never code: it can only use AutoPilot’s existing tools and it cannot skip any approval.
      </p>

      <Section
        title="Your skills"
        action={
          !creating && (
            <Button
              variant="primary"
              icon={Plus}
              onClick={() => {
                setCreateKey((k) => k + 1);
                setCreating(true);
              }}
            >
              New skill
            </Button>
          )
        }
      >
        {creating && <NewSkill key={createKey} onClose={() => setCreating(false)} />}
        {all.loading && !all.data ? (
          <div className="py-6 text-ink-soft">
            <Spinner label="Loading skills" />
          </div>
        ) : all.error ? (
          <Notice tone="danger" icon={CircleAlert} title="Skills could not be read">
            <p>{all.error}</p>
          </Notice>
        ) : mine.length === 0 ? (
          !creating && <EmptyState title="No skills of your own yet" body="Describe something you do often and AutoPilot will write a skill for it. New skills start switched off so you can read them first." />
        ) : (
          <ul className={creating ? 'mt-4 flex flex-col gap-2' : 'flex flex-col gap-2'}>
            {mine.map((s) => (
              <SkillRow key={s.id} s={s} />
            ))}
          </ul>
        )}
      </Section>

      <Section title="Built in" description="These come with AutoPilot. You can switch them off but not change them.">
        <ul className="flex flex-col gap-2">
          {builtins.map((s) => (
            <SkillRow key={s.id} s={s} />
          ))}
        </ul>
      </Section>
    </>
  );
}

function SkillRow({ s }: { s: Skill }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<{ example: string; selected: boolean }[] | null>(null);
  const [checkError, setCheckError] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const detailsId = useId();

  const toggle = async (enabled: boolean) => {
    try {
      await setSkillEnabled(s.id, enabled);
      if (enabled && s.status === 'draft') toast.show(`"${s.name}" is now on.`, 'ok');
    } catch (e) {
      toast.show(errorMessage(e), 'danger');
    }
  };

  const runCheck = async () => {
    setChecking(true);
    setCheckError('');
    try {
      setCheck(await checkSkill(s.id));
    } catch (e) {
      setCheck(null);
      setCheckError(errorMessage(e, 'The check could not run.'));
    } finally {
      setChecking(false);
    }
  };

  return (
    <li>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-3xl">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-ink">{s.name}</h3>
              <Badge>{s.builtin ? 'Built in' : 'Yours'}</Badge>
              <Badge>Version {s.version}</Badge>
              {s.status === 'draft' ? <Badge tone="warn">Draft</Badge> : <Badge tone="ok">Active</Badge>}
              {!s.enabled && <Badge>Off</Badge>}
            </div>
            <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">{s.description}</p>
            {s.status === 'draft' && !s.enabled && <p className="mt-1 text-xs leading-5 text-warn">Off until you have read the instructions and switched it on.</p>}
          </div>
          <Toggle checked={s.enabled} onChange={toggle} ariaLabel={`Use the ${s.name} skill`} />
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <Button size="sm" variant="ghost" icon={open ? ChevronDown : ChevronRight} aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide instructions' : 'Show instructions'}
          </Button>
          <Button size="sm" variant="ghost" onClick={runCheck} loading={checking}>
            Check
          </Button>
          {!s.builtin && (
            <>
              <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirm(true)}>
                Delete
              </Button>
            </>
          )}
        </div>

        <div aria-live="polite">
          {checkError && <p className="text-xs text-danger">{checkError}</p>}
          {check && (
            <div className="rounded-md border border-line bg-raised px-3 py-2.5 text-[13px]">
              {check.length === 0 ? (
                <p className="text-ink-soft">This skill has no example requests to check.</p>
              ) : (
                <>
                  <p className="text-xs font-medium text-ink-soft">Would each example request use this skill?</p>
                  <ul className="mt-1.5 flex flex-col gap-1">
                    {check.map((c) => (
                      <li key={c.example} className="flex items-baseline gap-2">
                        <Badge tone={c.selected ? 'ok' : 'warn'}>{c.selected ? 'Yes' : 'No'}</Badge>
                        <span className="min-w-0 text-ink">{c.example}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}
        </div>

        <div id={detailsId} hidden={!open}>
          {open && <SkillDetails s={s} />}
        </div>
      </Card>
      {editing && <SkillEditDialog s={s} onClose={() => setEditing(false)} />}
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Delete "${s.name}"?`}
        body={<p>AutoPilot will stop using it. This cannot be undone.</p>}
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => removeSkill(s.id)}
      />
    </li>
  );
}

function SkillDetails({ s }: { s: Pick<Skill, 'instructions' | 'tools' | 'triggers' | 'examples'> }) {
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3 text-[13px]">
      <div>
        <p className="text-xs font-medium text-ink-soft">Instructions</p>
        <p className="mt-1 whitespace-pre-wrap break-words leading-[1.55] text-ink">{s.instructions}</p>
      </div>
      <div>
        <p className="text-xs font-medium text-ink-soft">Tools it uses</p>
        {s.tools.length === 0 ? (
          <p className="mt-1 text-ink-soft">None listed.</p>
        ) : (
          <ul className="mt-1 flex flex-wrap gap-1.5">
            {s.tools.map((t) => (
              <li key={t} className="rounded border border-line px-1.5 py-0.5 font-mono text-xs text-ink">
                {t}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <p className="text-xs font-medium text-ink-soft">Used when a request mentions</p>
        <p className="mt-1 text-ink">{s.triggers.join(', ')}</p>
      </div>
      {s.examples.length > 0 && (
        <div>
          <p className="text-xs font-medium text-ink-soft">Example requests</p>
          <ul className="mt-1 list-disc pl-5 text-ink">
            {s.examples.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function NewSkill({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ skill: Skill; problems: string[] } | null>(null);

  const run = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const tools = await loadTools();
      setResult(await draftSkill(text.trim(), tools));
    } catch (err) {
      setError(errorMessage(err, 'The skill could not be written.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mb-4 flex flex-col gap-4">
      <div>
        <h3 className="text-sm font-semibold text-ink">New skill</h3>
        <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">
          Describe what the skill should help with. AutoPilot writes the instructions using your AI provider. A new skill is saved switched off, and
          stays off until you have read it and switched it on yourself.
        </p>
      </div>
      <form onSubmit={run} noValidate className="flex flex-col gap-3">
        <Field label="What should this skill help with?">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={1500} placeholder="Help me fill scholarship applications from my saved education details" />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" icon={Wand2} loading={busy} disabled={!text.trim()}>
            Draft it
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {result && !result.problems.length ? 'Done' : 'Cancel'}
          </Button>
        </div>
        <LiveText tone={error ? 'danger' : 'neutral'}>{busy ? 'Writing the skill…' : error ? `The skill could not be written: ${error}` : ''}</LiveText>
      </form>

      <div aria-live="polite">
        {result && (
          <div className="flex flex-col gap-3">
            {result.problems.length > 0 ? (
              <Notice tone="danger" icon={CircleAlert} title="This draft was not saved">
                <p>It breaks the rules for skills:</p>
                <ul className="mt-1 list-disc pl-5">
                  {result.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
                <p className="mt-1">Try describing it differently.</p>
              </Notice>
            ) : (
              <Notice tone="ok" title="Saved as a draft, switched off">
                <p>Read the instructions below. It does nothing until you switch it on in the list of your skills.</p>
              </Notice>
            )}
            <div className="rounded-md border border-line px-3 py-3">
              <p className="text-sm font-semibold text-ink">{result.skill.name}</p>
              <p className="mt-1 mb-3 text-[13px] leading-[1.55] text-ink-soft">{result.skill.description}</p>
              <SkillDetails s={result.skill} />
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

function SkillEditDialog({ s, onClose }: { s: Skill; onClose: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(s.name);
  const [description, setDescription] = useState(s.description);
  const [triggers, setTriggers] = useState(s.triggers.join(', '));
  const [instructions, setInstructions] = useState(s.instructions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    const trig = triggers
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (name.trim().length < 2) return setError('The name needs at least 2 characters.');
    if (description.trim().length < 5) return setError('The description needs at least 5 characters.');
    if (!trig.length) return setError('Add at least one word or phrase that should bring this skill in.');
    if (instructions.trim().length < 20) return setError('The instructions need at least 20 characters.');
    setBusy(true);
    setError('');
    try {
      const tools = await loadTools();
      await updateSkill(s.id, { name: name.trim().slice(0, 60), description: description.trim().slice(0, 240), triggers: trig.slice(0, 12), instructions: instructions.trim().slice(0, 4000) }, tools.map((t) => t.name));
      toast.show(`"${name.trim()}" saved.`, 'ok');
      onClose();
    } catch (e) {
      setError(errorMessage(e, 'The skill could not be saved.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      size="lg"
      title={`Edit "${s.name}"`}
      description="Saving creates a new version. The same rules apply: no skipping approvals, no secrets, no fixed web addresses."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} loading={busy}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </Field>
        <Field label="Description">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={240} />
        </Field>
        <Field label="Used when a request mentions" hint="Words or phrases, separated by commas.">
          <Input value={triggers} onChange={(e) => setTriggers(e.target.value)} />
        </Field>
        <Field label="Instructions">
          <Textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={4000} className="min-h-48" />
        </Field>
        <LiveText tone="danger">{error}</LiveText>
      </div>
    </Dialog>
  );
}
