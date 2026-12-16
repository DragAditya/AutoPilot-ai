import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import type { Edge, Entity, EntityType, Fact, Sensitivity, Source, Verification } from '@/memory/model';
import { edges, entities, facts, sources } from '@/memory/model';
import { VaultLockedError } from '@/core/vault';
import { useStoreVersion } from '@/ui/hooks';
import { Badge, ICON, type Tone, cx } from '@/ui/kit';
import { shortDate } from '@/ui/format';

// --- Wording ---------------------------------------------------------------------

const CATEGORY_LABELS: Record<string, string> = {
  identity: 'Identity',
  contact: 'Contact',
  education: 'Education',
  employment: 'Work',
  skills: 'Skills',
  certifications: 'Certifications',
  projects: 'Projects',
  preferences: 'Preferences',
  goals: 'Goals',
  interests: 'Interests',
  documents: 'Documents',
  events: 'Events',
  custom: 'Other',
};

export function categoryLabel(c: string): string {
  if (CATEGORY_LABELS[c]) return CATEGORY_LABELS[c];
  const plain = c.replace(/[_-]+/g, ' ').trim();
  return plain ? plain.charAt(0).toUpperCase() + plain.slice(1) : c;
}

const ENTITY_TYPE_LABELS: Record<EntityType, string> = {
  person: 'person',
  organization: 'organisation',
  degree: 'degree',
  job: 'job',
  project: 'project',
  skill: 'skill',
  certificate: 'certificate',
  document: 'document',
  application: 'application',
  event: 'event',
  place: 'place',
  other: 'other',
};

export function entityTypeLabel(t: EntityType): string {
  return ENTITY_TYPE_LABELS[t] ?? t;
}

export function withArticle(word: string): string {
  return /^[aeiou]/i.test(word) ? `an ${word}` : `a ${word}`;
}

/** "studied_at" -> "studied at" */
export function edgeVerb(type: string): string {
  return type.replace(/_/g, ' ').trim();
}

const VERIFICATION: Record<Verification, { label: string; tone: Tone; hint: string }> = {
  user_confirmed: { label: 'Confirmed', tone: 'ok', hint: 'You confirmed or wrote this yourself.' },
  user_stated: { label: 'You said', tone: 'accent', hint: 'You told AutoPilot this.' },
  extracted: { label: 'Extracted', tone: 'neutral', hint: 'Read from a document, page or file.' },
  inferred: { label: 'Guessed', tone: 'warn', hint: 'AutoPilot worked this out; it may be wrong.' },
};

export function VerificationBadge({ v }: { v: Verification }) {
  const info = VERIFICATION[v];
  return (
    <span title={info.hint}>
      <Badge tone={info.tone}>{info.label}</Badge>
    </span>
  );
}

export const SENSITIVITY_LABEL: Record<Sensitivity, string> = { public: 'Public', personal: 'Personal', sensitive: 'Sensitive' };
export const SENSITIVITY_HINT: Record<Sensitivity, string> = {
  public: 'Fine to use anywhere, such as skills or job titles.',
  personal: 'Ordinary personal details such as your name, email or address.',
  sensitive: 'Identity numbers, money or health. AI providers only see a placeholder; the value is filled in on this device.',
};
export const SENSITIVITY_RANK: Record<Sensitivity, number> = { public: 0, personal: 1, sensitive: 2 };

export function SensitivityBadge({ s }: { s: Sensitivity }) {
  return (
    <span title={SENSITIVITY_HINT[s]}>
      <Badge tone={s === 'sensitive' ? 'warn' : 'neutral'}>{SENSITIVITY_LABEL[s]}</Badge>
    </span>
  );
}

/** Confidence as words. The number behind it is an estimate, so no percentage. */
export function confidencePhrase(f: Pick<Fact, 'confidence' | 'verification'>): string {
  if (f.verification === 'user_confirmed') return 'Certain: you confirmed it';
  if (f.confidence >= 0.9) return 'Very likely right';
  if (f.confidence >= 0.7) return 'Probably right';
  if (f.confidence >= 0.5) return 'Unsure';
  return 'A guess that may well be wrong';
}

