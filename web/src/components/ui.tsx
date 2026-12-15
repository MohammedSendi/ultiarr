import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './icons';
import type { Tone } from '../lib/labels';
import { COMMON_LANGS, langName } from '../lib/format';

// ---------- Buttons

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'default' | 'ghost' | 'danger';
  size?: 'md' | 'sm';
  icon?: IconName;
  loading?: boolean;
}

export function Button({ variant = 'default', size = 'md', icon, loading, children, className, disabled, type, ...rest }: ButtonProps) {
  return (
    <button
      type={type ?? 'button'}
      className={`btn btn-${variant} btn-${size}${className ? ` ${className}` : ''}`}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={size === 'sm' ? 16 : 18} /> : null}
      {children && <span>{children}</span>}
    </button>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName;
  label: string;
  loading?: boolean;
  small?: boolean;
}

export function IconButton({ icon, label, loading, small, className, disabled, ...rest }: IconButtonProps) {
  return (
    <button
      type="button"
      className={`icon-btn${small ? ' icon-btn-sm' : ''}${className ? ` ${className}` : ''}`}
      aria-label={label}
      title={label}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <span className="spinner" aria-hidden="true" /> : <Icon name={icon} size={small ? 16 : 18} />}
    </button>
  );
}

// ---------- Small display pieces

export function Chip({ tone = 'neutral', children, icon, title }: { tone?: Tone; children: ReactNode; icon?: IconName; title?: string }) {
  return (
    <span className={`chip chip-${tone}`} title={title}>
      {icon && <Icon name={icon} size={13} />}
      {children}
    </span>
  );
}

