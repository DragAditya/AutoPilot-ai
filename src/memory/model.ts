import { type Base, Store } from '@/core/store';

/**
 * The personal brain's data model.
 *
 *  Fact    one remembered statement, with where it came from and how sure we are.
 *  Entity  a thing facts are about: a degree, an employer, a project, a document.
 *  Edge    a typed relationship between two entities.
 *  Source  provenance: the conversation, file, form or manual edit behind a fact.
 *  Episode something that happened: a conversation, an application, a decision.
 *
 * Facts are never overwritten. A changed value becomes a new fact that
 * supersedes the old one, so history stays inspectable.
 */

export const CATEGORIES = [
  'identity',
  'contact',
  'education',
  'employment',
  'skills',
  'certifications',
  'projects',
  'preferences',
  'goals',
  'interests',
  'documents',
  'events',
  'custom',
] as const;
export type Category = (typeof CATEGORIES)[number] | (string & {});

/**
 * public     fine to share anywhere (skills, job titles).
 * personal   ordinary personal details (name, email, phone, address).
 * sensitive  identity numbers, finances, health. Hidden from AI providers:
 *            models see a placeholder, the value is filled in on this device.
 */
export type Sensitivity = 'public' | 'personal' | 'sensitive';

export type FactStatus =
  | 'active' // current and trusted
  | 'pending' // extracted, waiting for the user to confirm
  | 'conflict' // disagrees with an active fact; waiting for the user to choose
  | 'superseded' // replaced by a newer fact
  | 'expired'; // had an end date that has passed

export type Verification = 'user_confirmed' | 'user_stated' | 'extracted' | 'inferred';
export type ValueType = 'text' | 'date' | 'number' | 'email' | 'phone' | 'url' | 'list' | 'longtext';

export interface Fact extends Base {
  category: Category;
  /** Stable slot name, e.g. `email` or `percentage`. Unique per (entity, category). */
  key: string;
  label: string;
  value: string;
  valueType: ValueType;
  /** The entity this fact describes. Absent for facts about the user directly. */
  entityId?: string;
  status: FactStatus;
  verification: Verification;
  /** 0..1 */
  confidence: number;
  sensitivity: Sensitivity;
  /** Temporary facts (a current mood, a one-off plan) expire instead of living forever. */
  permanence: 'stable' | 'temporary';
  validFrom?: number;
  validTo?: number;
  sourceIds: string[];
  /** The fact this one replaced. */
  supersedes?: string;
  /** For a conflict: the active fact it disagrees with. */
  conflictsWith?: string;
  createdAt: number;
  note?: string;
}

export const ENTITY_TYPES = [
  'person',
  'organization',
  'degree',
  'job',
  'project',
  'skill',
  'certificate',
  'document',
  'application',
  'event',
  'place',
  'other',
] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export interface Entity extends Base {
  type: EntityType;
  name: string;
  aliases: string[];
  sourceIds: string[];
  createdAt: number;
}

export interface Edge extends Base {
  from: string;
  to: string;
  /** snake_case verb phrase: studied_at, worked_at, used_skill, issued_by ... */
  type: string;
  sourceIds: string[];
  validFrom?: number;
  validTo?: number;
  createdAt: number;
}

export interface Source extends Base {
  kind: 'chat' | 'document' | 'form' | 'manual' | 'import';
  title: string;
  docId?: string;
  conversationId?: string;
  url?: string;
  /** Short quote showing where the fact was found. */
  excerpt?: string;
  createdAt: number;
}

export interface Episode extends Base {
  kind: 'conversation' | 'application' | 'form_fill' | 'document' | 'decision' | 'integration' | 'task';
  ts: number;
  title: string;
  summary: string;
  entityIds: string[];
  url?: string;
}

/** Learned ways of doing things: approved answers, preferred methods, repeated instructions. */
export interface Procedure extends Base {
  kind: 'instruction' | 'answer' | 'workflow';
  title: string;
  /** When it applies, in plain words. */
  when: string;
  /** What to do. */
  body: string;
  uses: number;
  createdAt: number;
}

export const facts = new Store<Fact>('facts', ['category', 'key', 'status']);
export const entities = new Store<Entity>('entities', ['type']);
export const edges = new Store<Edge>('edges', ['from', 'to', 'type']);
export const sources = new Store<Source>('sources', ['kind', 'docId']);
export const episodes = new Store<Episode>('episodes', ['kind', 'ts']);
export const procedures = new Store<Procedure>('procedures', ['kind']);

/**
 * Well-known slots for facts about the user. They give deterministic form
 * filling something to aim at; the memory is not limited to them.
 * `autocomplete` lists the HTML autocomplete tokens that map to the slot.
 */
export interface SlotDef {
  category: Category;
  key: string;
  label: string;
  valueType: ValueType;
  sensitivity: Sensitivity;
  autocomplete?: string[];
  /** Lowercase phrases seen in form labels. */
  synonyms: string[];
}

