import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import type { ChatMessage } from '../api/types';
import { Icon, Logo } from '../components/icons';
import { JobCard, useJobsById } from '../components/JobCard';
import { SetupChecklist, useStatus } from '../components/Status';
import { Banner, Button, IconButton, Skeleton } from '../components/ui';
import { newChat, retryChat, sendChat, setChatDraft, useChat } from '../lib/chatStore';
import { formatTime } from '../lib/format';
import { Markdown } from '../lib/markdown';
import { Link } from '../lib/router';
import { confirmDialog } from '../components/ui';

const EXAMPLES: { label: string; text: string; send: boolean }[] = [
  { label: 'Get all of Severance in 1080p, about 2 GB an episode', text: 'Get all of Severance in 1080p, about 2 GB an episode', send: true },
  { label: 'Download these movies: …', text: 'Download these movies:\n', send: false },
  { label: 'Track Frieren and get Arabic subtitles', text: 'Track Frieren and get Arabic subtitles', send: true },
  { label: "What's downloading?", text: "What's downloading?", send: true },
  { label: 'Why is Oppenheimer stuck?', text: 'Why is Oppenheimer stuck?', send: true },
];

function ReplyJobs({ ids }: { ids: number[] }) {
  const { jobs, loading } = useJobsById(ids);
  if (loading && jobs.length === 0) return <Skeleton h={96} r={12} />;
  if (jobs.length === 0) return null;
  return (
    <div className="msg-jobs">
      {jobs.map((j) => (
        <JobCard key={j.id} job={j} compact />
      ))}
    </div>
  );
}

function Message({ m }: { m: ChatMessage }) {
  if (m.role === 'user') {
    return (
      <div className="msg msg-user">
        <div className="bubble">{m.text}</div>
        <span className="msg-time">{formatTime(m.ts)}</span>
      </div>
    );
  }
  return (
    <div className="msg msg-assistant">
      <div className="msg-avatar" aria-hidden="true">
        <Icon name="sparkle" size={16} />
      </div>
      <div className="msg-content">
        <span className="sr-only">ultiarr said:</span>
        <Markdown text={m.text} />
        {m.jobIds && m.jobIds.length > 0 && <ReplyJobs ids={m.jobIds} />}
      </div>
    </div>
  );
}

export function ChatPage() {
  const chat = useChat();
  const status = useStatus();
  const chatReady = status.data ? status.data.ready.chat : true;
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);

  const grow = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  };
  useLayoutEffect(grow, [chat.draft]);

  // Keep the newest message in view unless the user scrolled up to read.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [chat.messages.length, chat.pending, chat.step, chat.error]);

  useEffect(() => {
    if (window.matchMedia('(min-width: 760px)').matches) inputRef.current?.focus();
  }, []);

  const submit = () => {
    if (!chat.draft.trim() || chat.pending || !chatReady) return;
    stick.current = true;
    void sendChat(chat.draft);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  const useExample = (ex: (typeof EXAMPLES)[number]) => {
    if (ex.send && chatReady) {
      stick.current = true;
      void sendChat(ex.text);
    } else {
      setChatDraft(ex.text);
      inputRef.current?.focus();
    }
  };
  const startOver = async () => {
    if (chat.messages.length > 2) {
      const { ok } = await confirmDialog({
        title: 'Start a new conversation?',
        body: 'This clears the messages on screen. Anything already requested keeps going.',
        confirmLabel: 'Start new',
      });
      if (!ok) return;
    }
    newChat();
    inputRef.current?.focus();
  };

  const empty = chat.messages.length === 0 && !chat.pending && !chat.restoring;

  return (
    <div className="chat">
      <div
        className="chat-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="chat-col">
          <SetupChecklist />

          {chat.messages.length > 0 && (
            <div className="chat-bar">
              <span className="muted small">Conversation</span>
              <Button size="sm" variant="ghost" icon="plus" onClick={startOver} disabled={chat.pending}>
                New conversation
              </Button>
            </div>
          )}

          {chat.restoring && (
            <div className="stack" aria-busy="true" aria-label="Loading your conversation">
              <Skeleton h={40} w="55%" r={14} className="skeleton-right" />
              <Skeleton h={88} r={12} />
            </div>
          )}

          {empty && (
            <div className={`chat-empty${chatReady ? '' : ' chat-empty-blocked'}`}>
              <Logo size={44} />
              <h1>What would you like to watch?</h1>
              <p className="muted">
                Ask in plain words. ultiarr finds it, downloads it, checks it, puts it in your library and gets subtitles. It only comes back to you
                if nothing matches.
              </p>
              {chatReady && (
                <div className="chips" aria-label="Example requests">
                  {EXAMPLES.map((ex) => (
                    <button key={ex.label} type="button" className="suggest" onClick={() => useExample(ex)}>
                      {ex.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="msgs">
            {chat.messages.map((m, i) => (
              <Message key={`${m.ts}-${i}`} m={m} />
            ))}

            {chat.pending && (
              <div className="msg msg-assistant" >
                <div className="msg-avatar" aria-hidden="true">
                  <Icon name="sparkle" size={16} />
                </div>
                <div className="msg-content">
                  <div className="thinking" role="status" aria-live="polite">
                    <span className="thinking-dots" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span>{chat.step ?? 'Thinking'}</span>
                  </div>
                </div>
              </div>
            )}

            {chat.error && (
              <Banner
                tone="err"
                action={
                  <Button size="sm" icon="refresh" onClick={retryChat}>
                    Try again
                  </Button>
                }
              >
                <strong>That message did not get an answer.</strong> {chat.error}
              </Banner>
            )}
          </div>
        </div>
      </div>

      <div className="composer-wrap">
        <div className="chat-col">
          {!chatReady ? (
            <div className="composer-blocked">
              <div className="composer-blocked-icon">
                <Icon name="sparkle" size={20} />
              </div>
              <div className="composer-blocked-text">
                <strong>Chat needs an AI model</strong>
                <span className="muted">
                  Choose a provider and a model; it takes about a minute. Until then you can add titles from the <Link to="/library">Library</Link>.
                </span>
              </div>
              <Link to="/settings#ai-model" className="btn btn-primary btn-md">
                Set up AI model
              </Link>
            </div>
          ) : (
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <label htmlFor="chat-input" className="sr-only">
                Message
              </label>
              <textarea
                id="chat-input"
                ref={inputRef}
                rows={1}
                value={chat.draft}
                onChange={(e) => setChatDraft(e.target.value)}
                onKeyDown={onKey}
                placeholder="Ask for a movie, a show, or paste a list of titles"
                aria-describedby="chat-hint"
              />
              <IconButton icon="arrow-up" label={chat.pending ? 'Waiting for the reply' : 'Send'} className="composer-send" type="submit" disabled={!chat.draft.trim() || chat.pending} />
            </form>
          )}
          <p id="chat-hint" className="composer-hint">
            {chatReady ? 'Enter to send · Shift+Enter for a new line' : ' '}
          </p>
        </div>
      </div>
    </div>
  );
}
