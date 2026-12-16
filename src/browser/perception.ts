/**
 * Page perception for the content script: pure DOM reads, no chrome APIs.
 *
 * Turns whatever markup a site uses into a FormSnapshot that the matcher and
 * the agent can reason about without per-site scripts. Nothing here writes to
 * the page except the ref attribute used to find elements again.
 */
import {
  PAYMENT_FIELD_RE,
  REF_ATTR,
  type ClickableInfo,
  type ClickableKind,
  type FieldInfo,
  type FieldKind,
  type FieldOption,
  type FormPurpose,
  type FormSnapshot,
  type PageOutline,
  type PageText,
  type ScreenMark,
  type ScreenMarks,
} from './protocol';

// ---------------------------------------------------------------- refs

const refOf = new WeakMap<Element, string>();
const byRef = new Map<string, WeakRef<Element>>();
// Refs only need to be unique within a frame; the token keeps refs from
// different frames distinguishable when the background merges snapshots.
const FRAME_TOKEN = Math.random().toString(36).slice(2, 6);
let refCounter = 0;

export function refFor(el: Element): string {
  let ref = refOf.get(el);
  if (!ref) {
    ref = `${FRAME_TOKEN}-${++refCounter}`;
    refOf.set(el, ref);
    byRef.set(ref, new WeakRef(el));
  }
  // Only write when different so our own MutationObserver is not woken in a loop.
  if (el.getAttribute(REF_ATTR) !== ref) el.setAttribute(REF_ATTR, ref);
  return ref;
}

/** The live element behind a ref, or null if it was removed from the page. */
export function elementForRef(ref: string): Element | null {
  const el = byRef.get(ref)?.deref();
  if (!el || !el.isConnected) {
    byRef.delete(ref);
    return null;
  }
  return el;
}

// ---------------------------------------------------------------- traversal

const SKIP_SUBTREE = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'svg', 'IFRAME', 'OBJECT', 'EMBED', 'CANVAS']);

/** Every element in document order, descending into open shadow roots right after their host. */
export function allElements(root: ParentNode): Element[] {
  const out: Element[] = [];
  const visit = (node: ParentNode) => {
    for (const child of Array.from(node.children)) {
      if (SKIP_SUBTREE.has(child.tagName)) continue;
      out.push(child);
      if (child.shadowRoot) visit(child.shadowRoot);
      visit(child);
    }
  };
  visit(root);
  return out;
}

function parentAcrossShadow(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode();
  return 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
}

function rootOf(el: Element): Document | ShadowRoot {
  return el.getRootNode() as Document | ShadowRoot;
}

function byId(el: Element, id: string): Element | null {
  const root = rootOf(el);
  return typeof root.getElementById === 'function' ? root.getElementById(id) : null;
}

// ---------------------------------------------------------------- visibility

type HiddenReason = 'display' | 'visibility' | 'hidden_attr' | 'aria_hidden' | 'offscreen' | 'transparent' | 'clipped' | 'zero_size';

function viewOf(el: Element): Window {
  return (el.ownerDocument.defaultView ?? window) as Window;
}

/** Real browsers lay out; DOM emulators report zero-size rects for everything. */
function hasLayout(doc: Document): boolean {
  const r = doc.documentElement.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

// Computed styles are cached for the duration of one public operation only:
// walking ancestors for every field would otherwise recompute them many times.
let styleCache = new WeakMap<Element, CSSStyleDeclaration>();
function resetStyleCache(): void {
  styleCache = new WeakMap();
}
function styleOf(el: Element): CSSStyleDeclaration {
  let s = styleCache.get(el);
  if (!s) {
    s = viewOf(el).getComputedStyle(el);
    styleCache.set(el, s);
  }
  return s;
}

function isClipped(s: CSSStyleDeclaration): boolean {
  const clip = s.clip?.replace(/\s|px/g, '') ?? '';
  const clipPath = s.clipPath ?? '';
  return clip === 'rect(0,0,0,0)' || clip === 'rect(0000)' || /inset\((50|100)%\)/.test(clipPath);
}

export function hiddenReason(el: Element): HiddenReason | null {
  const own = styleOf(el);
  if (own.visibility === 'hidden' || own.visibility === 'collapse') return 'visibility';
  for (let node: Element | null = el; node; node = parentAcrossShadow(node)) {
    if (node.hasAttribute('hidden') || node.hasAttribute('inert')) return 'hidden_attr';
    if (node.getAttribute('aria-hidden') === 'true') return 'aria_hidden';
    const s = node === el ? own : styleOf(node);
    if (s.display === 'none') return 'display';
    if (s.opacity === '0') return 'transparent';
    if ((s.position === 'absolute' || s.position === 'fixed') && (parseFloat(s.left) < -500 || parseFloat(s.top) < -500)) return 'offscreen';
    if (/^-\d{3,}/.test(s.textIndent ?? '') && node !== el) return 'offscreen';
    if (isClipped(s)) return 'clipped';
    if (node.tagName === 'BODY') break;
  }
  const check = (el as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
  if (typeof check === 'function' && !check.call(el, { checkVisibilityCSS: true, checkOpacity: true })) return 'display';
  if (hasLayout(el.ownerDocument)) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 && r.height < 2) return 'zero_size';
    const view = viewOf(el);
    if (r.right + view.scrollX < 0 || r.bottom + view.scrollY < 0) return 'offscreen';
  }
  return null;
}

/** Fresh visibility check for callers outside a snapshot pass (fill, actions). */
export function isVisible(el: Element): boolean {
  resetStyleCache();
  return hiddenReason(el) === null;
}

