'use client';

import Link from 'next/link';
import {
  createContext, forwardRef, useCallback, useContext, useEffect, useId, useRef, useState,
  type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from 'react';
import { ApiError } from '@/lib/api';
import { Icon, type IconName } from './icons';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

// ---------- Button ----------

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'brand';
const VARIANT: Record<Variant, string> = {
  primary: 'bg-ink text-white hover:bg-ink-2 shadow-[0_1px_0_rgb(255_255_255/0.08)_inset]',
  brand: 'bg-brand text-white hover:bg-brand-ink',
  secondary: 'bg-surface text-ink border border-line-strong hover:bg-sunken hover:border-[#c8c6bd]',
  ghost: 'text-ink-2 hover:bg-sunken hover:text-ink',
  danger: 'bg-surface text-bad border border-[#efc7c2] hover:bg-bad-soft',
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: 'sm' | 'md';
  icon?: IconName;
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, loading, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium transition-colors duration-100 select-none',
        'disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'h-8 px-2.5 text-[13px]' : 'h-9 px-3.5 text-sm',
        VARIANT[variant],
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner /> : icon ? <Icon name={icon} size={size === 'sm' ? 14 : 15} /> : null}
      {children}
    </button>
  );
});

export function ButtonLink({ href, variant = 'secondary', size = 'md', icon, children, className }: { href: string; variant?: Variant; size?: 'sm' | 'md'; icon?: IconName; children: ReactNode; className?: string }) {
  return (
    <Link href={href} className={cx('inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium transition-colors', size === 'sm' ? 'h-8 px-2.5 text-[13px]' : 'h-9 px-3.5 text-sm', VARIANT[variant], className)}>
      {icon && <Icon name={icon} size={size === 'sm' ? 14 : 15} />}
      {children}
    </Link>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg className={cx('animate-spin', className)} width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

// ---------- Surfaces ----------

export function Card({ children, className, as: As = 'section' }: { children: ReactNode; className?: string; as?: 'section' | 'div' | 'article' }) {
  return <As className={cx('rounded-[var(--radius-card)] border border-line bg-surface shadow-[var(--shadow-card)]', className)}>{children}</As>;
}

export function CardHeader({ title, description, actions, icon }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; icon?: IconName }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
      <div className="min-w-0">
        <h2 className="flex items-center gap-2 text-[14px] font-semibold text-ink">
          {icon && <Icon name={icon} size={15} className="text-muted" />}
          {title}
        </h2>
        {description && <p className="mt-0.5 text-[13px] text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export function PageHeader({ title, description, actions, eyebrow }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow && <div className="mb-1 text-[12px] font-medium uppercase tracking-[0.06em] text-faint">{eyebrow}</div>}
        <h1 className="text-[22px] font-semibold tracking-[-0.015em] text-ink sm:text-[24px]">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-[13.5px] text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

// ---------- Badges ----------

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'brand' | 'violet' | 'ink';
const TONE: Record<Tone, string> = {
  neutral: 'bg-sunken text-ink-2 ring-line',
  ok: 'bg-ok-soft text-ok ring-[#c6e6d3]',
  warn: 'bg-warn-soft text-warn ring-[#f1dcb2]',
  bad: 'bg-bad-soft text-bad ring-[#f3cbc6]',
  brand: 'bg-brand-soft text-brand-ink ring-[#d5dcf7]',
  violet: 'bg-violet-soft text-violet ring-[#e0d5f5]',
  ink: 'bg-ink text-white ring-ink',
};
const DOT: Record<Tone, string> = { neutral: 'bg-faint', ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad', brand: 'bg-brand', violet: 'bg-violet', ink: 'bg-white' };

export function Badge({ tone = 'neutral', children, dot, className, title }: { tone?: Tone; children: ReactNode; dot?: boolean; className?: string; title?: string }) {
  return (
    <span title={title} className={cx('inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-[12px] font-medium ring-1 ring-inset', TONE[tone], className)}>
      {dot && <span className={cx('h-1.5 w-1.5 rounded-full', DOT[tone])} aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-line-strong bg-surface px-1 font-mono text-[11px] text-muted shadow-[0_1px_0_var(--color-line-strong)]">{children}</kbd>;
}

// ---------- States ----------

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx('skeleton h-4', className)} aria-hidden="true" />;
}

export function LoadingRows({ rows = 5 }: { rows?: number }) {
  return (
    <div className="divide-y divide-line" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 px-5 py-4">
          <Skeleton className="h-9 w-9 rounded-lg" />
          <div className="flex-1 space-y-2">
            <Skeleton className="w-3/5" />
            <Skeleton className="h-3 w-2/5" />
          </div>
          <Skeleton className="hidden h-6 w-20 sm:block" />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({ icon = 'inbox', title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-canvas text-muted">
        <Icon name={icon} size={18} />
      </div>
      <h3 className="text-[14px] font-semibold text-ink">{title}</h3>
      {children && <p className="mt-1 max-w-sm text-[13px] text-muted">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry, compact }: { error: ApiError | Error; onRetry?: () => void; compact?: boolean }) {
  const reqId = error instanceof ApiError ? error.requestId : null;
  return (
    <div role="alert" className={cx('flex items-start gap-3 rounded-lg border border-[#f3cbc6] bg-bad-soft text-bad', compact ? 'p-3' : 'm-4 p-4')}>
      <Icon name="alert" size={16} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1 text-[13px]">
        <p className="font-medium">{error.message}</p>
        {reqId && <p className="mt-0.5 font-mono text-[11px] opacity-70">Request {reqId.slice(0, 8)}</p>}
      </div>
      {onRetry && <Button size="sm" variant="danger" icon="refresh" onClick={onRetry}>Retry</Button>}
    </div>
  );
}

export function Notice({ tone = 'brand', icon = 'info', title, children, action, className }: { tone?: 'brand' | 'warn' | 'bad' | 'ok' | 'neutral'; icon?: IconName; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  const t = {
    brand: 'border-[#d5dcf7] bg-brand-soft text-brand-ink',
    warn: 'border-[#f1dcb2] bg-warn-soft text-warn',
    bad: 'border-[#f3cbc6] bg-bad-soft text-bad',
    ok: 'border-[#c6e6d3] bg-ok-soft text-ok',
    neutral: 'border-line bg-sunken text-ink-2',
  }[tone];
  return (
    <div className={cx('flex items-start gap-3 rounded-lg border px-3.5 py-3 text-[13px]', t, className)} role={tone === 'bad' ? 'alert' : undefined}>
      <Icon name={icon} size={16} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className={cx(title ? 'mt-0.5' : '', 'opacity-90')}>{children}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

// ---------- Form controls ----------

const control = 'w-full rounded-lg border border-line-strong bg-surface px-3 text-[14px] text-ink placeholder:text-faint transition-colors hover:border-[#c8c6bd] focus:border-brand focus:outline-none focus:ring-3 focus:ring-brand/15 disabled:bg-sunken disabled:text-muted aria-[invalid=true]:border-bad aria-[invalid=true]:ring-bad/10';

export function Field({ label, hint, error, children, required, htmlFor, className }: { label: string; hint?: ReactNode; error?: string; children: ReactNode; required?: boolean; htmlFor?: string; className?: string }) {
  return (
    <div className={cx('space-y-1.5', className)}>
      <label htmlFor={htmlFor} className="block text-[13px] font-medium text-ink-2">
        {label}
        {required && <span className="ml-0.5 text-bad" aria-hidden="true">*</span>}
      </label>
      {children}
      {error ? (
        <p className="flex items-center gap-1 text-[12.5px] text-bad" role="alert"><Icon name="alert" size={13} />{error}</p>
      ) : hint ? (
        <p className="text-[12.5px] text-muted">{hint}</p>
      ) : null}
    </div>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }>(function Input({ className, invalid, ...rest }, ref) {
  return <input ref={ref} aria-invalid={invalid || undefined} className={cx(control, 'h-9', className)} {...rest} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }>(function Textarea({ className, invalid, ...rest }, ref) {
  return <textarea ref={ref} aria-invalid={invalid || undefined} className={cx(control, 'min-h-[84px] py-2', className)} {...rest} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement> & { invalid?: boolean }>(function Select({ className, invalid, children, ...rest }, ref) {
  return (
    <div className="relative">
      <select ref={ref} aria-invalid={invalid || undefined} className={cx(control, 'h-9 appearance-none pr-8', className)} {...rest}>{children}</select>
      <Icon name="chevronDown" size={14} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted" />
    </div>
  );
});

export function Checkbox({ checked, onChange, label, disabled, id, className }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean; id?: string; className?: string }) {
  const auto = useId();
  const cid = id ?? auto;
  return (
    <label htmlFor={cid} className={cx('inline-flex cursor-pointer items-center gap-2 text-[13px] text-ink-2', disabled && 'cursor-not-allowed opacity-50', className)}>
      <input id={cid} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 cursor-pointer rounded border-line-strong accent-[var(--color-ink)]" />
      {label}
    </label>
  );
}

export function Segmented<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode; count?: number }[]; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg border border-line bg-sunken p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx('inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors', value === o.value ? 'bg-surface text-ink shadow-[var(--shadow-card)]' : 'text-muted hover:text-ink')}
        >
          {o.label}
          {o.count !== undefined && <span className="num text-[11.5px] text-faint">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

// ---------- Tabs ----------

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string; count?: number | null }[] }) {
  return (
    <div role="tablist" className="scrollbar-thin -mb-px flex gap-1 overflow-x-auto">
      {tabs.map((t) => (
        <button
          key={t.value}
          role="tab"
          aria-selected={value === t.value}
          onClick={() => onChange(t.value)}
          className={cx('relative inline-flex h-10 shrink-0 items-center gap-1.5 px-2.5 text-[13.5px] font-medium transition-colors', value === t.value ? 'text-ink' : 'text-muted hover:text-ink')}
        >
          {t.label}
          {t.count ? <span className="num rounded-full bg-sunken px-1.5 text-[11px] text-muted">{t.count}</span> : null}
          {value === t.value && <span className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-ink" />}
        </button>
      ))}
    </div>
  );
}

// ---------- Dialog ----------

export function Dialog({ open, onClose, title, description, children, footer, size = 'md' }: { open: boolean; onClose: () => void; title: ReactNode; description?: ReactNode; children?: ReactNode; footer?: ReactNode; size?: 'sm' | 'md' | 'lg' }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
      className={cx('m-auto w-[calc(100%-24px)] rounded-2xl border border-line bg-surface p-0 text-ink shadow-[var(--shadow-pop)] open:animate-[var(--animate-slide-up)]', { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-3xl' }[size])}
    >
      {open && (
        <div className="flex max-h-[85vh] flex-col">
          <div className="flex items-start justify-between gap-4 px-5 pb-3 pt-5">
            <div>
              <h2 className="text-[16px] font-semibold tracking-[-0.01em]">{title}</h2>
              {description && <p className="mt-1 text-[13px] text-muted">{description}</p>}
            </div>
            <button onClick={onClose} className="-mr-1 -mt-1 rounded-md p-1.5 text-muted hover:bg-sunken hover:text-ink" aria-label="Close"><Icon name="x" /></button>
          </div>
          {children && <div className="scrollbar-thin overflow-y-auto px-5 pb-4">{children}</div>}
          {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line bg-canvas/60 px-5 py-3">{footer}</div>}
        </div>
      )}
    </dialog>
  );
}

// ---------- Toasts ----------

interface Toast { id: number; tone: 'ok' | 'bad' | 'neutral'; title: string; body?: string; }
const ToastCtx = createContext<(t: Omit<Toast, 'id'>) => void>(() => undefined);
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = Date.now() + Math.random();
    setToasts((x) => [...x.slice(-3), { ...t, id }]);
    setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), t.tone === 'bad' ? 7000 : 4000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-20 z-50 flex flex-col items-center gap-2 px-3 lg:bottom-5 lg:items-end lg:pr-5" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="pointer-events-auto flex w-full max-w-sm animate-[var(--animate-slide-up)] items-start gap-3 rounded-xl border border-line bg-ink px-4 py-3 text-white shadow-[var(--shadow-pop)]">
            <Icon name={t.tone === 'bad' ? 'alert' : t.tone === 'ok' ? 'check' : 'info'} size={16} className={cx('mt-0.5 shrink-0', t.tone === 'bad' ? 'text-[#ff9b8f]' : t.tone === 'ok' ? 'text-[#7fd6a6]' : 'text-[#b9c4f5]')} />
            <div className="min-w-0 text-[13px]">
              <p className="font-medium">{t.title}</p>
              {t.body && <p className="mt-0.5 text-white/70">{t.body}</p>}
            </div>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/** Wraps an async action: busy flag, success toast, error toast. Returns the action result or undefined on error. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(async <T,>(key: string, fn: () => Promise<T>, success?: string | ((r: T) => string)): Promise<T | undefined> => {
    setBusy(key);
    try {
      const r = await fn();
      if (success) toast({ tone: 'ok', title: typeof success === 'function' ? success(r) : success });
      return r;
    } catch (e) {
      toast({ tone: 'bad', title: e instanceof Error ? e.message : 'Something went wrong' });
      throw e;
    } finally {
      setBusy(null);
    }
  }, [toast]);
  return { busy, run };
}

// ---------- Misc ----------

export function Stat({ label, value, sub, href, tone }: { label: string; value: ReactNode; sub?: ReactNode; href?: string; tone?: 'bad' | 'warn' }) {
  const inner = (
    <>
      <div className="text-[12.5px] font-medium text-muted">{label}</div>
      <div className={cx('num mt-1 text-[26px] font-semibold leading-none tracking-[-0.02em]', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ink')}>{value}</div>
      {sub && <div className="mt-1.5 text-[12px] text-faint">{sub}</div>}
    </>
  );
  const cls = 'group block rounded-[var(--radius-card)] border border-line bg-surface p-4 shadow-[var(--shadow-card)] transition-colors';
  return href ? (
    <Link href={href} className={cx(cls, 'hover:border-line-strong hover:bg-[#fdfdfb]')}>
      {inner}
      <span className="sr-only">Open filtered list</span>
    </Link>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

export function DefinitionList({ items, cols = 2 }: { items: { label: string; value: ReactNode; wide?: boolean }[]; cols?: 2 | 3 }) {
  return (
    <dl className={cx('grid gap-x-6 gap-y-3.5', cols === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
      {items.map((i) => (
        <div key={i.label} className={cx('min-w-0', i.wide && 'sm:col-span-full')}>
          <dt className="text-[12px] font-medium text-muted">{i.label}</dt>
          <dd className="mt-0.5 break-words text-[13.5px] text-ink">{i.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Avatar({ name, size = 24 }: { name: string; size?: number }) {
  const initials = name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  const hue = [...name].reduce((a, ch) => a + ch.charCodeAt(0), 0) % 6;
  const bg = ['#e8ecfb', '#e7f4ec', '#fcf2df', '#f2edfb', '#fcebe9', '#e9f1f4'][hue];
  const fg = ['#2238a8', '#137447', '#9a5a06', '#6d3fc0', '#b42318', '#245a6b'][hue];
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold" style={{ width: size, height: size, background: bg, color: fg, fontSize: size * 0.4 }} aria-hidden="true">
      {initials}
    </span>
  );
}
