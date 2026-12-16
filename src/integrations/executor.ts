import { audit, redact } from '@/core/audit';
import { EgressError, readCapped, safeFetch } from '@/core/net';
import { credentials } from '@/ai/registry';
import {
  type Endpoint,
  type Integration,
  MAX_ERRORS,
  type StoredSecret,
  decodeSecret,
  integrations,
  isAllowedHeaderName,
  scrubSecret,
  secretValues,
  validateSpec,
} from './model';
import { OAuthError, ensureAccessToken } from './oauth';

/**
 * The one generic HTTP executor. Every learned API runs through here: the
 * spec says what to call, this decides whether it may, applies the stored
 * credential (never anything from the arguments), and sends it through the
 * egress gate with redirects refused.
 */

export interface CallResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  /** Parsed JSON or text, truncated to 200 KB. */
  data: unknown;
  /** Safe subset only. */
  headers: Record<string, string>;
  requestPreview: { method: string; url: string; headers: Record<string, string>; body?: string };
  /** Plain-language explanation when something went wrong. */
  error?: string;
}

const MASK = '••••';
const TIME_LIMIT_MS = 60_000;
const MAX_DATA_CHARS = 200 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const SAFE_RESPONSE_HEADERS = /^(content-type|content-length|content-language|date|etag|last-modified|retry-after|x-request-id|request-id|x-ratelimit-[a-z-]+|ratelimit(-[a-z]+)?|link|x-total-count|x-next-page|x-page|x-per-page)$/i;

/** A request worked out from an endpoint, or by the registry for an AI test call. */
export interface RequestPlan {
  endpointId: string;
  method: string;
  path: string;
  query: [string, string][];
  headers: Record<string, string>;
  body?: string;
  contentType?: string;
}

// --- Failure explanations ---------------------------------------------------

export function extractServiceMessage(body: string): string {
  const text = body.trim();
  if (!text) return '';
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const pick = (v: unknown): string => {
      if (typeof v === 'string') return v;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const o = v as Record<string, unknown>;
        return pick(o.message ?? o.detail ?? o.description ?? o.error_description ?? o.title ?? '');
      }
      if (Array.isArray(v) && v.length) return pick(v[0]);
      return '';
    };
    const msg = pick(j.error) || pick(j.message) || pick(j.detail) || pick(j.errors) || pick(j.error_description) || pick(j.title);
    return redact(msg.replace(/\s+/g, ' ').trim()).slice(0, 200);
  } catch {
    if (/^\s*</.test(text)) {
      const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1] ?? '';
      return redact(title.replace(/\s+/g, ' ').trim()).slice(0, 120);
    }
    return redact(text.replace(/\s+/g, ' ')).slice(0, 160);
  }
}

/** Turn an HTTP failure into words a non-technical person can act on. */
export function explainFailure(status: number, body: string, integrationName: string, retryAfter?: string | null): string {
  const detail = extractServiceMessage(body);
  const quoted = detail ? ` The service said: "${detail}"` : '';
  const name = integrationName || 'The service';
  if (status === 0) return `Could not reach ${name}. Check your internet connection, or the service may be down.${quoted}`;
  if (status === 401) return `${name} did not accept the key. It may be wrong, expired or revoked: enter it again in the integration settings.${quoted}`;
  if (status === 403) return `${name} refused access. The key may be missing a permission or scope for this action, or your account may not include it.${quoted}`;
  if (status === 402) return `${name} says payment is required. Check the billing or credit balance on your account with them.${quoted}`;
  if (status === 404) return `${name} could not find that address or item. The endpoint path or an ID may be wrong, or the API version may have changed.${quoted}`;
  if (status === 405) return `${name} does not allow this kind of request at that address. The method in the integration may be wrong.${quoted}`;
  if (status === 409) return `${name} reported a conflict: the item may already exist or was changed by someone else.${quoted}`;
  if (status === 400 || status === 422) return `${name} said some of the details sent were not valid.${quoted || ' Check the values and try again.'}`;
  if (status === 413) return `${name} said the request was too large.${quoted}`;
  if (status === 429) {
    const wait = retryAfter ? (/^\d+$/.test(retryAfter.trim()) ? ` Try again in about ${retryAfter.trim()} seconds.` : ` Try again after ${retryAfter.trim()}.`) : ' Wait a little and try again.';
    return `${name} says too many requests were made (rate limit or quota reached).${wait}${quoted}`;
  }
  if (status >= 500) return `${name} is having trouble right now (error ${status}). This is on their side; try again later.${quoted}`;
  if (status >= 300 && status < 400) return `${name} tried to redirect the request elsewhere. That is refused so the key cannot leak; the base address may need updating.`;
  return `${name} returned an unexpected response (${status}).${quoted}`;
}