const HONEYPOT_NAME = /^(website|url|homepage|home_?page|fax|honeypot|hp|hpot|bot|botcheck|trap|nickname|middle_?name_?hp)$|honey|hpot|bot.?check|^ohnohoney/i;
const LEAVE_BLANK = /leave (this )?(field )?(blank|empty)|do not (fill|enter|complete)|if you are (a )?human/i;

export function isDisabled(el: Element): boolean {
  if ((el as HTMLInputElement).disabled) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  const fs = el.closest('fieldset[disabled]');
  // A disabled fieldset does not disable controls inside its first legend.
  return !!fs && !fs.querySelector(':scope > legend')?.contains(el);
}

export function isReadOnly(el: Element): boolean {
  return (el as HTMLInputElement).readOnly === true || el.getAttribute('aria-readonly') === 'true';
}

// ---------------------------------------------------------------- text helpers

const CONTROL_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'BUTTON', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

/** Visible-ish text of a node, without the text of form controls nested in it. */
export function textOf(node: Node, limit = 400): string {
  let out = '';
  const visit = (n: Node) => {
    if (out.length > limit) return;
    if (n.nodeType === 3) {
      out += n.nodeValue ?? '';
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    // The node asked about is always read (a <button>'s own text); nested controls are not.
    if (n !== node && (CONTROL_TAGS.has(el.tagName) || el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true')) return;
    if (/^(BR|P|DIV|LI)$/.test(el.tagName)) out += ' ';
    for (const c of Array.from(el.childNodes)) visit(c);
  };
  visit(node);
  return out.replace(/\s+/g, ' ').trim().slice(0, limit);
}

function cleanLabel(s: string): string {
  return s
    .replace(/\s+/g, ' ')
    .replace(/\((required|mandatory)\)/gi, '')
    .replace(/[*:：]+\s*$/g, '')
    .replace(/^\s*[*]+/, '')
    .replace(/\s*\*\s*/g, ' ')
    .trim()
    .slice(0, 200);
}

export function humanise(name: string): string {
  const last = /\[([^\]]+)\]$/.exec(name)?.[1] ?? name;
  const words = last
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.[\]]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : '';
}

function containsControl(el: Element): boolean {
  return !!el.querySelector('input:not([type=hidden]),select,textarea,[contenteditable=""],[contenteditable="true"],[role=combobox]');
}

function shortText(el: Element | null, max = 120): string {
  if (!el || containsControl(el)) return '';
  const t = textOf(el);
  return t.length > 0 && t.length <= max ? t : '';
}

/** Text right before a control: "Name: <input>", <td>Label</td><td><input></td>, <div>Label</div><input>. */
function precedingText(el: Element): string {
  // Text nodes directly before the element.
  for (let n = el.previousSibling, hops = 0; n && hops < 4; n = n.previousSibling, hops++) {
    if (n.nodeType === 3) {
      const t = (n.nodeValue ?? '').trim();
      if (t) return t.slice(0, 120);
      continue;
    }
    if (n.nodeType === 1) {
      const t = shortText(n as Element);
      if (t) return t;
      if (containsControl(n as Element)) break;
    }
  }
  const cell = el.closest('td,th');
  if (cell && cell.querySelectorAll('input,select,textarea').length <= 1) {
    const prev = cell.previousElementSibling;
    const t = shortText(prev);
    if (t) return t;
  }
  // Climb while the control is the only one in its wrapper.
  let node: Element | null = el.parentElement;
  for (let depth = 0; node && depth < 3; depth++, node = node.parentElement) {
    if (/^(FORM|FIELDSET|BODY|TABLE)$/.test(node.tagName)) break;
    if (node.querySelectorAll('input:not([type=hidden]),select,textarea').length > 1) break;
    for (let p = node.previousElementSibling, hops = 0; p && hops < 2; p = p.previousElementSibling, hops++) {
      const t = shortText(p);
      if (t) return t;
      if (containsControl(p)) break;
    }
  }
  return '';
}

/** Text right after a radio/checkbox: "<input type=radio> Male". */
function followingText(el: Element): string {
  for (let n = el.nextSibling, hops = 0; n && hops < 3; n = n.nextSibling, hops++) {
    if (n.nodeType === 3) {
      const t = (n.nodeValue ?? '').trim();
      if (t) return t.slice(0, 120);
    } else if (n.nodeType === 1) {
      const e = n as Element;
      if (containsControl(e) || CONTROL_TAGS.has(e.tagName)) break;
      const t = shortText(e);
      if (t) return t;
    }
  }
  return '';
}

function labelledBy(el: Element): string {
  const ids = el.getAttribute('aria-labelledby');
  if (!ids) return '';
  return ids
    .split(/\s+/)
    .map((id) => {
      const target = byId(el, id);
      return target ? textOf(target) : '';
    })
    .filter(Boolean)
    .join(' ');
}

function labelElementText(el: Element): string {
  const id = el.id;
  if (id) {
    const root = rootOf(el);
    const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    const lab = root.querySelector(`label[for="${esc}"]`);
    if (lab) {
      const t = textOf(lab);
      if (t) return t;
    }
  }
  const wrap = el.closest('label');
  if (wrap) {
    const t = textOf(wrap);
    if (t) return t;
  }
  return '';
}

type LabelSource = 'aria-labelledby' | 'label' | 'aria-label' | 'legend' | 'preceding' | 'following' | 'placeholder' | 'title' | 'name' | 'none';

function resolveLabel(el: Element, toggle = false): { label: string; source: LabelSource } {
  const tries: [LabelSource, () => string][] = [
    ['aria-labelledby', () => labelledBy(el)],
    ['label', () => labelElementText(el)],
    ['aria-label', () => el.getAttribute('aria-label') ?? ''],
    // A checkbox or radio's own text normally follows it.
    ...(toggle ? ([['following', () => followingText(el)]] as [LabelSource, () => string][]) : []),
    ['preceding', () => precedingText(el)],
    ['placeholder', () => el.getAttribute('placeholder') ?? el.getAttribute('aria-placeholder') ?? ''],
    ['title', () => el.getAttribute('title') ?? ''],
    ['name', () => humanise(el.getAttribute('name') || el.id || '')],
  ];
  for (const [source, fn] of tries) {
    const label = cleanLabel(fn());
    if (label) return { label, source };
  }
  return { label: '', source: 'none' };
}

function resolveHint(el: Element, labelSource: LabelSource): string {
  const parts: string[] = [];
  const ph = el.getAttribute('placeholder');
  if (ph && labelSource !== 'placeholder') parts.push(ph);
  const desc = el.getAttribute('aria-description');
  if (desc) parts.push(desc);
  for (const id of (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)) {
    const t = byId(el, id);
    if (t) parts.push(textOf(t, 200));
  }
  const title = el.getAttribute('title');
  if (title && labelSource !== 'title') parts.push(title);
  // Help text placed right after the control.
  for (let n = el.nextElementSibling, hops = 0; n && hops < 2; n = n.nextElementSibling, hops++) {
    if (n.tagName === 'SMALL' || /help|hint|desc|note|info|format/i.test(n.className)) {
      const t = shortText(n, 200);
      if (t) parts.push(t);
      break;
    }
  }
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))].join(' · ').slice(0, 300);
}

