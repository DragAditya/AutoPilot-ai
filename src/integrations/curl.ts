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
 * cURL example reader. A real shell-style tokenizer (quotes, escapes, ANSI-C
 * strings, line continuations, command separators) feeds an option parser
 * that understands the flags documentation actually uses. Credentials are
 * recognised by position and turned into the auth scheme; the secret itself
 * is returned separately and never kept in the spec. Nothing is executed.
 */

// --- Tokenizer ---------------------------------------------------------------

/** Split shell text into commands, each a list of words. */
export function tokenizeShell(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let cur: string | null = null;
  const src = text.replace(/\r\n?/g, '\n');
  const endWord = () => {
    if (cur !== null) words.push(cur);
    cur = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i]!;
    // Shell prompts copied from docs: "$ curl ..." or "> curl ...".
    if (cur === null && words.length === 0 && (ch === '$' || ch === '>') && src[i + 1] === ' ') {
      i += 2;
      continue;
    }
    if (ch === '\\') {
      if (src[i + 1] === '\n') {
        i += 2;
        continue;
      }
      if (i + 1 < n) {
        cur = (cur ?? '') + src[i + 1]!;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    // Windows cmd (^) and PowerShell (`) line continuations.
    if ((ch === '^' || ch === '`') && /^[ \t]*\n/.test(src.slice(i + 1))) {
      i = src.indexOf('\n', i) + 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      endWord();
      i++;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      endCommand();
      i++;
      continue;
    }
    if (ch === '#' && cur === null) {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (ch === "'") {
      const close = src.indexOf("'", i + 1);
      if (close < 0) throw new IntegrationParseError('A single quote in the cURL command is never closed.');
      cur = (cur ?? '') + src.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '$' && src[i + 1] === "'") {
      const { value, end } = readAnsiC(src, i + 2);
      cur = (cur ?? '') + value;
      i = end;
      continue;
    }
    if (ch === '"') {
      let value = '';
      let j = i + 1;
      for (;;) {
        if (j >= n) throw new IntegrationParseError('A double quote in the cURL command is never closed.');
        const c = src[j]!;
        if (c === '"') break;
        if (c === '\\' && j + 1 < n) {
          const next = src[j + 1]!;
          if (next === '\n') {
            j += 2;
            continue;
          }
          if ('"\\$`'.includes(next)) {
            value += next;
            j += 2;
            continue;
          }
        }
        value += c;
        j++;
      }
      cur = (cur ?? '') + value;
      i = j + 1;
      continue;
    }
    cur = (cur ?? '') + ch;
    i++;
  }
  endCommand();
  return commands;
}

function readAnsiC(src: string, start: number): { value: string; end: number } {
  let value = '';
  let j = start;
  const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v' };
  for (;;) {
    if (j >= src.length) throw new IntegrationParseError("A $'...' string in the cURL command is never closed.");
    const c = src[j]!;
    if (c === "'") return { value, end: j + 1 };
    if (c === '\\' && j + 1 < src.length) {
      const e = src[j + 1]!;
      const hex = e === 'x' ? /^[0-9a-fA-F]{1,2}/.exec(src.slice(j + 2)) : e === 'u' ? /^[0-9a-fA-F]{1,4}/.exec(src.slice(j + 2)) : null;
      if (hex) {
        value += String.fromCharCode(parseInt(hex[0], 16));
        j += 2 + hex[0].length;
        continue;
      }
      value += map[e] ?? `\\${e}`;
      j += 2;
      continue;
    }
    value += c;
    j++;
  }
}

// --- Option parser -------------------------------------------------------------

export interface CurlRequest {
  method: string;
  url: string;
  headers: [string, string][];
  data: string[];
  json: boolean;
  form: [string, string][];
  user?: string;
  get: boolean;
  bearer?: string;
  notes: string[];
}

const SHORT_WITH_ARG = new Set('XHdubFAeEokmwxcTKrYyzCtQ'.split(''));
const LONG_WITH_ARG = new Set([
  'request', 'header', 'data', 'data-raw', 'data-binary', 'data-ascii', 'data-urlencode', 'json', 'user', 'url', 'form', 'form-string',
  'user-agent', 'referer', 'output', 'max-time', 'connect-timeout', 'write-out', 'proxy', 'proxy-user', 'cookie', 'cookie-jar', 'cacert',
  'capath', 'cert', 'cert-type', 'key', 'key-type', 'pass', 'retry', 'retry-delay', 'retry-max-time', 'oauth2-bearer', 'aws-sigv4',
  'resolve', 'connect-to', 'interface', 'limit-rate', 'max-filesize', 'max-redirs', 'range', 'upload-file', 'config', 'trace',
  'trace-ascii', 'dump-header', 'stderr', 'netrc-file', 'preproxy', 'unix-socket', 'abstract-unix-socket', 'request-target', 'variable', 'expand-data', 'expand-url', 'expand-header',
]);

export function parseCurlArgs(words: string[]): CurlRequest {
  const req: CurlRequest = { method: '', url: '', headers: [], data: [], json: false, form: [], get: false, notes: [] };
  const apply = (opt: string, arg: string) => {
    switch (opt) {
      case 'X':
      case 'request':
        req.method = arg.toUpperCase();
        break;
      case 'H':
      case 'header': {
        const idx = arg.indexOf(':');
        if (idx > 0) req.headers.push([arg.slice(0, idx).trim(), arg.slice(idx + 1).trim()]);
        break;
      }
      case 'd':
      case 'data':
      case 'data-raw':
      case 'data-binary':
      case 'data-ascii':
        if (arg.startsWith('@') && opt !== 'data-raw') req.notes.push('The example reads its body from a file, which cannot be followed; the body fields may be missing.');
        else req.data.push(arg);
        break;
      case 'data-urlencode': {
        const eq = arg.indexOf('=');
        req.data.push(eq > 0 ? `${arg.slice(0, eq)}=${encodeURIComponent(arg.slice(eq + 1))}` : encodeURIComponent(arg.replace(/^=/, '')));
        break;
      }
      case 'json':
        req.json = true;
        req.data.push(arg);
        break;
      case 'u':
      case 'user':
        req.user = arg;
        break;
      case 'url':
        req.url = arg;
        break;
      case 'F':
      case 'form':
      case 'form-string': {
        const eq = arg.indexOf('=');
        if (eq > 0) req.form.push([arg.slice(0, eq), arg.slice(eq + 1)]);
        break;
      }
      case 'oauth2-bearer':
        req.bearer = arg;
        break;
      case 'b':
      case 'cookie':
        req.notes.push('The example sends a cookie, which AutoPilot never does; it was ignored.');
        break;
      default:
        break;
    }
  };
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === '--') {
      if (!req.url && words[i + 1]) req.url = words[i + 1]!;
      break;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = (eq > 0 ? w.slice(2, eq) : w.slice(2)).toLowerCase();
      if (name === 'get') req.get = true;
      else if (name === 'head') req.notes.push('HEAD requests are not supported; the example was treated as GET.');
      else if (LONG_WITH_ARG.has(name)) apply(name, eq > 0 ? w.slice(eq + 1) : (words[++i] ?? ''));
      continue;
    }
    if (w.startsWith('-') && w.length > 1) {
      for (let j = 1; j < w.length; j++) {
        const c = w[j]!;
        if (c === 'G') req.get = true;
        else if (c === 'I') req.notes.push('HEAD requests are not supported; the example was treated as GET.');
        else if (SHORT_WITH_ARG.has(c)) {
          const rest = w.slice(j + 1);
          apply(c, rest || (words[++i] ?? ''));
          break;
        }
      }
      continue;
    }
    if (!req.url) req.url = w;
  }
  return req;
}