export function ProgressBar({ value, tone = 'accent', label, thin }: { value: number; tone?: Tone; label: string; thin?: boolean }) {
  const v = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div className={`bar bar-${tone}${thin ? ' bar-thin' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v} aria-label={label}>
      <div className="bar-fill" style={{ width: `${v}%` }} />
    </div>
  );
}

/** Stacked bar: in library / downloading / the rest. */
export function CountsBar({ counts, label }: { counts: { total: number; available: number; downloading: number }; label: string }) {
  const t = Math.max(1, counts.total);
  return (
    <div className="bar bar-thin" role="img" aria-label={label}>
      <div className="bar-fill bar-fill-ok" style={{ width: `${(counts.available / t) * 100}%` }} />
      <div className="bar-fill bar-fill-accent" style={{ width: `${(counts.downloading / t) * 100}%` }} />
    </div>
  );
}

export function Skeleton({ w, h = 14, r, className }: { w?: number | string; h?: number | string; r?: number; className?: string }) {
  return <span className={`skeleton${className ? ` ${className}` : ''}`} style={{ width: w ?? '100%', height: h, borderRadius: r }} aria-hidden="true" />;
}

export function SkeletonRows({ count = 4, height = 64 }: { count?: number; height?: number }) {
  return (
    <div className="stack" aria-busy="true" aria-label="Loading">
      {Array.from({ length: count }, (_, i) => (
        <Skeleton key={i} h={height} r={12} />
      ))}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="state">
      <div className="state-icon">
        <Icon name={icon} size={22} />
      </div>
      <p className="state-title">{title}</p>
      {children && <p className="state-text">{children}</p>}
      {action && <div className="state-action">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = 'Could not load this', error, onRetry }: { title?: string; error: Error | string; onRetry?: () => void }) {
  return (
    <div className="state state-error" role="alert">
      <div className="state-icon">
        <Icon name="alert" size={22} />
      </div>
      <p className="state-title">{title}</p>
      <p className="state-text">{typeof error === 'string' ? error : error.message}</p>
      {onRetry && (
        <div className="state-action">
          <Button icon="refresh" onClick={onRetry}>
            Try again
          </Button>
        </div>
      )}
    </div>
  );
}

export function Banner({ tone, children, action }: { tone: 'warn' | 'err' | 'info' | 'ok'; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={`banner banner-${tone}`} role={tone === 'err' ? 'alert' : 'status'}>
      <Icon name={tone === 'ok' ? 'check-circle' : tone === 'info' ? 'info' : 'alert'} />
      <div className="banner-text">{children}</div>
      {action}
    </div>
  );
}

// ---------- Form controls

export function Switch({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; description?: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="switch-row">
      <div className="switch-text">
        <label htmlFor={id} className="switch-label">
          {label}
        </label>
        {description && <span className="help">{description}</span>}
      </div>
      <button id={id} type="button" role="switch" aria-checked={checked} className="switch" disabled={disabled} onClick={() => onChange(!checked)}>
        <span className="switch-thumb" />
      </button>
    </div>
  );
}

export function Segmented<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: string; count?: number }[]; label: string }) {
  return (
    <div className="segmented" role="tablist" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="tab" aria-selected={value === o.value} className="segmented-item" onClick={() => onChange(o.value)}>
          {o.label}
          {o.count !== undefined && <span className="segmented-count">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function TagInput({ id, value, onChange, placeholder }: { id?: string; value: string[]; onChange: (v: string[]) => void; placeholder?: string }) {
  const [text, setText] = useState('');
  const add = (raw: string) => {
    const parts = raw
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => !value.includes(s));
    if (parts.length) onChange([...value, ...parts]);
    setText('');
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || (e.key === ',' && text.trim())) {
      e.preventDefault(); // never submit the surrounding form from here
      if (text.trim()) add(text);
    } else if (e.key === 'Backspace' && !text && value.length) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div className="tag-input">
      {value.map((t) => (
        <span key={t} className="tag">
          {t}
          <button type="button" aria-label={`Remove ${t}`} onClick={() => onChange(value.filter((x) => x !== t))}>
            <Icon name="x" size={12} />
          </button>
        </span>
      ))}
      <input
        id={id}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
        onBlur={() => text.trim() && add(text)}
        onPaste={(e) => {
          const t = e.clipboardData.getData('text');
          if (/[,\n]/.test(t)) {
            e.preventDefault();
            add(t);
          }
        }}
        placeholder={value.length ? '' : placeholder}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
      />
    </div>
  );
}

export function LangPicker({ value, onChange, label = 'Add a language', disabled }: { value: string[]; onChange: (v: string[]) => void; label?: string; disabled?: boolean }) {
  const options = COMMON_LANGS.filter((c) => !value.includes(c))
    .map((c) => ({ code: c, name: langName(c) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="lang-picker">
      {value.map((c) => (
        <span key={c} className="tag">
          {langName(c)}
          <button type="button" aria-label={`Remove ${langName(c)}`} disabled={disabled} onClick={() => onChange(value.filter((x) => x !== c))}>
            <Icon name="x" size={12} />
          </button>
        </span>
      ))}
      <select
        className="select select-sm"
        aria-label={label}
        value=""
        disabled={disabled}
        onChange={(e) => {
          if (e.target.value) onChange([...value, e.target.value]);
        }}
      >
        <option value="">{value.length ? 'Add another…' : 'Add a language…'}</option>
        {options.map((o) => (
          <option key={o.code} value={o.code}>
            {o.name}
          </option>
        ))}
      </select>
    </div>
  );
}

// ---------- Dialog

export function Dialog({ title, onClose, children, footer, wide, busy }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const focusables = () =>
      Array.from(el?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? []);
    const auto = el?.querySelector<HTMLElement>('[data-autofocus]');
    (auto ?? focusables().find((f) => !f.hasAttribute('data-dialog-close')) ?? el)?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (!busyRef.current) closeRef.current();
      } else if (e.key === 'Tab') {
        const f = focusables();
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.body.classList.add('no-scroll');
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.classList.remove('no-scroll');
      prev?.focus?.();
    };
  }, []);

  return createPortal(
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div ref={ref} className={`dialog${wide ? ' dialog-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <header className="dialog-head">
          <h2 id={titleId}>{title}</h2>
          <IconButton icon="x" label="Close" onClick={onClose} disabled={busy} data-dialog-close />
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

// ---------- Confirm (promise based, one host)

interface ConfirmRequest {
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  checkbox?: { label: string; help?: string; defaultChecked?: boolean };
}
interface ConfirmResult {
  ok: boolean;
  checked: boolean;
}

let confirmState: { req: ConfirmRequest; resolve: (r: ConfirmResult) => void } | null = null;
const confirmListeners = new Set<() => void>();

export function confirmDialog(req: ConfirmRequest): Promise<ConfirmResult> {
  return new Promise((resolve) => {
    confirmState?.resolve({ ok: false, checked: false });
    confirmState = { req, resolve };
    confirmListeners.forEach((l) => l());
  });
}

export function ConfirmHost() {
  const cur = useSyncExternalStore(
    (cb) => {
      confirmListeners.add(cb);
      return () => confirmListeners.delete(cb);
    },
    () => confirmState,
  );
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    setChecked(cur?.req.checkbox?.defaultChecked ?? false);
  }, [cur]);
  if (!cur) return null;
  const finish = (ok: boolean) => {
    cur.resolve({ ok, checked });
    confirmState = null;
    confirmListeners.forEach((l) => l());
  };
  const { req } = cur;
  return (
    <Dialog
      title={req.title}
      onClose={() => finish(false)}
      footer={
        <>
          <Button onClick={() => finish(false)} data-autofocus>
            {req.cancelLabel ?? 'Cancel'}
          </Button>
          <Button variant={req.danger ? 'danger' : 'primary'} onClick={() => finish(true)}>
            {req.confirmLabel}
          </Button>
        </>
      }
    >
      {req.body && <div className="confirm-body">{req.body}</div>}
      {req.checkbox && (
        <label className="check-row">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>
            <span className="check-label">{req.checkbox.label}</span>
            {req.checkbox.help && <span className="help">{req.checkbox.help}</span>}
          </span>
        </label>
      )}
    </Dialog>
  );
}