function explainEgress(e: unknown, name: string): string {
  if (e instanceof EgressError) {
    if (e.code === 'not_approved') return `Requests to ${name} have not been allowed yet. Save the key again to allow them.`;
    if (e.code === 'timeout') return `${name} took longer than a minute to answer, so the request was stopped.`;
    if (e.code === 'too_large') return `${name} sent back more data than AutoPilot will read.`;
    if (e.code === 'redirect') return explainFailure(302, '', name);
    if (e.code === 'blocked') return `That address is not allowed: ${e.message}`;
    return explainFailure(0, '', name);
  }
  return explainFailure(0, '', name);
}

// --- Helpers ------------------------------------------------------------------

function utf8Base64(text: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function headerValue(v: unknown): string {
  return (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/[\r\n\0]/g, ' ').slice(0, 2000);
}

function stringify(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v) ?? '';
}

function coerce(v: unknown, type: Endpoint['params'][number]['type']): unknown {
  if (type === 'number' && typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  if (type === 'boolean' && (v === 'true' || v === 'false')) return v === 'true';
  return v;
}

const isPresent = (v: unknown) => v !== undefined && v !== null && v !== '';

/** Work out the request for an endpoint from the caller's arguments. Throws plain-language errors. */
export function planRequest(endpoint: Endpoint, args: Record<string, unknown>): RequestPlan {
  const missing = endpoint.params.filter((p) => p.required && !isPresent(args[p.name]) && !(p.in === 'header' && p.example !== undefined)).map((p) => p.name);
  if (missing.length) throw new Error(`Missing required detail${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}.`);
  let path = endpoint.path;
  const query: [string, string][] = [];
  const headers: Record<string, string> = {};
  const body: Record<string, unknown> = {};
  let rawBody: unknown;
  for (const p of endpoint.params) {
    const value = isPresent(args[p.name]) ? args[p.name] : p.in === 'header' && p.required ? p.example : undefined;
    if (!isPresent(value)) continue;
    if (p.in === 'path') {
      const s = stringify(value);
      if (s === '.' || s === '..' || /[\0\r\n]/.test(s)) throw new Error(`"${p.name}" has a value that is not allowed in an address.`);
      path = path.split(`{${p.name}}`).join(encodeURIComponent(s));
    } else if (p.in === 'query') {
      if (Array.isArray(value)) value.forEach((v) => query.push([p.name, stringify(v)]));
      else query.push([p.name, stringify(value)]);
    } else if (p.in === 'header') {
      if (isAllowedHeaderName(p.name)) headers[p.name] = headerValue(value);
    } else if (p.name === 'body' && endpoint.params.filter((x) => x.in === 'body').length === 1 && (p.type === 'object' || p.type === 'array')) {
      rawBody = value;
    } else body[p.name] = coerce(value, p.type);
  }
  if (/\{[^}]+\}/.test(path)) throw new Error('Some parts of the address were not filled in.');
  const plan: RequestPlan = { endpointId: endpoint.id, method: endpoint.method, path, query, headers };
  if (endpoint.method !== 'GET' && endpoint.bodyType !== 'none') {
    const payload = rawBody !== undefined ? rawBody : body;
    const hasContent = rawBody !== undefined || Object.keys(body).length > 0;
    if (endpoint.bodyType === 'json' && hasContent) {
      plan.body = JSON.stringify(payload);
      plan.contentType = 'application/json';
    } else if (endpoint.bodyType === 'form' && hasContent) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(body)) form.append(k, stringify(v));
      plan.body = form.toString();
      plan.contentType = 'application/x-www-form-urlencoded';
    }
  }
  return plan;
}

function failure(plan: Pick<RequestPlan, 'method'> & { url?: string }, error: string, status = 0): CallResult {
  return { ok: false, status, latencyMs: 0, data: null, headers: {}, requestPreview: { method: plan.method, url: plan.url ?? '', headers: {} }, error };
}

