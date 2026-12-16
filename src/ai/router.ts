import { z } from 'zod';
import { audit } from '@/core/audit';
import { type TaskKind, getSettings } from '@/core/settings';
import { type Base, Store } from '@/core/store';
import { loadAdapter, providers } from './registry';
import {
  type ChatEvent,
  type ChatMessage,
  type ChatRequest,
  type ProviderConfig,
  ProviderError,
  type StopReason,
  type Usage,
  textOf,
  userText,
} from './types';

/**
 * Picks a model for each kind of work and moves to the next allowed provider
 * when one fails. Also the place where spending is capped: no call leaves
 * without passing the daily limits.
 */

export interface UsageRow extends Base {
  day: string;
  providerId: string;
  model: string;
  calls: number;
  input: number;
  output: number;
  failures: number;
}

export const usage = new Store<UsageRow>('usage', ['day']);

export class LimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LimitError';
  }
}

export class NoProviderError extends Error {
  constructor(message = 'No AI provider is set up yet. Add one in Providers.') {
    super(message);
    this.name = 'NoProviderError';
  }
}

const today = () => new Date().toISOString().slice(0, 10);

export async function usageToday(): Promise<{ calls: number; tokens: number; rows: UsageRow[] }> {
  const rows = await usage.where('day', today());
  return { calls: rows.reduce((n, r) => n + r.calls, 0), tokens: rows.reduce((n, r) => n + r.input + r.output, 0), rows };
}

async function record(cfg: ProviderConfig, model: string, u: Usage, failed: boolean): Promise<void> {
  const id = `${today()}:${cfg.id}:${model}`;
  const row = (await usage.get(id)) ?? { id, updatedAt: 0, day: today(), providerId: cfg.id, model, calls: 0, input: 0, output: 0, failures: 0 };
  await usage.put({ ...row, calls: row.calls + 1, input: row.input + u.input, output: row.output + u.output, failures: row.failures + (failed ? 1 : 0) });
}

export function estimateCost(rows: UsageRow[], configs: ProviderConfig[]): number | null {
  let total = 0;
  let known = false;
  for (const r of rows) {
    const p = configs.find((c) => c.id === r.providerId)?.pricing;
    if (!p) continue;
    known = true;
    total += (r.input / 1e6) * p.input + (r.output / 1e6) * p.output;
  }
  return known ? total : null;
}

// --- Circuit breaker: stop hammering a provider that keeps failing ---------

const health = new Map<string, { failures: number; openUntil: number }>();

function isOpen(id: string): boolean {
  return (health.get(id)?.openUntil ?? 0) > Date.now();
}
function markFailure(id: string): void {
  const h = health.get(id) ?? { failures: 0, openUntil: 0 };
  h.failures += 1;
  if (h.failures >= 3) h.openUntil = Date.now() + Math.min(300_000, 15_000 * 2 ** (h.failures - 3));
  health.set(id, h);
}
function markSuccess(id: string): void {
  health.delete(id);
}
export function resetHealthForTests(): void {
  health.clear();
}

export interface Candidate {
  provider: ProviderConfig;
  model: string;
}

/** Ordered list of providers to try for a kind of task. */
export async function candidates(kind: TaskKind, opts: { needsVision?: boolean; providerId?: string; model?: string } = {}): Promise<Candidate[]> {
  const settings = await getSettings();
  const all = (await providers.list()).filter((p) => p.enabled && p.model);
  const byId = new Map(all.map((p) => [p.id, p]));
  const out: Candidate[] = [];
  const push = (id: string | undefined, model?: string) => {
    const p = id ? byId.get(id) : undefined;
    if (!p || out.some((c) => c.provider.id === p.id)) return;
    if (opts.needsVision && !p.capabilities.vision) return;
    out.push({ provider: p, model: model || p.model });
  };
  if (opts.providerId) push(opts.providerId, opts.model);
  const route = settings.routes[kind];
  push(route?.providerId, route?.model);
  push(settings.defaultProviderId);
  settings.fallbackOrder.forEach((id) => push(id));
  // Anything else that is enabled is a last resort, cheapest-looking first when asked.
  const rest = all.filter((p) => !out.some((c) => c.provider.id === p.id));
  if (settings.costPreference === 'cheapest') rest.sort((a, b) => (a.pricing?.output ?? Infinity) - (b.pricing?.output ?? Infinity));
  rest.forEach((p) => push(p.id));
  return out;
}

export interface RunOptions {
  kind: TaskKind;
  providerId?: string;
  model?: string;
  onText?: (text: string) => void;
  /** Called when a provider fails and another is about to be tried. */
  onFallback?: (failed: string, reason: string, next: string) => void;
}

export interface RunResult {
  message: ChatMessage;
  text: string;
  stop: StopReason;
  usage: Usage;
  providerId: string;
  providerName: string;
  model: string;
  /** Providers that were tried and failed before this one answered. */
  fallbacks: { provider: string; reason: string }[];
}

