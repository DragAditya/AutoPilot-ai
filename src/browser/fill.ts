/**
 * Writing values into page controls, framework-safe and verified.
 *
 * Every write is read back after the page has had a moment to react; a field
 * is only reported as filled if the value actually stuck. Controlled inputs
 * (React, Vue, Angular) that silently revert are therefore reported as
 * failures instead of false successes.
 */
import { allElements, ariaOptions, elementForRef, fieldState, isDisabled, isReadOnly, isVisible, labelOf, radioGroupOf, readValue } from './perception';
import { pickOption, squashText, type FieldOption, type FillInstruction, type FillOutcome } from './protocol';

/** Time given to frameworks to re-render before reading a control back. */
export const SETTLE_MS = 30;
const COMBOBOX_WAIT_MS = 1500;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type TextControl = HTMLInputElement | HTMLTextAreaElement;

/**
 * The prototype's value setter. Frameworks install an instance-level value
 * property to track writes; going through the prototype makes the following
 * input event look like a genuine user change to them.
 */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  for (let proto = Object.getPrototypeOf(el); proto; proto = Object.getPrototypeOf(proto)) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) {
      desc.set.call(el, value);
      return;
    }
  }
  el.value = value;
}

function fire(el: Element, type: string): void {
  el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
}

function fireInput(el: Element, data: string): void {
  let ev: Event;
  try {
    ev = new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data });
  } catch {
    ev = new Event('input', { bubbles: true, composed: true });
  }
  el.dispatchEvent(ev);
}

function focusQuietly(el: Element): void {
  try {
    (el as HTMLElement).focus({ preventScroll: true });
  } catch {
    // Not focusable; events below still reach listeners.
  }
}

function blur(el: Element): void {
  const doc = el.ownerDocument;
  const root = el.getRootNode() as Document | ShadowRoot;
  if (doc.activeElement === el || root.activeElement === el) (el as HTMLElement).blur();
  else {
    el.dispatchEvent(new FocusEvent('blur', { composed: true }));
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }));
  }
}

function clickLikeUser(el: Element): void {
  // Many widget libraries open or select on pointer/mouse down rather than click.
  const opts = { bubbles: true, composed: true, cancelable: true, view: el.ownerDocument.defaultView };
  try {
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
  } catch {
    // PointerEvent missing in some environments.
  }
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  try {
    el.dispatchEvent(new PointerEvent('pointerup', opts));
  } catch {
    // see above
  }
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  (el as HTMLElement).click();
}

function sameValue(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  const a = actual.replace(/\s+/g, ' ').trim();
  const e = expected.replace(/\s+/g, ' ').trim();
  if (a.toLowerCase() === e.toLowerCase()) return true;
  // Input masks reformat phone numbers and IDs: "(555) 123-4567" is still 5551234567.
  const da = a.replace(/\D/g, '');
  const de = e.replace(/\D/g, '');
  if (de.length >= 6 && da === de && a.replace(/[\d\s()+\-./]/g, '') === e.replace(/[\d\s()+\-./]/g, '')) return true;
  return false;
}

function parseBool(v: string): boolean | null {
  const s = v.trim().toLowerCase();
  if (['true', 'yes', 'y', '1', 'on', 'checked', 'agree', 'agreed', 'tick', 'x'].includes(s)) return true;
  if (['false', 'no', 'n', '0', 'off', 'unchecked', '', 'untick'].includes(s)) return false;
  return null;
}

function outcome(ref: string, ok: boolean, before: string, after: string, reason?: string): FillOutcome {
  return reason ? { ref, ok, reason, before, after } : { ref, ok, before, after };
}

