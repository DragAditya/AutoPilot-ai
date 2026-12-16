import {
  type EndpointParam,
  type IntegrationAuth,
  IntegrationParseError,
  METHODS,
  type ParsedSource,
  finishSpec,
  inferType,
  isAllowedHeaderName,
  isPlaceholderSecret,
  looksSecret,
  safeExample,
  slugify,
} from './model';
import { providerFromHost } from './openapi';

/**
 * Postman collection v2.0 / v2.1 reader. Folders are walked (depth-limited),
 * {{variables}} that cannot be resolved to a literal collection value stay as
 * {param} placeholders, and auth blocks become the auth scheme. A literal
 * key found in the collection is returned separately, never kept in the spec.
 */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const MAX_DEPTH = 12;
const MAX_REQUESTS = 2000;

export function isPostmanCollection(doc: unknown): boolean {
  if (!isObj(doc)) return false;
  const info = isObj(doc.info) ? doc.info : undefined;
  return (!!info && /getpostman\.com|postman/i.test(str(info.schema))) || (!!info && Array.isArray(doc.item));
}

interface RawRequest {
  name: string;
  method: string;
  url: string;
  query: { key: string; value: string; description: string; disabled: boolean }[];
  headers: { key: string; value: string; disabled: boolean }[];
  body: Json | undefined;
  auth: Json | undefined;
  description: string;
  folder: string;
}

