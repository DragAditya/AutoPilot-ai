import { audit } from '@/core/audit';
import { uid } from '@/core/crypto';
import { approveOrigin, inspectUrl, isLoopbackHost } from '@/core/net';
import { getSettings, updateSettings } from '@/core/settings';
import { type Base, Store } from '@/core/store';
import { AnthropicAdapter, DEFAULT_CLAUDE_MODEL } from './providers/anthropic';
import { GeminiAdapter } from './providers/gemini';
import { OpenAICompatAdapter } from './providers/openai';
import { type ModelInfo, type ProviderAdapter, type ProviderConfig, type ProviderKind, ProviderError, textOf, userText } from './types';

/** A secret that belongs to exactly one provider or integration and one origin. */
export interface Credential extends Base {
  ownerId: string;
  /** Requests carrying this secret may only go to this origin. */
  origin: string;
  secret: string;
  label: string;
}

export const providers = new Store<ProviderConfig>('providers');
export const credentials = new Store<Credential>('credentials', ['ownerId']);

export interface ProviderPreset {
  key: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  /** Left empty where the right choice changes often: the model list is fetched live instead. */
  model: string;
  keyHint: string;
  local?: boolean;
}

/** Starting points only. Any OpenAI-compatible endpoint works through "Custom". */
export const PRESETS: ProviderPreset[] = [
  { key: 'gemini', name: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: '', keyHint: 'From Google AI Studio' },
  { key: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', keyHint: 'Starts with sk-' },
  { key: 'anthropic', name: 'Anthropic Claude', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: DEFAULT_CLAUDE_MODEL, keyHint: 'Starts with sk-ant-' },
  { key: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: '', keyHint: 'From the DeepSeek platform' },
  { key: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: '', keyHint: 'Starts with gsk_' },
  { key: 'perplexity', name: 'Perplexity', kind: 'openai', baseUrl: 'https://api.perplexity.ai', model: '', keyHint: 'Starts with pplx-' },
  { key: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: '', keyHint: 'Starts with sk-or-' },
  { key: 'ollama', name: 'Ollama (this computer)', kind: 'openai', baseUrl: 'http://localhost:11434/v1', model: '', keyHint: 'No key needed', local: true },
  { key: 'custom', name: 'Custom endpoint', kind: 'openai', baseUrl: '', model: '', keyHint: 'Whatever your endpoint expects' },
];

export function adapterFor(cfg: ProviderConfig, apiKey: string): ProviderAdapter {
  if (cfg.kind === 'gemini') return new GeminiAdapter(cfg, apiKey);
  if (cfg.kind === 'anthropic') return new AnthropicAdapter(cfg, apiKey);
  return new OpenAICompatAdapter(cfg, apiKey);
}

export async function getProviderKey(providerId: string): Promise<string> {
  const [cred] = await credentials.where('ownerId', providerId);
  return cred?.secret ?? '';
}

export async function loadAdapter(cfg: ProviderConfig): Promise<ProviderAdapter> {
  const [cred] = await credentials.where('ownerId', cfg.id);
  const origin = new URL(cfg.baseUrl).origin;
  if (cred && cred.origin !== origin) {
    // The endpoint was changed after the key was saved. Never send a key to a different origin.
    await audit('provider.key_origin_mismatch', `Refused to send the ${cfg.name} key to a different address`, 'security');
    throw new ProviderError('auth', `The saved key for ${cfg.name} belongs to a different address. Enter the key again.`);
  }
  return adapterFor(cfg, cred?.secret ?? '');
}

export interface ProviderInput {
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
  streaming?: boolean;
  capabilities?: ProviderConfig['capabilities'];
  headers?: Record<string, string>;
  pricing?: ProviderConfig['pricing'];
  enabled?: boolean;
  integrationId?: string;
}

const FORBIDDEN_HEADERS = /^(authorization|cookie|host|origin|x-api-key|x-goog-api-key|proxy-|sec-)/i;

/**
 * Create or update a provider. Runs from a user action in an extension page:
 * it adds the endpoint's origin to the approved list.
 */
export async function saveProvider(input: ProviderInput): Promise<ProviderConfig> {
  const name = input.name.trim().slice(0, 60);
  if (!name) throw new Error('Give the provider a name.');
  const verdict = inspectUrl(input.baseUrl.trim());
  if (!verdict.ok || !verdict.url) throw new Error(verdict.reason ?? 'That address is not allowed.');
  const baseUrl = verdict.url.toString().replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    const key = k.trim();
    if (!key || FORBIDDEN_HEADERS.test(key) || !/^[A-Za-z0-9-]+$/.test(key)) continue;
    headers[key] = String(v).replace(/[\r\n]/g, '').slice(0, 500);
  }
  const existing = input.id ? await providers.get(input.id) : undefined;
  const origin = await approveOrigin(baseUrl, 'provider', { local: isLoopbackHost(verdict.url.hostname) });

  const cfg: ProviderConfig = {
    id: existing?.id ?? uid(),
    updatedAt: Date.now(),
    name,
    kind: input.kind,
    baseUrl,
    model: input.model.trim(),
    models: existing?.models ?? [],
    enabled: input.enabled ?? existing?.enabled ?? true,
    streaming: input.streaming ?? existing?.streaming ?? true,
    capabilities: input.capabilities ?? existing?.capabilities ?? { vision: input.kind !== 'openai', tools: true },
    headers,
    pricing: input.pricing ?? existing?.pricing,
    integrationId: input.integrationId ?? existing?.integrationId,
    lastTest: existing && existing.baseUrl === baseUrl ? existing.lastTest : undefined,
  };
  await providers.put(cfg);

  const [cred] = await credentials.where('ownerId', cfg.id);
  if (input.apiKey !== undefined && input.apiKey.trim()) {
    await credentials.put({ id: cred?.id ?? uid(), updatedAt: 0, ownerId: cfg.id, origin, secret: input.apiKey.trim(), label: `${name} API key` });
    await audit('provider.key_saved', `API key saved for ${name}`, 'security');
  } else if (cred && cred.origin !== origin) {
    await credentials.remove(cred.id);
    await audit('provider.key_cleared', `Address changed for ${name}; the old key was removed`, 'security');
  }

  const settings = await getSettings();
  if (!settings.defaultProviderId) await updateSettings({ defaultProviderId: cfg.id });
  await audit(existing ? 'provider.updated' : 'provider.added', `${existing ? 'Updated' : 'Added'} provider ${name}`);
  return cfg;
}

