import type { Application, ApplicationStatus } from '@/apps/tracker';
import { shortDate } from '@/ui/format';
import { Badge, type Tone } from '@/ui/kit';

export const STATUS_LABEL: Record<ApplicationStatus, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  in_review: 'In review',
  interview: 'Interview',
  offer: 'Offer',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
};

export const SOURCE_TEXT: Record<Application['statusSource'], string> = {
  user: 'You told AutoPilot',
  form_fill: 'Form filled here',
};

const CLOSED: ApplicationStatus[] = ['offer', 'rejected', 'withdrawn'];
const DAY = 86_400_000;

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Whole days from today to the follow-up date: negative when overdue. */
export function daysUntil(ts: number, now = Date.now()): number {
  return Math.round((startOfDay(ts) - startOfDay(now)) / DAY);
}

/** Follow-up state for highlighting: due within 3 days or overdue, open applications only. */
export function followUpState(a: Application, now = Date.now()): { tone: Tone; text: string } | null {
  if (!a.followUpAt || CLOSED.includes(a.status)) return null;
  const d = daysUntil(a.followUpAt, now);
  if (d < 0) return { tone: 'danger', text: d === -1 ? 'Overdue by 1 day' : `Overdue by ${-d} days` };
  if (d === 0) return { tone: 'warn', text: 'Due today' };
  if (d <= 3) return { tone: 'warn', text: d === 1 ? 'Due tomorrow' : `Due in ${d} days` };
  return null;
}

export function FollowUp({ a }: { a: Application }) {
  if (!a.followUpAt) return <span className="text-ink-faint">—</span>;
  const state = followUpState(a);
  return (
    <span className="flex flex-col items-start gap-1">
      <span className={state ? 'text-ink' : 'text-ink-soft'}>{shortDate(a.followUpAt)}</span>
      {state && <Badge tone={state.tone}>{state.text}</Badge>}
    </span>
  );
}

/** <input type="date"> value for a timestamp, in local time. */
export function toDateInput(ts: number | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Local midnight for a "YYYY-MM-DD" value, or undefined when empty or invalid. */
export function fromDateInput(v: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return undefined;
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/** A usable http or https link, or null. */
export function webLink(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}
