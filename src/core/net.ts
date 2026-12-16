import { audit } from './audit';
import { getSettings, updateSettings, type Settings } from './settings';

/**
 * The only door out. Every request AutoPilot makes on its own behalf
 * (model calls, learned APIs, documentation, sync) goes through `safeFetch`.
 *
 * Rules:
 *  - HTTPS only. Plain HTTP is allowed solely for a loopback origin the user
 *    explicitly marked as a local endpoint.
 *  - The origin must be on the user's approved list. Documentation and API
 *    responses cannot add to that list; only a user action can.
 *  - Private, loopback and link-local addresses are refused, which stops a
 *    hostile page or doc from steering requests at the local network.
 *  - Cookies are never sent, the referrer is never sent.
 *  - Requests carrying credentials refuse redirects, so a key can never be
 *    forwarded to an origin other than the one it belongs to.
 *  - Responses are size-capped and time-limited.
 */

export type EgressPurpose = Settings['approvedOrigins'][number]['purpose'];

export class EgressError extends Error {
  constructor(
    message: string,
    public code: 'blocked' | 'not_approved' | 'timeout' | 'too_large' | 'network' | 'redirect',
  ) {
    super(message);
    this.name = 'EgressError';
  }
}

const BLOCKED_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet', '.home.arpa'];
const BLOCKED_HOSTS = new Set(['localhost', 'metadata.google.internal', 'metadata', 'instance-data']);

function ipv4Parts(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

function isPrivateV4(p: number[]): boolean {
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateV6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // unique local
  if (/^fe[89ab]/.test(h)) return true; // link-local
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    const lo = parseInt(mapped[2]!, 16);
    return isPrivateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (dotted) {
    const p = ipv4Parts(dotted[1]!);
    return !p || isPrivateV4(p);
  }
  return false;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '[::1]') return true;
  const p = ipv4Parts(h);
  return !!p && p[0] === 127;
}

export interface UrlVerdict {
  ok: boolean;
  reason?: string;
  url?: URL;
  loopback?: boolean;
}

/**
 * Pure URL check. The URL constructor already canonicalises numeric tricks
 * such as http://2130706433/ and http://0x7f.1/ into dotted form, so the
 * checks below see the real address.
 */
export function inspectUrl(input: string): UrlVerdict {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: 'That is not a valid web address.' };
  }
  if (url.username || url.password) return { ok: false, reason: 'Addresses with a username or password in them are not allowed.' };
  const host = url.hostname.toLowerCase();
  const loopback = isLoopbackHost(host);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    return { ok: false, reason: 'Only secure (https) addresses are allowed.' };
  }
  if (loopback) return { ok: true, url, loopback: true };
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: 'That address points inside a private network.' };
  }
  if (!host.includes('.') && !host.includes(':')) return { ok: false, reason: 'That address points inside a private network.' };
  const v4 = ipv4Parts(host);
  if (v4 && isPrivateV4(v4)) return { ok: false, reason: 'That address points inside a private network.' };
  if (host.startsWith('[') && isPrivateV6(host)) return { ok: false, reason: 'That address points inside a private network.' };
  return { ok: true, url, loopback: false };
}

export async function isOriginApproved(origin: string, settings?: Settings): Promise<boolean> {
  const s = settings ?? (await getSettings());
  return s.approvedOrigins.some((o) => o.origin === origin);
}

/**
 * Record that the user allowed an origin. Call this only from a user action
 * in an extension page, never from model output or fetched content.
 */
export async function approveOrigin(input: string, purpose: EgressPurpose, opts: { local?: boolean } = {}): Promise<string> {
  const verdict = inspectUrl(input);
  if (!verdict.ok || !verdict.url) throw new EgressError(verdict.reason ?? 'Address not allowed.', 'blocked');
  if (verdict.loopback && !opts.local) {
    throw new EgressError('That is an address on this computer. Confirm it as a local endpoint to use it.', 'blocked');
  }
  const origin = verdict.url.origin;
  await updateSettings((s) =>
    s.approvedOrigins.some((o) => o.origin === origin)
      ? {}
      : { approvedOrigins: [...s.approvedOrigins, { origin, purpose, addedAt: Date.now(), local: !!verdict.loopback }] },
  );
  await audit('net.origin_approved', `Allowed requests to ${origin} (${purpose})`, 'security');
  return origin;
}

