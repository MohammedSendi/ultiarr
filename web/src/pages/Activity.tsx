import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { Activity, ActivityKind } from '../api/types';
import { DownloadRow, DOWNLOADS_KEY } from '../components/DownloadRow';
import { Icon, type IconName } from '../components/icons';
import { JobCard, useOpenJobs } from '../components/JobCard';
import { Banner, Button, EmptyState, ErrorState, SkeletonRows } from '../components/ui';
import { formatDateTime, formatSpeed, timeAgo } from '../lib/format';
import { ACTIVITY_KIND } from '../lib/labels';
import { onActivity, useLiveConnected } from '../lib/live';
import { useQuery } from '../lib/query';
import { Link } from '../lib/router';
import { errorText } from '../lib/toast';

const KIND_ICON: Record<ActivityKind, IconName> = {
  search: 'search',
  grab: 'download',
  reject: 'x',
  import: 'check-circle',
  subtitle: 'subtitles',
  cleanup: 'trash',
  track: 'bell',
  error: 'alert',
  info: 'info',
};

const PAGE = 50;

function Feed() {
  const [items, setItems] = useState<Activity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [done, setDone] = useState(false);
  const [, setTick] = useState(0);
  const live = useLiveConnected();

  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await api.activity({ limit: PAGE });
      setItems((prev) => {
        // Keep any live lines that arrived while loading.
        const seen = new Set(r.items.map((a) => a.id));
        return [...(prev ?? []).filter((a) => !seen.has(a.id) && a.id > (r.items[0]?.id ?? 0)), ...r.items];
      });
      setDone(r.items.length < PAGE);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
    return onActivity((a) => setItems((prev) => (prev && !prev.some((x) => x.id === a.id) ? [a, ...prev] : prev)));
  }, [load]);

  // Re-read after a reconnect so nothing is missed; refresh "5 minutes ago" labels once a minute.
  useEffect(() => {
    if (live && items) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);
  useEffect(() => {
    const t = window.setInterval(() => setTick((x) => x + 1), 60000);
    return () => window.clearInterval(t);
  }, []);

  const more = async () => {
    if (!items?.length) return;
    setLoadingMore(true);
    try {
      const r = await api.activity({ before: items[items.length - 1].id, limit: PAGE });
      setItems((prev) => [...(prev ?? []), ...r.items.filter((a) => !(prev ?? []).some((x) => x.id === a.id))]);
      setDone(r.items.length < PAGE);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoadingMore(false);
    }
  };

  if (items === null) return error ? <ErrorState title="Could not load the history" error={error} onRetry={load} /> : <SkeletonRows count={6} height={44} />;
  if (items.length === 0)
    return (
      <EmptyState icon="activity" title="Nothing has happened yet">
        Every search, download and subtitle will be noted here as it happens.
      </EmptyState>
    );
  return (
    <>
      <ul className="feed card">
        {items.map((a) => {
          const k = ACTIVITY_KIND[a.kind] ?? ACTIVITY_KIND.info;
          const body = (
            <>
              <span className={`feed-icon tone-${k.tone}`} title={k.text}>
                <Icon name={KIND_ICON[a.kind] ?? 'info'} size={15} />
              </span>
              <span className="feed-text">
                <span className="sr-only">{k.text}: </span>
                {a.text}
              </span>
              <time className="feed-time" dateTime={new Date(a.ts).toISOString()} title={formatDateTime(a.ts)}>
                {timeAgo(a.ts)}
              </time>
            </>
          );
          return (
            <li key={a.id}>
              {a.mediaId !== null ? (
                <Link to={`/library/${a.mediaId}`} className="feed-row">
                  {body}
                </Link>
              ) : (
                <div className="feed-row">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      {error && <Banner tone="err">{error}</Banner>}
      {!done && (
        <div className="center">
          <Button onClick={more} loading={loadingMore}>
            Show older
          </Button>
        </div>
      )}
    </>
  );
}

export function ActivityPage() {
  const jobs = useOpenJobs();
  const dls = useQuery(DOWNLOADS_KEY, () => api.downloads(), ['downloads']);
  const live = useLiveConnected();

  const list = jobs.data ?? [];
  const needs = list.filter((j) => j.state === 'needs_choice' || j.state === 'needs_approval');
  const active = list.filter((j) => j.state === 'active');
  const finished = list.filter((j) => j.state !== 'active' && j.state !== 'needs_choice' && j.state !== 'needs_approval');
  const downloads = dls.data?.downloads ?? [];
  const totalSpeed = downloads.reduce((s, d) => s + (d.state === 'downloading' ? d.speed : 0), 0);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Activity</h1>
          <p className="muted">What ultiarr is working on, and what it has done.</p>
        </div>
        <span className={`live-pill${live ? ' live-on' : ''}`} role="status">
          <span className={`dot dot-${live ? 'ok' : 'warn'}`} aria-hidden="true" />
          {live ? 'Live' : 'Reconnecting…'}
        </span>
      </header>

      <section className="section" aria-labelledby="h-jobs">
        <div className="section-head">
          <h2 id="h-jobs">Requests</h2>
          {jobs.data && <span className="muted small">{active.length + needs.length} open</span>}
        </div>
        {jobs.loading ? (
          <SkeletonRows count={3} height={132} />
        ) : jobs.error && !jobs.data ? (
          <ErrorState title="Could not load your requests" error={jobs.error} onRetry={jobs.refetch} />
        ) : list.length === 0 ? (
          <EmptyState icon="chat" title="Nothing in progress" action={<Link to="/" className="btn btn-primary btn-md">Ask for something</Link>}>
            When you ask for a movie or a show, you can follow it here from search to your library.
          </EmptyState>
        ) : (
          <div className="stack">
            {needs.length > 0 && (
              <Banner tone="warn">
                <strong>{needs.length === 1 ? 'One request is waiting for you.' : `${needs.length} requests are waiting for you.`}</strong> Nothing downloads until
                you approve the suggested torrents below.
              </Banner>
            )}
            {[...needs, ...active].map((j) => (
              <JobCard key={j.id} job={j} />
            ))}
            {finished.length > 0 && (
              <>
                <h3 className="subhead">Finished in the last hour</h3>
                {finished.map((j) => (
                  <JobCard key={j.id} job={j} compact />
                ))}
              </>
            )}
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="h-dl">
        <div className="section-head">
          <h2 id="h-dl">Downloads</h2>
          {downloads.length > 0 && <span className="muted small">{totalSpeed > 0 ? `${formatSpeed(totalSpeed)} in total` : `${downloads.length} in the list`}</span>}
        </div>
        {dls.loading ? (
          <SkeletonRows count={3} height={104} />
        ) : dls.error && !dls.data ? (
          <ErrorState title="Could not load downloads" error={dls.error} onRetry={dls.refetch} />
        ) : (
          <>
            {dls.data?.error && (
              <Banner tone="err" action={<Link to="/settings#torrent-client" className="btn btn-default btn-sm">Open settings</Link>}>
                <strong>The download client is not answering.</strong> {dls.data.error}
              </Banner>
            )}
            {downloads.length === 0 ? (
              !dls.data?.error && (
                <EmptyState icon="download" title="No downloads right now">
                  Downloads appear here by themselves once a request finds a release.
                </EmptyState>
              )
            ) : (
              <ul className="dl-list card">
                {downloads.map((d) => (
                  <DownloadRow key={d.id} d={d} />
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      <section className="section" aria-labelledby="h-feed">
        <div className="section-head">
          <h2 id="h-feed">History</h2>
        </div>
        <Feed />
      </section>
    </div>
  );
}
