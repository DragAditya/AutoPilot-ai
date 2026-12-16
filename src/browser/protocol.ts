/**
 * Messages between the background service worker and the content script.
 *
 * Everything here crosses chrome.runtime messaging, which serialises as JSON:
 * no ArrayBuffers, Maps or DOM nodes. Binary payloads travel as base64.
 */

export type FieldKind =
  | 'text'
  | 'email'
  | 'tel'
  | 'url'
  | 'number'
  | 'date'
  | 'textarea'
  | 'select'
  | 'radio'
  | 'checkbox'
  | 'file'
  | 'combobox'
  | 'contenteditable'
  | 'password'
  | 'other';

export interface FieldOption {
  value: string;
  label: string;
}

export interface FieldInfo {
  /** Stable per-page id assigned by the content script (WeakMap + data attribute). */
  ref: string;
  kind: FieldKind;
  /** Raw `type` attribute for inputs (date vs month vs datetime-local matters when formatting). */
  inputType?: string;
  label: string;
  /** Placeholder, aria-description, nearby help text. */
  hint: string;
  name: string;
  autocomplete: string;
  required: boolean;
  options?: FieldOption[];
  /** Fieldset legend or section heading. */
  group?: string;
  /** Current value; always '' for password and file inputs. */
  value: string;
  placeholder?: string;
  maxLength?: number;
  pattern?: string;
  accept?: string;
  visible: boolean;
  /** location.href of the frame the field lives in. */
  frame: string;
}

export type FormPurpose =
  | 'job_application'
  | 'admission'
  | 'registration'
  | 'login'
  | 'checkout'
  | 'contact'
  | 'search'
  | 'survey'
  | 'unknown';

export interface FormSnapshot {
  url: string;
  origin: string;
  title: string;
  /** Stable hash of the form's structure (sorted kinds + normalised labels); unaffected by values. */
  signature: string;
  fields: FieldInfo[];
  purpose: FormPurpose;
  steps?: { current: number; total: number };
  hasPaymentFields: boolean;
  hasPassword: boolean;
  submitLabels: string[];
}

export interface FillInstruction {
  ref: string;
  /** For selects, radios and comboboxes: text matched against option values, then labels. */
  value: string;
  /** Replace a value the user already typed. Off by default: never clobber user input silently. */
  overwrite?: boolean;
}

export interface FillOutcome {
  ref: string;
  ok: boolean;
  reason?: string;
  before: string;
  after: string;
}

export type ClickableKind = 'submit' | 'next' | 'payment' | 'consent' | 'destructive' | 'link' | 'button';

export interface ClickableInfo {
  ref: string;
  role: string;
  text: string;
  kind: ClickableKind;
  href?: string;
}

export interface PageOutline {
  url: string;
  title: string;
  headings: { level: number; text: string }[];
  clickables: ClickableInfo[];
}

export interface ActionResult {
  ok: boolean;
  reason?: string;
}

export interface ClickResult extends ActionResult {
  /** What was (or would have been) clicked, so the caller's policy can audit it. */
  kind?: ClickableKind;
  text?: string;
}

export interface PageText {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
}

/** A visible control's on-screen box, used to relate a screenshot to refs. */
export interface ScreenMark {
  ref: string;
  /** 'field' for form fields, 'clickable' for buttons and links. */
  role: 'field' | 'clickable';
  /** FieldKind or ClickableKind. */
  kind: string;
  /** Label or visible text (page content: untrusted). */
  label: string;
  /** Box in CSS pixels relative to the viewport, clipped to it. */
  box: { x: number; y: number; w: number; h: number };
}

export interface ScreenMarks {
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  marks: ScreenMark[];
}

export interface UploadPayload {
  name: string;
  mime: string;
  /** File bytes, base64 encoded (runtime messaging is JSON only). */
  base64: string;
}

export type ToContent =
  | { type: 'snapshot'; includeHidden?: boolean }
  | { type: 'fill'; items: FillInstruction[] }
  | { type: 'upload'; ref: string; file: UploadPayload }
  | { type: 'click'; ref: string }
  | { type: 'scroll'; ref?: string; dy?: number }
  | { type: 'read_page'; maxChars: number }
  | { type: 'outline' }
  | { type: 'marks' }
  | { type: 'highlight'; refs: string[] }
  | { type: 'chip'; count: number; text?: string }
  | { type: 'hide_chip' }
  | { type: 'ping' };

/** Reply shape for each ToContent request. */
export interface ContentReplies {
  snapshot: FormSnapshot;
  fill: FillOutcome[];
  upload: FillOutcome;
  click: ClickResult;
  scroll: ActionResult;
  read_page: PageText;
  outline: PageOutline;
  marks: ScreenMarks;
  highlight: ActionResult;
  chip: ActionResult;
  hide_chip: ActionResult;
  ping: { ok: true; frame: string };
}

export type ContentReply<T extends ToContent['type']> = ContentReplies[T] | { error: string };

