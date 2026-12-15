import { useState } from 'react';
import { api } from '../api/client';
import type { Item, LibraryPatch, MediaDetail, Profile, Subtitle } from '../api/types';
import { DownloadRow } from '../components/DownloadRow';
import { Icon } from '../components/icons';
import { JobCard } from '../components/JobCard';
import { Poster } from '../components/Poster';
import { Button, Chip, confirmDialog, CountsBar, ErrorState, LangPicker, Skeleton, Switch } from '../components/ui';
import { episodeCode, formatDay, formatGb, formatSize, langName, resolutionLabel } from '../lib/format';
import { ITEM_STATE, KIND_LABEL, MEDIA_STATUS } from '../lib/labels';
import { invalidate, setQueryData, useQuery } from '../lib/query';
import { Link, navigate } from '../lib/router';
import { errorText, toast } from '../lib/toast';

function profileSummary(p: Profile, perWhat: string): string[] {
  const out: string[] = [];
  if (p.resolutions?.length) out.push(p.resolutions.map((r) => resolutionLabel(r)).join(' or '));
  if (p.targetGb) out.push(`about ${formatGb(p.targetGb)} ${perWhat}`);
  if (p.minGb && p.maxGb) out.push(`${formatGb(p.minGb)} to ${formatGb(p.maxGb)} ${perWhat}`);
  else if (p.maxGb) out.push(`at most ${formatGb(p.maxGb)} ${perWhat}`);
  else if (p.minGb) out.push(`at least ${formatGb(p.minGb)} ${perWhat}`);
  if (p.codec) out.push({ hevc: 'HEVC (H.265)', avc: 'AVC (H.264)', av1: 'AV1' }[p.codec]);
  if (p.mustContain?.length) out.push(`name must include ${p.mustContain.join(', ')}`);
  if (p.mustNotContain?.length) out.push(`never ${p.mustNotContain.join(', ')}`);
  if (p.prefer?.length) out.push(`prefers ${p.prefer.join(', ')}`);
  if (p.minSeeders) out.push(`at least ${p.minSeeders} people sharing`);
  return out;
}

function SubBadges({ subs }: { subs: Subtitle[] }) {
  return (
    <span className="subs">
      {subs.map((s) => {
        const name = langName(s.lang);
        const how = s.source === 'embedded' ? 'inside the video file' : s.source === 'bundled' ? 'came with the download' : 'downloaded';
        return s.state === 'ok' ? (
          <span key={`${s.lang}-${s.source}`} className="sub" title={`${name} subtitles: ${how}`}>
            <Icon name="subtitles" size={12} />
            {name}
          </span>
        ) : (
          <span key={`${s.lang}-${s.source}`} className="sub sub-pending" title={`${name} subtitles: still looking`}>
            <Icon name="clock" size={12} />
            {name}
            <span className="sr-only"> (still looking)</span>
          </span>
        );
      })}
    </span>
  );
}

function fileText(item: Item): string | null {
  if (!item.file) return null;
  return [resolutionLabel(item.file.resolution), item.file.codec?.toUpperCase(), formatSize(item.file.size)].filter(Boolean).join(' · ');
}

