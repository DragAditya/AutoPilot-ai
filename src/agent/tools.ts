import { z } from 'zod';
import { providers } from '@/ai/registry';
import type { ToolDef } from '@/ai/types';
import { applications, APPLICATION_STATUSES, saveApplication } from '@/apps/tracker';
import type { FieldInfo } from '@/browser/protocol';
import type { Settings } from '@/core/settings';
import { documents } from '@/documents/model';
import { findRelevantDocuments, getDocumentBytes, getDocumentText } from '@/documents/library';
import { analyseJobFit } from '@/documents/resume';
import { callEndpoint } from '@/integrations/executor';
import { learnFromInput, learnFromText } from '@/integrations/learn';
import { integrations } from '@/integrations/model';
import { createIntegration, registerAsProvider, testIntegration, toolCatalogue } from '@/integrations/registry';
import { createSource, forgetCategory, forgetFact, proposeFact, reviewQueue, saveProcedure, upsertEntity } from '@/memory/facts';
import { CATEGORIES, ENTITY_TYPES, facts } from '@/memory/model';
import { catalogue, renderForModel, resolveRef, searchMemory } from '@/memory/search';
import { inspectUrl } from '@/core/net';
import { toB64 } from '@/core/crypto';
import { describeReport, executeFill, getPage, planFill, sendToTab, type FillPlan } from './autofill';
import { type ActionRequest, strictestClickKind } from './policy';
import { untrusted } from './prompt';
import type { ApprovalDetail, Task } from './tasks';

/**
 * Everything an agent can do. Each tool declares, in `prepare`, the action
 * it is about to take so the policy engine can rule on it before `run`.
 * Arguments come from a model and are validated like any untrusted input.
 */

export interface ToolContext {
  task: Task;
  settings: Settings;
  signal: AbortSignal;
  /** Patch the task (for example to switch provider). */
  update(patch: Partial<Task>): Promise<void>;
}

export interface Prepared {
  action: ActionRequest;
  title: string;
  details?: ApprovalDetail[];
  grantOrigin?: string;
  secretFor?: { integrationId: string; label: string };
  /** Work done while preparing, handed to `run` so it is not repeated. */
  data?: unknown;
}

export interface Tool<A = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  /** True when running it twice could do harm. Such a call is never blindly retried after an interruption. */
  sideEffect: boolean;
  prepare?(args: A, ctx: ToolContext): Promise<Prepared>;
  run(args: A, ctx: ToolContext, prepared?: Prepared): Promise<string>;
}

function tool<S extends z.ZodType>(def: {
  name: string;
  description: string;
  schema: S;
  sideEffect?: boolean;
  prepare?: (args: z.infer<S>, ctx: ToolContext) => Promise<Prepared>;
  run: (args: z.infer<S>, ctx: ToolContext, prepared?: Prepared) => Promise<string>;
}): Tool {
  return { sideEffect: false, ...def } as unknown as Tool;
}

function tabOf(ctx: ToolContext): number {
  if (ctx.task.tabId === undefined) throw new Error('There is no page attached to this conversation. Ask the user to open the page and try again.');
  return ctx.task.tabId;
}

async function originOf(ctx: ToolContext): Promise<string> {
  const page = await getPage(tabOf(ctx));
  if (page?.origin) return page.origin;
  try {
    const tab = await chrome.tabs.get(tabOf(ctx));
    return tab.url ? new URL(tab.url).origin : (ctx.task.origin ?? '');
  } catch {
    return ctx.task.origin ?? '';
  }
}

