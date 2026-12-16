/**
 * Page actions: click, scroll, highlight. This module performs actions and
 * reports what it touched; whether an action is allowed is decided by the
 * caller's policy engine before it ever gets here.
 */
import { classifyClickable, elementForRef, isDisabled, isVisible } from './perception';
import type { ActionResult, ClickResult } from './protocol';

function hasLayout(doc: Document): boolean {
  const r = doc.documentElement.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

/** Is something else (an overlay, a cookie banner) on top of the element's centre? */
function coveredBy(el: Element): Element | null {
  const doc = el.ownerDocument;
  if (!hasLayout(doc)) return null; // no geometry to judge by
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const view = doc.defaultView;
  if (!view || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) return null;
  // elementFromPoint stops at shadow hosts; descend through open roots.
  let hit: Element | null = doc.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner: Element | null = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return null;
  // A label pointing at the control counts as the control.
  if (hit instanceof HTMLLabelElement && hit.control === el) return null;
  return hit;
}

export async function clickRef(ref: string): Promise<ClickResult> {
  const el = elementForRef(ref);
  if (!el) return { ok: false, reason: 'not_found' };
  const { kind, text } = classifyClickable(el);
  const base = { kind, text };
  if (isDisabled(el)) return { ok: false, reason: 'disabled', ...base };
  (el as HTMLElement).scrollIntoView?.({ block: 'center', inline: 'nearest' });
  if (!isVisible(el)) {
    // Natively hidden checkboxes/radios are operated through their visible label.
    const label = el instanceof HTMLInputElement ? el.labels?.[0] : undefined;
    if (!label || !isVisible(label)) return { ok: false, reason: 'not_visible', ...base };
  } else {
    const cover = coveredBy(el);
    if (cover) return { ok: false, reason: `covered_by:${cover.tagName.toLowerCase()}${cover.id ? `#${cover.id}` : ''}`, ...base };
  }
  try {
    (el as HTMLElement).focus?.({ preventScroll: true });
    (el as HTMLElement).click();
  } catch (e) {
    return { ok: false, reason: `error: ${e instanceof Error ? e.message : String(e)}`, ...base };
  }
  return { ok: true, ...base };
}

export function scrollToRef(ref?: string, dy?: number): ActionResult {
  if (ref) {
    const el = elementForRef(ref);
    if (!el) return { ok: false, reason: 'not_found' };
    (el as HTMLElement).scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    return { ok: true };
  }
  if (typeof dy === 'number' && Number.isFinite(dy)) {
    window.scrollBy({ top: dy, behavior: 'smooth' });
    return { ok: true };
  }
  return { ok: false, reason: 'nothing_to_scroll_to' };
}

const HIGHLIGHT_MS = 2000;
const active = new Map<HTMLElement, { outline: string; offset: string; timer: ReturnType<typeof setTimeout> }>();

/** Thin outline around the given elements, restored to the page's own style after two seconds. */
export function highlight(refs: string[]): ActionResult {
  let missing = 0;
  for (const ref of refs) {
    const el = elementForRef(ref) as HTMLElement | null;
    if (!el?.style) {
      missing++;
      continue;
    }
    const prev = active.get(el);
    if (prev) clearTimeout(prev.timer);
    const saved = prev ?? { outline: el.style.outline, offset: el.style.outlineOffset };
    el.style.outline = '2px solid #f0b429';
    el.style.outlineOffset = '2px';
    const timer = setTimeout(() => {
      el.style.outline = saved.outline;
      el.style.outlineOffset = saved.offset;
      active.delete(el);
    }, HIGHLIGHT_MS);
    active.set(el, { ...saved, timer });
  }
  if (missing === refs.length && refs.length) return { ok: false, reason: 'not_found' };
  return missing ? { ok: true, reason: `${missing} not found` } : { ok: true };
}
