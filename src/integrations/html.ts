/**
 * Documentation page reading. Turns HTML into plain text for the model,
 * keeping code blocks (cURL examples matter) and dropping scripts, styles and
 * navigation boilerplate. Uses DOMParser where the context has one (extension
 * pages) and a careful regex reader where it does not (service worker, tests).
 * Nothing in the page is executed: DOMParser documents are inert.
 */

export interface DocLink {
  href: string;
  text: string;
}

export interface PageText {
  title: string;
  text: string;
  links: DocLink[];
}

const MAX_LINKS = 600;
const DROP_TAGS = ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'embed', 'canvas', 'video', 'audio', 'select', 'button'];
const BOILERPLATE_TAGS = ['nav', 'footer', 'aside'];
const BOILERPLATE_SELECTOR = [
  ...BOILERPLATE_TAGS,
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[aria-hidden="true"]',
  '.cookie-banner',
  '#cookie-banner',
].join(',');
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'table', 'tr', 'ul', 'ol', 'dl', 'dt', 'dd', 'blockquote', 'figure', 'figcaption',
  'details', 'summary', 'form', 'fieldset', 'hr', 'body', 'html',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', rarr: '→', larr: '←', times: '×', zwj: '', zwnj: '', shy: '',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? m;
  });
}

function resolveLink(href: string, baseUrl: string): string | null {
  const h = href.trim();
  if (!h || h.startsWith('#') || /^(javascript|data|mailto|tel|vbscript|blob):/i.test(h)) return null;
  try {
    const u = new URL(h, baseUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

/** Collapse spacing in prose lines; leave fenced code blocks exactly as they are. */
function tidy(text: string): string {
  let inFence = false;
  return text
    .split('\n')
    .map((l) => {
      if (/^```/.test(l.trim())) {
        inFence = !inFence;
        return '```';
      }
      return inFence ? l.trimEnd() : l.replace(/[ \t\f\v ]+/g, ' ').trim();
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pushLink(links: DocLink[], seen: Set<string>, href: string | null, text: string): void {
  if (!href || seen.has(href) || links.length >= MAX_LINKS) return;
  seen.add(href);
  links.push({ href, text: text.replace(/\s+/g, ' ').trim().slice(0, 200) });
}

// --- DOMParser path -----------------------------------------------------------

function domToText(html: string, baseUrl: string): PageText {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const title = (doc.querySelector('title')?.textContent ?? doc.querySelector('h1')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  doc.querySelectorAll(DROP_TAGS.join(',')).forEach((el) => el.remove());
  const links: DocLink[] = [];
  const seen = new Set<string>();
  // Links come from the whole page, navigation included: the sidebar is the map of the docs.
  doc.querySelectorAll('a[href]').forEach((a) => pushLink(links, seen, resolveLink(a.getAttribute('href') ?? '', baseUrl), a.textContent ?? ''));
  doc.querySelectorAll(BOILERPLATE_SELECTOR).forEach((el) => el.remove());

  const out: string[] = [];
  const walk = (node: Node, inPre: boolean) => {
    if (node.nodeType === 3) {
      const t = node.textContent ?? '';
      out.push(inPre ? t : t.replace(/\s+/g, ' '));
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === 'pre') {
      out.push(`\n\`\`\`\n${(el.textContent ?? '').replace(/\n+$/, '')}\n\`\`\`\n`);
      return;
    }
    if (tag === 'br') {
      out.push('\n');
      return;
    }
    if (tag === 'code' && !inPre) {
      out.push(`\`${(el.textContent ?? '').trim()}\``);
      return;
    }
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) out.push(`\n\n${'#'.repeat(Number(heading[1]))} `);
    else if (tag === 'li') out.push('\n- ');
    else if (tag === 'td' || tag === 'th') out.push(' | ');
    else if (BLOCK_TAGS.has(tag)) out.push('\n');
    el.childNodes.forEach((c) => walk(c, inPre));
    if (heading || BLOCK_TAGS.has(tag)) out.push('\n');
  };
  walk(doc.body ?? doc.documentElement, false);
  return { title, text: tidy(out.join('')), links };
}

// --- Regex path ---------------------------------------------------------------

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, '');
}

function regexToText(html: string, baseUrl: string): PageText {
  let s = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ');
  for (const tag of DROP_TAGS) s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}\\s*>`, 'gi'), ' ');
  s = s.replace(new RegExp(`<(${DROP_TAGS.join('|')})\\b[^>]*/?>`, 'gi'), ' ');

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(s) ?? /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(s);
  const title = decodeEntities(stripTags(titleMatch?.[1] ?? '')).replace(/\s+/g, ' ').trim();
  s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ');

  const links: DocLink[] = [];
  const seen = new Set<string>();
  const anchor = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  for (let m = anchor.exec(s); m; m = anchor.exec(s)) {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[1] ?? '');
    const raw = href?.[1] ?? href?.[2] ?? href?.[3];
    if (raw !== undefined) pushLink(links, seen, resolveLink(decodeEntities(raw), baseUrl), decodeEntities(stripTags(m[2] ?? '')));
  }

  // Navigation boilerplate. Repeat to peel nested blocks of the same tag.
  for (let pass = 0; pass < 3; pass++) {
    for (const tag of BOILERPLATE_TAGS) s = s.replace(new RegExp(`<${tag}\\b[^>]*>(?:(?!<${tag}\\b)[\\s\\S])*?</${tag}\\s*>`, 'gi'), ' ');
    s = s.replace(/<(div|section|ul|header)\b[^>]*\brole\s*=\s*["']?(navigation|banner|contentinfo)["']?[^>]*>(?:(?!<\1\b)[\s\S])*?<\/\1\s*>/gi, ' ');
  }

  // Protect code blocks before the whitespace rules run.
  const blocks: string[] = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_, inner: string) => {
    const code = decodeEntities(stripTags(inner.replace(/<br\s*\/?>/gi, '\n'))).replace(/\n+$/, '');
    blocks.push(code);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_, inner: string) => `\`${stripTags(inner).trim()}\``);
  s = s.replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => `\n\n${'#'.repeat(Number(n))} `).replace(/<\/h[1-6]\s*>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<\/?(td|th)\b[^>]*>/gi, ' | ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(new RegExp(`</?(${[...BLOCK_TAGS].join('|')})\\b[^>]*>`, 'gi'), '\n');
  s = stripTags(s);
  s = s
    .split('\n')
    .map((line) => decodeEntities(line).replace(/\s+/g, ' '))
    .join('\n');
  s = tidy(s);
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => `\n\`\`\`\n${blocks[Number(i)] ?? ''}\n\`\`\`\n`);
  return { title, text: tidy(s), links };
}

export function htmlToText(html: string, baseUrl: string): PageText {
  if (typeof DOMParser !== 'undefined') {
    try {
      return domToText(html, baseUrl);
    } catch {
      /* fall back */
    }
  }
  return regexToText(html, baseUrl);
}

// --- Finding specs and useful pages ---------------------------------------------

export type SpecLinkKind = 'openapi' | 'postman' | 'llms';
export interface SpecLink {
  href: string;
  kind: SpecLinkKind;
}

function classify(href: string): SpecLinkKind | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  const p = u.pathname.toLowerCase();
  if (/\/llms(-full)?\.txt$/.test(p)) return 'llms';
  if (/postman_collection\.json$|\.postman\.json$/.test(p) || /(^|\.)getpostman\.com$/.test(u.hostname) || (/(^|\.)postman\.com$/.test(u.hostname) && /\/collections?\//.test(p))) return 'postman';
  if (/(openapi|swagger)[^/]*\.json$/.test(p) || /\/(openapi|swagger)(\.json)?$/.test(p) || /\/api-docs(\.json)?$/.test(p) || /\/v\d+\/(openapi|swagger)\.json$/.test(p)) return 'openapi';
  return null;
}

/**
 * Spot machine-readable descriptions linked from a page: OpenAPI/Swagger
 * files (including Swagger UI and Redoc configurations), Postman collections
 * and llms.txt files.
 */
export function findSpecLinks(links: DocLink[], html: string, baseUrl?: string): SpecLink[] {
  const out: SpecLink[] = [];
  const seen = new Set<string>();
  const add = (href: string | null) => {
    if (!href || seen.has(href)) return;
    const kind = classify(href);
    if (!kind) return;
    seen.add(href);
    out.push({ href, kind });
  };
  for (const l of links) add(l.href);
  const base = baseUrl ?? links[0]?.href;
  if (base) {
    const patterns = [
      /\bspec-url\s*=\s*["']([^"']+)["']/gi,
      /\bdata-(?:spec-)?url\s*=\s*["']([^"']+)["']/gi,
      /\burl\s*:\s*["']([^"']+\.(?:json|ya?ml))["']/gi,
      /\b(?:specUrl|spec_url|openapiUrl|swaggerUrl)["']?\s*[:=]\s*["']([^"']+)["']/gi,
      /["']((?:https:\/\/[^"'\s]+)?\/[^"'\s]*(?:openapi|swagger)[^"'\s]*\.json)["']/gi,
    ];
    for (const re of patterns) for (let m = re.exec(html); m; m = re.exec(html)) add(resolveLink(decodeEntities(m[1] ?? ''), base));
  }
  return out;
}

const ASSET = /\.(png|jpe?g|gif|svg|webp|ico|css|js|mjs|map|zip|gz|tar|pdf|mp4|webm|woff2?|ttf|eot|xml|rss)$/i;
const SKIP = /(\/|^)(login|log-in|signin|sign-in|signup|sign-up|register|pricing|careers|jobs|blog|press|legal|privacy|terms|cookie|status|community|forum|search|cart|checkout|about|contact)(\/|$|\.)/i;
const SIGNALS: [RegExp, number][] = [
  [/auth|api[-_ ]?keys?|credential|token|bearer/i, 6],
  [/quick[-_ ]?start|getting[-_ ]?started|get[-_ ]?started|introduction|overview|first[-_ ]request/i, 5],
  [/endpoints?|api[-_ ]?reference|reference|rest[-_ ]?api|resources/i, 4],
  [/models?|chat|completions?|messages|generate/i, 3],
  [/rate[-_ ]?limits?|errors?|pagination|base[-_ ]?url|versioning/i, 2],
  [/\bapi\b|docs?/i, 1],
];

/**
 * Same-origin documentation pages most likely to describe auth, endpoints,
 * quick start and models, best first. Other origins are never returned.
 */
export function rankDocLinks(links: DocLink[], baseUrl: string, limit = 20): string[] {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }
  const basePrefix = base.pathname.split('/').slice(0, 2).join('/');
  const self = `${base.origin}${base.pathname}${base.search}`;
  const scored = new Map<string, number>();
  for (const l of links) {
    let u: URL;
    try {
      u = new URL(l.href);
    } catch {
      continue;
    }
    if (u.origin !== base.origin) continue;
    u.hash = '';
    const key = u.toString();
    if (key === self || key === base.toString() || ASSET.test(u.pathname) || SKIP.test(u.pathname)) continue;
    const hay = `${decodeURIComponent(u.pathname)} ${l.text}`;
    let score = 0;
    for (const [re, w] of SIGNALS) if (re.test(hay)) score += w;
    if (basePrefix.length > 1 && u.pathname.startsWith(basePrefix)) score += 1;
    score -= Math.max(0, u.pathname.split('/').filter(Boolean).length - 4) * 0.5;
    if (u.search) score -= 1;
    if (score <= 0) continue;
    scored.set(key, Math.max(score, scored.get(key) ?? -Infinity));
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([href]) => href);
}
