import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

// Minimal shared data cache. Each query has a key and tags; the live stream
// invalidates by tag so only the named lists are refetched.

export interface QueryState<T> {
  data: T | undefined;
  error: Error | null;
  loading: boolean; // first load, nothing to show yet
  refreshing: boolean;
}

interface Entry<T> {
  state: QueryState<T>;
  fn: () => Promise<T>;
  tags: string[];
  listeners: Set<() => void>;
  stale: boolean;
  seq: number;
}

const entries = new Map<string, Entry<unknown>>();
const IDLE: QueryState<never> = { data: undefined, error: null, loading: false, refreshing: false };

function set<T>(e: Entry<T>, patch: Partial<QueryState<T>>) {
  e.state = { ...e.state, ...patch };
  e.listeners.forEach((l) => l());
}

async function run<T>(e: Entry<T>) {
  const seq = ++e.seq;
  e.stale = false;
  set(e, { loading: e.state.data === undefined, refreshing: true });
  try {
    const data = await e.fn();
    if (seq !== e.seq) return;
    set(e, { data, error: null, loading: false, refreshing: false });
  } catch (err) {
    if (seq !== e.seq) return;
    set(e, { error: err instanceof Error ? err : new Error(String(err)), loading: false, refreshing: false });
  }
}

function ensure<T>(key: string, fn: () => Promise<T>, tags: string[]): Entry<T> {
  let e = entries.get(key) as Entry<T> | undefined;
  if (!e) {
    e = { state: { data: undefined, error: null, loading: true, refreshing: false }, fn, tags, listeners: new Set(), stale: true, seq: 0 };
    entries.set(key, e as Entry<unknown>);
  }
  e.fn = fn;
  e.tags = tags;
  return e;
}

/** Refetch every mounted query with one of these tags; mark the rest stale. */
export function invalidate(...tags: string[]) {
  for (const e of entries.values()) {
    if (!e.tags.some((t) => tags.includes(t))) continue;
    if (e.listeners.size > 0) void run(e);
    else e.stale = true;
  }
}

export function invalidateAll() {
  for (const e of entries.values()) {
    if (e.listeners.size > 0) void run(e);
    else e.stale = true;
  }
}

/** Optimistically change cached data. Returns a function that restores the previous value. */
export function setQueryData<T>(key: string, updater: (prev: T) => T): () => void {
  const e = entries.get(key) as Entry<T> | undefined;
  if (!e || e.state.data === undefined) return () => {};
  const prev = e.state.data;
  e.seq++; // ignore any in-flight response that predates this change
  set(e, { data: updater(prev), refreshing: false });
  return () => set(e, { data: prev });
}

export function useQuery<T>(key: string | null, fn: () => Promise<T>, tags: string[] = []) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const tagKey = tags.join(',');

  const subscribe = useCallback(
    (cb: () => void) => {
      if (key === null) return () => {};
      const e = ensure<T>(key, () => fnRef.current(), tagKey ? tagKey.split(',') : []);
      e.listeners.add(cb);
      return () => e.listeners.delete(cb);
    },
    [key, tagKey],
  );
  const getSnapshot = useCallback((): QueryState<T> => {
    if (key === null) return IDLE;
    return ensure<T>(key, () => fnRef.current(), tagKey ? tagKey.split(',') : []).state;
  }, [key, tagKey]);

  const state = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    if (key === null) return;
    const e = entries.get(key) as Entry<T> | undefined;
    // Cached data is shown straight away and refreshed quietly on every mount.
    if (e && !e.state.refreshing) void run(e);
  }, [key]);

  const refetch = useCallback(() => {
    if (key === null) return;
    const e = entries.get(key);
    if (e) void run(e);
  }, [key]);

  return { ...state, refetch };
}