function descriptionOf(v: unknown): string {
  const text = isObj(v) ? str(v.content) : str(v);
  return text.replace(/[#*_`>]+/g, '').replace(/\s+/g, ' ').trim();
}

/** Read one attribute of an auth block in either v2.0 (object) or v2.1 (array of {key,value}) form. */
function authAttr(block: unknown, key: string): string {
  if (Array.isArray(block)) {
    const hit = block.find((x) => isObj(x) && x.key === key);
    return isObj(hit) ? str(hit.value) : '';
  }
  return isObj(block) ? str(block[key]) : '';
}

function walk(items: unknown, inherited: Json | undefined, folder: string, depth: number, out: RawRequest[]): void {
  if (!Array.isArray(items) || depth > MAX_DEPTH) return;
  for (const item of items) {
    if (!isObj(item) || out.length >= MAX_REQUESTS) continue;
    const auth = isObj(item.auth) ? item.auth : inherited;
    if (Array.isArray(item.item)) {
      walk(item.item, auth, [folder, str(item.name)].filter(Boolean).join(' / '), depth + 1, out);
      continue;
    }
    const req = item.request;
    if (req === undefined) continue;
    const r: Json = typeof req === 'string' ? { url: req } : isObj(req) ? req : {};
    const url = r.url;
    let raw = '';
    let query: RawRequest['query'] = [];
    if (typeof url === 'string') raw = url;
    else if (isObj(url)) {
      raw = str(url.raw);
      if (!raw) {
        const host = Array.isArray(url.host) ? url.host.map(str).join('.') : str(url.host);
        const path = Array.isArray(url.path) ? url.path.map((p) => (isObj(p) ? str(p.value) : str(p))).join('/') : str(url.path);
        raw = `${str(url.protocol) || 'https'}://${host}/${path}`;
      }
      if (Array.isArray(url.query)) {
        query = url.query.filter(isObj).map((q) => ({ key: str(q.key), value: str(q.value), description: descriptionOf(q.description), disabled: q.disabled === true }));
      }
    }
    const headers = (Array.isArray(r.header) ? r.header : [])
      .filter(isObj)
      .map((h) => ({ key: str(h.key), value: str(h.value), disabled: h.disabled === true }));
    out.push({
      name: str(item.name),
      method: (str(r.method) || 'GET').toUpperCase(),
      url: raw,
      query,
      headers,
      body: isObj(r.body) ? r.body : undefined,
      auth: isObj(r.auth) ? r.auth : auth,
      description: descriptionOf(r.description),
      folder,
    });
  }
}

const VAR = /\{\{\s*([^{}\s]+)\s*\}\}/g;

interface Located {
  origin: string;
  segments: string[];
  query: { key: string; value: string }[];
}

/** Resolve variables that hold literal URLs (e.g. {{baseUrl}}) and split the address. */
function locate(raw: string, vars: Map<string, string>): Located | null {
  let text = raw.trim();
  for (let i = 0; i < 5 && VAR.test(text); i++) {
    VAR.lastIndex = 0;
    text = text.replace(VAR, (m, name: string) => {
      const v = vars.get(name);
      return v !== undefined && /^https?:\/\/|^[A-Za-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(v) ? v.replace(/\/+$/, '') : m;
    });
  }
  VAR.lastIndex = 0;
  const [beforeHash] = text.split('#');
  const [addr = '', qs = ''] = (beforeHash ?? '').split('?');
  const withScheme = /^[a-z]+:\/\//i.test(addr) ? addr : `https://${addr}`;
  const m = /^([a-z]+):\/\/([^/]+)(\/.*)?$/i.exec(withScheme);
  if (!m) return null;
  const host = m[2]!;
  if (/\{\{/.test(host)) return null;
  const scheme = m[1]!.toLowerCase() === 'http' ? 'https' : m[1]!.toLowerCase();
  const segments = (m[3] ?? '').split('/').filter(Boolean);
  const query = qs
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const [k = '', ...rest] = pair.split('=');
      return { key: safeDecode(k), value: safeDecode(rest.join('=')) };
    });
  return { origin: `${scheme}://${host.toLowerCase()}`, segments, query };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function segmentToPath(seg: string): { text: string; params: string[] } {
  const params: string[] = [];
  if (/^:[A-Za-z_][A-Za-z0-9_]*$/.test(seg)) {
    params.push(seg.slice(1));
    return { text: `{${seg.slice(1)}}`, params };
  }
  const text = seg.replace(VAR, (_, name: string) => {
    const clean = name.replace(/[^A-Za-z0-9_.-]/g, '_');
    params.push(clean);
    return `{${clean}}`;
  });
  VAR.lastIndex = 0;
  return { text, params };
}

const KEYISH = /^(x-)?(api[-_]?key|apikey|key|token|access[-_]?token|auth[-_]?token|x-auth-token|subscription-key|ocp-apim-subscription-key)$|-api-key$|-token$/i;

export function parsePostman(input: unknown): ParsedSource {
  let doc = input;
  if (typeof input === 'string') {
    try {
      doc = JSON.parse(input);
    } catch {
      throw new IntegrationParseError('That is not valid JSON, so it could not be read as a Postman collection.');
    }
  }
  if (isObj(doc) && isObj(doc.collection) && isPostmanCollection(doc.collection)) doc = doc.collection;
  if (isObj(doc) && Array.isArray(doc.requests) && !Array.isArray(doc.item)) {
    throw new IntegrationParseError('This is an old (v1) Postman collection. In Postman, export it again as "Collection v2.1" and paste that.');
  }
  if (!isPostmanCollection(doc)) throw new IntegrationParseError('That does not look like a Postman collection.');
  const col = doc as Json;
  const info = col.info as Json;
  const notes: string[] = [];
  const vars = new Map<string, string>();
  for (const v of Array.isArray(col.variable) ? col.variable : []) if (isObj(v) && str(v.key)) vars.set(str(v.key), str(v.value));

  const raw: RawRequest[] = [];
  walk(col.item, isObj(col.auth) ? col.auth : undefined, '', 0, raw);
  if (!raw.length) throw new IntegrationParseError('The collection does not contain any requests.');

  const located = raw.map((r) => ({ r, loc: locate(r.url, vars) }));
  const counts = new Map<string, number>();
  for (const { loc } of located) if (loc) counts.set(loc.origin, (counts.get(loc.origin) ?? 0) + 1);
  const origin = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!origin) throw new IntegrationParseError('The requests in this collection do not include a usable web address. Set the collection variables (such as baseUrl) to real values and export again.');
  const usable = located.filter((x): x is { r: RawRequest; loc: Located } => x.loc?.origin === origin);
  const offOrigin = raw.length - usable.length;
  if (offOrigin) notes.push(`${offOrigin} request${offOrigin === 1 ? ' goes' : 's go'} to a different address and ${offOrigin === 1 ? 'was' : 'were'} left out.`);

  // Base path = the literal leading segments every request shares.
  let common = usable[0]!.loc.segments.filter((s) => !/[{}:]/.test(s));
  for (const { loc } of usable) {
    let i = 0;
    while (i < common.length && loc.segments[i] === common[i]) i++;
    common = common.slice(0, i);
  }
  // Keep at least one segment in every endpoint path.
  while (common.length && usable.some(({ loc }) => loc.segments.length <= common.length)) common = common.slice(0, -1);
  const baseUrl = `${origin}${common.length ? `/${common.join('/')}` : ''}`;

  // Auth: the collection's own block, else the most common request block.
  let foundSecret: string | undefined;
  const authBlocks = usable.map(({ r }) => r.auth).filter(isObj);
  const authBlock = isObj(col.auth) ? col.auth : mostCommon(authBlocks);
  let auth: IntegrationAuth = { type: 'none' };
  const take = (value: string) => {
    const v = value.trim();
    if (!v || isPlaceholderSecret(v) || /\{\{/.test(v)) return;
    foundSecret ??= v;
  };
  if (authBlock) {
    const type = str(authBlock.type);
    const block = authBlock[type];
    if (type === 'bearer') {
      auth = { type: 'bearer', prefix: 'Bearer' };
      take(authAttr(block, 'token'));
    } else if (type === 'apikey') {
      const name = authAttr(block, 'key') || 'X-API-Key';
      const where = authAttr(block, 'in') === 'query' ? 'query' : 'header';
      auth = where === 'header' && name.toLowerCase() === 'authorization' ? { type: 'bearer', prefix: '' } : { type: 'apiKey', in: where, name };
      take(authAttr(block, 'value'));
    } else if (type === 'basic') {
      auth = { type: 'basic' };
      const u = authAttr(block, 'username');
      const p = authAttr(block, 'password');
      if (u && p && !/\{\{/.test(u + p) && !isPlaceholderSecret(p)) foundSecret = `${u}:${p}`;
    } else if (type === 'oauth2') {
      const authUrl = authAttr(block, 'authUrl');
      const tokenUrl = authAttr(block, 'accessTokenUrl');
      if (authUrl && tokenUrl && !/\{\{/.test(authUrl + tokenUrl)) {
        auth = { type: 'oauth2', authorizationUrl: authUrl, tokenUrl, scopes: authAttr(block, 'scope').split(/[\s,]+/).filter(Boolean), clientId: authAttr(block, 'clientId') || undefined };
        if (auth.clientId && /\{\{/.test(auth.clientId)) auth.clientId = undefined;
      } else {
        auth = { type: 'bearer', prefix: 'Bearer' };
        notes.push('The collection uses OAuth without complete sign-in addresses. You can paste an access token instead.');
      }
      take(authAttr(block, 'accessToken'));
    } else if (type && type !== 'noauth') {
      notes.push(`The collection uses "${type}" authentication, which is not supported. You may need to add the key by hand.`);
    }
  }

  const endpoints = [];
  let skippedMethods = 0;
  for (const { r, loc } of usable) {
    if (!(METHODS as readonly string[]).includes(r.method)) {
      skippedMethods++;
      continue;
    }
    const params: EndpointParam[] = [];
    const parts = loc.segments.slice(common.length).map(segmentToPath);
    const path = `/${parts.map((p) => p.text).join('/')}`;
    for (const name of new Set(parts.flatMap((p) => p.params))) params.push({ name, in: 'path', required: true, description: '', type: 'string' });

    const queryList = r.query.length ? r.query : loc.query.map((q) => ({ ...q, description: '', disabled: false }));
    for (const q of queryList) {
      if (!q.key || /\{\{/.test(q.key)) continue;
      if (auth.type === 'apiKey' && auth.in === 'query' && q.key === auth.name) {
        take(q.value);
        continue;
      }
      if (KEYISH.test(q.key) && auth.type === 'none') {
        auth = { type: 'apiKey', in: 'query', name: q.key };
        take(q.value);
        continue;
      }
      const example = /\{\{/.test(q.value) ? undefined : safeExample(q.value);
      params.push({ name: q.key, in: 'query', required: false, description: q.description.slice(0, 300), type: 'string', ...(example !== undefined && example !== '' ? { example } : {}) });
    }

    let contentType = '';
    for (const h of r.headers) {
      if (h.disabled || !h.key) continue;
      const lower = h.key.toLowerCase();
      if (lower === 'content-type') {
        contentType = h.value.toLowerCase();
        continue;
      }
      if (lower === 'authorization') {
        const m = /^(\w+)\s+(.+)$/.exec(h.value.trim());
        if (auth.type === 'none' && m) auth = m[1]!.toLowerCase() === 'basic' ? { type: 'basic' } : { type: 'bearer', prefix: m[1]!.toLowerCase() === 'bearer' ? 'Bearer' : m[1]! };
        if (m && m[1]!.toLowerCase() !== 'basic') take(m[2]!);
        continue;
      }
      if (auth.type === 'apiKey' && auth.in === 'header' && lower === auth.name.toLowerCase()) {
        take(h.value);
        continue;
      }
      if (KEYISH.test(h.key) && auth.type === 'none') {
        auth = { type: 'apiKey', in: 'header', name: h.key };
        take(h.value);
        continue;
      }
      if (!isAllowedHeaderName(h.key) || /^(accept-encoding|user-agent|content-length|cache-control|postman-token)$/i.test(h.key)) continue;
      if (looksSecret(h.value)) {
        take(h.value);
        continue;
      }
      const example = /\{\{/.test(h.value) ? undefined : h.value.slice(0, 200);
      params.push({ name: h.key, in: 'header', required: !!example, description: '', type: 'string', ...(example ? { example } : {}) });
    }

    let bodyType: 'json' | 'form' | 'none' = 'none';
    const body = r.body;
    if (body && r.method !== 'GET' && body.disabled !== true) {
      const mode = str(body.mode);
      if (mode === 'raw') {
        const text = str(body.raw);
        const lang = isObj(body.options) && isObj(body.options.raw) ? str(body.options.raw.language) : '';
        const parsed = parseJsonLoose(text);
        if (parsed !== undefined || lang === 'json' || contentType.includes('json')) {
          bodyType = 'json';
          if (isObj(parsed)) {
            for (const [k, v] of Object.entries(parsed).slice(0, 40)) {
              const example = safeExample(v);
              params.push({ name: k, in: 'body', required: false, description: '', type: inferType(v), ...(example !== undefined ? { example } : {}) });
            }
          } else params.push({ name: 'body', in: 'body', required: !!text.trim(), description: 'The request body.', type: Array.isArray(parsed) ? 'array' : 'object' });
        }
      } else if (mode === 'urlencoded' || mode === 'formdata') {
        bodyType = 'form';
        const fields = Array.isArray(body[mode]) ? (body[mode] as unknown[]).filter(isObj) : [];
        let files = 0;
        for (const f of fields) {
          if (f.disabled === true || !str(f.key)) continue;
          if (f.type === 'file') {
            files++;
            continue;
          }
          const value = str(f.value);
          const example = /\{\{/.test(value) ? undefined : safeExample(value);
          params.push({ name: str(f.key), in: 'body', required: false, description: descriptionOf(f.description).slice(0, 300), type: 'string', ...(example !== undefined && example !== '' ? { example } : {}) });
        }
        if (files) notes.push(`"${r.name}" uploads files, which is not supported yet.`);
      } else if (mode === 'graphql') {
        bodyType = 'json';
        params.push({ name: 'query', in: 'body', required: true, description: 'GraphQL query', type: 'string' }, { name: 'variables', in: 'body', required: false, description: 'GraphQL variables', type: 'object' });
      }
    }

    const summary = [r.name, r.description].filter(Boolean).join(': ').slice(0, 200) || `${r.method} ${path}`;
    endpoints.push({
      id: slugify(r.name || `${r.method} ${path.replace(/[{}]/g, '')}`),
      method: r.method,
      path,
      summary,
      params,
      bodyType: r.method === 'GET' ? ('none' as const) : bodyType,
      responseHint: '',
      safe: r.method === 'GET',
    });
  }
  if (skippedMethods) notes.push(`${skippedMethods} request${skippedMethods === 1 ? ' uses' : 's use'} an HTTP method that is not supported and ${skippedMethods === 1 ? 'was' : 'were'} skipped.`);
  if (foundSecret) notes.push('The collection contained a real key. It was not saved in the integration; you can choose to store it securely in your vault.');

  const host = new URL(origin).hostname;
  const name = str(info.name).trim().slice(0, 80) || host;
  const folders = [...new Set(usable.map(({ r }) => r.folder).filter(Boolean))].slice(0, 20);
  return finishSpec(
    {
      name,
      provider: providerFromHost(host) || name,
      description: descriptionOf(info.description).slice(0, 600),
      baseUrl,
      auth,
      endpoints,
      capabilities: folders.length ? folders : endpoints.slice(0, 10).map((e) => e.summary),
    },
    notes,
    foundSecret,
  );
}

function mostCommon(blocks: Json[]): Json | undefined {
  const counts = new Map<string, { n: number; b: Json }>();
  for (const b of blocks) {
    const k = str(b.type);
    const e = counts.get(k) ?? { n: 0, b };
    e.n++;
    counts.set(k, e);
  }
  return [...counts.values()].sort((a, b) => b.n - a.n)[0]?.b;
}

/** Parse JSON bodies that contain unquoted {{variables}}. */
function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  if (!t || !/^[{[]/.test(t)) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    try {
      return JSON.parse(t.replace(/(:\s*|\[\s*|,\s*)\{\{([^{}]+)\}\}/g, '$1"{{$2}}"'));
    } catch {
      return undefined;
    }
  }
}
