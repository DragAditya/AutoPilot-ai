import { audit } from '@/core/audit';
import { uid } from '@/core/crypto';
import { approveOrigin } from '@/core/net';
import { credentials, providers, removeProvider, saveProvider } from '@/ai/registry';
import { type CallResult, type RequestPlan, executePlan, planRequest } from './executor';
import type { LearnResult } from './learn';
import {
  type Endpoint,
  type Integration,
  type IntegrationSpec,
  MAX_TESTS,
  type TestResult,
  decodeSecret,
  encodeSecret,
  integrations,
  pickTestEndpoint,
  refreshOwnerId,
  validateSpec,
} from './model';

/**
 * Lifecycle of learned integrations: create, attach a credential, prove it
 * works with a real request, enable or disable, update, export and remove.
 */

async function mustGet(id: string): Promise<Integration> {
  const it = await integrations.get(id);
  if (!it) throw new Error('That integration no longer exists.');
  return it;
}

async function hasCredential(id: string): Promise<boolean> {
  return (await credentials.where('ownerId', id)).length > 0;
}

function readyStatus(it: Integration, hasCred: boolean): Integration['status'] {
  if (!it.enabled) return 'disabled';
  return it.spec.auth.type !== 'none' && !hasCred ? 'needs_credentials' : 'untested';
}

async function removeCredentials(id: string): Promise<void> {
  for (const owner of [id, refreshOwnerId(id)]) for (const c of await credentials.where('ownerId', owner)) await credentials.remove(c.id);
}

export async function createIntegration(learn: LearnResult): Promise<Integration> {
  const checked = validateSpec(learn.spec);
  if (!checked.ok) throw new Error(checked.error);
  const now = Date.now();
  const it: Integration = {
    id: uid(),
    updatedAt: now,
    spec: checked.spec,
    docsUrl: learn.docsUrl,
    sourceKind: learn.sourceKind,
    status: checked.spec.auth.type === 'none' ? 'untested' : 'needs_credentials',
    enabled: true,
    version: 1,
    createdAt: now,
    tests: [],
    errors: [],
    permissions: { allowWrites: false },
  };
  const saved = await integrations.put(it);
  await audit('integration.created', `Added integration ${checked.spec.name} (${checked.spec.endpoints.length} endpoints, from ${learn.sourceKind})`);
  return saved;
}

/**
 * Save the credential for an integration, bound to its API origin. Runs from
 * a user action, so it also allows requests to that origin.
 */
export async function setCredential(id: string, secret: string | { username: string; password: string }): Promise<Integration> {
  const it = await mustGet(id);
  const auth = it.spec.auth;
  if (auth.type === 'none') throw new Error(`${it.spec.name} does not need a key.`);
  let encoded: string;
  if (auth.type === 'basic') {
    let username: string;
    let password: string;
    if (typeof secret === 'string') {
      const idx = secret.indexOf(':');
      if (idx <= 0) throw new Error('Enter both the username and the password.');
      username = secret.slice(0, idx);
      password = secret.slice(idx + 1);
    } else ({ username, password } = secret);
    username = username.trim();
    if (!username || !password) throw new Error('Enter both the username and the password.');
    if (username.includes(':')) throw new Error('The username cannot contain a colon.');
    encoded = encodeSecret({ kind: 'basic', username, password });
  } else {
    if (typeof secret !== 'string') throw new Error(`${it.spec.name} needs a single key or token, not a username and password.`);
    let value = secret.trim();
    if (auth.type === 'bearer' && auth.prefix && value.toLowerCase().startsWith(`${auth.prefix.toLowerCase()} `)) value = value.slice(auth.prefix.length + 1).trim();
    if (!value) throw new Error('The key is empty.');
    if (/[\r\n\0]/.test(value) || value.length > 8192) throw new Error('That does not look like a key: it contains line breaks or is far too long.');
    encoded = encodeSecret({ kind: 'token', value });
  }
  const origin = await approveOrigin(it.spec.baseUrl, 'integration');
  await removeCredentials(id);
  await credentials.put({ id: uid(), updatedAt: 0, ownerId: id, origin, secret: encoded, label: `${it.spec.name} ${auth.type === 'basic' ? 'login' : 'key'}` });
  await audit('integration.key_saved', `Key saved for ${it.spec.name}`, 'security');
  const latest = await mustGet(id);
  return integrations.put({ ...latest, status: latest.enabled ? 'untested' : 'disabled' });
}

export async function revokeCredential(id: string): Promise<Integration> {
  const it = await mustGet(id);
  await removeCredentials(id);
  await audit('integration.key_revoked', `Removed the saved key for ${it.spec.name}`, 'security');
  return integrations.put({ ...it, status: readyStatus(it, false) });
}

