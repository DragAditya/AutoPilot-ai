import type { ReactNode } from 'react';
import type { Endpoint, Integration, IntegrationAuth, IntegrationStatus, SourceKind } from '@/integrations/model';
import { absoluteTime, relativeTime } from '@/ui/format';
import { Badge, type Tone, cx } from '@/ui/kit';

/** Small pieces shared by the Integrations page and its tabs. */

export const STATUS_INFO: Record<IntegrationStatus, { label: string; tone: Tone }> = {
  needs_credentials: { label: 'Needs credentials', tone: 'warn' },
  untested: { label: 'Not tested yet', tone: 'neutral' },
  working: { label: 'Working', tone: 'ok' },
  failing: { label: 'Failing', tone: 'danger' },
  disabled: { label: 'Off', tone: 'neutral' },
};

export function StatusBadge({ status }: { status: IntegrationStatus }) {
  const info = STATUS_INFO[status];
  return <Badge tone={info.tone}>{info.label}</Badge>;
}

export const SOURCE_LABEL: Record<SourceKind, string> = {
  docs: 'Documentation pages',
  openapi: 'OpenAPI file',
  postman: 'Postman collection',
  curl: 'cURL example',
  manual: 'Entered by hand',
};

/** The sign-in method, in words a non-technical person understands. */
export function authInWords(auth: IntegrationAuth): string {
  switch (auth.type) {
    case 'none':
      return 'No sign-in needed';
    case 'apiKey':
      return auth.in === 'header'
        ? `An API key, sent with each request in the "${auth.name}" header`
        : `An API key, added to each request address as "${auth.name}"`;
    case 'bearer':
      return 'A key or token, sent with each request';
    case 'basic':
      return 'A username and password';
    case 'oauth2':
      return 'Signing in with your account on their site (OAuth)';
  }
}

/** Only GET calls the spec marks as safe are treated as read-only. */
export function readsOnly(ep: Endpoint): boolean {
  return ep.safe && ep.method === 'GET';
}

export function MethodTag({ method }: { method: string }) {
  return <span className="inline-block w-14 shrink-0 font-mono text-xs font-medium text-ink-soft">{method}</span>;
}

export function EffectTag({ ep }: { ep: Endpoint }) {
  return readsOnly(ep) ? <Badge>Reads data</Badge> : <Badge tone="warn">Changes data</Badge>;
}

export function Time({ at, className }: { at: number; className?: string }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={absoluteTime(at)} className={cx('text-xs text-ink-soft', className)}>
      {relativeTime(at)}
    </time>
  );
}

export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function isWebLink(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Open a link in a new tab without giving the page a handle back to AutoPilot. */
export function openExternal(url: string): void {
  if (!isWebLink(url)) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

export function endpointLabel(it: Integration, endpointId: string | undefined): string {
  if (!endpointId) return '';
  if (endpointId === 'ai-test') return 'AI test message';
  if (endpointId === 'ai-models') return 'Model list';
  const ep = it.spec.endpoints.find((e) => e.id === endpointId);
  return ep ? `${ep.method} ${ep.path}` : endpointId;
}

/** Pretty text for a response body. Always rendered inside a <pre> as text. */
export function asText(data: unknown): string {
  if (data === null || data === undefined) return '';
  if (typeof data === 'string') return data;
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

export function Pre({ children, label, className }: { children: string; label?: string; className?: string }) {
  return (
    <pre
      aria-label={label}
      tabIndex={0}
      className={cx('max-h-96 overflow-auto rounded-md border border-line bg-bg px-3 py-2.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-ink', className)}
    >
      {children}
    </pre>
  );
}

export function Checkbox({ checked, onChange, children, className }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; className?: string }) {
  return (
    <label className={cx('flex items-start gap-2 text-[13px] leading-5 text-ink', className)}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-[3px] size-3.5 shrink-0 accent-[var(--color-accent)]" />
      <span>{children}</span>
    </label>
  );
}