export async function removeProvider(id: string): Promise<void> {
  const cfg = await providers.get(id);
  for (const c of await credentials.where('ownerId', id)) await credentials.remove(c.id);
  await providers.remove(id);
  await updateSettings((s) => ({
    defaultProviderId: s.defaultProviderId === id ? undefined : s.defaultProviderId,
    fallbackOrder: s.fallbackOrder.filter((p) => p !== id),
    routes: Object.fromEntries(Object.entries(s.routes).filter(([, r]) => r?.providerId !== id)),
  }));
  await audit('provider.removed', `Removed provider ${cfg?.name ?? id} and its key`, 'security');
}

export async function revokeProviderKey(id: string): Promise<void> {
  for (const c of await credentials.where('ownerId', id)) await credentials.remove(c.id);
  const cfg = await providers.get(id);
  await audit('provider.key_revoked', `Removed the saved key for ${cfg?.name ?? id}`, 'security');
}

export async function refreshModels(id: string): Promise<ModelInfo[]> {
  const cfg = await providers.get(id);
  if (!cfg) throw new Error('That provider no longer exists.');
  const models = await (await loadAdapter(cfg)).listModels();
  await providers.put({ ...cfg, models, model: cfg.model || pickDefaultModel(cfg.kind, models) });
  return models;
}

/**
 * Choose a sensible starting model from a live list rather than hardcoding
 * names that go stale. The user can always change it.
 */
export function pickDefaultModel(kind: ProviderKind, models: ModelInfo[]): string {
  const ids = models.map((m) => m.id);
  const skip = /(embed|tts|audio|image|vision-only|whisper|moderation|realtime|live|guard|rerank|aqa|imagen|veo|dall-e|transcribe|search)/i;
  const usable = ids.filter((id) => !skip.test(id));
  if (kind === 'anthropic') return ids.includes(DEFAULT_CLAUDE_MODEL) ? DEFAULT_CLAUDE_MODEL : (usable[0] ?? '');
  if (kind === 'gemini') {
    const stable = usable.filter((id) => /^gemini-/.test(id) && !/(exp|preview|lite|nano|8b)/i.test(id));
    const flash = stable.filter((id) => /flash/.test(id)).sort(byVersionDesc);
    return flash[0] ?? stable.sort(byVersionDesc)[0] ?? usable[0] ?? '';
  }
  return usable[0] ?? ids[0] ?? '';
}

function byVersionDesc(a: string, b: string): number {
  const v = (s: string) => Number(/(\d+(?:\.\d+)?)/.exec(s)?.[1] ?? 0);
  return v(b) - v(a) || a.length - b.length;
}

/**
 * Prove a provider works with a real request. Success means the endpoint
 * accepted the key and a model produced a reply; nothing less counts.
 */
export async function testProvider(id: string): Promise<NonNullable<ProviderConfig['lastTest']>> {
  let cfg = await providers.get(id);
  if (!cfg) throw new Error('That provider no longer exists.');
  const started = Date.now();
  let result: NonNullable<ProviderConfig['lastTest']>;
  try {
    const adapter = await loadAdapter(cfg);
    if (!cfg.model) {
      const models = await adapter.listModels();
      const model = pickDefaultModel(cfg.kind, models);
      if (!model) throw new ProviderError('not_found', `${cfg.name} answered, but listed no usable models. Type a model name by hand.`);
      cfg = await providers.put({ ...cfg, models, model });
    }
    let reply = '';
    for await (const ev of adapter.chat({ model: cfg.model, messages: [userText('Reply with the single word: ready')], maxTokens: 256 })) {
      if (ev.type === 'done') reply = textOf(ev.message);
    }
    if (!reply.trim()) throw new ProviderError('bad_request', `${cfg.name} accepted the request but sent back an empty reply.`);
    result = { ok: true, at: Date.now(), latencyMs: Date.now() - started, message: `Working. ${cfg.model} replied in ${Date.now() - started} ms.` };
  } catch (e) {
    result = { ok: false, at: Date.now(), message: e instanceof Error ? e.message : 'The test failed.' };
  }
  const latest = await providers.get(id);
  if (latest) await providers.put({ ...latest, lastTest: result });
  await audit('provider.tested', `Connection test for ${cfg.name}: ${result.ok ? 'passed' : 'failed'}`, result.ok ? 'info' : 'warn');
  return result;
}
