import {
  type EndpointParam,
  type IntegrationAuth,
  IntegrationParseError,
  type ParsedSource,
  finishSpec,
  isAllowedHeaderName,
  safeExample,
  slugify,
  uniqueId,
} from './model';

/**
 * Deterministic OpenAPI 3.x / Swagger 2.0 reader. Only local `#/` references
 * are followed, with a depth limit and a cycle guard; remote references are
 * never fetched. Nothing in the document is executed.
 */

type Json = Record<string, unknown>;
const MAX_REF_HOPS = 20;
const MAX_SCHEMA_DEPTH = 6;
const OPERATION_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function looksLikeYaml(text: string): boolean {
  return /^\s*(---\s*\n\s*)?(openapi|swagger)\s*:\s*["']?\d/m.test(text) && !/^\s*[{[]/.test(text);
}

export function isOpenApiDoc(doc: unknown): boolean {
  return isObj(doc) && (typeof doc.openapi === 'string' || doc.swagger === '2.0' || doc.swagger === 2) && isObj(doc.paths);
}

class RefResolver {
  remoteSkipped = 0;
  cyclic = 0;
  constructor(private readonly root: Json) {}

  private pointer(ref: string): unknown {
    let node: unknown = this.root;
    for (const raw of ref.slice(2).split('/')) {
      const key = decodeURIComponent(raw.replace(/~1/g, '/').replace(/~0/g, '~'));
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      if (Array.isArray(node)) node = node[Number(key)];
      else if (isObj(node) && Object.prototype.hasOwnProperty.call(node, key)) node = node[key];
      else return undefined;
    }
    return node;
  }

  /** Follow a chain of $refs to the object they name. */
  deref(node: unknown, seen: ReadonlySet<string> = new Set()): unknown {
    let cur = node;
    const path = new Set(seen);
    for (let hop = 0; isObj(cur) && typeof cur.$ref === 'string'; hop++) {
      const ref = cur.$ref;
      if (!ref.startsWith('#/')) {
        this.remoteSkipped++;
        return {};
      }
      if (path.has(ref) || hop >= MAX_REF_HOPS) {
        this.cyclic++;
        return {};
      }
      path.add(ref);
      cur = this.pointer(ref);
    }
    return cur;
  }

  /** Top-level properties of a schema, merging allOf, with a cycle guard. */
  properties(schema: unknown, depth = 0, seen: Set<string> = new Set()): { props: Record<string, Json>; required: string[] } {
    const out: { props: Record<string, Json>; required: string[] } = { props: {}, required: [] };
    if (depth > MAX_SCHEMA_DEPTH) return out;
    if (isObj(schema) && typeof schema.$ref === 'string') {
      if (seen.has(schema.$ref)) {
        this.cyclic++;
        return out;
      }
      seen = new Set(seen).add(schema.$ref);
    }
    const s = this.deref(schema);
    if (!isObj(s)) return out;
    for (const part of Array.isArray(s.allOf) ? s.allOf : []) {
      const sub = this.properties(part, depth + 1, seen);
      Object.assign(out.props, sub.props);
      out.required.push(...sub.required);
    }
    if (isObj(s.properties)) {
      for (const [k, v] of Object.entries(s.properties)) {
        const d = this.deref(v, seen);
        out.props[k] = isObj(d) ? d : {};
      }
    }
    if (Array.isArray(s.required)) out.required.push(...s.required.filter((r): r is string => typeof r === 'string'));
    return out;
  }
}

function schemaType(schema: unknown): EndpointParam['type'] {
  const t = isObj(schema) ? schema.type : undefined;
  const v = Array.isArray(t) ? t.find((x) => x !== 'null') : t;
  if (v === 'integer' || v === 'number') return 'number';
  if (v === 'boolean' || v === 'array' || v === 'object') return v;
  if (isObj(schema) && (isObj(schema.properties) || schema.allOf)) return 'object';
  return 'string';
}

function oneLine(text: unknown, max: number): string {
  return str(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function resolveServerUrl(server: Json, sourceUrl?: string): string | null {
  let url = str(server.url);
  if (!url) return null;
  const vars = isObj(server.variables) ? server.variables : {};
  url = url.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const v = vars[name];
    return isObj(v) && v.default !== undefined ? String(v.default) : '';
  });
  try {
    return new URL(url, sourceUrl).toString();
  } catch {
    return null;
  }
}

function pickBaseUrl(doc: Json, sourceUrl: string | undefined, notes: string[]): string {
  let candidates: string[] = [];
  if (typeof doc.openapi === 'string') {
    const servers = Array.isArray(doc.servers) ? doc.servers.filter(isObj) : [];
    candidates = servers.map((s) => resolveServerUrl(s, sourceUrl)).filter((u): u is string => !!u);
    if (!candidates.length && sourceUrl) candidates = [new URL(sourceUrl).origin];
  } else {
    const schemes = Array.isArray(doc.schemes) ? doc.schemes.map(String) : [];
    const host = str(doc.host) || (sourceUrl ? new URL(sourceUrl).host : '');
    const basePath = str(doc.basePath) || '';
    if (host) candidates = [`${schemes.includes('https') || !schemes.length ? 'https' : schemes[0]}://${host}${basePath.startsWith('/') || !basePath ? basePath : `/${basePath}`}`];
  }
  const https = candidates.find((c) => c.startsWith('https://'));
  let chosen = https ?? candidates[0] ?? '';
  if (!https && chosen.startsWith('http://')) {
    chosen = `https://${chosen.slice(7)}`;
    notes.push('The document only lists a plain http address; the secure https version will be used instead.');
  }
  if (!chosen) throw new IntegrationParseError('The document does not say which address the API lives at. Paste the base URL from the documentation.');
  if (candidates.length > 1) notes.push(`The document lists ${candidates.length} server addresses; ${chosen.replace(/\/$/, '')} was chosen.`);
  return chosen.replace(/\/+$/, '');
}

function mapAuth(doc: Json, r: RefResolver, notes: string[]): IntegrationAuth {
  const comps = isObj(doc.components) ? doc.components : {};
  const schemes = (isObj(comps.securitySchemes) ? comps.securitySchemes : isObj(doc.securityDefinitions) ? doc.securityDefinitions : {}) as Json;
  const names = Object.keys(schemes);
  if (!names.length) return { type: 'none' };
  const required = (Array.isArray(doc.security) ? doc.security : []).flatMap((req) => (isObj(req) ? Object.keys(req) : []));
  const ordered = [...required.filter((n) => names.includes(n)), ...names];
  for (const name of ordered) {
    const s = r.deref(schemes[name]);
    if (!isObj(s)) continue;
    const type = str(s.type);
    if (type === 'apiKey') {
      const where = str(s.in);
      const keyName = str(s.name);
      if ((where === 'header' || where === 'query') && keyName) {
        if (where === 'header' && keyName.toLowerCase() === 'authorization') return { type: 'bearer', prefix: '' };
        return { type: 'apiKey', in: where, name: keyName };
      }
      if (where === 'cookie') notes.push('This API can use a cookie for its key, which is not supported. Another sign-in method was used if available.');
      continue;
    }
    if (type === 'http') {
      const scheme = str(s.scheme).toLowerCase();
      if (scheme === 'bearer') return { type: 'bearer', prefix: 'Bearer' };
      if (scheme === 'basic') return { type: 'basic' };
      continue;
    }
    if (type === 'basic') return { type: 'basic' };
    if (type === 'oauth2') {
      const flows: Json[] = [];
      if (isObj(s.flows)) {
        if (isObj(s.flows.authorizationCode)) flows.push(s.flows.authorizationCode);
      } else if (str(s.flow) === 'accessCode') flows.push(s);
      const flow = flows[0];
      if (flow && str(flow.authorizationUrl) && str(flow.tokenUrl)) {
        return { type: 'oauth2', authorizationUrl: str(flow.authorizationUrl), tokenUrl: str(flow.tokenUrl), scopes: isObj(flow.scopes) ? Object.keys(flow.scopes).slice(0, 50) : [] };
      }
      notes.push('This API uses an OAuth sign-in flow that is not supported here. You can paste an access token instead.');
      return { type: 'bearer', prefix: 'Bearer' };
    }
    if (type === 'openIdConnect') {
      notes.push('This API signs in with OpenID Connect, which is not supported here. You can paste an access token instead.');
      return { type: 'bearer', prefix: 'Bearer' };
    }
  }
  return { type: 'none' };
}

function responseHint(op: Json, r: RefResolver, oas3: boolean): string {
  const responses = isObj(op.responses) ? op.responses : {};
  const key = ['200', '201', '202', 'default'].find((k) => responses[k] !== undefined);
  if (!key) return '';
  const res = r.deref(responses[key]);
  if (!isObj(res)) return '';
  let schema: unknown = res.schema;
  if (oas3 && isObj(res.content)) {
    const json = Object.entries(res.content).find(([t]) => /json/i.test(t))?.[1];
    schema = isObj(json) ? json.schema : undefined;
  }
  const props = Object.keys(r.properties(schema).props).slice(0, 12);
  const desc = oneLine(res.description, 160);
  return [desc, props.length ? `Fields: ${props.join(', ')}` : ''].filter(Boolean).join('. ').slice(0, 480);
}

interface EndpointDraft {
  id: string;
  method: string;
  path: string;
  summary: string;
  params: EndpointParam[];
  bodyType: 'json' | 'form' | 'none';
  responseHint: string;
  safe: boolean;
  deprecated?: boolean;
}

export function parseOpenApi(input: unknown, sourceUrl?: string): ParsedSource & { dropped: number } {
  let doc = input;
  if (typeof input === 'string') {
    if (looksLikeYaml(input)) {
      throw new IntegrationParseError('This API description is written in YAML. Please paste or link the JSON version (most documentation sites offer an "openapi.json" download).');
    }
    try {
      doc = JSON.parse(input);
    } catch {
      throw new IntegrationParseError('That is not valid JSON, so it could not be read as an OpenAPI document.');
    }
  }
  if (!isOpenApiDoc(doc)) throw new IntegrationParseError('That does not look like an OpenAPI or Swagger document (it has no "openapi"/"swagger" version and "paths").');
  const root = doc as Json;
  const oas3 = typeof root.openapi === 'string';
  if (oas3 && !/^3\./.test(str(root.openapi))) throw new IntegrationParseError(`OpenAPI version ${str(root.openapi)} is not supported. Use a 3.x or Swagger 2.0 document.`);
  const notes: string[] = [];
  const r = new RefResolver(root);
  const info = isObj(root.info) ? root.info : {};
  const baseUrl = pickBaseUrl(root, sourceUrl, notes);
  const auth = mapAuth(root, r, notes);
  const authHeader = auth.type === 'apiKey' && auth.in === 'header' ? auth.name.toLowerCase() : '';
  const authQuery = auth.type === 'apiKey' && auth.in === 'query' ? auth.name : '';

  const endpoints: EndpointDraft[] = [];
  const taken = new Set<string>();
  const tagNames = new Map<string, number>();
  let skippedHeaders = 0;
  let multipart = 0;

  for (const [rawPath, rawItem] of Object.entries(root.paths as Json)) {
    const item = r.deref(rawItem);
    if (!isObj(item)) continue;
    // Paths are relative to the server URL (OpenAPI 3) or basePath (Swagger 2).
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of OPERATION_METHODS) {
      const op = r.deref(item[method]);
      if (!isObj(op)) continue;
      const byKey = new Map<string, Json>();
      for (const p of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        const d = r.deref(p);
        if (isObj(d) && str(d.name)) byKey.set(`${str(d.in)}:${str(d.name)}`, d);
      }
      const params: EndpointParam[] = [];
      let bodyType: EndpointDraft['bodyType'] = 'none';
      for (const p of byKey.values()) {
        const where = str(p.in);
        const name = str(p.name);
        const description = oneLine(p.description, 300);
        if (where === 'path' || where === 'query' || where === 'header') {
          if (where === 'header' && (!isAllowedHeaderName(name) || name.toLowerCase() === authHeader || /^(accept|content-type)$/i.test(name))) {
            if (name.toLowerCase() !== authHeader && !/^(accept|content-type|authorization)$/i.test(name)) skippedHeaders++;
            continue;
          }
          if (where === 'query' && name === authQuery) continue;
          const schema = oas3 ? r.deref(p.schema) : p;
          const example = safeExample(p.example ?? (isObj(schema) ? (schema.example ?? schema.default) : undefined));
          params.push({ name, in: where, required: where === 'path' || p.required === true, description, type: schemaType(schema), ...(example !== undefined ? { example } : {}) });
        } else if (where === 'body') {
          bodyType = 'json';
          params.push(...bodyParams(p.schema, r, p.required === true));
        } else if (where === 'formData') {
          bodyType = 'form';
          if (str(p.type) === 'file') multipart++;
          else params.push({ name, in: 'body', required: p.required === true, description, type: schemaType(p) });
        }
      }
      if (oas3 && op.requestBody !== undefined) {
        const rb = r.deref(op.requestBody);
        if (isObj(rb) && isObj(rb.content)) {
          const entries = Object.entries(rb.content);
          const json = entries.find(([t]) => /json/i.test(t));
          const form = entries.find(([t]) => /x-www-form-urlencoded/i.test(t));
          const chosen = json ?? form;
          if (chosen && isObj(chosen[1])) {
            bodyType = json ? 'json' : 'form';
            params.push(...bodyParams(chosen[1].schema, r, rb.required === true));
          } else if (entries.some(([t]) => /multipart/i.test(t))) multipart++;
        }
      }
      const upper = method.toUpperCase();
      const opId = str(op.operationId);
      const id = uniqueId(slugify(opId || `${method} ${path.replace(/[{}]/g, '')}`), taken);
      const tags = Array.isArray(op.tags) ? op.tags.map(String) : [];
      tags.forEach((t) => tagNames.set(t, (tagNames.get(t) ?? 0) + 1));
      endpoints.push({
        id,
        method: upper,
        path,
        summary: oneLine(op.summary, 200) || oneLine(op.description, 200) || `${upper} ${path}`,
        params: dedupeParams(params),
        bodyType: upper === 'GET' ? 'none' : bodyType === 'none' && params.some((p) => p.in === 'body') ? 'json' : bodyType,
        responseHint: responseHint(op, r, oas3),
        safe: upper === 'GET',
        deprecated: op.deprecated === true,
      });
    }
  }
  if (!endpoints.length) throw new IntegrationParseError('The document does not describe any endpoints that can be used.');

  if (r.remoteSkipped) notes.push(`${r.remoteSkipped} reference${r.remoteSkipped === 1 ? '' : 's'} to other files were not followed, so some details may be missing.`);
  if (skippedHeaders) notes.push(`${skippedHeaders} header parameter${skippedHeaders === 1 ? ' was' : 's were'} skipped because AutoPilot sets those itself or does not allow them.`);
  if (multipart) notes.push(`${multipart} operation${multipart === 1 ? '' : 's'} upload files, which is not supported yet.`);

  const tagsDoc = Array.isArray(root.tags) ? root.tags.filter(isObj) : [];
  const capabilities = [...tagNames.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([t]) => {
      const d = oneLine(tagsDoc.find((x) => x.name === t)?.description, 120);
      return d ? `${t}: ${d}` : t;
    });
  const before = endpoints.length;
  const title = oneLine(info.title, 80) || new URL(baseUrl).hostname;
  const parsed = finishSpec(
    {
      name: title,
      provider: providerFromHost(new URL(baseUrl).hostname) || title,
      description: oneLine(info.description, 600),
      baseUrl,
      auth,
      endpoints,
      capabilities: capabilities.length ? capabilities : endpoints.slice(0, 10).map((e) => e.summary),
    },
    notes,
  );
  return { ...parsed, dropped: Math.max(0, before - parsed.spec.endpoints.length) };
}

function bodyParams(schema: unknown, r: RefResolver, required: boolean): EndpointParam[] {
  const { props, required: req } = r.properties(schema);
  const names = Object.keys(props);
  if (!names.length) {
    const s = r.deref(schema);
    return [{ name: 'body', in: 'body', required, description: 'The request body.', type: isObj(s) ? schemaType(s) : 'object' }];
  }
  return names.slice(0, 40).map((name) => {
    const p = props[name]!;
    const example = safeExample(p.example ?? p.default);
    return { name, in: 'body' as const, required: req.includes(name), description: oneLine(p.description, 300), type: schemaType(p), ...(example !== undefined ? { example } : {}) };
  });
}

function dedupeParams(params: EndpointParam[]): EndpointParam[] {
  const seen = new Set<string>();
  return params.filter((p) => {
    const key = `${p.in}:${p.in === 'header' ? p.name.toLowerCase() : p.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function providerFromHost(host: string): string {
  const parts = host.toLowerCase().split('.').filter((p) => !['www', 'api', 'docs', 'developer', 'developers', 'platform'].includes(p));
  const name = parts.length >= 2 ? parts[parts.length - 2]! : (parts[0] ?? '');
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : '';
}
