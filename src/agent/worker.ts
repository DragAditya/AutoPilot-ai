import { z } from 'zod';
import { weeklySummary } from '@/apps/tracker';
import type { FromContent } from '@/browser/protocol';
import { audit, pruneAudit } from '@/core/audit';
import { kv } from '@/core/kv';
import { getSettings, onSettingsChange } from '@/core/settings';
import { forgetAllStores } from '@/core/store';
import { lock, onVaultChange, vaultStatus } from '@/core/vault';
import { consolidate } from '@/memory/facts';
import { syncNow } from '@/sync/drive';
import { type WorkflowEvent, dueWorkflows, markRun } from '@/workflows/workflows';
import { describeReport, executeFill, forgetPage, getPage, notePage, planFill, sendToTab, setReady } from './autofill';
import { cancelTask, drive, resolveApproval, resumePaused, resumeTasks, startTask } from './orchestrator';
import { decide, siteListed } from './policy';
import { emitAgentEvent } from './tasks';

/**
 * Background service worker. Routes messages, reacts to pages, runs timers.
 *
 * Two kinds of sender reach it and they are trusted differently:
 *  - extension pages (side panel, popup, dashboard): may issue commands.
 *  - content scripts: run inside web pages, so their messages are treated as
 *    reports about a page and can never issue a command or carry authority.
 */

const uiMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('agent.start'), text: z.string().min(1).max(20_000), conversationId: z.string().max(80).optional(), tabId: z.number().int().optional() }),
  z.object({ type: z.literal('agent.approve'), approvalId: z.string().max(80), approved: z.boolean() }),
  z.object({ type: z.literal('agent.cancel'), taskId: z.string().max(80) }),
  z.object({ type: z.literal('agent.resume'), taskId: z.string().max(80).optional() }),
  z.object({ type: z.literal('ui.quick_fill'), tabId: z.number().int() }),
  z.object({ type: z.literal('ui.page_state'), tabId: z.number().int() }),
  z.object({ type: z.literal('ui.activity') }),
  z.object({ type: z.literal('sync.now') }),
  z.object({ type: z.literal('workflow.event'), event: z.object({ type: z.literal('document_added'), kind: z.string().max(40), name: z.string().max(200) }) }),
]);
export type UiMessage = z.infer<typeof uiMessage>;

const contentMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('form_detected'), snapshot: z.looseObject({ url: z.string().max(4000), origin: z.string().max(300), title: z.string().max(500), signature: z.string().max(80), purpose: z.string().max(40), fields: z.array(z.unknown()).max(600) }) }),
  z.object({ type: z.literal('page_changed'), url: z.string().max(4000) }),
  z.object({ type: z.literal('chip_clicked') }),
]);

function isExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && !!sender.url && sender.url.startsWith(chrome.runtime.getURL(''));
}

function isContentScript(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && sender.tab?.id !== undefined && !!sender.url && /^https?:/.test(sender.url);
}

const LAST_ACTIVE = 'lastActiveAt';
async function touch(): Promise<void> {
  await kv('session').set(LAST_ACTIVE, Date.now());
}

// --- Quick fill (popup button, in-page chip, trusted-site auto fill) -----------------

async function quickFill(tabId: number, opts: { userInitiated: boolean; useModel: boolean }): Promise<{ ok: boolean; message: string; filled: number }> {
  if ((await vaultStatus()) !== 'unlocked') return { ok: false, message: 'Unlock AutoPilot first.', filled: 0 };
  const settings = await getSettings();
  let plan;
  try {
    plan = await planFill(tabId, { useModel: opts.useModel });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : 'This page could not be read.', filled: 0 };
  }
  if (!plan.frames.length) return { ok: false, message: 'There is no form on this page.', filled: 0 };
  const fillable = plan.total - plan.sensitive.length;
  if (fillable <= 0) {
    return { ok: false, message: plan.sensitive.length ? 'Only sensitive fields match here. Ask in the side panel to fill them, and you will be asked to confirm.' : 'Nothing saved matches the fields on this page yet.', filled: 0 };
  }
  // Sensitive fields are never part of a one-click fill; they need the approval flow in the side panel.
  const decision = decide({ kind: 'fill', origin: plan.origin, fields: fillable, sensitiveFields: 0 }, { settings, userInitiated: opts.userInitiated });
  if (decision.effect !== 'allow') return { ok: false, message: decision.effect === 'deny' ? decision.reason : 'Open the side panel to approve this fill.', filled: 0 };
  const report = await executeFill(tabId, plan, { includeSensitive: false });
  const parts = [`Filled ${report.filled.length} field${report.filled.length === 1 ? '' : 's'}.`];
  if (report.failed.length) parts.push(`${report.failed.length} could not be filled.`);
  if (report.skippedSensitive.length) parts.push(`${report.skippedSensitive.length} sensitive field${report.skippedSensitive.length === 1 ? ' was' : 's were'} left for you to approve in the side panel.`);
  if (report.unanswered.length) parts.push(`${report.unanswered.length} need an answer from you.`);
  void describeReport;
  return { ok: report.filled.length > 0, message: parts.join(' '), filled: report.filled.length };
}