export const PROFILE_SLOTS: SlotDef[] = [
  { category: 'identity', key: 'full_name', label: 'Full name', valueType: 'text', sensitivity: 'personal', autocomplete: ['name'], synonyms: ['full name', 'your name', 'name', 'applicant name', 'candidate name', 'legal name'] },
  { category: 'identity', key: 'first_name', label: 'First name', valueType: 'text', sensitivity: 'personal', autocomplete: ['given-name'], synonyms: ['first name', 'given name', 'forename', 'fname'] },
  { category: 'identity', key: 'middle_name', label: 'Middle name', valueType: 'text', sensitivity: 'personal', autocomplete: ['additional-name'], synonyms: ['middle name', 'middle initial'] },
  { category: 'identity', key: 'last_name', label: 'Last name', valueType: 'text', sensitivity: 'personal', autocomplete: ['family-name'], synonyms: ['last name', 'surname', 'family name', 'lname'] },
  { category: 'identity', key: 'date_of_birth', label: 'Date of birth', valueType: 'date', sensitivity: 'personal', autocomplete: ['bday'], synonyms: ['date of birth', 'dob', 'birth date', 'birthday', 'birthdate'] },
  { category: 'identity', key: 'gender', label: 'Gender', valueType: 'text', sensitivity: 'personal', autocomplete: ['sex'], synonyms: ['gender', 'sex'] },
  { category: 'identity', key: 'nationality', label: 'Nationality', valueType: 'text', sensitivity: 'personal', synonyms: ['nationality', 'citizenship'] },
  { category: 'identity', key: 'father_name', label: "Father's name", valueType: 'text', sensitivity: 'personal', synonyms: ["father's name", 'father name', 'fathers name'] },
  { category: 'identity', key: 'mother_name', label: "Mother's name", valueType: 'text', sensitivity: 'personal', synonyms: ["mother's name", 'mother name', 'mothers name'] },
  { category: 'contact', key: 'email', label: 'Email', valueType: 'email', sensitivity: 'personal', autocomplete: ['email'], synonyms: ['email', 'e-mail', 'email address', 'mail id', 'email id'] },
  { category: 'contact', key: 'phone', label: 'Phone', valueType: 'phone', sensitivity: 'personal', autocomplete: ['tel', 'tel-national'], synonyms: ['phone', 'phone number', 'mobile', 'mobile number', 'contact number', 'telephone', 'cell'] },
  { category: 'contact', key: 'address_line1', label: 'Address line 1', valueType: 'text', sensitivity: 'personal', autocomplete: ['address-line1', 'street-address'], synonyms: ['address', 'street address', 'address line 1', 'address 1', 'current address'] },
  { category: 'contact', key: 'address_line2', label: 'Address line 2', valueType: 'text', sensitivity: 'personal', autocomplete: ['address-line2'], synonyms: ['address line 2', 'address 2', 'apartment', 'suite', 'landmark'] },
  { category: 'contact', key: 'city', label: 'City', valueType: 'text', sensitivity: 'personal', autocomplete: ['address-level2'], synonyms: ['city', 'town', 'city/town'] },
  { category: 'contact', key: 'state', label: 'State / region', valueType: 'text', sensitivity: 'personal', autocomplete: ['address-level1'], synonyms: ['state', 'province', 'region', 'state/province'] },
  { category: 'contact', key: 'postal_code', label: 'Postal code', valueType: 'text', sensitivity: 'personal', autocomplete: ['postal-code'], synonyms: ['postal code', 'zip', 'zip code', 'pin code', 'pincode', 'postcode'] },
  { category: 'contact', key: 'country', label: 'Country', valueType: 'text', sensitivity: 'personal', autocomplete: ['country', 'country-name'], synonyms: ['country', 'country of residence'] },
  { category: 'contact', key: 'linkedin', label: 'LinkedIn', valueType: 'url', sensitivity: 'public', synonyms: ['linkedin', 'linkedin profile', 'linkedin url'] },
  { category: 'contact', key: 'github', label: 'GitHub', valueType: 'url', sensitivity: 'public', synonyms: ['github', 'github profile', 'github url'] },
  { category: 'contact', key: 'website', label: 'Website', valueType: 'url', sensitivity: 'public', autocomplete: ['url'], synonyms: ['website', 'portfolio', 'personal website', 'portfolio url', 'personal site'] },
  { category: 'employment', key: 'current_title', label: 'Current job title', valueType: 'text', sensitivity: 'public', autocomplete: ['organization-title'], synonyms: ['job title', 'current title', 'current position', 'designation', 'current role'] },
  { category: 'employment', key: 'current_company', label: 'Current company', valueType: 'text', sensitivity: 'public', autocomplete: ['organization'], synonyms: ['current company', 'current employer', 'company', 'employer', 'organization', 'organisation'] },
  { category: 'employment', key: 'total_experience_years', label: 'Total experience (years)', valueType: 'number', sensitivity: 'public', synonyms: ['years of experience', 'total experience', 'experience in years', 'work experience'] },
  { category: 'employment', key: 'notice_period', label: 'Notice period', valueType: 'text', sensitivity: 'personal', synonyms: ['notice period'] },
  { category: 'employment', key: 'expected_salary', label: 'Expected salary', valueType: 'text', sensitivity: 'sensitive', synonyms: ['expected salary', 'expected ctc', 'salary expectation', 'desired salary'] },
  { category: 'employment', key: 'current_salary', label: 'Current salary', valueType: 'text', sensitivity: 'sensitive', synonyms: ['current salary', 'current ctc'] },
  { category: 'identity', key: 'passport_number', label: 'Passport number', valueType: 'text', sensitivity: 'sensitive', synonyms: ['passport number', 'passport no'] },
  { category: 'identity', key: 'national_id', label: 'National ID number', valueType: 'text', sensitivity: 'sensitive', synonyms: ['national id', 'aadhaar', 'aadhar', 'aadhaar number', 'ssn', 'social security number', 'national insurance number'] },
  { category: 'identity', key: 'tax_id', label: 'Tax ID', valueType: 'text', sensitivity: 'sensitive', synonyms: ['pan', 'pan number', 'tax id', 'tin', 'taxpayer id'] },
];