export async function revokeOrigin(origin: string): Promise<void> {
  await updateSettings((s) => ({ approvedOrigins: s.approvedOrigins.filter((o) => o.origin !== origin) }));
  await audit('net.origin_revoked', `Removed permission for ${origin}`, 'security');
}

export interface SafeFetchOptions {
  purpose: EgressPurpose;
  /** True when the request carries an API key or token. Disables redirects. */
  credentialed?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT = 60_000;
const DEFAULT_MAX_BYTES = 12 * 1024 * 1024;

async function precheck(input: string): Promise<URL> {
  const verdict = inspectUrl(input);
  if (!verdict.ok || !verdict.url) {
    await audit('net.blocked', `Refused a request: ${verdict.reason}`, 'security');
    throw new EgressError(verdict.reason ?? 'Address not allowed.', 'blocked');
  }
  const settings = await getSettings();
  const entry = settings.approvedOrigins.find((o) => o.origin === verdict.url!.origin);
  if (!entry) {
    throw new EgressError(`${verdict.url.origin} has not been allowed yet.`, 'not_approved');
  }
  if (verdict.loopback && !entry.local) {
    throw new EgressError('That local address was not confirmed as a local endpoint.', 'blocked');
  }
  return verdict.url;
}

/** Fetch with every rule above applied. Returns the raw Response (for streaming). */
export async function safeFetch(input: string, init: RequestInit, opts: SafeFetchOptions): Promise<Response> {
  const url = await precheck(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new EgressError('The request took too long.', 'timeout')), opts.timeoutMs ?? DEFAULT_TIMEOUT);
  const onAbort = () => controller.abort(opts.signal?.reason);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  try {
    const res = await fetch(url.toString(), {
      ...init,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: opts.credentialed ? 'error' : 'follow',
      signal: controller.signal,
    });
    if (!opts.credentialed && res.url) {
      // A followed redirect must still land somewhere we would have allowed.
      const landed = inspectUrl(res.url);
      if (!landed.ok || (landed.url!.origin !== url.origin && !(await isOriginApproved(landed.url!.origin)))) {
        await audit('net.blocked', `Refused a redirect away from ${url.origin}`, 'security');
        throw new EgressError('The address redirected somewhere that has not been allowed.', 'redirect');
      }
    }
    return res;
  } catch (e) {
    if (e instanceof EgressError) throw e;
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      if (reason instanceof EgressError) throw reason;
      throw new DOMException('Cancelled', 'AbortError');
    }
    throw new EgressError(
      opts.credentialed
        ? `Could not reach ${url.origin}. The service may be down, the address may be wrong, or it tried to redirect.`
        : `Could not reach ${url.origin}.`,
      'network',
    );
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** Read a response body as text, refusing anything over the cap. */
export async function readCapped(res: Response, maxBytes = DEFAULT_MAX_BYTES): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new EgressError('The response was larger than allowed.', 'too_large');
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new EgressError('The response was larger than allowed.', 'too_large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function safeFetchText(input: string, init: RequestInit, opts: SafeFetchOptions): Promise<{ status: number; headers: Headers; text: string; url: string }> {
  const res = await safeFetch(input, init, opts);
  return { status: res.status, headers: res.headers, text: await readCapped(res, opts.maxBytes), url: res.url || input };
}

/**
 * Ask the browser for host access to one origin. Must run inside a user
 * gesture in an extension page. Resolves true when granted (or when the
 * permissions API is not present, as in tests).
 */
export async function requestHostAccess(origin: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.permissions?.request) return true;
  const pattern = `${origin}/*`;
  try {
    if (await chrome.permissions.contains({ origins: [pattern] })) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}