async function onFormDetected(tabId: number, frameId: number, snapshot: Extract<FromContent, { type: 'form_detected' }>['snapshot'], topUrl?: string): Promise<void> {
  const page = await notePage(tabId, frameId, snapshot, topUrl);
  emitAgentEvent({ type: 'page', tabId });
  const settings = await getSettings();
  if (!settings.enabled || settings.paused || settings.autonomy === 'ask') return;
  if (siteListed(settings.blockedSites, page.origin)) return;
  if (snapshot.purpose === 'login' || snapshot.purpose === 'search' || snapshot.purpose === 'checkout') return;
  if ((await vaultStatus()) !== 'unlocked') return;

  // The always-on path uses no AI: only the instant, deterministic matching.
  const plan = await planFill(tabId, { useModel: false }).catch(() => undefined);
  if (!plan) return;
  const ready = plan.total - plan.sensitive.length;
  await setReady(tabId, ready);
  emitAgentEvent({ type: 'page', tabId });

  void fireWorkflows({ type: 'page', purpose: snapshot.purpose, host: safeHost(page.origin), tabId });

  if (ready < 2) return;
  const unprompted = decide({ kind: 'fill', origin: plan.origin, fields: ready, sensitiveFields: 0 }, { settings, userInitiated: false });
  if (unprompted.effect === 'allow') {
    const report = await executeFill(tabId, plan, { includeSensitive: false });
    if (report.filled.length) await sendToTab(tabId, { type: 'chip', count: 0, text: `AutoPilot filled ${report.filled.length} fields. Check them before you submit.` }).catch(() => undefined);
    return;
  }
  await sendToTab(tabId, { type: 'chip', count: ready }).catch(() => undefined);
}

function safeHost(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return '';
  }
}

// --- Automations ------------------------------------------------------------------------

async function notify(title: string, message: string): Promise<void> {
  try {
    await chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('icon/128.png'), title, message: message.slice(0, 400) });
  } catch {
    /* notifications may be disabled by the user */
  }
}

