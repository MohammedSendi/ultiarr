import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { Kind, LookupResult, RequestItem, Settings } from '../api/types';
import { Icon } from '../components/icons';
import { Poster } from '../components/Poster';
import { Banner, Button, Chip, Dialog, EmptyState, ErrorState, LangPicker, Segmented, Skeleton, Switch } from '../components/ui';
import { KIND_LABEL } from '../lib/labels';
import { invalidate, useQuery } from '../lib/query';
import { Link, navigate } from '../lib/router';
import { errorText, toast } from '../lib/toast';

/** "1, 3-5" → [1,3,4,5]; null when the text is not a list of season numbers. */
function parseSeasons(text: string): number[] | null {
  const out = new Set<number>();
  for (const part of text.split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d{1,3})(?:\s*[-–]\s*(\d{1,3}))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (b < a || b - a > 100) return null;
    for (let i = a; i <= b; i++) out.add(i);
  }
  return out.size ? [...out].sort((x, y) => x - y) : null;
}

type KindFilter = '' | Kind;

export function AddDialog({ onClose, initialQuery = '' }: { onClose: () => void; initialQuery?: string }) {
  const [q, setQ] = useState(initialQuery);
  const [kind, setKind] = useState<KindFilter>('');
  const [results, setResults] = useState<LookupResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [picked, setPicked] = useState<LookupResult | null>(null);

  const [scope, setScope] = useState<'all' | 'seasons'>('all');
  const [seasonsText, setSeasonsText] = useState('');
  const [track, setTrack] = useState(true);
  const [auto, setAuto] = useState(false);
  const [langs, setLangs] = useState<string[] | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const settings = useQuery<Settings>('settings', () => api.settings(), ['settings']);
  const defaultLangs = Array.isArray(settings.data?.values.subtitleLangs) ? (settings.data!.values.subtitleLangs as string[]) : [];
  const subtitleLangs = langs ?? defaultLangs;

  const seq = useRef(0);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setResults(null);
      setSearching(false);
      setSearchError(null);
      return;
    }
    setSearching(true);
    setSearchError(null);
    const mine = ++seq.current;
    const t = window.setTimeout(async () => {
      try {
        const r = await api.lookup(term, kind || undefined);
        if (mine === seq.current) setResults(r.results);
      } catch (e) {
        if (mine === seq.current) setSearchError(errorText(e));
      } finally {
        if (mine === seq.current) setSearching(false);
      }
    }, 300);
    return () => window.clearTimeout(t);
  }, [q, kind, attempt]);

  const pick = (r: LookupResult) => {
    setPicked(r);
    setScope('all');
    setSeasonsText('');
    setTrack(r.kind !== 'movie');
    setSubmitError(null);
  };

  const seasons = scope === 'seasons' ? parseSeasons(seasonsText) : null;
  const seasonsInvalid = scope === 'seasons' && seasonsText.trim() !== '' && !seasons;
  const canSubmit = picked !== null && (picked.kind === 'movie' || scope === 'all' || seasons !== null);

  const submit = async () => {
    if (!picked || !canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    const item: RequestItem = { ref: picked.ref, track, subtitles: subtitleLangs, ...(auto ? { auto: true } : {}) };
    if (picked.kind !== 'movie' && scope === 'seasons' && seasons) item.seasons = seasons;
    try {
      const { results: res } = await api.request([item]);
      const r = res[0];
      if (!r || !r.ok) {
        setSubmitError(r?.message ?? 'The request was not accepted.');
        return;
      }
      invalidate('library', 'jobs');
      const mediaId = r.mediaId;
      toast.ok(`${r.title}: ${r.message}`, mediaId ? { label: 'Open', run: () => void navigate(`/library/${mediaId}`) } : undefined);
      onClose();
    } catch (e) {
      setSubmitError(errorText(e));
    } finally {
      setSubmitting(false);
    }
  };

  const isSeries = picked && picked.kind !== 'movie';

  return (
    <Dialog
      title={picked ? 'Add to your library' : 'Add a movie or show'}
      onClose={onClose}
      busy={submitting}
      wide
      footer={
        picked ? (
          <>
            <Button onClick={() => setPicked(null)} disabled={submitting} icon="arrow-left">
              Back
            </Button>
            <Button variant="primary" onClick={submit} loading={submitting} disabled={!canSubmit}>
              {picked.kind === 'movie' ? 'Get this movie' : scope === 'all' ? 'Get the whole series' : 'Get these seasons'}
            </Button>
          </>
        ) : undefined
      }
    >
      {!picked && (
        <div className="add-search">
          <div className="search-field">
            <Icon name="search" />
            <label htmlFor="add-q" className="sr-only">
              Title to look for
            </label>
            <input id="add-q" data-autofocus type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a title, for example Arcane" autoComplete="off" />
            {searching && <span className="spinner" aria-hidden="true" />}
          </div>
          <Segmented<KindFilter>
            label="Type"
            value={kind}
            onChange={setKind}
            options={[
              { value: '', label: 'Any' },
              { value: 'movie', label: 'Movies' },
              { value: 'show', label: 'TV' },
              { value: 'anime', label: 'Anime' },
            ]}
          />
          <div className="add-results" aria-live="polite" aria-busy={searching}>
            {searchError ? (
              <ErrorState title="The search did not work" error={searchError} onRetry={() => setAttempt((a) => a + 1)} />
            ) : results === null ? (
              searching ? (
                <div className="stack">
                  {[0, 1, 2].map((i) => (
                    <Skeleton key={i} h={84} r={12} />
                  ))}
                </div>
              ) : (
                <EmptyState icon="search" title="Search by title">
                  Type at least two letters. You can add movies, TV shows and anime.
                </EmptyState>
              )
            ) : results.length === 0 ? (
              <EmptyState icon="search" title={`Nothing found for “${q.trim()}”`}>
                Check the spelling, try the original title, or switch the type above.
              </EmptyState>
            ) : (
              <ul className="result-list">
                {results.map((r) => (
                  <li key={r.ref}>
                    <button type="button" className="result" onClick={() => pick(r)}>
                      <Poster src={r.poster} title={r.title} kind={r.kind} className="poster-sm" />
                      <span className="result-main">
                        <span className="result-title">
                          {r.title} {r.year && <span className="muted">({r.year})</span>}
                        </span>
                        <span className="result-chips">
                          <Chip>{KIND_LABEL[r.kind]}</Chip>
                          {r.inLibrary !== null && (
                            <Chip tone="ok" icon="check">
                              In your library
                            </Chip>
                          )}
                        </span>
                        {r.overview && <span className="result-overview">{r.overview}</span>}
                      </span>
                      <Icon name="chevron-right" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {picked && (
        <div className="add-options">
          <div className="picked">
            <Poster src={picked.poster} title={picked.title} kind={picked.kind} className="poster-sm" />
            <div className="result-main">
              <span className="result-title">
                {picked.title} {picked.year && <span className="muted">({picked.year})</span>}
              </span>
              <span className="result-chips">
                <Chip>{KIND_LABEL[picked.kind]}</Chip>
              </span>
              {picked.inLibrary !== null && (
                <span className="small muted">
                  Already in your library. Only what is missing will be downloaded.{' '}
                  <Link to={`/library/${picked.inLibrary}`} onClick={onClose}>
                    Open it
                  </Link>
                </span>
              )}
            </div>
          </div>

          {isSeries && (
            <fieldset className="field">
              <legend className="label">What to get</legend>
              <div className="radio-cards">
                <label className={`radio-card${scope === 'all' ? ' radio-card-on' : ''}`}>
                  <input type="radio" name="scope" checked={scope === 'all'} onChange={() => setScope('all')} />
                  <span>
                    <span className="radio-card-title">Whole series</span>
                    <span className="help">Every season that is out</span>
                  </span>
                </label>
                <label className={`radio-card${scope === 'seasons' ? ' radio-card-on' : ''}`}>
                  <input type="radio" name="scope" checked={scope === 'seasons'} onChange={() => setScope('seasons')} />
                  <span>
                    <span className="radio-card-title">Only some seasons</span>
                    <span className="help">Pick which ones</span>
                  </span>
                </label>
              </div>
              {scope === 'seasons' && (
                <div className="field field-nested">
                  <label htmlFor="add-seasons" className="label">
                    Season numbers
                  </label>
                  <input
                    id="add-seasons"
                    className="input"
                    inputMode="numeric"
                    value={seasonsText}
                    onChange={(e) => setSeasonsText(e.target.value)}
                    placeholder="For example 1, 3-4"
                    aria-invalid={seasonsInvalid || undefined}
                    aria-describedby="add-seasons-help"
                    autoFocus
                  />
                  <span id="add-seasons-help" className={`help${seasonsInvalid ? ' help-err' : ''}`}>
                    {seasonsInvalid ? 'Use numbers separated by commas, or a range like 2-4.' : 'Separate with commas. Ranges like 2-4 work too.'}
                  </span>
                </div>
              )}
            </fieldset>
          )}

          <Switch
            checked={track}
            onChange={setTrack}
            label={picked.kind === 'movie' ? 'Wait for it if it is not out yet' : 'Keep up with new episodes'}
            description={picked.kind === 'movie' ? 'If the movie has not been released, it downloads when it is.' : 'New episodes download by themselves when they air.'}
          />

          <Switch
            checked={auto}
            onChange={setAuto}
            label="Download automatically"
            description="Off: you see the suggested torrents first and nothing downloads until you approve. On: it starts by itself."
          />

          <div className="field">
            <span className="label">Subtitles</span>
            <LangPicker value={subtitleLangs} onChange={setLangs} label="Add a subtitle language" />
            <span className="help">{subtitleLangs.length ? 'Fetched and checked after each file arrives.' : 'None. Add a language if you want subtitles.'}</span>
          </div>

          <p className="help add-profile-note">
            Quality follows your default in <Link to="/settings#quality" onClick={onClose}>Settings → Quality</Link>. For one-off wishes like “about 2 GB an
            episode”, ask in chat instead.
          </p>

          {submitError && <Banner tone="err">{submitError}</Banner>}
        </div>
      )}
    </Dialog>
  );
}