function EpisodeRow({ item, anime, onGet, busy }: { item: Item; anime: boolean; onGet: (item: Item) => void; busy: boolean }) {
  const st = ITEM_STATE[item.state];
  return (
    <li className="ep">
      <span className="ep-num" title={episodeCode(item.season, item.episode)}>
        {item.episode}
        {anime && item.absolute !== null && item.absolute !== item.episode && <span className="ep-abs">#{item.absolute}</span>}
      </span>
      <span className="ep-main">
        <span className="ep-title">{item.title ?? `Episode ${item.episode}`}</span>
        <span className="ep-sub">
          <span>{formatDay(item.airDate)}</span>
          {fileText(item) && <span>{fileText(item)}</span>}
        </span>
      </span>
      <SubBadges subs={item.subtitles} />
      <span className="ep-state">
        {item.state === 'missing' ? (
          <Button size="sm" onClick={() => onGet(item)} loading={busy} aria-label={`Get episode ${item.episode}`}>
            Get
          </Button>
        ) : null}
        <Chip tone={st.tone}>{st.text}</Chip>
      </span>
    </li>
  );
}

function SeasonSection({ media, season, defaultOpen, onGet, busyKey }: { media: MediaDetail; season: MediaDetail['seasons'][number]; defaultOpen: boolean; onGet: (body: { seasons?: number[]; itemIds?: number[] }, key: string, what: string) => void; busyKey: string | null }) {
  const [open, setOpen] = useState(defaultOpen);
  const items = season.items;
  const c = { total: items.length, available: 0, downloading: 0, missing: 0 };
  for (const it of items) {
    if (it.state === 'available') c.available++;
    if (it.state === 'downloading') c.downloading++;
    if (it.state === 'missing') c.missing++;
  }
  const name = season.season === 0 ? 'Specials' : `Season ${season.season}`;
  const id = `season-${season.season}`;
  return (
    <section className="season card">
      <div className="season-head">
        <button type="button" className="season-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
          <Icon name="chevron-right" className={open ? 'rot90' : ''} />
          <span className="season-name">{name}</span>
          <span className="season-count">
            {c.available}/{c.total}
          </span>
          <span className="season-bar">
            <CountsBar counts={c} label={`${c.available} of ${c.total} episodes in library`} />
          </span>
        </button>
        {c.missing > 0 && (
          <Button size="sm" icon="download" loading={busyKey === `s${season.season}`} onClick={() => onGet({ seasons: [season.season] }, `s${season.season}`, name)}>
            Get season
          </Button>
        )}
      </div>
      {open && (
        <ul className="eps" id={id}>
          {items.map((it) => (
            <EpisodeRow
              key={it.id}
              item={it}
              anime={media.kind === 'anime'}
              busy={busyKey === `i${it.id}`}
              onGet={(item) => onGet({ itemIds: [item.id] }, `i${item.id}`, episodeCode(item.season, item.episode))}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function DetailSkeleton() {
  return (
    <div className="page" aria-busy="true" aria-label="Loading">
      <div className="detail-head">
        <Skeleton className="detail-poster" h="auto" r={12} />
        <div className="stack" style={{ flex: 1 }}>
          <Skeleton h={28} w="50%" />
          <Skeleton h={14} w="30%" />
          <Skeleton h={64} />
          <Skeleton h={40} w="60%" />
        </div>
      </div>
      <div className="stack">
        <Skeleton h={56} r={12} />
        <Skeleton h={56} r={12} />
      </div>
    </div>
  );
}

export function MediaDetailPage({ id }: { id: number }) {
  const key = `media:${id}`;
  const { data: m, error, loading, refetch } = useQuery<MediaDetail>(key, () => api.media(id), ['library', 'jobs', 'downloads']);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  if (loading) return <DetailSkeleton />;
  if (!m) {
    return (
      <div className="page">
        <Link to="/library" className="back-link">
          <Icon name="arrow-left" size={16} /> Library
        </Link>
        <ErrorState title="Could not open this title" error={error ?? 'It may have been removed.'} onRetry={refetch} />
      </div>
    );
  }

  const isMovie = m.kind === 'movie';
  const c = m.counts;

  const patch = async (p: LibraryPatch, okText: string) => {
    const undo = setQueryData<MediaDetail>(key, (prev) => ({ ...prev, ...p }));
    try {
      const fresh = await api.mediaPatch(id, p);
      setQueryData<MediaDetail>(key, () => fresh);
      toast.ok(okText);
      invalidate('library');
    } catch (e) {
      undo();
      toast.error(errorText(e));
    }
  };

  const get = async (body: { seasons?: number[]; itemIds?: number[] }, busyKey: string, what: string) => {
    setBusy(busyKey);
    try {
      await api.mediaSearch(id, body);
      toast.ok(`Looking for ${m.title}${what ? ` (${what})` : ''}`, { label: 'See progress', run: () => void navigate('/activity') });
      invalidate('library', 'jobs');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const refresh = async () => {
    setBusy('refresh');
    try {
      const fresh = await api.mediaRefresh(id);
      setQueryData<MediaDetail>(key, () => fresh);
      toast.ok('Details and files re-read');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const subsAgain = async (redo: boolean) => {
    try {
      const r = await api.subtitlesFetch(m.id, redo);
      toast.ok(redo ? `Getting different subtitles for ${r.files} file${r.files === 1 ? '' : 's'}` : `Looking for subtitles for ${r.files} file${r.files === 1 ? '' : 's'}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const remove = async () => {
    const hasFiles = c.available > 0;
    const { ok, checked } = await confirmDialog({
      title: `Remove ${m.title}?`,
      body: 'It disappears from your library, and ultiarr stops tracking it and cancels its downloads.',
      confirmLabel: 'Remove',
      danger: true,
      checkbox: {
        label: 'Also delete all its media from disk',
        help: hasFiles
          ? `Deletes ${isMovie ? 'the movie file' : `${c.available} episode${c.available === 1 ? '' : 's'}`}, subtitles and its whole folder. This cannot be undone. Leave off to keep the files.`
          : 'Nothing is in the library yet, but this also clears its folder if one exists. This cannot be undone.',
      },
    });
    if (!ok) return;
    setBusy('remove');
    try {
      await api.mediaDelete(id, checked);
      toast.ok(checked ? `${m.title} and all its media were removed` : `${m.title} was removed. Its files were kept.`);
      invalidate('library', 'jobs', 'downloads');
      void navigate('/library', { replace: true });
    } catch (e) {
      toast.error(errorText(e));
      setBusy(null);
    }
  };

  const summary = profileSummary(m.profile ?? {}, isMovie ? '' : 'per episode').map((s) => s.trim());
  const firstIncomplete = m.seasons.find((s) => s.season !== 0 && s.items.some((i) => i.state !== 'available'));
  const openSeason = firstIncomplete?.season ?? m.seasons[m.seasons.length - 1]?.season;
  const movieItem = isMovie ? m.seasons[0]?.items[0] : undefined;
  const overviewLong = (m.overview?.length ?? 0) > 260;

  return (
    <div className="page">
      <Link to="/library" className="back-link">
        <Icon name="arrow-left" size={16} /> Library
      </Link>

      <header className="detail-head">
        <Poster src={m.poster} title={m.title} kind={m.kind} className="detail-poster" />
        <div className="detail-info">
          <h1>{m.title}</h1>
          <div className="detail-meta">
            {m.year && <span>{m.year}</span>}
            <span>{KIND_LABEL[m.kind]}</span>
            {m.status && <Chip tone={m.status === 'continuing' ? 'accent' : 'neutral'}>{MEDIA_STATUS[m.status]}</Chip>}
            {!isMovie && (
              <span>
                {c.available} of {c.total} episodes in library
              </span>
            )}
          </div>
          {m.overview ? (
            <p className={`detail-overview${overviewLong && !expanded ? ' clamp' : ''}`}>
              {m.overview}
              {overviewLong && (
                <>
                  {' '}
                  <button type="button" className="link-btn" onClick={() => setExpanded((x) => !x)}>
                    {expanded ? 'Show less' : 'Show more'}
                  </button>
                </>
              )}
            </p>
          ) : (
            <p className="detail-overview muted">No description available.</p>
          )}

          <div className="detail-actions">
            {c.missing > 0 ? (
              <Button variant="primary" icon="download" loading={busy === 'all'} onClick={() => get({}, 'all', '')}>
                {isMovie ? 'Get this movie' : `Get ${c.missing} missing`}
              </Button>
            ) : (
              <span className="all-here">
                <Icon name="check-circle" size={16} />
                {c.available >= c.total ? 'Everything is in your library' : c.wanted + c.downloading > 0 ? 'Nothing missing. The rest is on its way' : 'Nothing missing. The rest is not out yet'}
              </span>
            )}
            <Button icon="refresh" loading={busy === 'refresh'} onClick={refresh}>
              Refresh
            </Button>
            <Button variant="ghost" className="btn-danger-text" icon="trash" loading={busy === 'remove'} onClick={remove}>
              Remove
            </Button>
          </div>
        </div>
      </header>

      <section className="card detail-settings" aria-label="Options for this title">
        <div className="detail-setting">
          <Switch
            checked={m.tracked}
            onChange={(v) => patch({ tracked: v }, v ? `Tracking ${m.title}` : `Stopped tracking ${m.title}`)}
            label={isMovie ? 'Download when released' : 'Keep up with new episodes'}
            description={isMovie ? 'If it is not out yet, it downloads when it is.' : 'New episodes download by themselves when they air.'}
          />
          {!isMovie && m.tracked && (
            <div className="field field-inline">
              <label htmlFor="track-scope" className="label">
                Which episodes
              </label>
              <select id="track-scope" className="select select-sm" value={m.trackScope} onChange={(e) => patch({ trackScope: e.target.value as 'all' | 'future' }, 'Saved')}>
                <option value="all">All episodes, old and new</option>
                <option value="future">Only episodes that air from now on</option>
              </select>
            </div>
          )}
        </div>
        <div className="detail-setting">
          <span className="label">Subtitles</span>
          <LangPicker value={m.subtitleLangs} onChange={(v) => patch({ subtitleLangs: v }, v.length ? `Subtitles: ${v.map(langName).join(', ')}` : 'No subtitles will be fetched')} />
          <span className="help">{m.subtitleLangs.length ? 'Fetched and checked for every file.' : 'None chosen.'}</span>
          {m.subtitleLangs.length > 0 && c.available > 0 && (
            <span className="detail-sub-actions">
              <Button variant="ghost" icon="refresh" onClick={() => void subsAgain(false)}>
                Look again now
              </Button>
              <Button variant="ghost" icon="subtitles" onClick={() => void subsAgain(true)}>
                Get different ones
              </Button>
            </span>
          )}
        </div>
        <div className="detail-setting">
          <span className="label">Quality</span>
          <p className="detail-profile">{summary.length ? summary.join(' · ') : 'Any quality. The best available copy is picked.'}</p>
          {m.path && (
            <p className="help path" title={m.path}>
              <Icon name="folder" size={14} /> {m.path}
            </p>
          )}
        </div>
      </section>

      {(m.jobs.length > 0 || m.downloads.length > 0) && (
        <section className="section">
          <h2>Happening now</h2>
          <div className="stack">
            {m.jobs.map((j) => (
              <JobCard key={j.id} job={j} compact />
            ))}
          </div>
          {m.downloads.length > 0 && (
            <ul className="dl-list card">
              {m.downloads.map((d) => (
                <DownloadRow key={d.id} d={d} showTitle={false} />
              ))}
            </ul>
          )}
        </section>
      )}

      {isMovie ? (
        <section className="section">
          <h2>File</h2>
          {movieItem ? (
            <div className="card movie-file">
              <div className="movie-file-row">
                <Chip tone={ITEM_STATE[movieItem.state].tone}>{ITEM_STATE[movieItem.state].text}</Chip>
                {fileText(movieItem) && <span>{fileText(movieItem)}</span>}
                <SubBadges subs={movieItem.subtitles} />
              </div>
              <p className="muted">
                {movieItem.state === 'available'
                  ? null
                  : movieItem.state === 'unaired'
                    ? `Release date: ${formatDay(movieItem.airDate)}. ${m.tracked ? 'It will download by itself.' : 'Turn on “Download when released” to get it automatically.'}`
                    : movieItem.state === 'missing'
                      ? 'Not in your library. Use “Get this movie” above.'
                      : movieItem.state === 'wanted'
                        ? 'Looking for a good copy.'
                        : 'On its way.'}
              </p>
              {movieItem.file && (
                <p className="help path" title={movieItem.file.path}>
                  <Icon name="folder" size={14} /> {movieItem.file.path}
                </p>
              )}
            </div>
          ) : (
            <p className="muted">No file information yet. Try Refresh.</p>
          )}
        </section>
      ) : (
        <section className="section">
          <h2>Episodes</h2>
          {m.seasons.length === 0 ? (
            <p className="muted">No episode list yet. Try Refresh.</p>
          ) : (
            <div className="stack">
              {[...m.seasons]
                .sort((a, b) => (a.season === 0 ? 1 : b.season === 0 ? -1 : a.season - b.season))
                .map((s) => (
                  <SeasonSection key={s.season} media={m} season={s} defaultOpen={s.season === openSeason || m.seasons.length === 1} onGet={get} busyKey={busy} />
                ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
