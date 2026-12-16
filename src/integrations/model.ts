import { z } from 'zod';
import { inspectUrl } from '@/core/net';
import { type Base, Store } from '@/core/store';

/**
 * Integrations are data, never code. A learned API is described by a
 * declarative spec that is validated here and executed by one generic HTTP
 * executor. Nothing downloaded is ever evaluated.
 */

export const MAX_ENDPOINTS = 60;
export const MAX_TESTS = 20;
export const MAX_ERRORS = 30;

/** Thrown by the parsers with a message a non-technical person can act on. */
export class IntegrationParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationParseError';
  }
}

// --- Small shared helpers ---------------------------------------------------

export function slugify(input: string, fallback = 'endpoint'): string {
  const s = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return s || fallback;
}

/** Give every item a unique id, suffixing repeats with -2, -3 and so on. */
export function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 60)}-${n}`;
  taken.add(id);
  return id;
}

const PLACEHOLDER = /\{([A-Za-z0-9_.-]+)\}/g;

export function pathParamNames(path: string): string[] {
  return [...path.matchAll(PLACEHOLDER)].map((m) => m[1]!);
}

/**
 * Values that look like real credentials. Used to keep secrets out of
 * examples copied from documentation, collections and cURL snippets.
 */
export function looksSecret(value: string): boolean {
  const v = value.trim();
  if (!v || /\s/.test(v)) return false;
  if (/^(sk-|sk_|pk_live|rk_live|ghp_|gho_|github_pat_|xox[abposr]-|AIza|eyJ|glpat-|pplx-|gsk_|key-)[A-Za-z0-9._-]{8,}/.test(v)) return true;
  if (v.length < 24) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(v)).length;
  return classes >= 2 && /^[A-Za-z0-9._~+/=-]+$/.test(v) && !/^[a-z]+(-[a-z]+)+$/.test(v);
}

/** Template placeholders such as $API_KEY, ${TOKEN}, <YOUR_KEY>, {{key}} or YOUR_API_KEY. */
export function isPlaceholderSecret(value: string): boolean {
  const v = value.trim();
  if (!v) return true;
  return (
    /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v) ||
    /^<[^<>]+>$/.test(v) ||
    /^\{\{[^{}]+\}\}$/.test(v) ||
    /^\{[^{}]+\}$/.test(v) ||
    /^\[[^[\]]+\]$/.test(v) ||
    /(your|my)[_ -]?(api[_ -]?)?(key|token|secret)/i.test(v) ||
    /^(api[_-]?key|token|secret|xxx+|\*+|\.\.\.)$/i.test(v)
  );
}

/** Replace every occurrence of a secret in any string of a JSON-like value. */
export function scrubSecret<T>(value: T, secret: string | undefined, mask = '••••'): T {
  if (!secret || secret.length < 4) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v.split(secret).join(mask);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

// --- Headers ----------------------------------------------------------------

const HEADER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN_HEADER =
  /^(host|cookie|cookie2|set-cookie|authorization|origin|referer|content-length|transfer-encoding|connection|keep-alive|upgrade|te|trailer|expect|via|forwarded|x-forwarded-.*|proxy-.*|sec-.*)$/i;

export function isAllowedHeaderName(name: string): boolean {
  return HEADER_TOKEN.test(name) && !FORBIDDEN_HEADER.test(name);
}

// --- URL and path rules -----------------------------------------------------

/** Normalised https base URL, or a plain-language reason it is not allowed. */
export function checkBaseUrl(input: string): { ok: true; url: string } | { ok: false; reason: string } {
  const verdict = inspectUrl(input.trim());
  if (!verdict.ok || !verdict.url) return { ok: false, reason: verdict.reason ?? 'That address is not allowed.' };
  if (verdict.loopback || verdict.url.protocol !== 'https:') {
    return { ok: false, reason: 'The API address must be a secure (https) public address.' };
  }
  const u = verdict.url;
  if (u.search || u.hash) return { ok: false, reason: 'The API address must not contain a query or fragment.' };
  return { ok: true, url: `${u.origin}${u.pathname.replace(/\/+$/, '')}` };
}

export function checkEndpointPath(path: string): string | null {
  if (!path.startsWith('/')) return 'must start with "/"';
  if (path.startsWith('//')) return 'must be relative to the API address';
  // Paths are always appended to the base URL, so only an embedded "://" could smuggle in another address.
  if (path.includes('://')) return 'must not be a full web address';
  if (/[\\\s\u0000-\u001f\u007f?#]/.test(path)) return 'contains characters that are not allowed';
  const segments = path.split('/').map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  if (segments.some((s) => s === '..' || s === '.')) return 'must not contain ".." segments';
  if (path.length > 300) return 'is too long';
  return null;
}

// --- Schemas ----------------------------------------------------------------

const httpsUrl = z.string().refine(
  (v) => {
    const verdict = inspectUrl(v);
    return verdict.ok && !verdict.loopback && verdict.url?.protocol === 'https:';
  },
  { message: 'must be a secure public https address' },
);

export const authSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({
    type: z.literal('apiKey'),
    in: z.enum(['header', 'query']),
    name: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'must be a simple name'),
  }),
  z.object({ type: z.literal('bearer'), prefix: z.string().max(20).regex(/^[A-Za-z0-9-]*$/).default('Bearer') }),
  z.object({ type: z.literal('basic') }),
  z.object({
    type: z.literal('oauth2'),
    authorizationUrl: httpsUrl,
    tokenUrl: httpsUrl,
    scopes: z.array(z.string().max(200)).max(50).default([]),
    clientId: z.string().max(300).optional(),
  }),
]);
export type IntegrationAuth = z.infer<typeof authSchema>;

export const PARAM_TYPES = ['string', 'number', 'boolean', 'object', 'array'] as const;

export const paramSchema = z.object({
  name: z.string().min(1).max(100),
  in: z.enum(['path', 'query', 'header', 'body']),
  required: z.boolean().default(false),
  description: z.string().max(500).default(''),
  type: z.preprocess((v) => (typeof v === 'string' && (PARAM_TYPES as readonly string[]).includes(v) ? v : v === 'integer' ? 'number' : 'string'), z.enum(PARAM_TYPES)),
  example: z.unknown().optional(),
});
export type EndpointParam = z.infer<typeof paramSchema>;

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof METHODS)[number];

export const endpointSchema = z
  .object({
    id: z.preprocess((v) => (typeof v === 'string' ? slugify(v) : v), z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)),
    method: z.preprocess((v) => (typeof v === 'string' ? v.toUpperCase() : v), z.enum(METHODS)),
    path: z.string(),
    summary: z.string().max(300).default(''),
    params: z.array(paramSchema).max(80).default([]),
    bodyType: z.enum(['json', 'form', 'none']).default('none'),
    responseHint: z.string().max(500).default(''),
    safe: z.boolean().default(false),
  })
  .superRefine((ep, ctx) => {
    const problem = checkEndpointPath(ep.path);
    if (problem) ctx.addIssue({ code: 'custom', path: ['path'], message: `Endpoint path ${problem}.` });
    const seen = new Set<string>();
    ep.params.forEach((p, i) => {
      const key = `${p.in}:${p.in === 'header' ? p.name.toLowerCase() : p.name}`;
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['params', i], message: `Parameter "${p.name}" is listed twice.` });
      seen.add(key);
      if (p.in === 'header' && !isAllowedHeaderName(p.name)) {
        ctx.addIssue({ code: 'custom', path: ['params', i, 'name'], message: `"${p.name}" cannot be set as a header here.` });
      }
      if (p.in === 'path' && !pathParamNames(ep.path).includes(p.name)) {
        ctx.addIssue({ code: 'custom', path: ['params', i], message: `Path parameter "${p.name}" does not appear in the path.` });
      }
    });
  })
  .transform((ep) => {
    // Every {placeholder} needs a required path parameter.
    const params = ep.params.map((p) => (p.in === 'path' ? { ...p, required: true } : p));
    for (const name of pathParamNames(ep.path)) {
      if (!params.some((p) => p.in === 'path' && p.name === name)) params.push({ name, in: 'path', required: true, description: '', type: 'string' });
    }
    // Only GET is ever treated as read-only, whatever the source claimed.
    return { ...ep, params, safe: ep.method === 'GET' ? ep.safe : false, bodyType: ep.method === 'GET' ? ('none' as const) : ep.bodyType };
  });
export type Endpoint = z.infer<typeof endpointSchema>;

export const aiProviderSchema = z.object({
  protocol: z.enum(['openai', 'anthropic', 'gemini']),
  chatPath: z.string().max(300).optional(),
  modelsPath: z.string().max(300).optional(),
  defaultModel: z.string().max(200).optional(),
});
export type AiProviderHint = z.infer<typeof aiProviderSchema>;

export const integrationSpecSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    provider: z.string().trim().max(80).default(''),
    description: z.string().max(2000).default(''),
    baseUrl: z.string(),
    auth: authSchema,
    endpoints: z.array(endpointSchema).max(MAX_ENDPOINTS),
    capabilities: z.array(z.string().max(200)).max(40).default([]),
    aiProvider: aiProviderSchema.optional(),
    testEndpointId: z.string().optional(),
  })
  .superRefine((spec, ctx) => {
    const base = checkBaseUrl(spec.baseUrl);
    if (!base.ok) ctx.addIssue({ code: 'custom', path: ['baseUrl'], message: base.reason });
    const ids = new Set<string>();
    spec.endpoints.forEach((ep, i) => {
      if (ids.has(ep.id)) ctx.addIssue({ code: 'custom', path: ['endpoints', i, 'id'], message: `Two endpoints share the id "${ep.id}".` });
      ids.add(ep.id);
      if (spec.auth.type === 'apiKey') {
        const auth = spec.auth;
        const clash = ep.params.find((p) => p.in === auth.in && p.name.toLowerCase() === auth.name.toLowerCase());
        if (clash) ctx.addIssue({ code: 'custom', path: ['endpoints', i], message: `"${clash.name}" carries the API key and is set automatically.` });
      }
    });
    for (const key of ['chatPath', 'modelsPath'] as const) {
      const p = spec.aiProvider?.[key];
      const problem = p ? checkEndpointPath(p.replace(/\{[^}]*\}/g, 'x')) : null;
      if (problem) ctx.addIssue({ code: 'custom', path: ['aiProvider', key], message: `AI path ${problem}.` });
    }
  })
  .transform((spec) => {
    const base = checkBaseUrl(spec.baseUrl);
    return {
      ...spec,
      baseUrl: base.ok ? base.url : spec.baseUrl,
      testEndpointId: spec.testEndpointId && spec.endpoints.some((e) => e.id === spec.testEndpointId) ? spec.testEndpointId : undefined,
    };
  });
export type IntegrationSpec = z.infer<typeof integrationSpecSchema>;
export type IntegrationSpecInput = z.input<typeof integrationSpecSchema>;

/** Validate a spec and explain the first problems in plain words. */
export function validateSpec(input: unknown): { ok: true; spec: IntegrationSpec } | { ok: false; error: string } {
  const parsed = integrationSpecSchema.safeParse(input);
  if (parsed.success) return { ok: true, spec: parsed.data };
  const lines = parsed.error.issues.slice(0, 4).map((i) => {
    const where = i.path.length ? ` (${i.path.join('.')})` : '';
    return `${i.message}${where}`;
  });
  return { ok: false, error: `The integration description is not usable: ${lines.join('; ')}` };
}

/** Recognise AI chat APIs from their endpoint shapes. */
export function detectAiProvider(spec: Pick<IntegrationSpec, 'baseUrl' | 'endpoints'> & { aiProvider?: AiProviderHint }): AiProviderHint | undefined {
  if (spec.aiProvider) return spec.aiProvider;
  const modelsPath = spec.endpoints.find((e) => e.method === 'GET' && /\/models$/.test(e.path))?.path;
  const chat = spec.endpoints.find((e) => e.method === 'POST' && /\/chat\/completions$/.test(e.path));
  if (chat) return { protocol: 'openai', chatPath: chat.path, modelsPath };
  const gem = spec.endpoints.find((e) => e.method === 'POST' && /:generateContent$/.test(e.path));
  if (gem) return { protocol: 'gemini', chatPath: gem.path, modelsPath };
  const msg = spec.endpoints.find(
    (e) => e.method === 'POST' && /\/messages$/.test(e.path) && (e.params.some((p) => p.in === 'header' && p.name.toLowerCase() === 'anthropic-version') || /anthropic/.test(spec.baseUrl)),
  );
  if (msg) return { protocol: 'anthropic', chatPath: msg.path, modelsPath };
  return undefined;
}

/** Pick a read-only endpoint that can be called without the user filling anything in. */
export function pickTestEndpoint(endpoints: Endpoint[]): Endpoint | undefined {
  const callable = endpoints.filter((e) => e.safe && e.method === 'GET' && e.params.every((p) => !p.required || p.example !== undefined));
  const preferred = /(^|\/)(me|user|users\/me|account|whoami|models|status|ping|health|profile)$/;
  return callable.find((e) => preferred.test(e.path)) ?? callable.find((e) => !e.params.some((p) => p.required)) ?? callable[0];
}

// --- Stored records ---------------------------------------------------------

export interface TestResult {
  at: number;
  ok: boolean;
  endpointId: string;
  status?: number;
  latencyMs?: number;
  message: string;
}

export type IntegrationStatus = 'needs_credentials' | 'untested' | 'working' | 'failing' | 'disabled';
export type SourceKind = 'docs' | 'openapi' | 'postman' | 'curl' | 'manual';

export interface Integration extends Base {
  spec: IntegrationSpec;
  docsUrl?: string;
  sourceKind: SourceKind;
  status: IntegrationStatus;
  enabled: boolean;
  version: number;
  createdAt: number;
  lastOkAt?: number;
  /** Most recent last, capped at MAX_TESTS. */
  tests: TestResult[];
  /** Most recent last, capped at MAX_ERRORS. Never contains secret values. */
  errors: { at: number; message: string; endpointId?: string }[];
  permissions: { allowWrites: boolean };
  providerId?: string;
}

export const integrations = new Store<Integration>('integrations');

/** What a parser hands back before an integration exists. */
export interface ParsedSource {
  spec: IntegrationSpec;
  notes: string[];
  /** A real credential found in the source. Never stored in the spec. */
  foundSecret?: string;
}

// --- Secrets in the credentials store -----------------------------------------

/**
 * The credentials store holds one string per record. Integration secrets are
 * kept as a small JSON envelope so basic auth and OAuth tokens fit the same
 * record type. The access token's record is bound to the API origin; an
 * OAuth refresh token lives in its own record bound to the token endpoint.
 */
export const storedSecretSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('token'), value: z.string() }),
  z.object({ kind: z.literal('basic'), username: z.string(), password: z.string() }),
  z.object({
    kind: z.literal('oauth2'),
    accessToken: z.string(),
    tokenType: z.string().default('Bearer'),
    expiresAt: z.number().optional(),
    clientId: z.string(),
  }),
  z.object({ kind: z.literal('oauth2_refresh'), refreshToken: z.string(), clientId: z.string(), tokenUrl: z.string() }),
]);
export type StoredSecret = z.infer<typeof storedSecretSchema>;

export function encodeSecret(s: StoredSecret): string {
  return JSON.stringify(s);
}

export function decodeSecret(raw: string): StoredSecret {
  try {
    const parsed = storedSecretSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    /* a bare token */
  }
  return { kind: 'token', value: raw };
}

/** Every secret string inside a stored secret, for redaction. */
export function secretValues(s: StoredSecret): string[] {
  switch (s.kind) {
    case 'token':
      return [s.value];
    case 'basic':
      return [s.password, s.username].filter((v) => v.length >= 4);
    case 'oauth2':
      return [s.accessToken];
    case 'oauth2_refresh':
      return [s.refreshToken];
  }
}

export const refreshOwnerId = (integrationId: string) => `${integrationId}:oauth-refresh`;

// --- Building a spec from a parsed source -------------------------------------

type EndpointInput = z.input<typeof endpointSchema>;

const COMMON_PATH = /(^|[/_-])(me|user|users|account|accounts|list|search|models|items|status|profile|chat|completions|messages|query)([/_-]|$)/i;

function endpointScore(ep: EndpointInput & { deprecated?: boolean }, index: number): number {
  const method = String(ep.method).toUpperCase();
  const required = (ep.params ?? []).filter((p) => p.required && p.in !== 'path').length;
  let score = method === 'GET' ? 4 : method === 'POST' ? 2 : 1;
  if (COMMON_PATH.test(ep.path)) score += 2;
  if (!required) score += 1;
  score -= Math.min(3, Math.max(0, ep.path.split('/').length - 3) * 0.5);
  if (ep.deprecated) score -= 6;
  return score - index / 10000;
}

/**
 * Keep the most useful endpoints when a source has more than MAX_ENDPOINTS,
 * preserving the source's order among those kept.
 */
export function capEndpoints<E extends EndpointInput & { deprecated?: boolean }>(eps: E[], notes: string[]): E[] {
  if (eps.length <= MAX_ENDPOINTS) return eps;
  const keep = new Set(
    eps
      .map((e, i) => ({ i, s: endpointScore(e, i) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, MAX_ENDPOINTS)
      .map((x) => x.i),
  );
  const dropped = eps.length - MAX_ENDPOINTS;
  notes.push(`${dropped} more endpoint${dropped === 1 ? ' was' : 's were'} left out to keep this manageable. Read-only and commonly used ones were kept.`);
  return eps.filter((_, i) => keep.has(i));
}

/**
 * Validate a draft spec, dropping individual endpoints that break the rules
 * (with a note) rather than rejecting the whole source, then fill in the
 * test endpoint and AI-provider hint and make sure no secret survives.
 */
export function finishSpec(draft: Omit<IntegrationSpecInput, 'endpoints'> & { endpoints: (EndpointInput & { deprecated?: boolean })[] }, notes: string[], foundSecret?: string): ParsedSource {
  const capped = capEndpoints(draft.endpoints, notes);
  const kept: EndpointInput[] = [];
  const taken = new Set<string>();
  let rejected = 0;
  for (const raw of capped) {
    const { deprecated: _d, ...ep } = raw;
    const check = endpointSchema.safeParse(ep);
    if (!check.success) {
      rejected++;
      continue;
    }
    kept.push({ ...ep, id: uniqueId(check.data.id, taken) });
  }
  if (rejected) notes.push(`${rejected} endpoint${rejected === 1 ? '' : 's'} could not be used safely (for example an address outside the API, or a forbidden header) and ${rejected === 1 ? 'was' : 'were'} skipped.`);
  if (!kept.length) throw new IntegrationParseError('No usable endpoints were found in that source.');
  const clean = scrubSecret({ ...draft, endpoints: kept }, foundSecret);
  const result = validateSpec(clean);
  if (!result.ok) throw new IntegrationParseError(result.error);
  const spec = result.spec;
  spec.aiProvider = detectAiProvider(spec);
  if (!spec.testEndpointId) spec.testEndpointId = pickTestEndpoint(spec.endpoints)?.id;
  return { spec, notes, foundSecret };
}

/** Drop example values that look like real keys. */
export function safeExample(value: unknown): unknown {
  if (typeof value === 'string') return looksSecret(value) ? undefined : value.slice(0, 500);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value && typeof value === 'object') {
    const json = JSON.stringify(value);
    if (json.length > 2000 || /"(sk-|AIza|eyJ|ghp_)/.test(json)) return undefined;
    return value;
  }
  return undefined;
}

export function inferType(value: unknown): EndpointParam['type'] {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'string';
  const t = typeof value;
  return t === 'number' || t === 'boolean' || t === 'object' ? t : 'string';
}

/** Rough registrable domain ("api.example.co.uk" -> "example.co.uk"). */
export function siteOf(host: string): string {
  const parts = host.toLowerCase().split('.');
  if (parts.length <= 2) return parts.join('.');
  const sld = parts[parts.length - 2]!;
  const twoLevel = parts[parts.length - 1]!.length === 2 && (sld.length <= 3 || ['co', 'com', 'net', 'org', 'gov', 'ac', 'edu'].includes(sld));
  return parts.slice(twoLevel ? -3 : -2).join('.');
}
