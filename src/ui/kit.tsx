import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { LucideIcon } from 'lucide-react';
import { Eye, EyeOff, X } from 'lucide-react';

/**
 * Shared UI primitives. One flat background, one accent, quiet borders.
 * Every interactive piece is a real element with a visible focus ring
 * (the ring itself comes from :focus-visible in app.css).
 */

export function cx(...parts: (string | false | null | undefined | 0)[]): string {
  return parts.filter(Boolean).join(' ');
}

const TRANSITION = 'transition-colors duration-150 ease-out motion-reduce:transition-none';

export const ICON = { size: 16, strokeWidth: 1.75 } as const;

// --- Spinner -----------------------------------------------------------------

export function Spinner({ className, label }: { className?: string; label?: string }) {
  return (
    <span role={label ? 'status' : undefined} className={cx('inline-flex items-center', className)}>
      <svg className="size-4 animate-spin motion-reduce:animate-none" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.75" />
        <path d="M14.25 8A6.25 6.25 0 0 0 8 1.75" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      </svg>
      {label && <span className="sr-only">{label}</span>}
    </span>
  );
}

// --- Buttons -------------------------------------------------------------------

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-accent-ink hover:bg-accent/90 border border-transparent font-semibold',
  secondary: 'bg-raised text-ink border border-line-strong hover:bg-line hover:border-line-strong',
  ghost: 'bg-transparent text-ink-soft border border-transparent hover:bg-raised hover:text-ink',
  danger: 'bg-transparent text-danger border border-danger/50 hover:bg-danger/10',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5 text-[13px] gap-1.5 rounded-md',
  md: 'h-8 px-3 text-[13px] gap-2 rounded-md',
};

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: LucideIcon;
}

export function Button({ variant = 'secondary', size = 'md', loading, icon: Icon, className, children, disabled, type, ...rest }: ButtonProps) {
  return (
    <button
      type={type ?? 'button'}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        'inline-flex shrink-0 items-center justify-center whitespace-nowrap font-medium select-none',
        'disabled:cursor-not-allowed disabled:opacity-50',
        TRANSITION,
        BUTTON_VARIANTS[variant],
        BUTTON_SIZES[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner /> : Icon ? <Icon {...ICON} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  icon: LucideIcon;
  /** Accessible name. Also shown as a tooltip. */
  label: string;
  variant?: 'ghost' | 'secondary' | 'danger';
  size?: ButtonSize;
}

export function IconButton({ icon: Icon, label, variant = 'ghost', size = 'md', className, type, title, ...rest }: IconButtonProps) {
  return (
    <button
      type={type ?? 'button'}
      aria-label={label}
      title={title ?? label}
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-md disabled:cursor-not-allowed disabled:opacity-50',
        TRANSITION,
        size === 'sm' ? 'size-7' : 'size-8',
        variant === 'ghost' && 'text-ink-soft hover:bg-raised hover:text-ink',
        variant === 'secondary' && 'border border-line-strong bg-raised text-ink hover:bg-line',
        variant === 'danger' && 'text-ink-soft hover:bg-danger/10 hover:text-danger',
        className,
      )}
      {...rest}
    >
      <Icon {...ICON} aria-hidden="true" />
    </button>
  );
}

// --- Field wiring -------------------------------------------------------------

interface FieldCtx {
  id: string;
  describedBy?: string;
  invalid: boolean;
}

const FieldContext = createContext<FieldCtx | null>(null);

function useFieldProps(props: { id?: string; 'aria-describedby'?: string; 'aria-invalid'?: ComponentProps<'input'>['aria-invalid'] }) {
  const ctx = useContext(FieldContext);
  const describedBy = [ctx?.describedBy, props['aria-describedby']].filter(Boolean).join(' ') || undefined;
  return {
    id: props.id ?? ctx?.id,
    'aria-describedby': describedBy,
    'aria-invalid': props['aria-invalid'] ?? (ctx?.invalid ? true : undefined),
  };
}

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  /** Shown next to the label, for example "Optional". */
  aside?: ReactNode;
  className?: string;
  children: ReactNode;
  /** Visually hide the label (it stays available to screen readers). */
  hideLabel?: boolean;
}