/** True when the current value was set by the user rather than shipped by the site. */
function userChanged(el: Element): boolean {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox') return el.checked !== el.defaultChecked;
    if (el.type === 'radio') return radioGroupOf(el).some((r) => r.checked && !r.defaultChecked);
    return el.value !== '' && el.value !== el.defaultValue;
  }
  if (el instanceof HTMLTextAreaElement) return el.value !== '' && el.value !== el.defaultValue;
  if (el instanceof HTMLSelectElement) {
    const sel = el.selectedOptions[0];
    if (!sel || sel.value === '') return false;
    const hasDefault = Array.from(el.options).some((o) => o.defaultSelected);
    return hasDefault ? !sel.defaultSelected : el.selectedIndex !== 0;
  }
  return readValue(el) !== '';
}

function isSecretInput(el: Element): boolean {
  if (!(el instanceof HTMLInputElement)) return false;
  return el.type === 'password' || /password/i.test(el.getAttribute('autocomplete') ?? '');
}

// ---------------------------------------------------------------- per-control writers

async function fillText(el: TextControl, value: string): Promise<string | null> {
  focusQuietly(el);
  setNativeValue(el, value);
  fireInput(el, value);
  fire(el, 'change');
  blur(el);
  await sleep(SETTLE_MS);
  return sameValue(el.value, value) ? null : 'value_rejected';
}

async function fillSelect(el: HTMLSelectElement, value: string): Promise<string | null> {
  const opts = Array.from(el.options);
  let target = opts.find((o) => o.value === value);
  if (!target) {
    const picked = pickOption(
      opts.map((o) => ({ value: o.value, label: o.text.replace(/\s+/g, ' ').trim() })),
      value,
    );
    target = picked ? opts.find((o) => o.value === picked.value && o.text.replace(/\s+/g, ' ').trim() === picked.label) : undefined;
  }
  if (!target) return 'no_matching_option';
  if (target.disabled) return 'option_disabled';
  if (el.value === target.value && target.selected) return null;
  focusQuietly(el);
  setNativeValue(el, target.value);
  target.selected = true;
  fireInput(el, target.value);
  fire(el, 'change');
  blur(el);
  await sleep(SETTLE_MS);
  return target.selected && el.value === target.value ? null : 'value_rejected';
}

async function fillRadio(el: HTMLInputElement, value: string): Promise<string | null> {
  const radios = radioGroupOf(el).filter((r) => !isDisabled(r));
  const options: FieldOption[] = radios.map((r) => ({ value: r.value, label: labelOf(r) || r.value }));
  const picked = radios.find((r) => r.value === value) ?? (() => {
    const p = pickOption(options, value);
    return p ? radios[options.indexOf(p)] : undefined;
  })();
  if (!picked) return 'no_matching_option';
  if (picked.checked) return null;
  picked.click();
  await sleep(SETTLE_MS);
  return picked.checked ? null : 'value_rejected';
}

async function fillAriaRadioGroup(el: Element, value: string): Promise<string | null> {
  const items = Array.from(el.querySelectorAll('[role=radio]')).filter((i) => i.getAttribute('aria-disabled') !== 'true');
  const options: FieldOption[] = items.map((i) => {
    const label = labelOf(i) || (i.textContent ?? '').trim();
    return { value: i.getAttribute('data-value') ?? label, label };
  });
  const p = pickOption(options, value);
  const item = p ? items[options.indexOf(p)] : undefined;
  if (!item) return 'no_matching_option';
  if (item.getAttribute('aria-checked') === 'true') return null;
  clickLikeUser(item);
  await sleep(SETTLE_MS);
  return item.getAttribute('aria-checked') === 'true' ? null : 'value_rejected';
}

async function fillCheckbox(el: HTMLInputElement, value: string): Promise<string | null> {
  const want = parseBool(value);
  if (want === null) return 'unrecognised_value';
  if (el.checked === want) return null;
  el.click();
  await sleep(SETTLE_MS);
  return el.checked === want ? null : 'value_rejected';
}