const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const TOOLS: Tool[] = [
  // --- Memory ---------------------------------------------------------------
  tool({
    name: 'memory_search',
    description: "Search what is saved about the user: profile, education, work, skills, documents, past applications, preferences. Follows relationships (for example skills used at an employer). Use before asking the user for something they may have told you already.",
    schema: z.object({ query: z.string().min(1).max(300), categories: z.array(z.string()).max(8).optional() }),
    run: async (a) => {
      const hits = await searchMemory(a.query, { limit: 14, categories: a.categories });
      return hits.length ? `Saved details matching "${a.query}":\n${renderForModel(hits, { maxChars: 6000 })}` : `Nothing saved matches "${a.query}".`;
    },
  }),
  tool({
    name: 'memory_remember',
    description: 'Save things the user just told you. mode "stated" for new information, "update" only when the user is correcting or replacing a saved value. Set temporary for passing or short-lived details. Never save guesses.',
    schema: z.object({
      mode: z.enum(['stated', 'update']),
      items: z
        .array(
          z.object({
            category: z.string().max(40).describe(`One of: ${CATEGORIES.join(', ')}`),
            label: z.string().min(1).max(120).describe('Short name, e.g. "MCA percentage"'),
            value: z.string().min(1).max(4000),
            entity: z.object({ type: z.enum(ENTITY_TYPES), name: z.string().min(1).max(160) }).optional().describe('The degree, employer, project etc. this detail belongs to'),
            temporary: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(20),
    }),
    prepare: async () => ({ action: { kind: 'remember', sensitivity: 'personal' }, title: 'Save to memory' }),
    run: async (a, ctx) => {
      const source = await createSource({ kind: 'chat', title: 'Told to AutoPilot in chat', conversationId: ctx.task.conversationId });
      const lines: string[] = [];
      for (const item of a.items) {
        const entity = item.entity ? await upsertEntity(item.entity, source.id) : undefined;
        const res = await proposeFact(
          { category: item.category, label: item.label, value: item.value, entityId: entity?.id, permanence: item.temporary ? 'temporary' : 'stable' },
          a.mode === 'update' ? 'user_update' : 'user_stated',
          source.id,
        );
        lines.push(
          res.outcome === 'conflict'
            ? `${item.label}: NOT saved as current. It disagrees with what is already saved, so it is waiting for the user to choose. Tell the user and ask which is right.`
            : `${item.label}: ${res.outcome === 'merged' ? 'already known' : res.outcome === 'superseded' ? 'updated (the old value is kept in history)' : 'saved'}.`,
        );
      }
      return lines.join('\n');
    },
  }),
  tool({
    name: 'memory_forget',
    description: 'Permanently delete saved details, by fact ids (from memory_search) or a whole category. The user is asked to confirm.',
    schema: z.object({ factIds: z.array(z.string()).max(50).optional(), category: z.string().max(40).optional() }),
    sideEffect: true,
    prepare: async (a) => {
      const details: ApprovalDetail[] = [];
      for (const id of a.factIds ?? []) {
        const f = await facts.get(id);
        if (f) details.push({ label: f.label, value: f.sensitivity === 'sensitive' ? 'hidden' : short(f.value) });
      }
      if (a.category) details.push({ label: 'Whole category', value: a.category });
      if (!details.length) throw new Error('Nothing matching was found to delete.');
      return { action: { kind: 'forget', scope: a.category ? 'category' : 'fact' }, title: 'Delete from memory', details };
    },
    run: async (a) => {
      let n = 0;
      for (const id of a.factIds ?? []) {
        if (await facts.get(id)) {
          await forgetFact(id);
          n++;
        }
      }
      if (a.category) n += await forgetCategory(a.category);
      return `Deleted ${n} saved detail${n === 1 ? '' : 's'}.`;
    },
  }),
  tool({
    name: 'memory_review',
    description: 'List details that were extracted or that conflict with saved ones and are waiting for the user to confirm.',
    schema: z.object({}),
    run: async () => {
      const q = await reviewQueue();
      if (!q.length) return 'Nothing is waiting for review.';
      return q.map((f) => `- ${f.label}: ${f.sensitivity === 'sensitive' ? `{{fact:${f.id}}}` : short(f.value, 120)} (${f.status}, id ${f.id})`).join('\n');
    },
  }),
  tool({
    name: 'remember_instruction',
    description: 'Save a standing instruction or preferred way of doing something, so it is followed next time without being repeated. Only when the user asks for it.',
    schema: z.object({ title: z.string().min(1).max(100), when: z.string().min(1).max(200), instruction: z.string().min(1).max(1500) }),
    run: async (a) => {
      await saveProcedure({ kind: 'instruction', title: a.title, when: a.when, body: a.instruction });
      return 'Saved. It will be applied when it is relevant.';
    },
  }),

  // --- The current page -------------------------------------------------------
  tool({
    name: 'page_info',
    description: 'Look at the page the user has open: what it is for, its form fields (with refs), and its buttons (with refs).',
    schema: z.object({}),
    prepare: async (_a, ctx) => ({ action: { kind: 'read_page', origin: await originOf(ctx) }, title: 'Read this page' }),
    run: async (_a, ctx) => {
      const tabId = tabOf(ctx);
      const [snap, outline] = await Promise.all([sendToTab(tabId, { type: 'snapshot' }), sendToTab(tabId, { type: 'outline' })]);
      const fields = snap.fields
        .filter((f) => f.visible)
        .slice(0, 80)
        .map((f: FieldInfo) => `[${f.ref}] ${f.label || f.name || '(no label)'} | ${f.kind}${f.required ? ' | required' : ''}${f.kind === 'password' || f.kind === 'file' ? '' : f.value ? ' | has a value' : ' | empty'}${f.options?.length ? ` | options: ${f.options.slice(0, 10).map((o) => o.label).join(' / ')}` : ''}`);
      const buttons = outline.clickables.slice(0, 40).map((c) => `[${c.ref}] ${short(c.text, 60)} | ${c.kind}`);
      const body = [
        `Title: ${snap.title}`,
        `Address: ${snap.url}`,
        `Looks like: ${snap.purpose.replace('_', ' ')}${snap.steps ? ` (step ${snap.steps.current} of ${snap.steps.total})` : ''}`,
        `Headings: ${outline.headings.slice(0, 15).map((h) => h.text).join(' > ') || 'none'}`,
        `Fields (${fields.length}):`,
        ...fields,
        `Buttons and links (${buttons.length}):`,
        ...buttons,
      ].join('\n');
      return untrusted('page', body, 14_000);
    },
  }),
  tool({
    name: 'page_read',
    description: 'Read the visible text of the page the user has open.',
    schema: z.object({ maxChars: z.number().int().min(500).max(20000).optional() }),
    prepare: async (_a, ctx) => ({ action: { kind: 'read_page', origin: await originOf(ctx) }, title: 'Read this page' }),
    run: async (a, ctx) => {
      const page = await sendToTab(tabOf(ctx), { type: 'read_page', maxChars: a.maxChars ?? 8000 });
      return untrusted('page text', `${page.title}\n${page.url}\n\n${page.text}`, 20_000);
    },
  }),
  tool({
    name: 'form_fill',
    description: "Fill the form on the current page from the user's saved details. Values are filled on the user's device; you do not supply them. Returns which fields were filled and verified, which failed, and which have no saved answer. Set includeSensitive only if the user wants ID numbers, salary and similar filled too (they will be asked to approve).",
    schema: z.object({ includeSensitive: z.boolean().optional() }),
    sideEffect: true,
    prepare: async (a, ctx) => {
      const plan = await planFill(tabOf(ctx), { useModel: true, signal: ctx.signal });
      const sensitive = a.includeSensitive ? plan.sensitive : [];
      return {
        action: { kind: 'fill', origin: plan.origin, fields: plan.total - (plan.sensitive.length - sensitive.length), sensitiveFields: sensitive.length },
        title: `Fill ${plan.total} field${plan.total === 1 ? '' : 's'}`,
        details: [
          { label: 'Site', value: plan.origin },
          ...plan.frames.flatMap((fr) => fr.matches.slice(0, 40).map((m) => {
            const field = fr.snapshot.fields.find((f) => f.ref === m.fieldRef);
            const entry = plan.catalogue.find((c) => c.ref === m.factRef);
            return { label: field?.label || 'Field', value: entry?.sensitivity === 'sensitive' ? `${entry.label} (sensitive)` : short(m.value, 60) };
          })),
        ],
        data: plan,
      };
    },
    run: async (a, ctx, prepared) => {
      const plan = (prepared?.data as FillPlan | undefined) ?? (await planFill(tabOf(ctx), { useModel: true, signal: ctx.signal }));
      if (!plan.frames.length) return 'There is no form on this page.';
      const report = await executeFill(tabOf(ctx), plan, { includeSensitive: !!a.includeSensitive });
      return describeReport(report);
    },
  }),
  tool({
    name: 'form_set',
    description: 'Set specific fields by ref (from page_info or form_fill). Give either a value the user stated, or factRef to use a saved detail (required for hidden values).',
    schema: z.object({
      items: z.array(z.object({ ref: z.string().max(40), value: z.string().max(8000).optional(), factRef: z.string().max(80).optional(), overwrite: z.boolean().optional() })).min(1).max(40),
    }),
    sideEffect: true,
    prepare: async (a, ctx) => {
      const cat = await catalogue();
      let sensitive = 0;
      const details: ApprovalDetail[] = [];
      const resolved: { ref: string; value: string; overwrite?: boolean }[] = [];
      for (const item of a.items) {
        if (item.factRef) {
          const entry = cat.find((c) => c.ref === item.factRef);
          const value = await resolveRef(item.factRef);
          if (!entry || value === undefined) throw new Error(`There is no saved detail with id ${item.factRef}.`);
          if (entry.sensitivity === 'sensitive') sensitive++;
          resolved.push({ ref: item.ref, value, overwrite: item.overwrite });
          details.push({ label: entry.label, value: entry.sensitivity === 'sensitive' ? 'sensitive, hidden' : short(value, 60) });
        } else if (item.value !== undefined) {
          resolved.push({ ref: item.ref, value: item.value, overwrite: item.overwrite });
          details.push({ label: `Field ${item.ref}`, value: short(item.value, 60) });
        }
      }
      if (!resolved.length) throw new Error('Each item needs a value or a factRef.');
      return { action: { kind: 'fill', origin: await originOf(ctx), fields: resolved.length, sensitiveFields: sensitive }, title: `Fill ${resolved.length} field${resolved.length === 1 ? '' : 's'}`, details, data: resolved };
    },
    run: async (_a, ctx, prepared) => {
      const items = prepared?.data as { ref: string; value: string; overwrite?: boolean }[];
      const outcomes = await sendToTab(tabOf(ctx), { type: 'fill', items });
      return outcomes.map((o) => `${o.ref}: ${o.ok ? 'filled and verified' : `not filled (${o.reason ?? 'unknown reason'})`}`).join('\n');
    },
  }),
  tool({
    name: 'page_click',
    description: 'Click a button or link by ref (from page_info). Submitting, paying, accepting terms and deleting always ask the user first.',
    schema: z.object({ ref: z.string().max(40) }),
    sideEffect: true,
    prepare: async (a, ctx) => {
      const outline = await sendToTab(tabOf(ctx), { type: 'outline' });
      const target = outline.clickables.find((c) => c.ref === a.ref);
      if (!target) throw new Error(`There is nothing clickable with ref ${a.ref} on the page now. Look at the page again.`);
      const kind = strictestClickKind(target.kind, target.text);
      return { action: { kind: 'click', origin: await originOf(ctx), clickKind: kind, label: short(target.text, 60) }, title: `Click "${short(target.text, 40)}"`, details: [{ label: 'Site', value: await originOf(ctx) }] };
    },
    run: async (a, ctx) => {
      const res = await sendToTab(tabOf(ctx), { type: 'click', ref: a.ref });
      return res.ok ? `Clicked "${res.text ?? a.ref}". Look at the page again to see what changed.` : `The click did not happen: ${res.reason ?? 'unknown reason'}.`;
    },
  }),
  tool({
    name: 'open_page',
    description: 'Open a web address in the tab this conversation is attached to. Use only addresses the user gave or that are clearly the official page they asked for.',
    schema: z.object({ url: z.string().max(2000) }),
    sideEffect: true,
    prepare: async (a, ctx) => {
      const page = ctx.task.tabId !== undefined ? await getPage(ctx.task.tabId) : undefined;
      return { action: { kind: 'navigate', from: page?.url, to: a.url }, title: 'Open a page', details: [{ label: 'Address', value: short(a.url, 120) }] };
    },
    run: async (a, ctx) => {
      const url = new URL(a.url).toString();
      if (ctx.task.tabId !== undefined) await chrome.tabs.update(ctx.task.tabId, { url });
      else await ctx.update({ tabId: (await chrome.tabs.create({ url })).id });
      return 'The page is loading. Use page_info once it has loaded.';
    },
  }),

  // --- Documents --------------------------------------------------------------
  tool({
    name: 'documents_find',
    description: "Find the user's uploaded documents (resumes, certificates, transcripts) relevant to a query.",
    schema: z.object({ query: z.string().max(300), kind: z.string().max(40).optional() }),
    prepare: async () => ({ action: { kind: 'read_document' }, title: 'Look through documents' }),
    run: async (a) => {
      const found = await findRelevantDocuments(a.query, a.kind ? [a.kind as never] : undefined);
      const list = (found as unknown as { doc?: { id: string } }[]).map((f) => ('doc' in f && f.doc ? f.doc : f)) as unknown as { id: string; name: string; kind: string; title: string; summary: string; isLatest: boolean; createdAt: number }[];
      if (!list.length) return 'No uploaded documents match.';
      return list.slice(0, 10).map((d) => `- [${d.id}] ${d.title || d.name} (${d.kind}${d.isLatest ? ', latest version' : ', older version'}, added ${new Date(d.createdAt).toLocaleDateString()}): ${short(d.summary, 160)}`).join('\n');
    },
  }),
  tool({
    name: 'document_read',
    description: 'Read the text of one uploaded document by id.',
    schema: z.object({ id: z.string().max(80), maxChars: z.number().int().min(500).max(20000).optional() }),
    prepare: async () => ({ action: { kind: 'read_document' }, title: 'Read a document' }),
    run: async (a) => untrusted('document', await getDocumentText(a.id), a.maxChars ?? 8000),
  }),
  tool({
    name: 'document_upload',
    description: 'Attach one of the user\'s uploaded documents to a file field on the page (ref from page_info). The user is always asked first.',
    schema: z.object({ docId: z.string().max(80), ref: z.string().max(40) }),
    sideEffect: true,
    prepare: async (a, ctx) => {
      const doc = await documents.get(a.docId);
      if (!doc) throw new Error('That document does not exist.');
      return { action: { kind: 'upload', origin: await originOf(ctx), docName: doc.name, docSensitivity: doc.sensitivity }, title: `Upload ${doc.name}`, details: [{ label: 'Document', value: doc.name }, { label: 'To', value: await originOf(ctx) }] };
    },
    run: async (a, ctx) => {
      const doc = await documents.get(a.docId);
      if (!doc) return 'That document no longer exists.';
      const bytes = await getDocumentBytes(a.docId);
      const res = await sendToTab(tabOf(ctx), { type: 'upload', ref: a.ref, file: { name: doc.name, mime: doc.mime, base64: toB64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as ArrayBuffer)) } });
      return res.ok ? `Attached ${doc.name}, and the page shows it as selected.` : `The file was not attached: ${res.reason ?? 'unknown reason'}.`;
    },
  }),
  tool({
    name: 'job_fit',
    description: "Compare a job description with the user's resume and saved experience: matched skills, gaps, which resume fits best. Truthful suggestions only.",
    schema: z.object({ jobText: z.string().min(40).max(20000), resumeDocId: z.string().max(80).optional() }),
    prepare: async () => ({ action: { kind: 'read_document' }, title: 'Compare with a job' }),
    run: async (a) => JSON.stringify(await analyseJobFit(a.jobText, a.resumeDocId), null, 1).slice(0, 6000),
  }),

  // --- Applications -------------------------------------------------------------
  tool({
    name: 'application_save',
    description: 'Add or update an entry in the application tracker. Only record a status the user told you or that you saw happen.',
    schema: z.object({
      organization: z.string().min(1).max(200),
      position: z.string().min(1).max(200),
      status: z.enum(APPLICATION_STATUSES).optional(),
      url: z.string().max(2000).optional(),
      resumeDocId: z.string().max(80).optional(),
      interview: z.string().max(500).optional(),
      followUpDate: z.string().max(40).optional().describe('YYYY-MM-DD'),
      notes: z.string().max(2000).optional(),
    }),
    prepare: async () => ({ action: { kind: 'track_application' }, title: 'Update the tracker' }),
    run: async (a) => {
      const followUpAt = a.followUpDate ? Date.parse(a.followUpDate) : undefined;
      const app = await saveApplication({ ...a, followUpAt: Number.isFinite(followUpAt) ? followUpAt : undefined, statusSource: 'user' });
      return `Tracked: ${app.position} at ${app.organization}, status ${app.status.replace('_', ' ')}.`;
    },
  }),
  tool({
    name: 'application_list',
    description: 'List tracked applications and their recorded status.',
    schema: z.object({}),
    run: async () => {
      const all = (await applications.list()).sort((x, y) => y.updatedAt - x.updatedAt);
      if (!all.length) return 'No applications are tracked yet.';
      return all.slice(0, 40).map((x) => `- ${x.position} at ${x.organization}: ${x.status.replace('_', ' ')} (recorded ${new Date(x.updatedAt).toLocaleDateString()}, source: ${x.statusSource === 'user' ? 'you told me' : 'form filled here'})${x.followUpAt ? `, follow up ${new Date(x.followUpAt).toLocaleDateString()}` : ''}`).join('\n');
    },
  }),

  // --- Integrations ---------------------------------------------------------------
  tool({
    name: 'integration_learn',
    description: 'Learn a third-party API from a documentation address, an OpenAPI/Swagger document, a Postman collection or a cURL example, and add it as an integration. It is not usable until it has credentials (if needed) and passes a real test.',
    schema: z.object({ input: z.string().min(4).max(200000).describe('Documentation URL, or the pasted spec / cURL text') }),
    sideEffect: true,
    prepare: async (a) => {
      const text = a.input.trim();
      if (/^https?:\/\//i.test(text) && !/\s/.test(text)) {
        const verdict = inspectUrl(text);
        if (!verdict.ok || !verdict.url) throw new Error(verdict.reason ?? 'That address is not allowed.');
        return { action: { kind: 'add_integration', origin: verdict.url.origin }, title: 'Read API documentation', details: [{ label: 'Address', value: short(text, 120) }], grantOrigin: verdict.url.origin };
      }
      return { action: { kind: 'read_document' }, title: 'Read the pasted API description' };
    },
    run: async (a, ctx) => {
      const text = a.input.trim();
      let learned;
      try {
        learned = await learnFromInput(text, { signal: ctx.signal });
      } catch (e) {
        // Documentation sites that render with JavaScript come back nearly empty.
        // Fall back to reading the rendered page from a real tab.
        if (!/^https?:\/\//i.test(text) || !(e instanceof Error) || !/rendered|javascript/i.test(e.message)) throw e;
        const tab = await chrome.tabs.create({ url: text, active: false });
        try {
          await waitForTab(tab.id!);
          const page = await sendToTab(tab.id!, { type: 'read_page', maxChars: 60_000 });
          learned = await learnFromText(page.text, text, { signal: ctx.signal });
        } finally {
          if (tab.id !== undefined) await chrome.tabs.remove(tab.id).catch(() => undefined);
        }
      }
      const integ = await createIntegration(learned);
      const spec = integ.spec;
      const needsConfirm = (learned as { needsBaseUrlConfirmation?: boolean }).needsBaseUrlConfirmation;
      return [
        `Added "${spec.name}" (id ${integ.id}). Status: ${integ.status.replace('_', ' ')}.`,
        `Base address: ${spec.baseUrl}${needsConfirm ? ' (WARNING: this address did not appear in the documentation that was read. Ask the user to confirm it is right before anything else.)' : ''}`,
        `Sign-in method: ${spec.auth.type}`,
        `Endpoints found: ${spec.endpoints.length}. ${spec.endpoints.slice(0, 12).map((e) => `${e.method} ${e.path}`).join(', ')}`,
        spec.aiProvider ? `This looks like an AI model provider (${spec.aiProvider.protocol} protocol). It can be registered as a provider once it passes a test.` : '',
        ...learned.notes,
        spec.auth.type === 'none' ? 'No credentials needed. Run integration_test next.' : 'It needs credentials. Call integration_request_key so the user can enter them securely. Never ask for a key in chat.',
      ].filter(Boolean).join('\n');
    },
  }),
  tool({
    name: 'integration_request_key',
    description: 'Show the user a secure field to enter the API key or token for an integration. The value goes straight to the encrypted vault; you never see it.',
    schema: z.object({ integrationId: z.string().max(80) }),
    sideEffect: true,
    prepare: async (a) => {
      const integ = await integrations.get(a.integrationId);
      if (!integ) throw new Error('That integration does not exist.');
      const origin = new URL(integ.spec.baseUrl).origin;
      return {
        action: { kind: 'add_integration', origin },
        title: `Enter the key for ${integ.spec.name}`,
        details: [{ label: 'It will only ever be sent to', value: origin }],
        grantOrigin: origin,
        secretFor: { integrationId: integ.id, label: `${integ.spec.name} ${integ.spec.auth.type === 'basic' ? 'username:password' : 'API key'}` },
      };
    },
    run: async (a) => {
      const integ = await integrations.get(a.integrationId);
      return integ && integ.status !== 'needs_credentials' ? 'The key was saved in the vault. Run integration_test to check it works.' : 'No key was saved.';
    },
  }),
  tool({
    name: 'integration_test',
    description: 'Send a real request to check an integration works. Only a successful response counts.',
    schema: z.object({ integrationId: z.string().max(80) }),
    run: async (a) => {
      const res = await testIntegration(a.integrationId);
      return res.ok ? `Test passed: ${res.message}` : `Test FAILED: ${res.message}`;
    },
  }),
  tool({
    name: 'integration_list',
    description: 'List integrations and the calls each one offers.',
    schema: z.object({}),
    run: async () => {
      const all = await integrations.list();
      if (!all.length) return 'No integrations yet.';
      const cat = await toolCatalogue();
      return all
        .map((i) => {
          const eps = cat.filter((c) => c.integrationId === i.id).slice(0, 20);
          return `${i.spec.name} [${i.id}] status: ${i.status.replace('_', ' ')}${i.enabled ? '' : ' (off)'}\n${eps.map((e) => `   ${e.endpointId}: ${short(e.summary, 90)}${e.safe ? '' : ' (changes data)'}`).join('\n')}`;
        })
        .join('\n');
    },
  }),
  tool({
    name: 'integration_call',
    description: 'Call one endpoint of an integration. Calls that change or send data ask the user first.',
    schema: z.object({ integrationId: z.string().max(80), endpointId: z.string().max(80), args: z.record(z.string(), z.unknown()).optional() }),
    sideEffect: true,
    prepare: async (a) => {
      const integ = await integrations.get(a.integrationId);
      const ep = integ?.spec.endpoints.find((e) => e.id === a.endpointId);
      if (!integ || !ep) throw new Error('That integration or endpoint does not exist. Use integration_list.');
      if (!integ.enabled) throw new Error(`${integ.spec.name} is switched off.`);
      return {
        action: { kind: 'api_call', integration: integ.spec.name, safe: ep.safe, origin: new URL(integ.spec.baseUrl).origin },
        title: `${integ.spec.name}: ${ep.summary || ep.id}`,
        details: [{ label: 'Request', value: `${ep.method} ${ep.path}` }, ...Object.entries(a.args ?? {}).slice(0, 12).map(([k, v]) => ({ label: k, value: short(typeof v === 'string' ? v : JSON.stringify(v), 80) }))],
      };
    },
    run: async (a, ctx, prepared) => {
      const integ = await integrations.get(a.integrationId);
      if (!integ) return 'That integration no longer exists.';
      const safe = prepared?.action.kind === 'api_call' ? prepared.action.safe : false;
      const res = await callEndpoint(integ, a.endpointId, a.args ?? {}, { signal: ctx.signal, confirmedWrite: !safe });
      if (!res.ok) return `The call failed (${res.status || 'no response'}): ${res.error ?? 'unknown reason'}`;
      const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 1);
      return untrusted(`${integ.spec.name} response`, body, 8000);
    },
  }),
  tool({
    name: 'integration_use_as_provider',
    description: 'Register a tested AI-provider integration as a model provider AutoPilot can use.',
    schema: z.object({ integrationId: z.string().max(80) }),
    sideEffect: true,
    run: async (a) => {
      const integ = await integrations.get(a.integrationId);
      if (!integ) return 'That integration does not exist.';
      if (!integ.spec.aiProvider) return 'That integration is not an AI model provider.';
      if (integ.status !== 'working') return 'Test it first. Only an integration that passed a real test can become a provider.';
      await registerAsProvider(a.integrationId);
      return `${integ.spec.name} is now available as an AI provider. The user can set it as default or as a fallback in Providers.`;
    },
  }),
  tool({
    name: 'use_provider',
    description: 'Use a different configured AI provider for the rest of this task, when the user asks for it by name.',
    schema: z.object({ name: z.string().min(1).max(80) }),
    run: async (a, ctx) => {
      const all = (await providers.list()).filter((p) => p.enabled);
      const want = a.name.toLowerCase();
      const hit = all.find((p) => p.name.toLowerCase() === want) ?? all.find((p) => p.name.toLowerCase().includes(want));
      if (!hit) return `No enabled provider is called "${a.name}". Configured: ${all.map((p) => p.name).join(', ') || 'none'}.`;
      await ctx.update({ providerId: hit.id, model: hit.model });
      return `Switched to ${hit.name} for the rest of this task.`;
    },
  }),
];

async function waitForTab(tabId: number, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') {
      await new Promise((r) => setTimeout(r, 1200)); // let client-side rendering settle
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('The documentation page took too long to load.');
}

export const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

export function toolDefs(names?: string[]): ToolDef[] {
  return TOOLS.filter((t) => !names || names.includes(t.name)).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: z.toJSONSchema(t.schema, { target: 'draft-7' }) as Record<string, unknown>,
  }));
}