function aiTestPlan(it: Integration, model: string): RequestPlan | null {
  const ai = it.spec.aiProvider;
  if (!ai || !model) return null;
  if (ai.protocol === 'openai') {
    return {
      endpointId: 'ai-test',
      method: 'POST',
      path: ai.chatPath ?? '/chat/completions',
      query: [],
      headers: {},
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the word ok.' }], max_tokens: 1 }),
      contentType: 'application/json',
    };
  }
  if (ai.protocol === 'anthropic') {
    return {
      endpointId: 'ai-test',
      method: 'POST',
      path: ai.chatPath ?? '/v1/messages',
      query: [],
      headers: { 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'Reply with the word ok.' }] }),
      contentType: 'application/json',
    };
  }
  const chat = ai.chatPath && ai.chatPath.includes('{') ? ai.chatPath.replace(/\{[^}]+\}/, encodeURIComponent(model)) : (ai.chatPath ?? `/models/${encodeURIComponent(model)}:generateContent`);
  return {
    endpointId: 'ai-test',
    method: 'POST',
    path: chat,
    query: [],
    headers: {},
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply with the word ok.' }] }], generationConfig: { maxOutputTokens: 1 } }),
    contentType: 'application/json',
  };
}

function modelFromList(data: unknown): string {
  const list = data && typeof data === 'object' ? ((data as { data?: unknown; models?: unknown }).data ?? (data as { models?: unknown }).models) : undefined;
  if (!Array.isArray(list)) return '';
  const ids = list
    .map((m) => (m && typeof m === 'object' ? String((m as { id?: unknown; name?: unknown }).id ?? (m as { name?: unknown }).name ?? '') : ''))
    .map((s) => s.replace(/^models\//, ''))
    .filter((s) => s && !/(embed|tts|whisper|audio|image|moderation|rerank|realtime|transcribe)/i.test(s));
  return ids[0] ?? '';
}

function provesWorking(r: CallResult): boolean {
  if (!r.ok) return false;
  if (r.data && typeof r.data === 'object') return true;
  return typeof r.data === 'string' && r.data.trim().length > 0;
}

/**
 * Prove an integration works with a real request. It becomes "working" only
 * after a 2xx answer with a readable body.
 */
export async function testIntegration(id: string): Promise<TestResult> {
  const it = await mustGet(id);
  const name = it.spec.name;
  const store = async (result: TestResult, status?: Integration['status']): Promise<TestResult> => {
    const latest = await mustGet(id);
    await integrations.put({
      ...latest,
      tests: [...latest.tests, result].slice(-MAX_TESTS),
      ...(status ? { status: latest.enabled ? status : 'disabled' } : {}),
      ...(result.ok ? { lastOkAt: result.at } : {}),
    });
    await audit('integration.tested', `Connection test for ${name}: ${result.ok ? 'passed' : status ? 'failed' : 'not run'}`, result.ok || !status ? 'info' : 'warn');
    return result;
  };

  if (it.spec.auth.type !== 'none' && !(await hasCredential(id))) {
    // Nothing was tried, so nothing is recorded.
    return { at: Date.now(), ok: false, endpointId: '', message: `Add the key for ${name} first, then test it.` };
  }

  let plan: RequestPlan | null = null;
  let endpoint: Endpoint | undefined = it.spec.testEndpointId ? it.spec.endpoints.find((e) => e.id === it.spec.testEndpointId) : undefined;
  if (endpoint && !(endpoint.safe && endpoint.method === 'GET')) endpoint = undefined;
  endpoint ??= pickTestEndpoint(it.spec.endpoints);
  if (endpoint) {
    try {
      const args = Object.fromEntries(endpoint.params.filter((p) => p.example !== undefined).map((p) => [p.name, p.example]));
      plan = planRequest(endpoint, args);
    } catch {
      plan = null;
    }
  }
  if (!plan && it.spec.aiProvider) {
    let model = it.spec.aiProvider.defaultModel ?? '';
    if (!model && it.spec.aiProvider.modelsPath) {
      const listed = await executePlan(it, { endpointId: 'ai-models', method: 'GET', path: it.spec.aiProvider.modelsPath, query: [], headers: {} });
      if (!listed.ok) {
        return store({ at: Date.now(), ok: false, endpointId: 'ai-models', status: listed.status, latencyMs: listed.latencyMs, message: listed.error ?? 'The test failed.' }, 'failing');
      }
      model = modelFromList(listed.data);
    }
    plan = aiTestPlan(it, model);
  }
  if (!plan) {
    return store({
      at: Date.now(),
      ok: false,
      endpointId: '',
      message: `${name} has no read-only action that can be tried without filling in details, so it could not be tested automatically. It stays "untested" until one of its actions succeeds.`,
    });
  }

  const r = await executePlan(it, plan);
  if (provesWorking(r)) {
    return store({ at: Date.now(), ok: true, endpointId: plan.endpointId, status: r.status, latencyMs: r.latencyMs, message: `Working. ${name} answered in ${r.latencyMs} ms.` }, 'working');
  }
  const message = r.ok ? `${name} answered (${r.status}) but sent back nothing readable, so it is not confirmed as working.` : (r.error ?? 'The test failed.');
  return store({ at: Date.now(), ok: false, endpointId: plan.endpointId, status: r.status || undefined, latencyMs: r.latencyMs, message }, 'failing');
}

export async function setEnabled(id: string, enabled: boolean): Promise<Integration> {
  const it = await mustGet(id);
  const next = { ...it, enabled };
  const status = enabled ? (it.status === 'disabled' ? readyStatus(next, await hasCredential(id)) : it.status) : 'disabled';
  if (it.providerId) {
    const p = await providers.get(it.providerId);
    if (p) await providers.put({ ...p, enabled });
  }
  await audit('integration.toggled', `${enabled ? 'Turned on' : 'Turned off'} ${it.spec.name}`);
  return integrations.put({ ...next, status });
}

export async function setAllowWrites(id: string, allowWrites: boolean): Promise<Integration> {
  const it = await mustGet(id);
  await audit('integration.permissions', `${allowWrites ? 'Allowed' : 'Stopped'} changes through ${it.spec.name}`, 'security');
  return integrations.put({ ...it, permissions: { ...it.permissions, allowWrites } });
}

export async function updateSpec(id: string, spec: unknown): Promise<Integration> {
  const it = await mustGet(id);
  const checked = validateSpec(spec);
  if (!checked.ok) throw new Error(checked.error);
  const originChanged = new URL(checked.spec.baseUrl).origin !== new URL(it.spec.baseUrl).origin;
  const authChanged = JSON.stringify(checked.spec.auth) !== JSON.stringify(it.spec.auth);
  if (originChanged || authChanged) {
    // A key must never follow an integration to a new address or scheme.
    await removeCredentials(id);
    await audit('integration.key_cleared', `${it.spec.name} changed address or sign-in method; the old key was removed`, 'security');
  }
  const next: Integration = { ...it, spec: checked.spec, version: it.version + 1 };
  const status = readyStatus(next, await hasCredential(id));
  await audit('integration.updated', `Updated ${checked.spec.name} to version ${next.version}`);
  return integrations.put({ ...next, status });
}

export async function removeIntegration(id: string): Promise<void> {
  const it = await integrations.get(id);
  await removeCredentials(id);
  if (it?.providerId) await removeProvider(it.providerId);
  await integrations.remove(id);
  await audit('integration.removed', `Removed integration ${it?.spec.name ?? id} and its key`, 'security');
}

/** The spec only. Never includes keys, tokens or history. */
export async function exportIntegration(id: string): Promise<IntegrationSpec> {
  const it = await mustGet(id);
  return JSON.parse(JSON.stringify(it.spec)) as IntegrationSpec;
}

function providerBaseUrl(spec: IntegrationSpec): string {
  const ai = spec.aiProvider!;
  const base = spec.baseUrl;
  if (ai.protocol === 'openai') return `${base}${(ai.chatPath ?? '/chat/completions').replace(/\/chat\/completions$/, '')}`;
  if (ai.protocol === 'gemini') {
    const prefix = ai.chatPath ? ai.chatPath.split('/models/')[0] ?? '' : '';
    return `${base}${prefix}`;
  }
  return base;
}

/** Make an AI-provider integration available to the chat router. */
export async function registerAsProvider(id: string): Promise<Integration> {
  const it = await mustGet(id);
  const ai = it.spec.aiProvider;
  if (!ai) throw new Error(`${it.spec.name} is not an AI chat service, so it cannot be added as a provider.`);
  const [cred] = await credentials.where('ownerId', id);
  const stored = cred ? decodeSecret(cred.secret) : undefined;
  const apiKey = stored?.kind === 'token' ? stored.value : stored?.kind === 'oauth2' ? stored.accessToken : undefined;
  if (it.spec.auth.type !== 'none' && !apiKey) throw new Error(`Add the key for ${it.spec.name} first.`);
  const cfg = await saveProvider({
    id: it.providerId,
    name: it.spec.name,
    kind: ai.protocol,
    baseUrl: providerBaseUrl(it.spec),
    model: ai.defaultModel ?? '',
    apiKey,
    integrationId: id,
  });
  await audit('integration.provider_linked', `${it.spec.name} is now available as an AI provider`);
  const latest = await mustGet(id);
  return integrations.put({ ...latest, providerId: cfg.id });
}

export interface ToolEntry {
  integrationId: string;
  name: string;
  endpointId: string;
  summary: string;
  safe: boolean;
  params: Endpoint['params'];
}

/** What the agent may call: enabled integrations that are working or not yet tested. */
export async function toolCatalogue(): Promise<ToolEntry[]> {
  const all = await integrations.list();
  return all
    .filter((it) => it.enabled && (it.status === 'working' || it.status === 'untested'))
    .flatMap((it) =>
      it.spec.endpoints.map((e) => ({
        integrationId: it.id,
        name: it.spec.name,
        endpointId: e.id,
        summary: e.summary,
        safe: e.safe && e.method === 'GET',
        params: e.params.map((p) => ({ ...p })),
      })),
    );
}