// --- Turning requests into a spec ----------------------------------------------

const KEY_HEADER = /^(x-)?(api[-_]?key|apikey|auth[-_]?token|access[-_]?token|token)$|^x-.*-(key|token)$|-api-key$|^(ocp-apim-subscription-key|private-token|x-goog-api-key)$/i;
const KEY_QUERY = /^(api[-_]?key|apikey|key|access[-_]?token|token|auth[-_]?token|appid|app[-_]?id|app[-_]?key|client[-_]?secret)$/i;
const DROP_HEADERS = /^(accept-encoding|user-agent|content-length|connection|cache-control|pragma)$/i;

interface UrlParts {
  origin: string;
  segments: string[];
  query: [string, string][];
}

function splitUrl(raw: string): UrlParts {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?/i.exec(withScheme);
  if (!m) throw new IntegrationParseError('The cURL example does not contain a web address that could be read.');
  const host = m[2]!.toLowerCase();
  if (/[${}<>]/.test(host)) throw new IntegrationParseError('The address in the cURL example is a placeholder. Replace it with the real API address and try again.');
  const scheme = m[1]!.toLowerCase();
  if (scheme !== 'https' && scheme !== 'http') throw new IntegrationParseError('Only https web addresses can be used.');
  const query = (m[4] ?? '')
    .slice(1)
    .split('&')
    .filter(Boolean)
    .map((pair): [string, string] => {
      const eq = pair.indexOf('=');
      return eq < 0 ? [dec(pair), ''] : [dec(pair.slice(0, eq)), dec(pair.slice(eq + 1))];
    });
  return { origin: `https://${host}`, segments: (m[3] ?? '').split('/').filter(Boolean), query };
}