/** Label + control + hint + error, with ids wired so assistive tech reads them together. */
export function Field({ label, hint, error, aside, className, children, hideLabel }: FieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const ctx = useMemo<FieldCtx>(
    () => ({ id, describedBy: [hintId, errorId].filter(Boolean).join(' ') || undefined, invalid: !!error }),
    [id, hintId, errorId, error],
  );
  return (
    <div className={cx('flex flex-col gap-1.5', className)}>
      <div className={cx('flex items-baseline justify-between gap-2', hideLabel && 'sr-only')}>
        <label htmlFor={id} className="text-[13px] font-medium text-ink">
          {label}
        </label>
        {aside && <span className="text-xs text-ink-soft">{aside}</span>}
      </div>
      <FieldContext.Provider value={ctx}>{children}</FieldContext.Provider>
      {hint && (
        <p id={hintId} className="text-xs leading-5 text-ink-soft">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className="text-xs leading-5 text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

// --- Text controls -------------------------------------------------------------

const CONTROL =
  'w-full rounded-md border border-line-strong bg-surface px-2.5 text-[13px] text-ink placeholder:text-ink-faint ' +
  'hover:border-ink-faint focus-visible:border-accent disabled:cursor-not-allowed disabled:opacity-60 ' +
  'aria-[invalid=true]:border-danger ' +
  TRANSITION;

export function Input({ className, ...rest }: ComponentProps<'input'>) {
  const wired = useFieldProps(rest);
  return <input {...rest} {...wired} className={cx(CONTROL, 'h-8', className)} />;
}

export function Textarea({ className, ...rest }: ComponentProps<'textarea'>) {
  const wired = useFieldProps(rest);
  return <textarea {...rest} {...wired} className={cx(CONTROL, 'min-h-20 py-2 leading-normal', className)} />;
}

export function Select({ className, children, ...rest }: ComponentProps<'select'>) {
  const wired = useFieldProps(rest);
  return (
    <select {...rest} {...wired} className={cx(CONTROL, 'h-8 pr-7', className)}>
      {children}
    </select>
  );
}

/** Secret entry. Never autofilled, never spell-checked, hidden by default. */
export function PasswordInput({ className, ...rest }: Omit<ComponentProps<'input'>, 'type'>) {
  const [shown, setShown] = useState(false);
  const wired = useFieldProps(rest);
  return (
    <div className={cx('relative', className)}>
      <input
        {...rest}
        {...wired}
        type={shown ? 'text' : 'password'}
        autoComplete={rest.autoComplete ?? 'off'}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        data-1p-ignore=""
        data-lpignore="true"
        className={cx(CONTROL, 'h-8 pr-9 font-mono')}
      />
      <button
        type="button"
        onClick={() => setShown((s) => !s)}
        aria-label={shown ? 'Hide' : 'Show'}
        aria-pressed={shown}
        title={shown ? 'Hide' : 'Show'}
        className={cx('absolute top-1/2 right-1 flex size-6 -translate-y-1/2 items-center justify-center rounded text-ink-soft hover:text-ink', TRANSITION)}
      >
        {shown ? <EyeOff {...ICON} aria-hidden="true" /> : <Eye {...ICON} aria-hidden="true" />}
      </button>
    </div>
  );
}

// --- Toggle ----------------------------------------------------------------------

export interface ToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  /** Accessible name when there is no visible label. */
  ariaLabel?: string;
  className?: string;
  size?: 'sm' | 'md';
}

export function Toggle({ checked, onChange, label, description, disabled, ariaLabel, className, size = 'md' }: ToggleProps) {
  const id = useId();
  const sw = (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label ? undefined : ariaLabel}
      aria-labelledby={label ? `${id}-label` : undefined}
      aria-describedby={description ? `${id}-desc` : undefined}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex shrink-0 items-center rounded-full border disabled:cursor-not-allowed disabled:opacity-50',
        TRANSITION,
        size === 'sm' ? 'h-4 w-7' : 'h-5 w-9',
        checked ? 'border-accent bg-accent' : 'border-line-strong bg-raised',
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'block rounded-full transition-transform duration-150 motion-reduce:transition-none',
          size === 'sm' ? 'size-3' : 'size-3.5',
          checked ? (size === 'sm' ? 'translate-x-3 bg-accent-ink' : 'translate-x-[18px] bg-accent-ink') : 'translate-x-0.5 bg-ink-soft',
        )}
      />
    </button>
  );
  if (!label) return <span className={className}>{sw}</span>;
  return (
    <div className={cx('flex items-start justify-between gap-4', className)}>
      <div className="min-w-0">
        <span id={`${id}-label`} className="block text-[13px] font-medium text-ink" onClick={() => !disabled && onChange(!checked)}>
          {label}
        </span>
        {description && (
          <span id={`${id}-desc`} className="mt-0.5 block text-xs leading-5 text-ink-soft">
            {description}
          </span>
        )}
      </div>
      <span className="pt-0.5">{sw}</span>
    </div>
  );
}

