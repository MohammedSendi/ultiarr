import { useMemo, useState } from 'react';
import { api } from '../api/client';
import type { Kind, MediaSummary } from '../api/types';
import { Icon } from '../components/icons';
import { Poster } from '../components/Poster';
import { Button, CountsBar, EmptyState, ErrorState, Segmented, Skeleton } from '../components/ui';
import { countsLabel, KIND_LABEL } from '../lib/labels';
import { useQuery } from '../lib/query';
import { Link } from '../lib/router';
import { AddDialog } from './AddDialog';

export const LIBRARY_KEY = 'library:list';
type Tab = 'all' | Kind;
type Sort = 'added' | 'title' | 'progress';

function MediaCard({ m }: { m: MediaSummary }) {
  const c = m.counts;
  const label = countsLabel(m.kind, c);
  const complete = c.available >= c.total - c.unaired && c.available > 0;
  const aria = `${m.title}${m.year ? `, ${m.year}` : ''}, ${KIND_LABEL[m.kind]}, ${m.kind === 'movie' ? label : `${c.available} of ${c.total} episodes in library`}${m.tracked ? ', tracked' : ''}${c.downloading ? ', downloading' : ''}`;
  return (
    <Link to={`/library/${m.id}`} className="media-card" aria-label={aria}>
      <div className="media-card-poster">
        <Poster src={m.poster} title={m.title} kind={m.kind} />
        <div className="media-card-badges">
          {m.tracked && (
            <span className="badge" title="Tracked: new releases download by themselves">
              <Icon name="bell" size={12} /> Tracked
            </span>
          )}
          {c.downloading > 0 && (
            <span className="badge badge-accent" title="Downloading now">
              <Icon name="download" size={12} /> Downloading
            </span>
          )}
        </div>
      </div>
      <div className="media-card-body">
        <span className="media-card-title">{m.title}</span>
        <span className="media-card-meta">
          <span>{m.year ?? 'No year'}</span>
          <span className={complete ? 'media-card-count ok' : 'media-card-count'}>{label}</span>
        </span>
        <CountsBar counts={c} label={`${c.available} of ${c.total} in library`} />
      </div>
    </Link>
  );
}

function GridSkeleton() {
  return (
    <div className="media-grid" aria-busy="true" aria-label="Loading your library">
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i} className="media-card media-card-skeleton">
          <Skeleton h="auto" r={12} className="skeleton-poster" />
          <Skeleton h={14} w="80%" />
          <Skeleton h={12} w="45%" />
        </div>
      ))}
    </div>
  );
}

export function LibraryPage() {
  const { data, error, loading, refetch } = useQuery(LIBRARY_KEY, () => api.library().then((r) => r.items), ['library']);
  const [tab, setTab] = useState<Tab>('all');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<Sort>('added');
  const [adding, setAdding] = useState<string | null>(null);

  const counts = useMemo(() => {
    const c = { all: 0, movie: 0, show: 0, anime: 0 };
    for (const m of data ?? []) {
      c.all++;
      c[m.kind]++;
    }
    return c;
  }, [data]);

  const items = useMemo(() => {
    const term = q.trim().toLowerCase();
    const list = (data ?? []).filter((m) => (tab === 'all' || m.kind === tab) && (!term || m.title.toLowerCase().includes(term)));
    const ratio = (m: MediaSummary) => (m.counts.total ? m.counts.available / m.counts.total : 0);
    return [...list].sort((a, b) => (sort === 'title' ? a.title.localeCompare(b.title) : sort === 'progress' ? ratio(a) - ratio(b) : b.addedAt - a.addedAt));
  }, [data, tab, q, sort]);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Library</h1>
          <p className="muted">{data ? `${counts.all} ${counts.all === 1 ? 'title' : 'titles'}` : 'Your movies, shows and anime'}</p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => setAdding('')}>
          Add
        </Button>
      </header>

      <div className="toolbar">
        <Segmented<Tab>
          label="Filter by type"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'all', label: 'All', count: data ? counts.all : undefined },
            { value: 'movie', label: 'Movies', count: data ? counts.movie : undefined },
            { value: 'show', label: 'TV', count: data ? counts.show : undefined },
            { value: 'anime', label: 'Anime', count: data ? counts.anime : undefined },
          ]}
        />
        <span className="spacer" />
        <div className="search-field search-field-sm">
          <Icon name="search" size={16} />
          <label htmlFor="lib-q" className="sr-only">
            Search your library
          </label>
          <input id="lib-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search your library" />
        </div>
        <label className="sr-only" htmlFor="lib-sort">
          Sort by
        </label>
        <select id="lib-sort" className="select select-sm" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          <option value="added">Recently added</option>
          <option value="title">Title A to Z</option>
          <option value="progress">Least complete first</option>
        </select>
      </div>

      {loading ? (
        <GridSkeleton />
      ) : error && !data ? (
        <ErrorState title="Could not load your library" error={error} onRetry={refetch} />
      ) : (data ?? []).length === 0 ? (
        <EmptyState
          icon="library"
          title="Your library is empty"
          action={
            <Button variant="primary" icon="plus" onClick={() => setAdding('')}>
              Add your first title
            </Button>
          }
        >
          Add a movie or show here, or just ask for it in <Link to="/">chat</Link>.
        </EmptyState>
      ) : items.length === 0 ? (
        <EmptyState
          icon="search"
          title={q.trim() ? `Nothing in your library matches “${q.trim()}”` : `No ${tab === 'movie' ? 'movies' : tab === 'show' ? 'TV shows' : 'anime'} yet`}
          action={
            <div className="row">
              {q.trim() && <Button onClick={() => setQ('')}>Clear search</Button>}
              <Button variant="primary" icon="plus" onClick={() => setAdding(q.trim())}>
                {q.trim() ? `Look for “${q.trim()}” to add` : 'Add one'}
              </Button>
            </div>
          }
        >
          {q.trim() ? 'It may not be in your library yet.' : 'Add one and it will show up here.'}
        </EmptyState>
      ) : (
        <div className="media-grid">
          {items.map((m) => (
            <MediaCard key={m.id} m={m} />
          ))}
        </div>
      )}

      {adding !== null && <AddDialog initialQuery={adding} onClose={() => setAdding(null)} />}
    </div>
  );
}
