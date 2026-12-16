import { z } from 'zod';
import { completeJson } from '@/ai/router';
import { audit } from '@/core/audit';
import { uid } from '@/core/crypto';
import { type Base, Store } from '@/core/store';

/**
 * Personal automations: "when X happens, do Y", written by the user in plain
 * words and stored as a small declarative rule they can read, switch off or
 * delete. A workflow can only start an agent task or show a notification;
 * the task it starts is marked as not user-initiated, so anything with a side
 * effect still stops and asks.
 */
export const triggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('page'), purpose: z.enum(['job_application', 'admission', 'registration', 'contact', 'survey', 'any']).default('any'), host: z.string().max(120).optional() }),
  z.object({ type: z.literal('schedule'), everyHours: z.number().int().min(1).max(24 * 30) }),
  z.object({ type: z.literal('document_added'), kind: z.string().max(40).optional() }),
  z.object({ type: z.literal('integration_failing') }),
]);

export const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ask_agent'), prompt: z.string().min(5).max(1500) }),
  z.object({ type: z.literal('notify'), message: z.string().min(2).max(300) }),
  z.object({ type: z.literal('application_summary') }),
]);

export const workflowDraftSchema = z.object({ name: z.string().min(2).max(80), trigger: triggerSchema, action: actionSchema });
export type WorkflowDraft = z.infer<typeof workflowDraftSchema>;

export interface Workflow extends Base, WorkflowDraft {
  /** The user's own words. */
  description: string;
  enabled: boolean;
  runs: number;
  lastRunAt?: number;
  lastResult?: string;
  createdAt: number;
}

export const workflows = new Store<Workflow>('workflows');

export type WorkflowEvent =
  | { type: 'page'; purpose: string; host: string; tabId: number }
  | { type: 'schedule'; now: number }
  | { type: 'document_added'; kind: string; name: string }
  | { type: 'integration_failing'; name: string; message: string };

/** Minimum gap between two runs of the same workflow, so a busy page cannot run up AI costs. */
export const MIN_GAP_MS = 10 * 60_000;

export function matches(w: Workflow, ev: WorkflowEvent, now = Date.now()): boolean {
  if (!w.enabled || w.trigger.type !== ev.type) return false;
  if (w.lastRunAt && now - w.lastRunAt < MIN_GAP_MS) return false;
  switch (w.trigger.type) {
    case 'page': {
      const e = ev as Extract<WorkflowEvent, { type: 'page' }>;
      if (w.trigger.purpose !== 'any' && w.trigger.purpose !== e.purpose) return false;
      return !w.trigger.host || e.host === w.trigger.host || e.host.endsWith(`.${w.trigger.host}`);
    }
    case 'schedule':
      return !w.lastRunAt || now - w.lastRunAt >= w.trigger.everyHours * 3600_000 - 60_000;
    case 'document_added': {
      const e = ev as Extract<WorkflowEvent, { type: 'document_added' }>;
      return !w.trigger.kind || w.trigger.kind === e.kind;
    }
    case 'integration_failing':
      return true;
  }
}

export async function dueWorkflows(ev: WorkflowEvent, now = Date.now()): Promise<Workflow[]> {
  let all: Workflow[] = [];
  try {
    all = await workflows.list();
  } catch {
    return [];
  }
  return all.filter((w) => matches(w, ev, now));
}

export async function markRun(id: string, result: string): Promise<void> {
  const w = await workflows.get(id);
  if (w) await workflows.put({ ...w, runs: w.runs + 1, lastRunAt: Date.now(), lastResult: result.slice(0, 300) });
}

/** Turn the user's sentence into a rule. Nothing is saved until they confirm it. */
export async function draftWorkflow(description: string): Promise<WorkflowDraft> {
  const system = `You turn a person's sentence into one automation rule for a browser assistant. Output JSON only.
Triggers: {"type":"page","purpose":"job_application|admission|registration|contact|survey|any","host":"optional site like example.com"} | {"type":"schedule","everyHours":number} | {"type":"document_added","kind":"optional: resume|certificate|transcript|identity"} | {"type":"integration_failing"}.
Actions: {"type":"ask_agent","prompt":"what the assistant should do, in plain words"} | {"type":"notify","message":"text"} | {"type":"application_summary"}.
"every week" is everyHours 168, "every day" is 24. The prompt must describe only what the person asked for; never add steps that submit, pay, send or delete.`;
  const { value } = await completeJson('classification', system, `Sentence: ${description.slice(0, 800)}\n\nReturn {"name","trigger","action"}.`, workflowDraftSchema);
  return value;
}

export async function saveWorkflow(draft: WorkflowDraft, description: string, id?: string): Promise<Workflow> {
  const parsed = workflowDraftSchema.parse(draft);
  const existing = id ? await workflows.get(id) : undefined;
  const w = await workflows.put({
    ...parsed,
    id: existing?.id ?? uid(),
    updatedAt: 0,
    createdAt: existing?.createdAt ?? Date.now(),
    description: description.slice(0, 800),
    enabled: existing?.enabled ?? true,
    runs: existing?.runs ?? 0,
    lastRunAt: existing?.lastRunAt,
    lastResult: existing?.lastResult,
  });
  await audit('workflow.saved', `Automation "${w.name}" saved`);
  return w;
}

export function describeWorkflow(w: WorkflowDraft): string {
  const t = w.trigger;
  const when =
    t.type === 'page'
      ? `When you open ${t.purpose === 'any' ? 'a page with a form' : `a ${t.purpose.replace('_', ' ')} page`}${t.host ? ` on ${t.host}` : ''}`
      : t.type === 'schedule'
        ? `Every ${t.everyHours % 168 === 0 ? `${t.everyHours / 168 === 1 ? 'week' : `${t.everyHours / 168} weeks`}` : t.everyHours % 24 === 0 ? `${t.everyHours / 24 === 1 ? 'day' : `${t.everyHours / 24} days`}` : `${t.everyHours} hours`}`
        : t.type === 'document_added'
          ? `When you add ${t.kind ? `a ${t.kind}` : 'a document'}`
          : 'When an integration stops working';
  const a = w.action;
  const then = a.type === 'ask_agent' ? `AutoPilot will: ${a.prompt}` : a.type === 'notify' ? `show a notification: "${a.message}"` : 'summarise your application activity';
  return `${when}, ${then}`;
}
