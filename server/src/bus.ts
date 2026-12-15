import { EventEmitter } from 'node:events';
import { run } from './db.js';

export type ActivityKind = 'search' | 'grab' | 'reject' | 'import' | 'subtitle' | 'cleanup' | 'track' | 'error' | 'info';
export interface Activity { id: number; ts: number; kind: ActivityKind; mediaId: number | null; text: string }
export type Changed = 'jobs' | 'downloads' | 'library' | 'status' | 'chat';

export const bus = new EventEmitter();
bus.setMaxListeners(200);

/** Add a line to the activity feed (saved, and pushed to open browsers). */
export function activity(kind: ActivityKind, text: string, mediaId: number | null = null): void {
  const ts = Date.now();
  const info = run('INSERT INTO activity (ts, kind, media_id, text) VALUES (?, ?, ?, ?)', ts, kind, mediaId, text);
  const ev: Activity = { id: Number(info.lastInsertRowid), ts, kind, mediaId, text };
  if (process.env.ULTIARR_LOG !== 'quiet') console.log(`[${kind}] ${text}`);
  bus.emit('activity', ev);
}

let pending = new Set<Changed>();
let timer: NodeJS.Timeout | null = null;
/** Tell browsers which lists to refetch. Coalesced so bursts become one message. */
export function changed(...what: Changed[]): void {
  for (const w of what) pending.add(w);
  if (timer) return;
  timer = setTimeout(() => {
    const list = [...pending];
    pending = new Set();
    timer = null;
    bus.emit('changed', { what: list });
  }, 250);
}

export function chatStep(sessionId: string, step: string): void {
  bus.emit('chat', { sessionId, step });
}