function dec(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function placeholderSegment(seg: string): string | null {
  const d = dec(seg);
  const m = /^(?:\{\{?\s*([A-Za-z_][\w.-]*)\s*\}?\}|:([A-Za-z_]\w*)|<([A-Za-z_][\w -]*)>|\$\{?([A-Za-z_]\w*)\}?)$/.exec(d);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim().replace(/[\s-]+/g, '_');
}

function decodeBasic(value: string): string | undefined {
  try {
    const text = typeof atob === 'function' ? atob(value) : '';
    return text.includes(':') ? text : undefined;
  } catch {
    return undefined;
  }
}

export function parseCurl(text: string): ParsedSource {
  const commands = tokenizeShell(text).filter((w) => w[0] === 'curl' || w[0] === 'curl.exe');
  if (!commands.length) throw new IntegrationParseError('No cURL command was found. Paste a command that starts with "curl".');
  const notes: string[] = [];
  let auth: IntegrationAuth = { type: 'none' };
  let foundSecret: string | undefined;
  let placeholderAuth = false;
  const take = (value: string) => {
    const v = value.trim();
    if (!v) return;
    if (isPlaceholderSecret(v) || /^\$|\$\{|\{\{|<.*>/.test(v)) {
      placeholderAuth = true;
      return;
    }
    foundSecret ??= v;
  };
  const setAuth = (a: IntegrationAuth) => {
    if (auth.type === 'none') auth = a;
  };

  const requests = commands.map((w) => {
    const r = parseCurlArgs(w);
    r.notes.forEach((n) => notes.includes(n) || notes.push(n));
    if (!r.url) throw new IntegrationParseError('One of the cURL commands has no web address.');
    return { r, url: splitUrl(r.url) };
  });

  const origin = requests[0]!.url.origin;
  const same = requests.filter((x) => x.url.origin === origin);
  if (same.length < requests.length) notes.push(`${requests.length - same.length} command${requests.length - same.length === 1 ? ' uses' : 's use'} a different address and ${requests.length - same.length === 1 ? 'was' : 'were'} left out.`);

  // Base path: only leading version-like segments ("/v1", "/api/v2") shared by every command,
  // so a single example such as /v1/chat/completions keeps its full endpoint path.
  const VERSIONISH = /^(v\d+(\.\d+)?([a-z]+\d*)?|api|rest|public|openai)$/i;
  let common = [...same[0]!.url.segments];
  const lead = common.findIndex((s) => !VERSIONISH.test(s));
  common = lead < 0 ? common : common.slice(0, lead);
  for (const { url } of same) {
    let i = 0;
    while (i < common.length && url.segments[i] === common[i]) i++;
    common = common.slice(0, i);
  }
  while (common.length && same.some(({ url }) => url.segments.length <= common.length)) common = common.slice(0, -1);
  const baseUrl = `${origin}${common.length ? `/${common.join('/')}` : ''}`;

  const endpoints = same.map(({ r, url }) => {
    const params: EndpointParam[] = [];
    const pathParts = url.segments.slice(common.length).map((seg) => {
      const name = placeholderSegment(seg);
      if (name) {
        if (!params.some((p) => p.name === name)) params.push({ name, in: 'path', required: true, description: '', type: 'string' });
        return `{${name}}`;
      }
      return seg;
    });
    const path = `/${pathParts.join('/')}`;

    let contentType = '';
    for (const [name, value] of r.headers) {
      const lower = name.toLowerCase();
      if (lower === 'authorization') {
        const m = /^(\w+)\s+(.+)$/.exec(value);
        if (m && m[1]!.toLowerCase() === 'basic') {
          setAuth({ type: 'basic' });
          const decoded = decodeBasic(m[2]!.trim());
          if (decoded) take(decoded);
          else take(m[2]!);
        } else if (m) {
          setAuth({ type: 'bearer', prefix: m[1]!.toLowerCase() === 'bearer' ? 'Bearer' : m[1]! });
          take(m[2]!);
        } else {
          setAuth({ type: 'bearer', prefix: '' });
          take(value);
        }
        continue;
      }
      if (KEY_HEADER.test(name)) {
        setAuth({ type: 'apiKey', in: 'header', name });
        take(value);
        continue;
      }
      if (lower === 'content-type') {
        contentType = value.toLowerCase();
        continue;
      }
      if (DROP_HEADERS.test(name) || !isAllowedHeaderName(name)) continue;
      if (looksSecret(value)) {
        setAuth({ type: 'apiKey', in: 'header', name });
        take(value);
        continue;
      }
      params.push({ name, in: 'header', required: true, description: '', type: 'string', example: value.slice(0, 200) });
    }
    if (r.user !== undefined) {
      setAuth({ type: 'basic' });
      if (r.user.includes(':')) take(r.user);
      else placeholderAuth = true;
    }
    if (r.bearer !== undefined) {
      setAuth({ type: 'bearer', prefix: 'Bearer' });
      take(r.bearer);
    }

    const addQuery = (key: string, value: string) => {
      if (!key) return;
      if ((auth.type === 'none' || (auth.type === 'apiKey' && auth.in === 'query' && auth.name === key)) && KEY_QUERY.test(key)) {
        setAuth({ type: 'apiKey', in: 'query', name: key });
        take(value);
        return;
      }
      if (params.some((p) => p.in === 'query' && p.name === key)) return;
      const example = safeExample(value);
      params.push({ name: key, in: 'query', required: false, description: '', type: 'string', ...(example !== undefined && example !== '' ? { example } : {}) });
    };
    url.query.forEach(([k, v]) => addQuery(k, v));

    let method = r.method || (r.data.length || r.form.length || r.json ? (r.get ? 'GET' : 'POST') : 'GET');
    if (method === 'HEAD') method = 'GET';
    let bodyType: 'json' | 'form' | 'none' = 'none';
    const body = r.data.join('&');
    if (r.get && body) {
      for (const pair of body.split('&')) {
        const eq = pair.indexOf('=');
        addQuery(dec(eq < 0 ? pair : pair.slice(0, eq)), eq < 0 ? '' : dec(pair.slice(eq + 1)));
      }
    } else if (r.form.length) {
      bodyType = 'form';
      for (const [k, v] of r.form) {
        if (v.startsWith('@')) {
          notes.push('The example uploads a file, which is not supported yet.');
          continue;
        }
        const example = safeExample(v);
        params.push({ name: k, in: 'body', required: false, description: '', type: 'string', ...(example !== undefined ? { example } : {}) });
      }
    } else if (body) {
      const json = r.json || contentType.includes('json') || /^\s*[{[]/.test(r.data[0] ?? '');
      if (json) {
        bodyType = 'json';
        let parsed: unknown;
        try {
          parsed = JSON.parse(r.data[0] ?? '');
        } catch {
          parsed = undefined;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed).slice(0, 40)) {
            const example = safeExample(v);
            params.push({ name: k, in: 'body', required: true, description: '', type: inferType(v), ...(example !== undefined ? { example } : {}) });
          }
        } else params.push({ name: 'body', in: 'body', required: true, description: 'The request body.', type: Array.isArray(parsed) ? 'array' : 'object' });
      } else {
        bodyType = 'form';
        for (const pair of body.split('&')) {
          const eq = pair.indexOf('=');
          const k = dec(eq < 0 ? pair : pair.slice(0, eq));
          if (!k || params.some((p) => p.in === 'body' && p.name === k)) continue;
          const example = safeExample(eq < 0 ? '' : dec(pair.slice(eq + 1)));
          params.push({ name: k, in: 'body', required: true, description: '', type: 'string', ...(example !== undefined && example !== '' ? { example } : {}) });
        }
      }
    }
    if (!(METHODS as readonly string[]).includes(method)) {
      notes.push(`The ${method} method is not supported; that command was skipped.`);
      return null;
    }
    return {
      id: slugify(`${method} ${path.replace(/[{}]/g, '')}`),
      method,
      path,
      summary: `${method} ${path}`,
      params,
      bodyType: method === 'GET' ? ('none' as const) : bodyType,
      responseHint: '',
      safe: method === 'GET',
    };
  });
  const usable = endpoints.filter((e): e is NonNullable<typeof e> => e !== null);
  if (foundSecret) notes.push('The example contained a real key. It was not saved in the integration; you can choose to store it securely in your vault.');
  else if (placeholderAuth) notes.push('The example shows where the key goes but not the key itself. You will be asked for it.');
  const host = new URL(origin).hostname;
  const provider = providerFromHost(host) || host;
  return finishSpec({ name: `${provider} API`, provider, description: '', baseUrl, auth, endpoints: usable, capabilities: usable.map((e) => e.summary).slice(0, 10) }, notes, foundSecret);
}