// --- Radio group -------------------------------------------------------------------

export interface RadioOption<T extends string> {
  value: T;
  label: ReactNode;
  description?: ReactNode;
}

export function RadioGroup<T extends string>({
  name,
  value,
  onChange,
  options,
  legend,
  className,
}: {
  name: string;
  value: T;
  onChange: (v: T) => void;
  options: RadioOption<T>[];
  legend: ReactNode;
  className?: string;
}) {
  return (
    <fieldset className={cx('flex flex-col gap-2', className)}>
      <legend className="mb-2 text-[13px] font-medium text-ink">{legend}</legend>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <label
            key={o.value}
            className={cx(
              'flex cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent',
              TRANSITION,
              active ? 'border-accent/60 bg-accent/5' : 'border-line bg-surface hover:border-line-strong',
            )}
          >
            <input
              type="radio"
              name={name}
              value={o.value}
              checked={active}
              onChange={() => onChange(o.value)}
              className="mt-1 size-3.5 shrink-0 accent-[var(--color-accent)] focus-visible:outline-none"
            />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium text-ink">{o.label}</span>
              {o.description && <span className="mt-0.5 block text-xs leading-5 text-ink-soft">{o.description}</span>}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

// --- Surfaces ------------------------------------------------------------------------

export function Card({ className, padded = true, ...rest }: ComponentProps<'div'> & { padded?: boolean }) {
  return <div className={cx('rounded-lg border border-line bg-surface', padded && 'p-4', className)} {...rest} />;
}

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent';

const BADGE_TONES: Record<Tone, string> = {
  neutral: 'border-line-strong text-ink-soft',
  ok: 'border-ok/40 text-ok',
  warn: 'border-warn/40 text-warn',
  danger: 'border-danger/40 text-danger',
  accent: 'border-accent/40 text-accent',
};

export function Badge({ tone = 'neutral', className, children }: { tone?: Tone; className?: string; children: ReactNode }) {
  return (
    <span className={cx('inline-flex h-5 shrink-0 items-center gap-1 rounded border px-1.5 text-[11px] font-medium leading-none whitespace-nowrap', BADGE_TONES[tone], className)}>
      {children}
    </span>
  );
}

/** A coloured dot followed by text. For live states (unlocked, connected). */
export function StatusDot({ tone = 'neutral', children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  const dot: Record<Tone, string> = { neutral: 'bg-ink-faint', ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger', accent: 'bg-accent' };
  return (
    <span className={cx('inline-flex items-center gap-2 text-[13px] text-ink-soft', className)}>
      <span aria-hidden="true" className={cx('size-1.5 shrink-0 rounded-full', dot[tone])} />
      {children}
    </span>
  );
}

export function Notice({ tone = 'neutral', title, children, className, icon: Icon }: { tone?: Tone; title?: ReactNode; children?: ReactNode; className?: string; icon?: LucideIcon }) {
  const border: Record<Tone, string> = {
    neutral: 'border-line-strong',
    ok: 'border-ok/40',
    warn: 'border-warn/40',
    danger: 'border-danger/40',
    accent: 'border-accent/40',
  };
  const text: Record<Tone, string> = { neutral: 'text-ink-soft', ok: 'text-ok', warn: 'text-warn', danger: 'text-danger', accent: 'text-accent' };
  return (
    <div className={cx('flex gap-2.5 rounded-md border bg-raised px-3 py-2.5 text-[13px] leading-5', border[tone], className)}>
      {Icon && <Icon {...ICON} aria-hidden="true" className={cx('mt-0.5 shrink-0', text[tone])} />}
      <div className="min-w-0 text-ink-soft">
        {title && <p className="font-medium text-ink">{title}</p>}
        {children}
      </div>
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0 max-w-2xl">
        <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">{title}</h1>
        {description && <p className="mt-1.5 text-[13px] leading-[1.55] text-ink-soft">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

export function SectionHeader({ title, description, action, id }: { title: ReactNode; description?: ReactNode; action?: ReactNode; id?: string }) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0 max-w-2xl">
        <h2 id={id} className="text-sm font-semibold text-ink">
          {title}
        </h2>
        {description && <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

/** A page section with consistent vertical rhythm. */
export function Section({ title, description, action, children, className }: { title: ReactNode; description?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cx('mb-10', className)}>
      <SectionHeader id={id} title={title} description={description} action={action} />
      {children}
    </section>
  );
}

export function KeyValue({ items, className }: { items: { label: ReactNode; value: ReactNode }[]; className?: string }) {
  return (
    <dl className={cx('grid grid-cols-[minmax(120px,max-content)_1fr] gap-x-6 gap-y-2 text-[13px]', className)}>
      {items.map((it, i) => (
        <div key={i} className="contents">
          <dt className="text-ink-soft">{it.label}</dt>
          <dd className="min-w-0 text-ink">{it.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function EmptyState({ title, body, action, icon: Icon, className }: { title: ReactNode; body?: ReactNode; action?: ReactNode; icon?: LucideIcon; className?: string }) {
  return (
    <div className={cx('flex flex-col items-start gap-2 rounded-lg border border-dashed border-line-strong px-5 py-8', className)}>
      {Icon && <Icon {...ICON} aria-hidden="true" className="mb-1 text-ink-soft" />}
      <p className="text-sm font-semibold text-ink">{title}</p>
      {body && <p className="max-w-xl text-[13px] leading-[1.55] text-ink-soft">{body}</p>}
      {action && <div className="mt-2 flex flex-wrap gap-2">{action}</div>}
    </div>
  );
}

// --- Tabs --------------------------------------------------------------------------------

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
  count?: number;
}

/** Tab strip with arrow-key navigation. Pair with `tabPanelProps` on the panel. */
export function Tabs<T extends string>({ items, value, onChange, label, idBase }: { items: TabItem<T>[]; value: T; onChange: (v: T) => void; label: string; idBase: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: ReactKeyboardEvent, i: number) => {
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % items.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const it = items[next];
    if (!it) return;
    onChange(it.id);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className="flex gap-1 border-b border-line">
      {items.map((it, i) => {
        const active = it.id === value;
        return (
          <button
            key={it.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            role="tab"
            type="button"
            id={`${idBase}-tab-${it.id}`}
            aria-selected={active}
            aria-controls={`${idBase}-panel`}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(it.id)}
            onKeyDown={(e) => onKey(e, i)}
            className={cx(
              '-mb-px inline-flex h-9 items-center gap-1.5 border-b-2 px-2.5 text-[13px] font-medium',
              TRANSITION,
              active ? 'border-accent text-ink' : 'border-transparent text-ink-soft hover:text-ink',
            )}
          >
            {it.label}
            {it.count !== undefined && <span className="text-xs text-ink-soft tabular-nums">{it.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function tabPanelProps(idBase: string, value: string) {
  return { role: 'tabpanel' as const, id: `${idBase}-panel`, 'aria-labelledby': `${idBase}-tab-${value}`, tabIndex: 0 };
}

// --- Table --------------------------------------------------------------------------------

export function Table({ className, children, label }: { className?: string; children: ReactNode; label?: string }) {
  return (
    <div className={cx('overflow-x-auto rounded-lg border border-line', className)}>
      <table aria-label={label} className="w-full border-collapse text-left text-[13px]">
        {children}
      </table>
    </div>
  );
}
export function THead({ children }: { children: ReactNode }) {
  return <thead className="bg-surface text-xs text-ink-soft">{children}</thead>;
}
export function TBody({ children }: { children: ReactNode }) {
  return <tbody className="divide-y divide-line">{children}</tbody>;
}
export function TR({ className, children }: { className?: string; children: ReactNode }) {
  return <tr className={className}>{children}</tr>;
}
export function TH({ className, children, align }: { className?: string; children?: ReactNode; align?: 'left' | 'right' }) {
  return (
    <th scope="col" className={cx('border-b border-line px-3 py-2 font-medium', align === 'right' && 'text-right', className)}>
      {children}
    </th>
  );
}
export function TD({ className, children, align }: { className?: string; children?: ReactNode; align?: 'left' | 'right' }) {
  return <td className={cx('px-3 py-2.5 align-middle text-ink', align === 'right' && 'text-right', className)}>{children}</td>;
}

// --- Dialog ---------------------------------------------------------------------------------

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  /** Stop Escape and the close button while something is in flight. */
  busy?: boolean;
}

/**
 * Modal built on the native <dialog>: showModal() makes the rest of the page
 * inert, Escape closes it, and focus returns to whatever opened it. Tab is
 * also cycled inside the dialog explicitly.
 */
export function Dialog({ open, onClose, title, description, children, footer, size = 'md', busy }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();
  const restoreTo = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      restoreTo.current = document.activeElement as HTMLElement | null;
      el.showModal();
      const first = el.querySelector<HTMLElement>('[data-autofocus]') ?? el.querySelector<HTMLElement>(`[data-dialog-body] ${FOCUSABLE}`);
      first?.focus();
    } else if (!open && el.open) {
      el.close();
      restoreTo.current?.focus?.();
    }
  }, [open]);

  useEffect(() => {
    const el = ref.current;
    return () => {
      if (el?.open) {
        el.close();
        restoreTo.current?.focus?.();
      }
    };
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (e.key !== 'Tab' || !ref.current) return;
    const nodes = Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null);
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const widths = { sm: 'max-w-sm', md: 'max-w-lg', lg: 'max-w-2xl' };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        if (!busyRef.current) closeRef.current();
      }}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        // Click on the backdrop (the dialog element itself) closes.
        if (e.target === ref.current && !busyRef.current) closeRef.current();
      }}
      className={cx(
        'm-auto w-[calc(100%-2rem)] rounded-lg border border-line-strong bg-surface p-0 text-ink shadow-none',
        'backdrop:bg-black/70',
        widths[size],
      )}
    >
      {open && (
        <div className="flex max-h-[85vh] flex-col">
          <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
            <div className="min-w-0">
              <h2 id={titleId} className="text-sm font-semibold text-ink">
                {title}
              </h2>
              {description && (
                <p id={descId} className="mt-1 text-[13px] leading-[1.55] text-ink-soft">
                  {description}
                </p>
              )}
            </div>
            <IconButton icon={X} label="Close" size="sm" onClick={onClose} disabled={busy} />
          </div>
          <div data-dialog-body className="min-h-0 overflow-y-auto px-5 py-4">
            {children}
          </div>
          {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
        </div>
      )}
    </dialog>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  body?: ReactNode;
  confirmLabel: string;
  tone?: 'primary' | 'danger';
  /** Runs on confirm. A thrown error is shown in the dialog. */
  onConfirm: () => Promise<void> | void;
  /** When set, the person must type this exact text to enable the button. */
  requireText?: string;
}

export function ConfirmDialog({ open, onClose, title, body, confirmLabel, tone = 'primary', onConfirm, requireText }: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  useEffect(() => {
    if (open) {
      setError('');
      setTyped('');
      setBusy(false);
    }
  }, [open]);
  const blocked = requireText !== undefined && typed.trim() !== requireText;
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={tone === 'danger' ? 'danger' : 'primary'} onClick={run} loading={busy} disabled={blocked}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-[13px] leading-[1.55] text-ink-soft">
        {body}
        {requireText !== undefined && (
          <Field label={<>Type <span className="font-mono text-ink">{requireText}</span> to confirm</>}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} data-autofocus />
          </Field>
        )}
        <div aria-live="polite">{error && <p className="text-danger">{error}</p>}</div>
      </div>
    </Dialog>
  );
}

// --- Toasts ---------------------------------------------------------------------------------

interface ToastItem {
  id: number;
  message: string;
  tone: Tone;
}

interface ToastApi {
  show: (message: string, tone?: Tone) => void;
}

const ToastContext = createContext<ToastApi>({ show: () => {} });

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((all) => all.filter((t) => t.id !== id)), []);
  const show = useCallback(
    (message: string, tone: Tone = 'neutral') => {
      const id = next.current++;
      setItems((all) => [...all.slice(-3), { id, message, tone }]);
      setTimeout(() => dismiss(id), tone === 'danger' ? 8000 : 4500);
    },
    [dismiss],
  );
  const api = useMemo(() => ({ show }), [show]);
  const bar: Record<Tone, string> = { neutral: 'bg-ink-soft', ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger', accent: 'bg-accent' };
  return (
    <ToastContext.Provider value={api}>
      {children}
      <div aria-live="polite" role="status" className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[min(360px,calc(100%-2rem))] flex-col gap-2">
        {items.map((t) => (
          <div key={t.id} className="pointer-events-auto flex items-start gap-3 overflow-hidden rounded-md border border-line-strong bg-raised py-2.5 pr-2 pl-0 text-[13px] text-ink">
            <span aria-hidden="true" className={cx('-my-2.5 w-0.5 self-stretch', bar[t.tone])} />
            <p className="min-w-0 flex-1 pl-1 leading-5">{t.message}</p>
            <IconButton icon={X} label="Dismiss" size="sm" onClick={() => dismiss(t.id)} />
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Polite live region for async status text next to a control. */
export function LiveText({ children, className, tone = 'neutral' }: { children?: ReactNode; className?: string; tone?: Tone }) {
  const text: Record<Tone, string> = { neutral: 'text-ink-soft', ok: 'text-ok', warn: 'text-warn', danger: 'text-danger', accent: 'text-accent' };
  return (
    <p aria-live="polite" className={cx('text-xs leading-5', text[tone], className)}>
      {children}
    </p>
  );
}
