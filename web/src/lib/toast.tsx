import { useSyncExternalStore } from 'react';
import { Icon } from '../components/icons';

export interface Toast {
  id: number;
  tone: 'ok' | 'err' | 'info';
  text: string;
  action?: { label: string; run: () => void };
}

let toasts: Toast[] = [];
let seq = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function dismiss(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

function push(tone: Toast['tone'], text: string, action?: Toast['action']) {
  const id = seq++;
  toasts = [...toasts.slice(-3), { id, tone, text, action }];
  emit();
  window.setTimeout(() => dismiss(id), tone === 'err' ? 8000 : 4500);
}

export const toast = {
  ok: (text: string, action?: Toast['action']) => push('ok', text, action),
  error: (text: string) => push('err', text),
  info: (text: string, action?: Toast['action']) => push('info', text, action),
};

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');

export function ToastHost() {
  const list = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => toasts,
  );
  return (
    <div className="toasts" role="region" aria-label="Notifications">
      <div aria-live="polite" aria-atomic="false" className="toasts-inner">
        {list.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`} role={t.tone === 'err' ? 'alert' : 'status'}>
            <Icon name={t.tone === 'ok' ? 'check-circle' : t.tone === 'err' ? 'alert' : 'info'} />
            <span className="toast-text">{t.text}</span>
            {t.action && (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  t.action?.run();
                  dismiss(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
              <Icon name="x" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