const SENSITIVE_PATTERN =
  /(passport|aadhaa?r|ssn|social.?security|national.?(id|insurance)|\bpan\b|tax.?id|\btin\b|driver.?s?.?licen[cs]e|bank|account.?(no|number)|ifsc|iban|swift|card.?(no|number)|cvv|salary|\bctc\b|income|medical|health|disabilit|diagnos|religion|caste|biometric|voter)/i;
const PERSONAL_PATTERN = /(name|email|e-mail|phone|mobile|address|birth|dob|gender|nationality|city|postal|zip|pin.?code|father|mother|spouse|marital)/i;

/** Deterministic floor for how carefully a fact is handled. A model may raise it, never lower it. */
export function classifySensitivity(key: string, label: string, category: string, suggested?: Sensitivity): Sensitivity {
  const text = `${key} ${label}`;
  const slot = PROFILE_SLOTS.find((s) => s.key === key);
  const rank = { public: 0, personal: 1, sensitive: 2 } as const;
  let floor: Sensitivity = slot?.sensitivity ?? 'public';
  if (SENSITIVE_PATTERN.test(text)) floor = 'sensitive';
  else if (rank[floor] < 1 && (PERSONAL_PATTERN.test(text) || category === 'identity' || category === 'contact')) floor = 'personal';
  return suggested && rank[suggested] > rank[floor] ? suggested : floor;
}

export function slugKey(input: string): string {
  return (
    input
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'note'
  );
}

/** Canonical form used to decide whether two values say the same thing. */
export function normaliseValue(value: string, type: ValueType): string {
  const v = value.trim().replace(/\s+/g, ' ');
  switch (type) {
    case 'email':
      return v.toLowerCase();
    case 'phone':
      return v.replace(/[^\d+]/g, '').replace(/^00/, '+');
    case 'url':
      return v.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
    case 'number':
      return v.replace(/[, ]/g, '').replace(/%$/, '');
    case 'date': {
      const iso = toIsoDate(v);
      return iso ?? v.toLowerCase();
    }
    case 'list':
      return v
        .split(/[,;\n]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join(',');
    default:
      return v.toLowerCase().replace(/[.,;:!?]+$/, '');
  }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Parse the date shapes people actually write. Returns YYYY-MM-DD, or YYYY-MM / YYYY when that is all there is. */
export function toIsoDate(input: string): string | null {
  const s = input.trim();
  let m = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(s);
  if (m) return [m[1], m[2]!.padStart(2, '0'), m[3]?.padStart(2, '0')].filter(Boolean).join('-');
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
  if (m) {
    // Day-first unless the first number cannot be a day's month partner.
    let d = Number(m[1]);
    let mo = Number(m[2]);
    if (mo > 12 && d <= 12) [d, mo] = [mo, d];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return `${m[3]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  m = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,})\.?,?\s+(\d{4})$/.exec(s);
  if (m) {
    const mo = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase());
    if (mo >= 0) return `${m[3]}-${String(mo + 1).padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  }
  m = /^([A-Za-z]{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(s);
  if (m) {
    const mo = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    if (mo >= 0) return `${m[3]}-${String(mo + 1).padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
  }
  m = /^([A-Za-z]{3,})\.?,?\s+(\d{4})$/.exec(s);
  if (m) {
    const mo = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    if (mo >= 0) return `${m[2]}-${String(mo + 1).padStart(2, '0')}`;
  }
  if (/^\d{4}$/.test(s)) return s;
  return null;
}

export function guessValueType(key: string, value: string): ValueType {
  const slot = PROFILE_SLOTS.find((s) => s.key === key);
  if (slot) return slot.valueType;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'email';
  if (/^https?:\/\//i.test(value)) return 'url';
  if (/(date|_on$|_at$|dob|birth)/.test(key) && toIsoDate(value)) return 'date';
  if (/^[+\d][\d\s()-]{6,}$/.test(value) && /(phone|mobile|tel)/.test(key)) return 'phone';
  if (/^-?[\d,]+(\.\d+)?%?$/.test(value)) return 'number';
  if (value.length > 240) return 'longtext';
  return 'text';
}