const HEADING_SEL = 'h1,h2,h3,h4,h5,h6,[role=heading],legend';

function resolveGroup(el: Element, skipLegendOf?: Element | null): string | undefined {
  const fs = el.closest('fieldset');
  if (fs && fs !== skipLegendOf) {
    const legend = fs.querySelector(':scope > legend');
    const t = legend ? cleanLabel(textOf(legend)) : '';
    if (t) return t;
  }
  let node: Element | null = el;
  for (let depth = 0; node && depth < 8; depth++, node = parentAcrossShadow(node)) {
    if (node.tagName === 'BODY') break;
    for (let p = node.previousElementSibling, hops = 0; p && hops < 8; p = p.previousElementSibling, hops++) {
      if (p.matches(HEADING_SEL)) {
        const t = cleanLabel(textOf(p));
        if (t) return t;
      }
      if (containsControl(p)) break;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- values

function radioGroupMembers(radio: HTMLInputElement): HTMLInputElement[] {
  if (!radio.name) return [radio];
  const scope: ParentNode = radio.form ?? rootOf(radio);
  return Array.from(scope.querySelectorAll<HTMLInputElement>('input[type=radio]')).filter((r) => r.name === radio.name);
}

export function radioGroupOf(el: Element): HTMLInputElement[] {
  return el instanceof HTMLInputElement && el.type === 'radio' ? radioGroupMembers(el) : [];
}

/** Own label of an ARIA option or radio item: aria-label, else its text. */
export function optionLabel(el: Element): string {
  return cleanLabel(el.getAttribute('aria-label') ?? '') || cleanLabel(textOf(el));
}

/** Options of an ARIA combobox/listbox that are currently in the DOM. */
export function ariaOptions(el: Element): Element[] {
  const ids = `${el.getAttribute('aria-controls') ?? ''} ${el.getAttribute('aria-owns') ?? ''}`.split(/\s+/).filter(Boolean);
  const containers = ids.map((id) => byId(el, id)).filter((x): x is Element => !!x);
  if (el.getAttribute('role') === 'listbox') containers.push(el);
  if (!containers.length) containers.push(el);
  return containers.flatMap((c) => Array.from(c.querySelectorAll('[role=option]')));
}

/** Current value of any supported control, read the way a user would see it. */
export function readValue(el: Element): string {
  if (el instanceof HTMLInputElement) {
    const type = el.type.toLowerCase();
    if (type === 'password' || type === 'file') return '';
    if (type === 'checkbox') return el.checked ? 'true' : '';
    if (type === 'radio') return radioGroupMembers(el).find((r) => r.checked)?.value ?? '';
    return el.value;
  }
  if (el instanceof HTMLTextAreaElement) return el.value;
  if (el instanceof HTMLSelectElement) {
    return Array.from(el.selectedOptions)
      .map((o) => o.value)
      .join(',');
  }
  const role = el.getAttribute('role');
  if (role === 'radiogroup') {
    const checked = el.querySelector('[role=radio][aria-checked=true]');
    return checked ? optionLabel(checked) : '';
  }
  if (role === 'listbox') {
    return ariaOptions(el)
      .filter((o) => o.getAttribute('aria-selected') === 'true')
      .map(optionLabel)
      .join(',');
  }
  if (role === 'combobox' || el.getAttribute('aria-haspopup') === 'listbox') {
    const inner = el.querySelector('input');
    if (inner) return inner.value;
    const shown = el.getAttribute('aria-valuetext') ?? el.getAttribute('data-value') ?? textOf(el, 200);
    // Custom selects show their placeholder as text; that is not a value.
    return /^(select|choose|pick|search|please|--|—)/i.test(shown.trim()) ? '' : shown;
  }
  if ((el as HTMLElement).isContentEditable) return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  return '';
}

// ---------------------------------------------------------------- field discovery

const INPUT_KIND: Record<string, FieldKind> = {
  text: 'text',
  search: 'text',
  email: 'email',
  tel: 'tel',
  url: 'url',
  number: 'number',
  date: 'date',
  month: 'date',
  week: 'date',
  'datetime-local': 'date',
  password: 'password',
  file: 'file',
  checkbox: 'checkbox',
  radio: 'radio',
};
const NON_FIELD_INPUTS = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

interface Candidate {
  el: Element;
  kind: FieldKind;
  /** Radio group members, for kind radio built from native inputs. */
  group?: HTMLInputElement[];
}

function inputKind(el: Element): FieldKind | null {
  if (el instanceof HTMLInputElement) {
    const t = (el.getAttribute('type') ?? 'text').toLowerCase();
    if (NON_FIELD_INPUTS.has(t)) return null;
    if (el.getAttribute('role') === 'combobox') return 'combobox';
    return INPUT_KIND[t] ?? (t === 'range' || t === 'color' || t === 'time' ? 'other' : 'text');
  }
  if (el instanceof HTMLTextAreaElement) return 'textarea';
  if (el instanceof HTMLSelectElement) return 'select';
  const role = el.getAttribute('role');
  if (role === 'combobox' || role === 'listbox') return 'combobox';
  if (role === 'radiogroup') return 'radio';
  if (el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'listbox') return 'combobox';
  const he = el as HTMLElement;
  if (he.isContentEditable && !(parentAcrossShadow(el) as HTMLElement | null)?.isContentEditable) return 'contenteditable';
  return null;
}

function collectCandidates(doc: Document): Candidate[] {
  const out: Candidate[] = [];
  const radioGroups = new Map<string, Candidate>();
  const containers: Element[] = [];
  const scopeIds = new Map<Node, number>();
  const scopeId = (n: Node) => {
    let id = scopeIds.get(n);
    if (id === undefined) scopeIds.set(n, (id = scopeIds.size));
    return id;
  };
  for (const el of allElements(doc)) {
    const kind = inputKind(el);
    if (!kind) continue;
    // Parts of a widget we already recorded (the input inside a combobox, options inside a radiogroup).
    if (containers.some((c) => c !== el && c.contains(el))) continue;
    if (kind === 'radio' && el instanceof HTMLInputElement) {
      const key = el.name ? `${scopeId(el.form ?? rootOf(el))}|${el.name}` : `solo|${scopeId(el)}`;
      const existing = radioGroups.get(key);
      if (existing) existing.group!.push(el);
      else {
        const c: Candidate = { el, kind, group: [el] };
        radioGroups.set(key, c);
        out.push(c);
      }
      continue;
    }
    if (kind === 'combobox' || (kind === 'radio' && !(el instanceof HTMLInputElement))) containers.push(el);
    out.push({ el, kind });
  }
  return out;
}

function commonAncestor(els: Element[]): Element | null {
  const first = els[0];
  if (!first) return null;
  let anc: Element | null = first.parentElement;
  while (anc && !els.every((e) => anc!.contains(e))) anc = anc.parentElement;
  return anc;
}

function honeypotSignals(el: Element, label: string): { name: boolean; leaveBlank: boolean } {
  const ident = [el.getAttribute('name'), el.id, el.getAttribute('class')].filter(Boolean).join(' ');
  const nameHit = ident.split(/\s+/).some((w) => HONEYPOT_NAME.test(w));
  return { name: nameHit, leaveBlank: LEAVE_BLANK.test(label) || LEAVE_BLANK.test(el.getAttribute('placeholder') ?? '') };
}

/**
 * Decide whether a control is a real, user-facing field.
 * Custom-styled radios and checkboxes hide the native input and show a label
 * instead; those still count when their label is visible.
 */
function associatedLabel(el: Element): Element | null {
  const labels = (el as HTMLInputElement).labels;
  if (labels && labels.length) return labels[0] ?? null;
  return el.closest('label');
}

function fieldVisibility(el: Element, kind: FieldKind, label: string): 'visible' | 'hidden' | 'honeypot' {
  const signals = honeypotSignals(el, label);
  if (signals.leaveBlank) return 'honeypot';
  const reason = hiddenReason(el);
  const tabOut = el.getAttribute('tabindex') === '-1';
  if (signals.name && (reason || tabOut || el.getAttribute('autocomplete') === 'off')) return 'honeypot';
  if (!reason) return 'visible';
  if (kind === 'radio' || kind === 'checkbox') {
    const lab = associatedLabel(el);
    if (lab && hiddenReason(lab) === null) return 'visible';
  }
  return 'hidden';
}

/** The label a user would read for a control (used to match radio options when filling). */
export function labelOf(el: Element): string {
  const toggle = el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox');
  return resolveLabel(el, toggle).label;
}

/** Fresh check used before writing: is this a real, visible field and not a trap? */
export function fieldState(el: Element): 'visible' | 'hidden' | 'honeypot' {
  resetStyleCache();
  const kind = inputKind(el) ?? 'other';
  return fieldVisibility(el, kind, labelOf(el));
}

function buildField(c: Candidate, frame: string, includeHidden: boolean): FieldInfo | null {
  const { el, kind } = c;
  if (kind === 'radio' && c.group) return buildRadioGroup(c.group, frame, includeHidden);
  if (isDisabled(el) || isReadOnly(el)) return null;
  const toggle = kind === 'checkbox';
  const { label, source } = resolveLabel(el, toggle);
  const vis = fieldVisibility(el, kind, label);
  if (vis === 'honeypot' || (vis === 'hidden' && !includeHidden)) return null;

  const field: FieldInfo = {
    ref: refFor(el),
    kind,
    label,
    hint: resolveHint(el, source),
    name: el.getAttribute('name') ?? el.id ?? '',
    autocomplete: (el.getAttribute('autocomplete') ?? '').trim().toLowerCase(),
    required: (el as HTMLInputElement).required === true || el.getAttribute('aria-required') === 'true' || /\*\s*$/.test(labelRaw(el)),
    value: kind === 'password' || kind === 'file' ? '' : readValue(el),
    visible: vis === 'visible',
    frame,
  };
  const group = resolveGroup(el);
  if (group && group !== label) field.group = group;
  if (el instanceof HTMLInputElement) {
    field.inputType = (el.getAttribute('type') ?? 'text').toLowerCase();
    if (el.maxLength > 0) field.maxLength = el.maxLength;
    if (el.pattern) field.pattern = el.pattern;
    if (el.placeholder) field.placeholder = el.placeholder;
    if (el.accept) field.accept = el.accept;
  } else if (el instanceof HTMLTextAreaElement) {
    if (el.maxLength > 0) field.maxLength = el.maxLength;
    if (el.placeholder) field.placeholder = el.placeholder;
  }
  if (el instanceof HTMLSelectElement) {
    field.options = selectOptions(el);
  } else if (kind === 'radio') {
    field.options = Array.from(el.querySelectorAll('[role=radio]')).map((o) => {
      const l = optionLabel(o);
      return { value: o.getAttribute('data-value') ?? l, label: l };
    });
  } else if (kind === 'combobox') {
    const opts = ariaOptions(el).map((o) => {
      const l = optionLabel(o);
      return { value: o.getAttribute('data-value') ?? l, label: l };
    });
    if (opts.length) field.options = opts;
  }
  return field;
}

/** Raw label text before cleaning, only used to spot a trailing required asterisk. */
function labelRaw(el: Element): string {
  return labelElementText(el) || el.getAttribute('aria-label') || '';
}

function selectOptions(el: HTMLSelectElement): FieldOption[] {
  return Array.from(el.options)
    .filter((o) => !o.disabled || o.value !== '')
    .filter((o) => !(o.value === '' && /^(\W*|select.*|choose.*|please.*|--.*)$/i.test(o.text.trim())))
    .map((o) => ({ value: o.value, label: o.text.replace(/\s+/g, ' ').trim() }));
}

function buildRadioGroup(radios: HTMLInputElement[], frame: string, includeHidden: boolean): FieldInfo | null {
  const usable = radios.filter((r) => !isDisabled(r));
  if (!usable.length) return null;
  const options: FieldOption[] = [];
  let anyVisible = false;
  let honeypot = false;
  for (const r of usable) {
    const { label } = resolveLabel(r, true);
    const vis = fieldVisibility(r, 'radio', label);
    if (vis === 'honeypot') honeypot = true;
    if (vis === 'visible') anyVisible = true;
    options.push({ value: r.value, label: label || r.value });
  }
  if (honeypot || (!anyVisible && !includeHidden)) return null;
  const first = usable[0]!;
  const container = commonAncestor(usable);
  let label = '';
  // Nearest grouping wins: an ARIA group around just these radios, then a
  // fieldset that holds nothing but them, then text before the container.
  const group = first.closest('[role=radiogroup],[role=group]');
  if (group && usable.every((r) => group.contains(r))) label = cleanLabel(labelledBy(group) || (group.getAttribute('aria-label') ?? ''));
  let fieldset: Element | null = null;
  const fs = first.closest('fieldset');
  if (fs && usable.every((r) => fs.contains(r))) {
    fieldset = fs;
    const others = Array.from(fs.querySelectorAll('input:not([type=hidden]),select,textarea')).filter((c) => !usable.includes(c as HTMLInputElement));
    const legend = fs.querySelector(':scope > legend');
    if (!label && !others.length && legend) label = cleanLabel(textOf(legend));
    if (others.length) fieldset = null; // the legend names a larger section, so it is the group instead
  }
  if (!label && container) label = cleanLabel(labelledBy(container) || container.getAttribute('aria-label') || precedingText(container));
  if (!label) label = humanise(first.name || first.id);
  const field: FieldInfo = {
    ref: refFor(first),
    kind: 'radio',
    inputType: 'radio',
    label,
    hint: '',
    name: first.name,
    autocomplete: (first.getAttribute('autocomplete') ?? '').toLowerCase(),
    required: usable.some((r) => r.required),
    options,
    value: usable.find((r) => r.checked)?.value ?? '',
    visible: anyVisible,
    frame,
  };
  const section = resolveGroup(container ?? first, fieldset);
  if (section && section !== label) field.group = section;
  return field;
}

// ---------------------------------------------------------------- signature & purpose

export function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function normLabel(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function formSignature(fields: Pick<FieldInfo, 'kind' | 'label'>[]): string {
  return fnv1a(
    fields
      .map((f) => `${f.kind}:${normLabel(f.label)}`)
      .sort()
      .join('|'),
  );
}

const PURPOSE_KEYWORDS: Record<Exclude<FormPurpose, 'unknown'>, string[]> = {
  job_application: ['resume', 'cv', 'cover letter', 'job', 'jobs', 'career', 'careers', 'position', 'applicant', 'candidate', 'employment', 'years of experience', 'linkedin', 'notice period', 'salary', 'hiring', 'vacancy', 'recruit', 'opening', 'work experience', 'current employer'],
  admission: ['admission', 'admissions', 'enrolment', 'enrollment', 'student', 'course', 'programme', 'program', 'semester', 'marks', '12th', '10th', 'board', 'entrance', 'guardian', 'academic', 'school', 'undergraduate', 'postgraduate'],
  registration: ['register', 'registration', 'sign up', 'signup', 'create account', 'create an account', 'join', 'confirm password', 'username', 'new account'],
  login: ['log in', 'login', 'sign in', 'signin', 'forgot password', 'remember me', 'welcome back'],
  checkout: ['checkout', 'check out', 'payment', 'card number', 'cvv', 'billing', 'shipping', 'order', 'cart', 'pay', 'delivery', 'place order'],
  contact: ['contact', 'contact us', 'message', 'enquiry', 'inquiry', 'get in touch', 'subject', 'support', 'reach us'],
  search: ['search', 'find', 'query', 'keyword', 'keywords'],
  survey: ['survey', 'questionnaire', 'feedback', 'rate', 'rating', 'satisfied', 'satisfaction', 'poll', 'opinion', 'agree or disagree', 'how likely'],
};

function countHits(text: string, phrases: string[]): number {
  const t = ` ${normLabel(text)} `;
  let n = 0;
  for (const p of phrases) if (t.includes(` ${normLabel(p)} `)) n++;
  return n;
}

export function classifyPurpose(input: {
  title: string;
  url: string;
  headings: string[];
  fields: FieldInfo[];
  submitLabels: string[];
  hasPassword: boolean;
  hasPaymentFields: boolean;
}): FormPurpose {
  const scores = new Map<FormPurpose, number>();
  const labels = input.fields.map((f) => `${f.label} ${f.name}`).join(' | ');
  let urlText = input.url;
  try {
    const u = new URL(input.url);
    urlText = `${u.hostname.replace(/\./g, ' ')} ${u.pathname.replace(/[/_\-.]+/g, ' ')}`;
  } catch {
    // keep raw
  }
  for (const [purpose, words] of Object.entries(PURPOSE_KEYWORDS) as [FormPurpose, string[]][]) {
    const s =
      2 * countHits(input.title, words) +
      2 * countHits(input.headings.join(' | '), words) +
      1.5 * countHits(urlText, words) +
      countHits(labels, words) +
      2 * countHits(input.submitLabels.join(' | '), words);
    scores.set(purpose, s);
  }
  const add = (p: FormPurpose, n: number) => scores.set(p, (scores.get(p) ?? 0) + n);
  const real = input.fields.filter((f) => f.kind !== 'checkbox');
  const passwords = input.fields.filter((f) => f.kind === 'password').length;
  if (input.hasPaymentFields) add('checkout', 6);
  if (input.hasPassword && real.length <= 3) add('login', 5);
  if (passwords >= 2) add('registration', 4);
  if (input.fields.some((f) => f.kind === 'file' && /resume|cv/i.test(`${f.label} ${f.name}`))) add('job_application', 3);
  if (real.length === 1 && (real[0]?.inputType === 'search' || /search/i.test(`${real[0]?.label} ${real[0]?.name}`))) add('search', 5);
  if (input.fields.filter((f) => f.kind === 'radio').length >= 4 && real.length - input.fields.filter((f) => f.kind === 'radio').length <= 2) add('survey', 3);
  let best: FormPurpose = 'unknown';
  let bestScore = 2.5;
  for (const [p, s] of scores) {
    if (s > bestScore) {
      best = p;
      bestScore = s;
    }
  }
  return best;
}

// ---------------------------------------------------------------- clickables

const RE_DESTRUCTIVE = /\b(delete|remove|cancel|withdraw|deactivate|discard|erase|unsubscribe|revoke|terminate|close (my )?account|reset)\b/i;
const RE_PAYMENT = /\b(pay|pay now|payment|buy|purchase|checkout|check out|place (your |my )?order|subscribe|order now|donate|upgrade|complete (your |my )?(order|purchase)|proceed to payment)\b/i;
const RE_CONSENT = /\b(agree|agreement|terms|declare|declaration|consent|certify|authori[sz]e|authori[sz]ation|signature|e-?sign|sign (here|the|this|below)|accept|acknowledge)\b/i;
const RE_SAVE_NEXT = /\bsave (and|&) (continue|next|proceed)\b/i;
const RE_SUBMIT = /\b(submit|apply|send|register|sign ?up|finish|complete|confirm|create (my |an )?account|enrol+|book|request|save|log ?in|sign ?in|done|search|go)\b/i;
const RE_NEXT = /\b(next|continue|proceed|forward)\b|^\s*(>|›|→)\s*$/i;

function clickableText(el: Element): string {
  const t =
    el.getAttribute('aria-label') ||
    (el instanceof HTMLInputElement ? el.value || el.getAttribute('alt') || '' : textOf(el, 120)) ||
    el.querySelector('img[alt]')?.getAttribute('alt') ||
    el.getAttribute('title') ||
    '';
  return t.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function isSubmitType(el: Element): boolean {
  if (el instanceof HTMLButtonElement) return el.type === 'submit' && !!el.form;
  return el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'image');
}

/**
 * Classify what pressing a control would do. When a label could mean either
 * something harmless or something consequential, the consequential class wins.
 */
export function classifyClickable(el: Element, steps?: { current: number; total: number }): { kind: ClickableKind; text: string; role: string } {
  const text = clickableText(el);
  const role = el.getAttribute('role') ?? (el instanceof HTMLAnchorElement ? 'link' : el instanceof HTMLInputElement ? el.type : 'button');
  if (el instanceof HTMLInputElement && el.type === 'checkbox') {
    const { label } = resolveLabel(el, true);
    return { kind: RE_CONSENT.test(label) ? 'consent' : 'button', text: label, role: 'checkbox' };
  }
  const href = el instanceof HTMLAnchorElement ? el.getAttribute('href') ?? '' : '';
  const realLink = el instanceof HTMLAnchorElement && href && !/^(#|javascript:)/i.test(href);
  if (RE_DESTRUCTIVE.test(text)) return { kind: 'destructive', text, role };
  if (RE_PAYMENT.test(text)) return { kind: 'payment', text, role };
  if (realLink) return { kind: 'link', text, role };
  if (RE_CONSENT.test(text)) return { kind: 'consent', text, role };
  if (RE_SAVE_NEXT.test(text)) return { kind: 'next', text, role };
  const submitType = isSubmitType(el);
  if (RE_NEXT.test(text) && !RE_SUBMIT.test(text)) {
    // A form-submitting "Next" is only treated as a step when the page shows more steps to come.
    if (!submitType || (steps && steps.current < steps.total)) return { kind: 'next', text, role };
    return { kind: 'submit', text, role };
  }
  if (RE_SUBMIT.test(text) || submitType) return { kind: 'submit', text, role };
  return { kind: 'button', text, role };
}

const CLICKABLE_SEL =
  'button, input[type=submit], input[type=button], input[type=image], input[type=reset], a[href], [role=button], [role=link], [role=menuitem], [role=tab]';

function collectClickables(doc: Document, steps: FormSnapshot['steps'], limit = 150): ClickableInfo[] {
  const out: ClickableInfo[] = [];
  for (const el of allElements(doc)) {
    if (out.length >= limit) break;
    const isConsentBox = el instanceof HTMLInputElement && el.type === 'checkbox';
    if (!isConsentBox && !el.matches(CLICKABLE_SEL)) continue;
    if (el.getAttribute('aria-haspopup') === 'listbox') continue; // a custom select, reported as a field
    if (isDisabled(el)) continue;
    const { kind, text, role } = classifyClickable(el, steps);
    if (isConsentBox && kind !== 'consent') continue;
    if (isConsentBox ? fieldVisibility(el, 'checkbox', text) !== 'visible' : hiddenReason(el)) continue;
    if (!text && kind === 'button') continue;
    const info: ClickableInfo = { ref: refFor(el), role, text, kind };
    if (el instanceof HTMLAnchorElement && el.href) info.href = el.href;
    out.push(info);
  }
  return out;
}

// ---------------------------------------------------------------- steps

const STEP_RE = /\bstep\s+(\d{1,2})\s*(?:of|\/)\s*(\d{1,2})\b/i;

function detectSteps(doc: Document): FormSnapshot['steps'] {
  const current = doc.querySelector('[aria-current=step]');
  if (current) {
    const list = current.closest('ol,ul,[role=list],nav');
    if (list) {
      const items = Array.from(list.querySelectorAll(':scope > li, :scope > [role=listitem]'));
      const item = current.closest('li,[role=listitem]');
      const idx = item ? items.indexOf(item) : -1;
      if (idx >= 0 && items.length > 1) return { current: idx + 1, total: items.length };
    }
  }
  for (const el of Array.from(doc.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,div,li,legend,label,small,strong'))) {
    const t = el.textContent ?? '';
    if (t.length > 80) continue;
    const m = STEP_RE.exec(t);
    if (!m || hiddenReason(el)) continue;
    const cur = Number(m[1]);
    const total = Number(m[2]);
    if (cur >= 1 && total >= cur) return { current: cur, total };
  }
  return undefined;
}

// ---------------------------------------------------------------- public API

export interface SnapshotOptions {
  /** Include fields hidden by CSS (later steps of a wizard). Honeypots are always excluded. */
  includeHidden?: boolean;
}

function visibleHeadings(doc: Document, limit = 60): { level: number; text: string }[] {
  const out: { level: number; text: string }[] = [];
  for (const el of allElements(doc)) {
    if (out.length >= limit) break;
    const m = /^H([1-6])$/.exec(el.tagName);
    const level = m ? Number(m[1]) : el.getAttribute('role') === 'heading' ? Number(el.getAttribute('aria-level') ?? 2) : 0;
    if (!level || hiddenReason(el)) continue;
    const text = textOf(el, 160);
    if (text) out.push({ level, text });
  }
  return out;
}

export function snapshotForm(root: Document = document, opts: SnapshotOptions = {}): FormSnapshot {
  resetStyleCache();
  const view = root.defaultView;
  const frame = view?.location.href ?? '';
  const fields = collectCandidates(root)
    .map((c) => buildField(c, frame, opts.includeHidden === true))
    .filter((f): f is FieldInfo => !!f);
  const steps = detectSteps(root);
  const clickables = collectClickables(root, steps);
  const submitLabels = [...new Set(clickables.filter((c) => c.kind === 'submit' || c.kind === 'next' || c.kind === 'payment').map((c) => c.text))]
    .filter(Boolean)
    .slice(0, 10);
  const hasPassword = fields.some((f) => f.kind === 'password');
  const hasPaymentFields = fields.some((f) => f.autocomplete.split(/\s+/).some((t) => t.startsWith('cc-')) || PAYMENT_FIELD_RE.test(`${f.label} ${f.name} ${f.placeholder ?? ''}`));
  const url = frame;
  let origin = '';
  try {
    origin = new URL(url).origin;
  } catch {
    origin = '';
  }
  const title = root.title;
  const snapshot: FormSnapshot = {
    url,
    origin,
    title,
    signature: formSignature(fields),
    fields,
    purpose: classifyPurpose({
      title,
      url,
      headings: visibleHeadings(root, 12).map((h) => h.text),
      fields,
      submitLabels,
      hasPassword,
      hasPaymentFields,
    }),
    hasPaymentFields,
    hasPassword,
    submitLabels,
  };
  if (steps) snapshot.steps = steps;
  return snapshot;
}

function quickVisible(el: Element): boolean {
  const check = (el as Element & { checkVisibility?: () => boolean }).checkVisibility;
  return typeof check === 'function' ? check.call(el) : true;
}

const QUICK_SELECTOR =
  'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]),textarea,select,[contenteditable=""],[contenteditable="true"],[role=combobox],[role=radiogroup],[role=listbox]';

/**
 * Cheap pre-check for the always-on path: no label resolution, no computed
 * styles beyond checkVisibility. Returns the count plus a key that changes
 * when a different set of fields becomes visible (wizard steps).
 */
export function countFillable(doc: Document = document): { count: number; key: string } {
  const seenRadio = new Set<string>();
  const ids: string[] = [];
  for (const el of Array.from(doc.querySelectorAll(QUICK_SELECTOR))) {
    if ((el as HTMLInputElement).disabled) continue;
    if (!quickVisible(el)) {
      // Custom-styled toggles hide the native input behind a visible label.
      const toggle = el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox');
      const label = toggle ? (el.labels?.[0] ?? el.closest('label')) : null;
      if (!label || !quickVisible(label)) continue;
    }
    if (el instanceof HTMLInputElement && el.type === 'radio') {
      if (seenRadio.has(el.name)) continue;
      seenRadio.add(el.name);
    }
    ids.push(`${el.tagName}:${el.getAttribute('name') ?? el.id}`);
  }
  return { count: ids.length, key: fnv1a(ids.join('|')) };
}

/** Quick count first; only pages with a real form pay for a full snapshot. */
export function detectForms(doc: Document = document, minFields = 3): { count: number; snapshot: FormSnapshot | null } {
  const { count } = countFillable(doc);
  if (count < minFields) return { count, snapshot: null };
  const snapshot = snapshotForm(doc);
  return { count, snapshot: snapshot.fields.length >= minFields ? snapshot : null };
}

export function outlinePage(doc: Document = document): PageOutline {
  resetStyleCache();
  return {
    url: doc.defaultView?.location.href ?? '',
    title: doc.title,
    headings: visibleHeadings(doc),
    clickables: collectClickables(doc, detectSteps(doc)),
  };
}

/**
 * On-screen boxes of the visible fields and clickables, keyed by ref, so a
 * screenshot can be related back to refs. Reads geometry only; draws nothing.
 * Elements outside the viewport are left out (they are not in a screenshot).
 */
export function screenMarks(doc: Document = document, limit = 120): ScreenMarks {
  resetStyleCache();
  const view = doc.defaultView;
  const width = view?.innerWidth ?? 0;
  const height = view?.innerHeight ?? 0;
  const frame = view?.location.href ?? '';
  const marks: ScreenMark[] = [];
  const boxOf = (el: Element): ScreenMark['box'] | null => {
    let r = el.getBoundingClientRect();
    // Natively hidden toggles are shown through their label.
    if (r.width < 2 && r.height < 2 && el instanceof HTMLInputElement && el.labels?.[0]) r = el.labels[0].getBoundingClientRect();
    const x1 = Math.max(0, r.left);
    const y1 = Math.max(0, r.top);
    const x2 = Math.min(width, r.right);
    const y2 = Math.min(height, r.bottom);
    if (x2 - x1 < 2 || y2 - y1 < 2) return null;
    return { x: Math.round(x1), y: Math.round(y1), w: Math.round(x2 - x1), h: Math.round(y2 - y1) };
  };
  const push = (ref: string, role: ScreenMark['role'], kind: string, label: string) => {
    if (marks.length >= limit || marks.some((m) => m.ref === ref)) return;
    const el = elementForRef(ref);
    const box = el ? boxOf(el) : null;
    if (box) marks.push({ ref, role, kind, label: label.slice(0, 80), box });
  };
  if (hasLayout(doc)) {
    for (const c of collectCandidates(doc)) {
      const f = buildField(c, frame, false);
      if (f?.visible) push(f.ref, 'field', f.kind, f.label || f.placeholder || f.name);
    }
    for (const c of collectClickables(doc, detectSteps(doc))) push(c.ref, 'clickable', c.kind, c.text);
  }
  return { viewport: { width, height }, devicePixelRatio: view?.devicePixelRatio ?? 1, marks };
}

const BLOCK_TAGS = /^(P|DIV|LI|UL|OL|H[1-6]|TR|TABLE|SECTION|ARTICLE|HEADER|FOOTER|NAV|MAIN|ASIDE|FORM|FIELDSET|LEGEND|BLOCKQUOTE|PRE|DL|DT|DD|BR|HR|LABEL|FIGCAPTION|DETAILS|SUMMARY)$/;

/**
 * Visible page text for the agent. Script, style, hidden and off-screen
 * content is dropped, and so are form values the user typed: the agent reads
 * the page, not the user's input.
 */
export function readPageText(maxChars: number, doc: Document = document): PageText {
  resetStyleCache();
  const parts: string[] = [];
  let len = 0;
  let truncated = false;
  const push = (s: string) => {
    if (truncated) return;
    if (len + s.length > maxChars) {
      parts.push(s.slice(0, Math.max(0, maxChars - len)));
      truncated = true;
      len = maxChars;
      return;
    }
    parts.push(s);
    len += s.length;
  };
  const visit = (node: Node) => {
    if (truncated) return;
    if (node.nodeType === 3) {
      const t = (node.nodeValue ?? '').replace(/\s+/g, ' ');
      if (t.trim()) push(t);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      const el = node as Element;
      if (SKIP_SUBTREE.has(el.tagName) || CONTROL_TAGS.has(el.tagName)) return;
      if (hiddenReason(el)) return;
      const block = BLOCK_TAGS.test(el.tagName);
      if (block) push('\n');
      if (el.shadowRoot) visit(el.shadowRoot);
      for (const c of Array.from(el.childNodes)) visit(c);
      if (block) push('\n');
      return;
    }
    for (const c of Array.from(node.childNodes)) visit(c);
  };
  if (doc.body) visit(doc.body);
  const text = parts
    .join('')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ')
    .trim();
  return { url: doc.defaultView?.location.href ?? '', title: doc.title, text, truncated };
}
