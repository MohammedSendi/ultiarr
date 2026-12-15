import { useSyncExternalStore } from 'react';
import { STREAM_URL } from '../api/client';
import type { Activity, ChangedEvent, ChatStepEvent } from '../api/types';
import { invalidate, invalidateAll } from './query';

// One shared Server-Sent Events connection for the whole app.
// Reconnects with backoff; while it is down a slow poll keeps lists fresh.

type Handler<T> = (data: T) => void;
const activityHandlers = new Set<Handler<Activity>>();
const chatHandlers = new Set<Handler<ChatStepEvent>>();
const changedHandlers = new Set<Handler<ChangedEvent>>();
const stateListeners = new Set<() => void>();

let source: EventSource | null = null;
let connected = false;
let everConnected = false;
let attempt = 0;
let retryTimer: number | undefined;
let pollTimer: number | undefined;
let started = false;

const FALLBACK_POLL_MS = 30000;

function setConnected(v: boolean) {
  if (connected === v) return;
  connected = v;
  stateListeners.forEach((l) => l());
  if (v) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  } else if (pollTimer === undefined) {
    pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') invalidateAll();
    }, FALLBACK_POLL_MS);
  }
}

function parse<T>(e: MessageEvent): T | null {
  try {
    return JSON.parse(e.data as string) as T;
  } catch {
    return null;
  }
}

function open() {
  window.clearTimeout(retryTimer);
  source?.close();
  const es = new EventSource(STREAM_URL);
  source = es;
  es.onopen = () => {
    attempt = 0;
    // Anything may have changed while we were away.
    if (everConnected) invalidateAll();
    everConnected = true;
    setConnected(true);
  };
  es.addEventListener('activity', (e) => {
    const data = parse<Activity>(e as MessageEvent);
    if (data) activityHandlers.forEach((h) => h(data));
  });
  es.addEventListener('chat', (e) => {
    const data = parse<ChatStepEvent>(e as MessageEvent);
    if (data) chatHandlers.forEach((h) => h(data));
  });
  es.addEventListener('changed', (e) => {
    const data = parse<ChangedEvent>(e as MessageEvent);
    if (!data || !Array.isArray(data.what)) return;
    invalidate(...data.what);
    changedHandlers.forEach((h) => h(data));
  });
  es.onerror = () => {
    es.close();
    if (source !== es) return;
    source = null;
    setConnected(false);
    const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 500;
    attempt++;
    retryTimer = window.setTimeout(open, delay);
  };
}

export function startLive() {
  if (started) return;
  started = true;
  open();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !source) {
      attempt = 0;
      open();
    }
  });
}

function sub<T>(set: Set<Handler<T>>, h: Handler<T>) {
  set.add(h);
  return () => {
    set.delete(h);
  };
}
export const onActivity = (h: Handler<Activity>) => sub(activityHandlers, h);
export const onChatStep = (h: Handler<ChatStepEvent>) => sub(chatHandlers, h);
export const onChanged = (h: Handler<ChangedEvent>) => sub(changedHandlers, h);

export function useLiveConnected() {
  return useSyncExternalStore(
    (cb) => {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    () => connected,
  );
}