export type FromContent =
  | { type: 'form_detected'; snapshot: FormSnapshot }
  | { type: 'page_changed'; url: string }
  | { type: 'chip_clicked' };

/** Attribute mirroring the ref for debugging and e2e tests. The WeakMap is the source of truth. */
export const REF_ATTR = 'data-autopilot-ref';

/**
 * Payment-card fields (number, CVV, expiry). Shared by perception and the
 * matcher: these are never filled from memory. ID cards ("Aadhaar card
 * number") are deliberately excluded.
 */
export const PAYMENT_FIELD_RE =
  /\b(credit|debit)\s*card\b|(?<!(aadhaa?r|pan|id|identity|voter|ration|library|student|health|membership|loyalty)\s)\bcard\s*(number|no\b|num\b|#)|\bcc-?(num|number|exp|csc|cvc|name)\b|\bcvv2?\b|\bcvc\b|\bcsc\b|card verification|card\s*security|security code|name on (the )?card|card\s*holder|\b(card|cc)\W*(expiry|expiration|exp)\b|\bmm\s*\/\s*yy\b|\bexp(iry|iration)?\s*(month|year)\b/i;

/** One-time codes and captchas: a human must answer these. */
export const OTP_FIELD_RE = /captcha|\botp\b|one[- ]?time|verification code|auth(entication)? code|2fa|two[- ]factor|security answer|sms code/i;

// ---------------------------------------------------------------- shared pure helpers
// Used by the matcher (background) and by fill.ts (content script).

const FILLER = new Set(['enter', 'your', 'please', 'the', 'a', 'an', 'type', 'provide', 'here', 'select', 'choose', 'my', 'input']);

export function normText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function coreText(s: string): string {
  return normText(s)
    .split(' ')
    .filter((t) => t && !FILLER.has(t))
    .join(' ');
}

export function textTokens(s: string): string[] {
  return coreText(s).split(' ').filter(Boolean);
}

/** Collapse to letters and digits only: "B.Tech" -> "btech". */
export function squashText(s: string): string {
  return normText(s).replace(/ /g, '');
}

// ---------------------------------------------------------------- options

const ALIAS_GROUPS: string[][] = [
  ['m', 'male', 'man'],
  ['f', 'female', 'woman'],
  ['o', 'other', 'others', 'nonbinary', 'nb'],
  ['prefernottosay', 'prefernottoanswer', 'declinetoanswer', 'declinetostate', 'notspecified', 'rathernotsay'],
  ['y', 'yes', 'true'],
  ['n', 'no', 'false'],
  ['single', 'unmarried', 'nevermarried'],
  ['btech', 'bacheloroftechnology', 'btechnology'],
  ['be', 'beng', 'bachelorofengineering'],
  ['bsc', 'bs', 'bachelorofscience'],
  ['ba', 'bachelorofarts'],
  ['bcom', 'bachelorofcommerce'],
  ['bca', 'bachelorofcomputerapplications'],
  ['bba', 'bachelorofbusinessadministration'],
  ['bed', 'bachelorofeducation'],
  ['bpharm', 'bachelorofpharmacy'],
  ['barch', 'bachelorofarchitecture'],
  ['bdes', 'bachelorofdesign'],
  ['llb', 'bacheloroflaws'],
  ['mbbs', 'bachelorofmedicinebachelorofsurgery', 'bachelorofmedicineandbachelorofsurgery'],
  ['mtech', 'masteroftechnology'],
  ['me', 'meng', 'masterofengineering'],
  ['msc', 'ms', 'masterofscience'],
  ['ma', 'masterofarts'],
  ['mcom', 'masterofcommerce'],
  ['mca', 'masterofcomputerapplications'],
  ['mba', 'masterofbusinessadministration'],
  ['llm', 'masteroflaws'],
  ['phd', 'doctorofphilosophy', 'doctorate'],
  ['in', 'ind', 'india', 'bharat'],
  ['us', 'usa', 'unitedstates', 'unitedstatesofamerica', 'america'],
  ['gb', 'gbr', 'uk', 'unitedkingdom', 'greatbritain', 'britain', 'unitedkingdomofgreatbritainandnorthernireland'],
  ['ca', 'can', 'canada'],
  ['au', 'aus', 'australia'],
  ['de', 'deu', 'germany', 'deutschland'],
  ['fr', 'fra', 'france'],
  ['jp', 'jpn', 'japan'],
  ['cn', 'chn', 'china', 'peoplesrepublicofchina'],
  ['sg', 'sgp', 'singapore'],
  ['ae', 'are', 'uae', 'unitedarabemirates'],
  ['nl', 'nld', 'netherlands', 'holland', 'thenetherlands'],
  ['ie', 'irl', 'ireland'],
  ['nz', 'nzl', 'newzealand'],
  ['za', 'zaf', 'southafrica'],
  ['br', 'bra', 'brazil'],
  ['mx', 'mex', 'mexico'],
  ['es', 'esp', 'spain'],
  ['it', 'ita', 'italy'],
  ['pk', 'pak', 'pakistan'],
  ['bd', 'bgd', 'bangladesh'],
  ['lk', 'lka', 'srilanka'],
  ['np', 'npl', 'nepal'],
  ['ng', 'nga', 'nigeria'],
  ['ke', 'ken', 'kenya'],
  ['sa', 'sau', 'saudiarabia'],
  ['my', 'mys', 'malaysia'],
  ['ph', 'phl', 'philippines'],
  ['id', 'idn', 'indonesia'],
  ['kr', 'kor', 'southkorea', 'korearepublicof', 'republicofkorea'],
  ['ru', 'rus', 'russia', 'russianfederation'],
  ['se', 'swe', 'sweden'],
  ['ch', 'che', 'switzerland'],
  ['pl', 'pol', 'poland'],
  ['pt', 'prt', 'portugal'],
  ['nor', 'norway'],
];
const ALIASES = new Map<string, Set<string>[]>();
for (const g of ALIAS_GROUPS) {
  const set = new Set(g);
  for (const k of g) ALIASES.set(k, [...(ALIASES.get(k) ?? []), set]);
}

function numberRange(label: string): [number, number] | null {
  const t = label.toLowerCase().replace(/,/g, '');
  let m = /(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)/.exec(t);
  if (m) return [Number(m[1]), Number(m[2])];
  m = /(\d+(?:\.\d+)?)\s*\+|(?:more than|over|above|at least|>=?)\s*(\d+(?:\.\d+)?)/.exec(t);
  if (m) {
    const n = Number(m[1] ?? m[2]);
    return [/more than|over|above|>(?!=)/.test(t) ? n + 1e-9 : n, Infinity];
  }
  m = /(?:less than|under|below|<)\s*(\d+(?:\.\d+)?)/.exec(t);
  if (m) return [-Infinity, Number(m[1]) - 1e-9];
  m = /^\D*(\d+(?:\.\d+)?)\D*$/.exec(t);
  if (m) return [Number(m[1]), Number(m[1])];
  return null;
}

/**
 * Choose the option meaning `wanted`. Exact, then case-insensitive, then
 * normalised and known abbreviations, then numeric ranges, then a clear
 * token overlap. Returns null rather than guessing.
 */
export function pickOption(options: FieldOption[], wanted: string): FieldOption | null {
  const w = wanted.trim();
  if (!w) return null;
  const usable = options.filter((o) => o.label.trim() || o.value.trim());

  let hit = usable.find((o) => o.value === w || o.label.trim() === w);
  if (hit) return hit;
  const lw = w.toLowerCase();
  hit = usable.find((o) => o.label.trim().toLowerCase() === lw) ?? usable.find((o) => o.value.toLowerCase() === lw);
  if (hit) return hit;
  const sw = squashText(w);
  if (sw) {
    hit = usable.find((o) => squashText(o.label) === sw) ?? usable.find((o) => squashText(o.value) === sw);
    if (hit) return hit;
    const groups = ALIASES.get(sw);
    if (groups) {
      const aliasHits = usable.filter((o) => groups.some((g) => g.has(squashText(o.label)) || g.has(squashText(o.value))));
      if (aliasHits.length === 1) return aliasHits[0]!;
      if (aliasHits.length > 1) return null;
    }
  }

  const num = /^-?\d+(\.\d+)?$/.test(w.replace(/[,%\s]|years?|yrs?/gi, '')) ? Number(w.replace(/[,%\s]|years?|yrs?/gi, '')) : null;
  if (num !== null && Number.isFinite(num)) {
    const inRange = usable.filter((o) => {
      const r = numberRange(o.label);
      return r !== null && num >= r[0] && num <= r[1];
    });
    if (inRange.length === 1) return inRange[0]!;
    // Prefer an exact single-number option ("5 years") over overlapping ranges.
    const exact = inRange.filter((o) => {
      const r = numberRange(o.label);
      return r && r[0] === r[1];
    });
    if (exact.length === 1) return exact[0]!;
    if (inRange.length > 1) return null;
  }

  const wt = new Set(textTokens(w));
  if (!wt.size) return null;
  const scored = usable
    .map((o) => {
      const ot = new Set(textTokens(o.label));
      if (!ot.size) return { o, s: 0 };
      if ([...wt].every((t) => ot.has(t))) return { o, s: wt.size / ot.size };
      if (ot.size >= 2 && [...ot].every((t) => wt.has(t))) return { o, s: (0.9 * ot.size) / wt.size };
      return { o, s: 0 };
    })
    .filter((x) => x.s >= 0.5)
    .sort((a, b) => b.s - a.s);
  const best = scored[0];
  if (!best) return null;
  const second = scored[1];
  if (second && second.s > best.s - 0.1) return null;
  return best.o;
}

