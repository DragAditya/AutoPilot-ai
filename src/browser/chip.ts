/**
 * The small in-page prompt offering to fill a form.
 *
 * Rendered inside a CLOSED shadow root on a fixed-position host, so page CSS
 * cannot restyle it and page scripts cannot reach into it. Text is set with
 * textContent only; nothing from the page is ever parsed as markup here.
 */

interface ChipOptions {
  count: number;
  text?: string;
  onFill: () => void;
  onDismiss?: () => void;
}

interface ChipState {
  host: HTMLElement;
  label: HTMLSpanElement;
}

let chip: ChipState | null = null;
// Dismissal lasts for this page load only: the module is re-evaluated on reload.
let dismissed = false;

const CSS = `
:host { all: initial; }
.chip {
  display: flex; align-items: center; gap: 10px;
  padding: 6px 6px 6px 14px;
  background: #141416; color: #e8e8ea;
  border: 1px solid #26262a; border-radius: 999px;
  font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
  box-shadow: none;
}
.dot { width: 6px; height: 6px; border-radius: 50%; background: #f0b429; flex: none; }
.label { white-space: nowrap; max-width: 280px; overflow: hidden; text-overflow: ellipsis; }
button {
  all: unset; cursor: pointer; font: inherit; border-radius: 999px;
  padding: 5px 12px;
}
button:focus-visible { outline: 2px solid #f0b429; outline-offset: 1px; }
.fill { background: #f0b429; color: #141416; font-weight: 600; }
.fill:hover { background: #f5c451; }
.close { color: #8b8b93; padding: 5px 9px; font-size: 15px; line-height: 1; }
.close:hover { color: #e8e8ea; background: #26262a; }
`;

function defaultText(count: number): string {
  return `AutoPilot can fill ${count} field${count === 1 ? '' : 's'}`;
}

export function showChip(opts: ChipOptions): boolean {
  if (dismissed) return false;
  const text = opts.text ?? defaultText(opts.count);
  if (chip?.host.isConnected) {
    chip.label.textContent = text;
    return true;
  }
  const host = document.createElement('autopilot-chip');
  // Inline !important beats page rules aimed at the custom element.
  host.setAttribute(
    'style',
    'all: initial !important; position: fixed !important; right: 16px !important; bottom: 16px !important; z-index: 2147483646 !important; display: block !important;',
  );
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = CSS;
  const wrap = document.createElement('div');
  wrap.className = 'chip';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-label', 'AutoPilot');
  const dot = document.createElement('span');
  dot.className = 'dot';
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = text;
  const fill = document.createElement('button');
  fill.className = 'fill';
  fill.type = 'button';
  fill.textContent = 'Fill';
  const close = document.createElement('button');
  close.className = 'close';
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Dismiss');

  // Only trusted (real user) clicks count: a page script cannot press Fill for the user.
  fill.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    opts.onFill();
  });
  close.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    dismissed = true;
    hideChip();
    opts.onDismiss?.();
  });

  wrap.append(dot, label, fill, close);
  root.append(style, wrap);
  (document.body ?? document.documentElement).append(host);
  chip = { host, label };
  return true;
}

export function updateChip(text: string): void {
  if (chip?.host.isConnected) chip.label.textContent = text;
}

export function hideChip(): void {
  chip?.host.remove();
  chip = null;
}

export function isChipDismissed(): boolean {
  return dismissed;
}