export const SOURCE_KIND_LABEL: Record<Source['kind'], string> = {
  chat: 'Conversation',
  document: 'Document',
  form: 'Form',
  manual: 'Added by you',
  import: 'Import',
};

export function FactBadges({ fact }: { fact: Fact }) {
  return (
    <span className="flex flex-wrap items-center gap-1">
      <VerificationBadge v={fact.verification} />
      <SensitivityBadge s={fact.sensitivity} />
      {fact.permanence === 'temporary' && <Badge>{fact.validTo ? `Temporary, until ${shortDate(fact.validTo)}` : 'Temporary'}</Badge>}
      {fact.status === 'expired' && <Badge tone="danger">Expired</Badge>}
    </span>
  );
}

// --- Masked values -----------------------------------------------------------------

const REVEAL_MS = 20_000;

/** A value, masked as dots when sensitive, with a Show button that reveals it for 20 seconds. */
export function FactValue({ fact, className, multiline }: { fact: Pick<Fact, 'value' | 'sensitivity' | 'label'>; className?: string; multiline?: boolean }) {
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const masked = fact.sensitivity === 'sensitive' && !shown;
  const toggle = () => {
    clearTimeout(timer.current);
    if (shown) setShown(false);
    else {
      setShown(true);
      timer.current = setTimeout(() => setShown(false), REVEAL_MS);
    }
  };
  return (
    <span className={cx('flex min-w-0 items-start gap-2', className)}>
      <span className={cx('min-w-0 break-words text-ink', multiline ? 'whitespace-pre-wrap' : 'line-clamp-3')}>
        {masked ? (
          <span aria-label="Hidden value" className="tracking-widest text-ink-soft">
            ••••••••
          </span>
        ) : (
          fact.value
        )}
      </span>
      {fact.sensitivity === 'sensitive' && (
        <button
          type="button"
          onClick={toggle}
          aria-pressed={shown}
          aria-label={shown ? `Hide ${fact.label}` : `Show ${fact.label} for 20 seconds`}
          className="inline-flex h-5 shrink-0 items-center gap-1 rounded px-1 text-xs text-ink-soft transition-colors duration-150 hover:bg-raised hover:text-ink motion-reduce:transition-none"
        >
          {shown ? <EyeOff {...ICON} size={14} aria-hidden="true" /> : <Eye {...ICON} size={14} aria-hidden="true" />}
          {shown ? 'Hide' : 'Show'}
        </button>
      )}
    </span>
  );
}

// --- Data --------------------------------------------------------------------------

export interface MemoryData {
  facts: Fact[];
  entities: Entity[];
  edges: Edge[];
  sources: Source[];
  loading: boolean;
  locked: boolean;
  error: string | null;
  version: number;
}

/** Every memory row, re-read whenever any memory store changes. */
export function useMemoryData(): MemoryData {
  const vf = useStoreVersion(facts);
  const ve = useStoreVersion(entities);
  const vd = useStoreVersion(edges);
  const vs = useStoreVersion(sources);
  const version = vf + ve + vd + vs;
  const [state, setState] = useState<Omit<MemoryData, 'version'>>({ facts: [], entities: [], edges: [], sources: [], loading: true, locked: false, error: null });
  useEffect(() => {
    let alive = true;
    Promise.all([facts.list(), entities.list(), edges.list(), sources.list()]).then(
      ([f, e, d, s]) => alive && setState({ facts: f, entities: e, edges: d, sources: s, loading: false, locked: false, error: null }),
      (err: unknown) => {
        if (!alive) return;
        if (err instanceof VaultLockedError) setState({ facts: [], entities: [], edges: [], sources: [], loading: false, locked: true, error: null });
        else setState((s) => ({ ...s, loading: false, error: err instanceof Error ? err.message : 'Your memory could not be read.' }));
      },
    );
    return () => {
      alive = false;
    };
  }, [version]);
  return { ...state, version };
}

export function downloadText(name: string, text: string, mime = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
