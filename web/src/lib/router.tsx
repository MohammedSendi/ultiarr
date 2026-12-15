import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

// A tiny history router: path + hash, links, and a "leave?" guard for unsaved edits.

type Blocker = () => Promise<boolean>;

const listeners = new Set<() => void>();
let blocker: Blocker | null = null;
let currentUrl = window.location.pathname + window.location.search + window.location.hash;
let snapshot = { path: window.location.pathname, hash: window.location.hash.slice(1) };

function update() {
  currentUrl = window.location.pathname + window.location.search + window.location.hash;
  const next = { path: window.location.pathname, hash: window.location.hash.slice(1) };
  if (next.path !== snapshot.path || next.hash !== snapshot.hash) {
    snapshot = next;
    listeners.forEach((l) => l());
  }
}

function samePath(to: string) {
  return to.split('#')[0] === window.location.pathname;
}

export async function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (blocker && !samePath(to)) {
    const ok = await blocker();
    if (!ok) return;
    blocker = null;
  }
  if (opts.replace) window.history.replaceState(null, '', to);
  else window.history.pushState(null, '', to);
  update();
}

window.addEventListener('popstate', () => {
  const target = window.location.pathname + window.location.search + window.location.hash;
  if (blocker && target.split('#')[0] !== currentUrl.split('#')[0]) {
    // Put the URL back, ask, then go if allowed.
    window.history.pushState(null, '', currentUrl);
    void navigate(target);
    return;
  }
  update();
});

/** Ask before leaving the current page (used for unsaved settings). Pass null to clear. */
export function setBlocker(fn: Blocker | null) {
  blocker = fn;
}

export function useLocation() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
  );
}

export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split('/').filter(Boolean);
  const b = path.split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) params[a[i].slice(1)] = decodeURIComponent(b[i]);
    else if (a[i] !== b[i]) return null;
  }
  return params;
}

interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
}

export function Link({ to, onClick, children, ...rest }: LinkProps) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    void navigate(to);
  };
  return (
    <a href={to} onClick={handle} {...rest}>
      {children}
    </a>
  );
}