async function fireWorkflows(ev: WorkflowEvent): Promise<void> {
  if ((await vaultStatus()) !== 'unlocked') return;
  const settings = await getSettings();
  if (!settings.enabled || settings.paused) return;
  for (const w of await dueWorkflows(ev)) {
    try {
      if (w.action.type === 'notify') {
        await notify(w.name, w.action.message);
        await markRun(w.id, 'Notification shown');
      } else if (w.action.type === 'application_summary') {
        await notify(w.name, await weeklySummary());
        await markRun(w.id, 'Summary shown');
      } else {
        const context = ev.type === 'document_added' ? `\n(Trigger: the user added a document named "${ev.name}".)` : ev.type === 'integration_failing' ? `\n(Trigger: the integration "${ev.name}" is failing.)` : '';
        // Not user-initiated: anything with a side effect will stop and ask.
        await startTask({ text: `${w.action.prompt}${context}`, tabId: ev.type === 'page' ? ev.tabId : undefined, userInitiated: false, title: `Automation: ${w.name}` });
        await markRun(w.id, 'Started');
      }
      await audit('workflow.ran', `Automation "${w.name}" ran`);
    } catch (e) {
      await markRun(w.id, `Failed: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
  }
}

// --- Wiring ---------------------------------------------------------------------------------

export function startWorker(): void {
  chrome.runtime.onInstalled.addListener((details) => {
    void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => undefined);
    if (details.reason === 'install') void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
    void chrome.alarms.create('tick', { periodInMinutes: 1 });
    void chrome.alarms.create('hourly', { periodInMinutes: 60 });
  });

  // The unlocked key must never be readable from a content script.
  void chrome.storage.session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => undefined);

  chrome.runtime.onStartup.addListener(() => {
    void chrome.alarms.create('tick', { periodInMinutes: 1 });
    void chrome.alarms.create('hourly', { periodInMinutes: 60 });
  });

  chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
    if (isExtensionPage(sender)) {
      const parsed = uiMessage.safeParse(raw);
      if (!parsed.success) return false;
      void touch();
      handleUi(parsed.data).then(sendResponse, (e) => sendResponse({ error: e instanceof Error ? e.message : 'Something went wrong.' }));
      return true;
    }
    if (isContentScript(sender)) {
      const parsed = contentMessage.safeParse(raw);
      if (!parsed.success) return false;
      const tabId = sender.tab!.id!;
      const frameId = sender.frameId ?? 0;
      const msg = raw as FromContent;
      if (msg.type === 'form_detected') void onFormDetected(tabId, frameId, msg.snapshot, sender.tab?.url).catch(() => undefined);
      else if (msg.type === 'page_changed' && frameId === 0) void forgetPage(tabId).then(() => emitAgentEvent({ type: 'page', tabId }));
      else if (msg.type === 'chip_clicked') {
        void touch();
        // The click happened in the page, on our own chip. It is a real user action, and it can only ever start the non-sensitive fill.
        void quickFill(tabId, { userInitiated: true, useModel: true }).then((res) => sendToTab(tabId, { type: 'chip', count: 0, text: res.message }).catch(() => undefined));
      }
      return false;
    }
    return false;
  });

  chrome.tabs.onRemoved.addListener((tabId) => void forgetPage(tabId));

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'tick') void tick();
    if (alarm.name === 'hourly') void hourly();
  });

  onSettingsChange((s) => {
    if (!s.paused) void resumePaused().catch(() => undefined);
  });

  onVaultChange((status) => {
    if (status !== 'unlocked') forgetAllStores();
    else void resumeTasks();
  });

  void resumeTasks();
}

async function handleUi(msg: UiMessage): Promise<unknown> {
  switch (msg.type) {
    case 'agent.start':
      return startTask({ text: msg.text, conversationId: msg.conversationId, tabId: msg.tabId, userInitiated: true });
    case 'agent.approve':
      await resolveApproval(msg.approvalId, msg.approved);
      return { ok: true };
    case 'agent.cancel':
      await cancelTask(msg.taskId);
      return { ok: true };
    case 'agent.resume':
      if (msg.taskId) void drive(msg.taskId);
      else await resumeTasks();
      return { ok: true };
    case 'ui.quick_fill':
      return quickFill(msg.tabId, { userInitiated: true, useModel: true });
    case 'ui.page_state':
      return (await getPage(msg.tabId)) ?? null;
    case 'ui.activity':
      await touch();
      return { ok: true };
    case 'sync.now':
      return syncNow({ interactive: false });
    case 'workflow.event':
      void fireWorkflows(msg.event);
      return { ok: true };
  }
}

async function tick(): Promise<void> {
  const settings = await getSettings();
  if (settings.autoLockMinutes > 0 && (await vaultStatus()) === 'unlocked') {
    const last = (await kv('session').get<number>(LAST_ACTIVE)) ?? Date.now();
    if (Date.now() - last > settings.autoLockMinutes * 60_000) {
      await lock();
      await audit('vault.auto_locked', 'Vault locked after inactivity', 'security');
      return;
    }
  }
  await resumeTasks();
}

async function hourly(): Promise<void> {
  if ((await vaultStatus()) !== 'unlocked') return;
  await consolidate().catch(() => undefined);
  await pruneAudit().catch(() => undefined);
  await fireWorkflows({ type: 'schedule', now: Date.now() });
  const settings = await getSettings();
  if (settings.sync.enabled) await syncNow({ interactive: false }).catch(() => undefined);
}
