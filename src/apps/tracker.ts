import { uid } from '@/core/crypto';
import { type Base, Store } from '@/core/store';

/**
 * Application tracker. Status is only ever what the user said or what a
 * confirmed source reported; `statusSource` records which, so the tracker
 * never implies knowledge it does not have.
 */
export const APPLICATION_STATUSES = ['draft', 'submitted', 'in_review', 'interview', 'offer', 'rejected', 'withdrawn'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export interface Application extends Base {
  organization: string;
  position: string;
  status: ApplicationStatus;
  /** Where the current status came from. */
  statusSource: 'user' | 'form_fill';
  appliedAt?: number;
  source?: string;
  url?: string;
  resumeDocId?: string;
  documentIds: string[];
  interview?: string;
  followUpAt?: number;
  notes: string;
  history: { at: number; status: ApplicationStatus; note?: string }[];
  createdAt: number;
}

export const applications = new Store<Application>('applications', ['status']);

export type ApplicationInput = Partial<Omit<Application, 'id' | 'updatedAt' | 'createdAt' | 'history'>> & {
  organization: string;
  position: string;
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export async function findApplication(organization: string, position?: string): Promise<Application | undefined> {
  const all = await applications.list();
  return all.find((a) => norm(a.organization) === norm(organization) && (!position || norm(a.position) === norm(position)));
}

export async function saveApplication(input: ApplicationInput & { id?: string }, note?: string): Promise<Application> {
  const existing = input.id ? await applications.get(input.id) : await findApplication(input.organization, input.position);
  const now = Date.now();
  const status = input.status ?? existing?.status ?? 'draft';
  const history = [...(existing?.history ?? [])];
  if (!existing || existing.status !== status) history.push({ at: now, status, note });
  return applications.put({
    id: existing?.id ?? uid(),
    updatedAt: now,
    createdAt: existing?.createdAt ?? now,
    organization: input.organization.trim().slice(0, 200),
    position: input.position.trim().slice(0, 200),
    status,
    statusSource: input.statusSource ?? 'user',
    appliedAt: input.appliedAt ?? existing?.appliedAt ?? (status === 'submitted' ? now : undefined),
    source: input.source ?? existing?.source,
    url: input.url ?? existing?.url,
    resumeDocId: input.resumeDocId ?? existing?.resumeDocId,
    documentIds: input.documentIds ?? existing?.documentIds ?? [],
    interview: input.interview ?? existing?.interview,
    followUpAt: input.followUpAt ?? existing?.followUpAt,
    notes: (input.notes ?? existing?.notes ?? '').slice(0, 5000),
    history,
  });
}

export async function weeklySummary(now = Date.now()): Promise<string> {
  const since = now - 7 * 86_400_000;
  const all = await applications.list();
  if (!all.length) return 'No applications are being tracked yet.';
  const recent = all.filter((a) => a.history.some((h) => h.at >= since));
  const due = all.filter((a) => a.followUpAt && a.followUpAt <= now + 3 * 86_400_000 && !['rejected', 'withdrawn', 'offer'].includes(a.status));
  const lines = [`${all.length} application${all.length === 1 ? '' : 's'} tracked, ${recent.length} changed in the last 7 days.`];
  for (const a of recent.slice(0, 20)) lines.push(`- ${a.position} at ${a.organization}: ${a.status.replace('_', ' ')}`);
  if (due.length) {
    lines.push('Follow-ups due:');
    for (const a of due) lines.push(`- ${a.position} at ${a.organization} (${new Date(a.followUpAt!).toLocaleDateString()})`);
  }
  return lines.join('\n');
}