export async function run(req: Omit<ChatRequest, 'model'>, opts: RunOptions): Promise<RunResult> {
  const settings = await getSettings();
  const used = await usageToday();
  if (used.calls >= settings.limits.callsPerDay) {
    throw new LimitError(`Today's limit of ${settings.limits.callsPerDay} AI requests has been reached. You can raise it in Providers.`);
  }
  if (used.tokens >= settings.limits.tokensPerDay) {
    throw new LimitError("Today's token limit has been reached. You can raise it in Providers.");
  }

  const needsVision = req.messages.some((m) => m.parts.some((p) => p.type === 'image'));
  const list = await candidates(opts.kind, { needsVision, providerId: opts.providerId, model: opts.model });
  if (!list.length) {
    throw new NoProviderError(needsVision ? 'None of your providers can read images. Add one that can, such as Gemini.' : undefined);
  }

  const fallbacks: RunResult['fallbacks'] = [];
  let lastError: unknown;
  for (let i = 0; i < list.length; i++) {
    const { provider, model } = list[i]!;
    if (isOpen(provider.id) && i < list.length - 1) {
      fallbacks.push({ provider: provider.name, reason: 'skipped after repeated failures' });
      continue;
    }
    let emitted = false;
    try {
      const adapter = await loadAdapter(provider);
      const tools = provider.capabilities.tools ? req.tools : undefined;
      let done: Extract<ChatEvent, { type: 'done' }> | undefined;
      for await (const ev of adapter.chat({ ...req, tools, model })) {
        if (ev.type === 'text') {
          emitted = true;
          opts.onText?.(ev.text);
        } else done = ev;
      }
      if (!done) throw new ProviderError('unavailable', `${provider.name} stopped before finishing its reply.`);
      await record(provider, model, done.usage, false);
      markSuccess(provider.id);
      return { message: done.message, text: textOf(done.message), stop: done.stop, usage: done.usage, providerId: provider.id, providerName: provider.name, model, fallbacks };
    } catch (e) {
      if (req.signal?.aborted || (e instanceof DOMException && e.name === 'AbortError')) throw e;
      lastError = e;
      const reason = e instanceof Error ? e.message : 'unknown error';
      await record(provider, model, { input: 0, output: 0 }, true);
      markFailure(provider.id);
      await audit('ai.provider_failed', `${provider.name} failed (${e instanceof ProviderError ? e.kind : 'error'})`, 'warn');
      // Once text has reached the user, switching models mid-sentence would be worse than stopping.
      if (emitted) throw e;
      const next = list[i + 1];
      fallbacks.push({ provider: provider.name, reason });
      if (next) opts.onFallback?.(provider.name, reason, next.provider.name);
    }
  }
  throw lastError instanceof Error ? lastError : new NoProviderError('Every configured provider failed.');
}

/** One-shot text completion. */
export async function complete(kind: TaskKind, system: string, prompt: string, extra: Partial<RunOptions> = {}): Promise<RunResult> {
  return run({ system, messages: [userText(prompt)] }, { kind, ...extra });
}

/** Pull the first JSON value out of a model reply, tolerating code fences and chatter. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(body);
  } catch {
    /* fall through */
  }
  const start = body.search(/[[{]/);
  if (start < 0) throw new Error('The model did not return structured data.');
  const open = body[start]!;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return JSON.parse(body.slice(start, i + 1));
  }
  throw new Error('The model returned incomplete structured data.');
}

/**
 * Ask for JSON and validate it. Model output is untrusted input like any
 * other: it is parsed, checked against the schema, and retried once with
 * the validation error before giving up.
 */
export async function completeJson<T>(
  kind: TaskKind,
  system: string,
  prompt: string,
  schema: z.ZodType<T>,
  extra: Partial<RunOptions> & { images?: { mime: string; data: string }[]; signal?: AbortSignal } = {},
): Promise<{ value: T; result: RunResult }> {
  const { images, signal, ...opts } = extra;
  const first: ChatMessage = { role: 'user', parts: [...(images ?? []).map((i) => ({ type: 'image' as const, ...i })), { type: 'text', text: prompt }] };
  const messages: ChatMessage[] = [first];
  let problem = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run({ system, messages, json: true, signal }, { kind, ...opts });
    try {
      const parsed = schema.safeParse(extractJson(result.text));
      if (parsed.success) return { value: parsed.data, result };
      problem = z.prettifyError(parsed.error).slice(0, 600);
    } catch (e) {
      problem = e instanceof Error ? e.message : 'not valid JSON';
    }
    messages.push({ role: 'assistant', parts: [{ type: 'text', text: result.text.slice(0, 4000) }] });
    messages.push(userText(`That did not match the required structure:\n${problem}\nSend the corrected JSON only.`));
  }
  throw new Error(`The model's answer could not be used (${problem.split('\n')[0]}).`);
}
