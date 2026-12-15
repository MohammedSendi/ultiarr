import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { ServiceName, Status } from '../api/types';
import { SERVICE, SERVICE_ORDER, setupStepSection } from '../lib/labels';
import { useLiveConnected } from '../lib/live';
import { setQueryData, useQuery } from '../lib/query';
import { Link } from '../lib/router';
import { Icon } from './icons';
import { IconButton } from './ui';

export const STATUS_KEY = 'status';
export function useStatus() {
  return useQuery<Status>(STATUS_KEY, () => api.status(), ['status']);
}

type Level = 'ok' | 'warn' | 'err' | 'unknown';

function summarise(status: Status | undefined, error: Error | null): { level: Level; text: string } {
  if (!status) return error ? { level: 'err', text: 'Cannot reach ultiarr' } : { level: 'unknown', text: 'Checking…' };
  const problems = SERVICE_ORDER.filter((s) => {
    const c = status.services[s];
    if (!c) return false;
    return SERVICE[s].optional ? c.configured && !c.ok : !c.ok;
  });
  if (problems.length === 0) return { level: 'ok', text: 'Everything is working' };
  const core = problems.some((s) => !SERVICE[s].optional);
  return {
    level: core ? 'err' : 'warn',
    text: problems.length === 1 ? `${SERVICE[problems[0]].name} needs attention` : `${problems.length} things need attention`,
  };
}

/** Small, always-visible health indicator that expands to the per-service list. */
export function StatusIndicator({ variant }: { variant: 'sidebar' | 'topbar' }) {
  const { data, error, refreshing } = useStatus();
  const live = useLiveConnected();
  const [open, setOpen] = useState(false);
  const [forcing, setForcing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const sum = summarise(data, error);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        ref.current?.querySelector<HTMLElement>('.status-btn')?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const recheck = async () => {
    setForcing(true);
    try {
      const fresh = await api.status(true);
      // Feed the result straight into the shared cache.
      setQueryData<Status>(STATUS_KEY, () => fresh);
    } catch {
      /* the indicator already shows the failure */
    } finally {
      setForcing(false);
    }
  };

  return (
    <div className={`status status-${variant}`} ref={ref}>
      <button type="button" className="status-btn" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}>
        <span className={`dot dot-${sum.level}`} aria-hidden="true" />
        <span className="status-text">{sum.text}</span>
        {variant === 'sidebar' && <Icon name="chevron-down" size={14} className={open ? 'flip' : ''} />}
      </button>
      {open && (
        <div className="status-pop" role="dialog" aria-label="Service status">
          <div className="status-pop-head">
            <strong>{sum.text}</strong>
            <IconButton icon="refresh" label="Check again now" small loading={forcing || refreshing} onClick={recheck} />
          </div>
          {!data && error && <p className="muted small status-pop-msg">{error.message}</p>}
          {data && (
            <ul className="status-list">
              {SERVICE_ORDER.filter((s) => data.services[s]).map((s: ServiceName) => {
                const c = data.services[s];
                const level: Level = c.ok ? 'ok' : !c.configured && SERVICE[s].optional ? 'unknown' : SERVICE[s].optional ? 'warn' : 'err';
                return (
                  <li key={s}>
                    <Link to={`/settings#${SERVICE[s].section}`} className="status-item" onClick={() => setOpen(false)}>
                      <span className={`dot dot-${level}`} aria-hidden="true" />
                      <span className="status-item-text">
                        <span className="status-item-name">{SERVICE[s].name}</span>
                        <span className="muted small">{!c.configured && SERVICE[s].optional ? 'Optional, not set up' : c.message}</span>
                      </span>
                      <Icon name="chevron-right" size={14} />
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
          {!live && (
            <p className="status-pop-foot">
              <Icon name="info" size={14} /> Live updates are reconnecting. Things may be a few seconds behind.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

const DISMISS_KEY = 'ultiarr.setup.dismissed';

/** First-run checklist. Shown until every step is done, or until dismissed for this browser session. */
export function SetupChecklist() {
  const { data } = useStatus();
  const [dismissed, setDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });
  if (!data || dismissed) return null;
  const steps = data.setup ?? [];
  if (steps.length === 0 || steps.every((s) => s.done)) return null;
  const done = steps.filter((s) => s.done).length;
  const nextIdx = steps.findIndex((s) => !s.done);
  return (
    <section className="setup card" aria-label="Getting started">
      <header className="setup-head">
        <div>
          <h2>Finish setting up</h2>
          <p className="muted">
            {done} of {steps.length} done. A few more steps and you can start asking for things.
          </p>
        </div>
        <IconButton
          icon="x"
          label="Hide for now"
          onClick={() => {
            setDismissed(true);
            try {
              sessionStorage.setItem(DISMISS_KEY, '1');
            } catch {
              /* ignore */
            }
          }}
        />
      </header>
      <div className="bar bar-thin" role="progressbar" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={done} aria-label="Setup progress">
        <div className="bar-fill" style={{ width: `${(done / steps.length) * 100}%` }} />
      </div>
      <ol className="setup-steps">
        {steps.map((s, i) => {
          const { section, title } = setupStepSection(s.step);
          const body = (
            <>
              <span className={`setup-mark${s.done ? ' setup-mark-done' : ''}`} aria-hidden="true">
                {s.done ? <Icon name="check" size={12} /> : i + 1}
              </span>
              <span className="setup-step-text">
                <span className="setup-step-title">{title}</span>
                <span className="muted small">{s.message}</span>
              </span>
              {!s.done && <span className={`btn btn-sm ${i === nextIdx ? 'btn-primary' : 'btn-default'}`}>Set up</span>}
              <span className="sr-only">{s.done ? '(done)' : '(to do)'}</span>
            </>
          );
          return (
            <li key={s.step}>
              {s.done ? (
                <div className="setup-step setup-step-done">{body}</div>
              ) : (
                <Link to={section ? `/settings#${section}` : '/settings'} className="setup-step">
                  {body}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
