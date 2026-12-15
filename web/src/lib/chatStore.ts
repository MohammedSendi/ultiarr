import { useSyncExternalStore } from 'react';
import { api } from '../api/client';
import type { ChatMessage } from '../api/types';
import { onChanged, onChatStep } from './live';

// Chat state lives outside React so a reply that takes a minute survives
// moving to another screen and back.

export interface ChatState {
  sessionId: string | null;
  messages: ChatMessage[];
  pending: boolean;
  step: string | null;
  error: string | null;
  failedText: string | null; // the message that did not get an answer, for Retry
  restoring: boolean;
  draft: string;
}

const KEY = 'ultiarr.chat.session';
const stored = (() => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
})();

let state: ChatState = {
  sessionId: stored,
  messages: [],
  pending: false,
  step: null,
  error: null,
  failedText: null,
  restoring: Boolean(stored),
  draft: '',
};
const listeners = new Set<() => void>();
function set(patch: Partial<ChatState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function remember(id: string | null) {
  try {
    if (id) localStorage.setItem(KEY, id);
    else localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

async function restore() {
  const id = state.sessionId;
  if (!id) return;
  try {
    const { messages } = await api.chatHistory(id);
    if (state.sessionId === id && !state.pending) set({ messages, restoring: false });
  } catch {
    // The conversation is gone on the server; start fresh without fuss.
    if (state.sessionId === id && !state.pending) {
      remember(null);
      set({ sessionId: null, messages: [], restoring: false });
    }
  }
}

let started = false;
export function startChat() {
  if (started) return;
  started = true;
  if (state.sessionId) void restore();
  onChatStep((e) => {
    // The first message of a conversation has no session id yet, so accept any step then.
    if (state.pending && (!state.sessionId || e.sessionId === state.sessionId)) set({ step: e.step });
  });
  onChanged((e) => {
    if (e.what.includes('chat') && !state.pending && state.sessionId) void restore();
  });
}

export async function sendChat(text: string) {
  const message = text.trim();
  if (!message || state.pending) return;
  const userMsg: ChatMessage = { role: 'user', text: message, ts: Date.now() };
  set({ messages: [...state.messages, userMsg], pending: true, step: null, error: null, failedText: null, draft: '' });
  try {
    const res = await api.chatSend(message, state.sessionId ?? undefined);
    remember(res.sessionId);
    const reply: ChatMessage = { role: 'assistant', text: res.reply, ts: Date.now(), jobIds: res.jobIds?.length ? res.jobIds : undefined };
    set({ sessionId: res.sessionId, messages: [...state.messages, reply], pending: false, step: null });
  } catch (e) {
    // A long search can outlive the connection (a proxy or the browser gives up) while the server is
    // still working. The reply is saved there, so wait for it instead of reporting a failure.
    if ((e as { status?: number })?.status === 0 && (await waitForSavedReply(message))) return;
    set({ pending: false, step: null, error: e instanceof Error ? e.message : 'Something went wrong.', failedText: message });
  }
}

async function waitForSavedReply(message: string): Promise<boolean> {
  const id = state.sessionId ?? 'main';
  const started = Date.now();
  let seenOnServer = false;
  set({ step: 'Still working on it' });
  while (Date.now() - started < 12 * 60_000) {
    await new Promise((r) => setTimeout(r, 4000));
    if (!state.pending) return true; // the user started something else
    try {
      const { messages } = await api.chatHistory(id);
      let at = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user' && messages[i].text === message) { at = i; break; }
      }
      if (at >= 0) seenOnServer = true;
      if (at >= 0 && messages.slice(at + 1).some((m) => m.role === 'assistant')) {
        remember(id);
        set({ sessionId: id, messages, pending: false, step: null });
        return true;
      }
    } catch {
      /* not reachable right now; keep trying */
    }
    // The message never arrived (the server really was unreachable): report it.
    if (!seenOnServer && Date.now() - started > 40_000) return false;
  }
  return false;
}

export function retryChat() {
  const text = state.failedText;
  if (!text) return;
  // Drop the unanswered copy; sendChat adds it again.
  const msgs = [...state.messages];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user' && msgs[i].text === text) {
      msgs.splice(i, 1);
      break;
    }
  }
  set({ messages: msgs, error: null, failedText: null });
  void sendChat(text);
}

export function newChat() {
  const id = state.sessionId;
  remember(null);
  set({ sessionId: null, messages: [], pending: false, step: null, error: null, failedText: null, restoring: false });
  if (id) void api.chatDelete(id).catch(() => {});
}

export const setChatDraft = (draft: string) => set({ draft });

export function useChat(): ChatState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}