async function fillContentEditable(el: HTMLElement, value: string): Promise<string | null> {
  focusQuietly(el);
  const doc = el.ownerDocument;
  const sel = doc.getSelection?.();
  if (sel) {
    const range = doc.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  let inserted = false;
  // execCommand goes through the editor's own input pipeline (ProseMirror, Draft, Lexical...).
  const exec = (doc as Document & { execCommand?: (c: string, ui: boolean, v: string) => boolean }).execCommand;
  if (typeof exec === 'function') {
    try {
      inserted = exec.call(doc, 'insertText', false, value);
    } catch {
      inserted = false;
    }
  }
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (!inserted || norm(el.textContent ?? '') !== norm(value)) {
    el.textContent = value;
    fireInput(el, value);
  }
  blur(el);
  await sleep(SETTLE_MS);
  return norm(el.textContent ?? '') === norm(value) ? null : 'value_rejected';
}

function visibleOptions(el: Element, input: Element | null): Element[] {
  const own = [...ariaOptions(el), ...(input ? ariaOptions(input) : [])];
  const pool = own.length ? own : allElements(el.ownerDocument).filter((e) => e.getAttribute('role') === 'option');
  return [...new Set(pool)].filter((o) => o.getAttribute('aria-disabled') !== 'true' && isVisible(o));
}

function optionText(o: Element): string {
  return (o.getAttribute('aria-label') ?? o.textContent ?? '').replace(/\s+/g, ' ').trim();
}

async function fillCombobox(el: Element, value: string): Promise<string | null> {
  const input = el instanceof HTMLInputElement ? el : el.querySelector('input');
  const isListbox = el.getAttribute('role') === 'listbox';
  const original = input?.value ?? '';
  if (!isListbox) {
    clickLikeUser(el);
    if (input) {
      focusQuietly(input);
      setNativeValue(input, value);
      fireInput(input, value);
      input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, composed: true, key: value.slice(-1) || 'Unidentified' }));
    }
  }
  const deadline = Date.now() + COMBOBOX_WAIT_MS;
  let choice: Element | undefined;
  do {
    await sleep(50);
    const opts = visibleOptions(el, input);
    if (opts.length) {
      const labels = opts.map((o) => ({ value: o.getAttribute('data-value') ?? optionText(o), label: optionText(o) }));
      const p = pickOption(labels, value);
      if (p) choice = opts[labels.indexOf(p)];
      // Options are present but none fit: waiting longer will not help.
      if (choice || Date.now() > deadline - COMBOBOX_WAIT_MS / 2) break;
    }
  } while (!choice && Date.now() < deadline);

  if (!choice) {
    if (input && input.value !== original) {
      setNativeValue(input, original);
      fireInput(input, original);
    }
    input?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, composed: true, key: 'Escape' }));
    return 'no_matching_option';
  }
  const chosen = optionText(choice);
  clickLikeUser(choice);
  await sleep(SETTLE_MS * 2);
  const now = readValue(el);
  const stuck =
    choice.getAttribute('aria-selected') === 'true' ||
    squashText(now) === squashText(chosen) ||
    (squashText(now).includes(squashText(chosen)) && squashText(chosen).length > 0);
  return stuck ? null : 'value_rejected';
}

// ---------------------------------------------------------------- public API