async function recordError(integrationId: string, message: string, endpointId?: string): Promise<void> {
  const latest = await integrations.get(integrationId);
  if (!latest) return;
  const errors = [...latest.errors, { at: Date.now(), message: message.slice(0, 500), endpointId }].slice(-MAX_ERRORS);
  await integrations.put({ ...latest, errors });
}

// --- Execution -----------------------------------------------------------------

/**
 * Send a planned request for an integration. Enforces the origin binding,
 * applies the stored credential and redacts every secret from what comes back.
 */
export async function executePlan(integration: Integration, plan: RequestPlan, opts: { signal?: AbortSignal } = {}): Promise<CallResult> {
  const name = integration.spec.name;
  const checked = validateSpec(integration.spec);
  if (!checked.ok) return failure(plan, `${name} has an invalid description and cannot be used. ${checked.error}`);
  const spec = checked.spec;
  const base = new URL(spec.baseUrl);
  let url: URL;
  try {
    url = new URL(`${spec.baseUrl}${plan.path}`);
  } catch {
    return failure(plan, 'The address for this request could not be built.');
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  if (url.origin !== base.origin || (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))) {
    await audit('integration.off_origin_refused', `Refused a ${name} request that pointed outside ${base.origin}`, 'security');
    return failure(plan, `This request would leave ${base.origin}, so it was refused.`);
  }
  for (const [k, v] of plan.query) url.searchParams.append(k, v);

  const headers: Record<string, string> = { Accept: 'application/json, text/plain;q=0.9, */*;q=0.5' };
  for (const [k, v] of Object.entries(plan.headers)) if (isAllowedHeaderName(k)) headers[k] = v;
  if (plan.contentType) headers['Content-Type'] = plan.contentType;

  // Credential: from the store only, and only for the origin it is bound to.
  const auth = spec.auth;
  const secrets: string[] = [];
  const maskedHeaders = new Set<string>();
  let maskedQuery: string | undefined;
  if (auth.type !== 'none') {
    const [cred] = await credentials.where('ownerId', integration.id);
    if (!cred) return failure({ method: plan.method, url: url.toString() }, `${name} needs a key before it can be used. Add it in the integration settings.`);
    if (cred.origin !== url.origin) {
      await audit('integration.key_origin_mismatch', `Refused to send the ${name} key to a different address`, 'security');
      return failure({ method: plan.method, url: url.origin }, `The saved key for ${name} belongs to a different address, so it was not sent. Enter the key again.`);
    }
    let stored: StoredSecret = decodeSecret(cred.secret);
    secrets.push(...secretValues(stored));
    if (auth.type === 'oauth2') {
      try {
        const token = await ensureAccessToken(integration);
        stored = { kind: 'token', value: token };
        secrets.push(token);
      } catch (e) {
        return failure({ method: plan.method, url: url.origin }, e instanceof OAuthError ? e.message : `Could not sign in to ${name}.`);
      }
    }
    const token = stored.kind === 'token' ? stored.value : stored.kind === 'oauth2' ? stored.accessToken : '';
    if (auth.type === 'basic') {
      const pair = stored.kind === 'basic' ? `${stored.username}:${stored.password}` : token;
      if (!pair.includes(':')) return failure({ method: plan.method, url: url.origin }, `The saved login for ${name} is incomplete. Enter the username and password again.`);
      const encoded = utf8Base64(pair);
      secrets.push(encoded, pair);
      headers.Authorization = `Basic ${encoded}`;
      maskedHeaders.add('Authorization');
    } else if (auth.type === 'apiKey') {
      if (!token) return failure({ method: plan.method, url: url.origin }, `The saved key for ${name} is empty. Enter it again.`);
      if (auth.in === 'header') {
        headers[auth.name] = headerValue(token);
        maskedHeaders.add(auth.name);
      } else {
        url.searchParams.set(auth.name, token);
        maskedQuery = auth.name;
      }
    } else {
      if (!token) return failure({ method: plan.method, url: url.origin }, `The saved key for ${name} is empty. Enter it again.`);
      const prefix = auth.type === 'bearer' ? auth.prefix : 'Bearer';
      headers.Authorization = headerValue(prefix ? `${prefix} ${token}` : token);
      maskedHeaders.add('Authorization');
    }
  }

  const hide = (text: string) => {
    let out = text;
    for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join(MASK);
    return out;
  };
  const previewUrl = new URL(url.toString());
  if (maskedQuery) previewUrl.searchParams.set(maskedQuery, MASK);
  const preview: CallResult['requestPreview'] = {
    method: plan.method,
    url: hide(previewUrl.toString().replace(encodeURIComponent(MASK), MASK)),
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, maskedHeaders.has(k) ? MASK : hide(v)])),
    ...(plan.body !== undefined ? { body: hide(plan.body.slice(0, 4000)) } : {}),
  };

  const started = Date.now();
  let res: Response;
  try {
    res = await safeFetch(url.toString(), { method: plan.method, headers, body: plan.body }, { purpose: 'integration', credentialed: true, timeoutMs: TIME_LIMIT_MS, signal: opts.signal });
  } catch (e) {
    if (opts.signal?.aborted || (e instanceof DOMException && e.name === 'AbortError')) throw e;
    const error = explainEgress(e, name);
    await recordError(integration.id, error, plan.endpointId);
    await audit('integration.call_failed', `${name} ${plan.endpointId}: request did not complete (${e instanceof EgressError ? e.code : 'network'})`, 'warn');
    return { ok: false, status: 0, latencyMs: Date.now() - started, data: null, headers: {}, requestPreview: preview, error };
  }
  let text = '';
  let readError: string | undefined;
  try {
    text = await readCapped(res, MAX_READ_BYTES);
  } catch (e) {
    readError = explainEgress(e, name);
  }
  const latencyMs = Date.now() - started;
  const safeHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (SAFE_RESPONSE_HEADERS.test(k)) safeHeaders[k.toLowerCase()] = hide(v).slice(0, 500);
  });
  const cleanText = hide(text);
  let data: unknown = cleanText.length > MAX_DATA_CHARS ? `${cleanText.slice(0, MAX_DATA_CHARS)}\n[truncated]` : cleanText;
  if (cleanText.length <= MAX_DATA_CHARS && cleanText.trim() && (/json/i.test(res.headers.get('content-type') ?? '') || /^\s*[{[]/.test(cleanText))) {
    try {
      data = JSON.parse(cleanText);
    } catch {
      /* keep text */
    }
  }
  for (const s of secrets) data = scrubSecret(data, s, MASK);

  const ok = res.status >= 200 && res.status < 300 && !readError;
  let error: string | undefined;
  if (!ok) {
    error = hide(readError ?? explainFailure(res.status, cleanText, name, res.headers.get('retry-after')));
    await recordError(integration.id, error, plan.endpointId);
    await audit('integration.call_failed', `${name} ${plan.endpointId} returned ${res.status}`, 'warn');
  }
  return { ok, status: res.status, latencyMs, data, headers: safeHeaders, requestPreview: preview, ...(error ? { error } : {}) };
}

/**
 * Call one endpoint of an integration. Writes (anything that is not a safe
 * read) need both the integration's allowWrites permission and a confirmed
 * approval for this specific call.
 */
export async function callEndpoint(
  integration: Integration,
  endpointId: string,
  args: Record<string, unknown>,
  opts: { signal?: AbortSignal; confirmedWrite?: boolean } = {},
): Promise<CallResult> {
  const name = integration.spec.name;
  const endpoint = integration.spec.endpoints.find((e) => e.id === endpointId);
  if (!endpoint) return failure({ method: 'GET' }, `${name} has no action called "${endpointId}".`);
  if (!integration.enabled || integration.status === 'disabled') return failure(endpoint, `${name} is turned off. Turn it on in Integrations to use it.`);
  const safe = endpoint.safe && endpoint.method === 'GET';
  if (!safe) {
    if (!integration.permissions.allowWrites) {
      return failure(endpoint, `"${endpoint.summary || endpoint.id}" can change data in ${name}. Changes are not allowed for this integration yet; you can allow them in its settings.`);
    }
    if (!opts.confirmedWrite) return failure(endpoint, `"${endpoint.summary || endpoint.id}" can change data in ${name}, so it needs your approval first.`);
  }
  let plan: RequestPlan;
  try {
    plan = planRequest(endpoint, args ?? {});
  } catch (e) {
    return failure(endpoint, e instanceof Error ? e.message : 'The request details are not valid.');
  }
  const result = await executePlan(integration, plan, opts);
  if (!safe && result.ok) await audit('integration.write', `${name}: ran "${endpoint.id}" after approval`, 'info');
  return result;
}