async function fillOne(item: FillInstruction): Promise<FillOutcome> {
  const el = elementForRef(item.ref);
  if (!el) return outcome(item.ref, false, '', '', 'not_found');
  if (isSecretInput(el)) return outcome(item.ref, false, '', '', 'password_field');
  if (el instanceof HTMLInputElement && el.type === 'file') return outcome(item.ref, false, '', '', 'file_input');
  const before = readValue(el);
  if (isDisabled(el)) return outcome(item.ref, false, before, before, 'disabled');
  if (isReadOnly(el)) return outcome(item.ref, false, before, before, 'readonly');
  const state = fieldState(el);
  if (state !== 'visible') return outcome(item.ref, false, before, before, state === 'honeypot' ? 'honeypot' : 'hidden');

  const isText = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !['checkbox', 'radio'].includes(el.type) && el.getAttribute('role') !== 'combobox');
  if (isText && sameValue(before, item.value)) return outcome(item.ref, true, before, before, 'already_set');
  if (!item.overwrite && before !== '' && userChanged(el) && !sameValue(before, item.value)) {
    return outcome(item.ref, false, before, before, 'user_value_present');
  }

  let failure: string | null;
  try {
    if (el instanceof HTMLSelectElement) failure = await fillSelect(el, item.value);
    else if (el instanceof HTMLInputElement && el.type === 'radio') failure = await fillRadio(el, item.value);
    else if (el instanceof HTMLInputElement && el.type === 'checkbox') failure = await fillCheckbox(el, item.value);
    else if (el.getAttribute('role') === 'radiogroup') failure = await fillAriaRadioGroup(el, item.value);
    else if (el.getAttribute('role') === 'combobox' || el.getAttribute('role') === 'listbox' || el.getAttribute('aria-haspopup') === 'listbox')
      failure = await fillCombobox(el, item.value);
    else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) failure = await fillText(el, item.value);
    else if ((el as HTMLElement).isContentEditable) failure = await fillContentEditable(el as HTMLElement, item.value);
    else failure = 'unsupported_control';
  } catch (e) {
    failure = `error: ${e instanceof Error ? e.message : String(e)}`;
  }
  const after = readValue(el);
  return outcome(item.ref, failure === null, before, after, failure ?? undefined);
}

/** Fill fields one at a time (later fields may depend on earlier ones, e.g. country then state). */
export async function fillFields(items: FillInstruction[]): Promise<FillOutcome[]> {
  const out: FillOutcome[] = [];
  for (const item of items) out.push(await fillOne(item));
  return out;
}

function acceptAllows(accept: string, name: string, mime: string): boolean {
  const rules = accept
    .split(',')
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  if (!rules.length) return true;
  const lowerName = name.toLowerCase();
  const lowerMime = mime.toLowerCase();
  return rules.some((r) => (r.startsWith('.') ? lowerName.endsWith(r) : r.endsWith('/*') ? lowerMime.startsWith(r.slice(0, -1)) : lowerMime === r));
}

/** Attach a file to an <input type=file> through DataTransfer, then verify the input holds it. */
export async function uploadFile(ref: string, file: { name: string; mime: string; bytes: ArrayBuffer }): Promise<FillOutcome> {
  const el = elementForRef(ref);
  if (!el) return outcome(ref, false, '', '', 'not_found');
  if (!(el instanceof HTMLInputElement) || el.type !== 'file') return outcome(ref, false, '', '', 'not_a_file_input');
  const before = Array.from(el.files ?? [])
    .map((f) => f.name)
    .join(', ');
  // File inputs are usually visually hidden behind a styled button, so visibility is not required.
  if (isDisabled(el)) return outcome(ref, false, before, before, 'disabled');
  if (fieldState(el) === 'honeypot') return outcome(ref, false, before, before, 'honeypot');
  if (el.accept && !acceptAllows(el.accept, file.name, file.mime)) return outcome(ref, false, before, before, 'type_not_accepted');
  try {
    const f = new File([file.bytes], file.name, { type: file.mime });
    const dt = new DataTransfer();
    dt.items.add(f);
    el.files = dt.files;
    fire(el, 'input');
    fire(el, 'change');
  } catch (e) {
    return outcome(ref, false, before, before, `error: ${e instanceof Error ? e.message : String(e)}`);
  }
  await sleep(SETTLE_MS);
  const got = el.files?.[0];
  const after = Array.from(el.files ?? [])
    .map((x) => x.name)
    .join(', ');
  const ok = !!got && got.name === file.name && got.size === file.bytes.byteLength;
  return outcome(ref, ok, before, after, ok ? undefined : 'file_rejected');
}
