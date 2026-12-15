/**
 * Metadata: what a title is and which episodes exist. TMDB when a key is set, otherwise
 * keyless sources (TVmaze for series, Cinemeta/IMDb for movies), so the app works out of the box.
 */
import { settings } from '../config.js';
import { cacheGet, cacheSet } from '../db.js';
import { getJson, mapLimit, norm } from '../util.js';

export type Kind = 'movie' | 'show' | 'anime';

export interface MetaHit {
  ref: string;
  kind: Kind;
  title: string;
  year: number | null;
  poster: string | null;
  overview: string | null;
}

export interface MetaItem { season: number; episode: number; title: string | null; airDate: string | null }

export interface MetaDetail extends MetaHit {
  aliases: string[];
  status: 'continuing' | 'ended' | 'released' | 'upcoming' | null;
  runtime: number | null;
  ids: { tmdb?: number; imdb?: string; tvdb?: number; tvmaze?: number };
  items: MetaItem[];
}

const HOUR = 3600_000;

async function cached<T>(key: string, maxAgeMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cacheGet<T>(key, maxAgeMs);
  if (hit !== undefined) return hit;
  const value = await load();
  cacheSet(key, value);
  return value;
}

const strip = (html: string | null | undefined) => (html ? html.replace(/<[^>]+>/g, '').trim() : null);
const yearOf = (d: string | null | undefined) => (d && /^\d{4}/.test(d) ? Number(d.slice(0, 4)) : null);

// ---------------------------------------------------------------- TVmaze (series, no key)

const TVMAZE = 'https://api.tvmaze.com';
const isAnimeTvmaze = (s: any) =>
  (s.genres ?? []).includes('Anime') || (s.type === 'Animation' && s.language === 'Japanese');

function tvmazeHit(s: any): MetaHit & { imdb?: string } {
  return {
    imdb: s.externals?.imdb ?? undefined,
    ref: `tvmaze:${s.id}`,
    kind: isAnimeTvmaze(s) ? 'anime' : 'show',
    title: s.name,
    year: yearOf(s.premiered),
    poster: s.image?.medium?.replace(/^http:/, 'https:') ?? null,
    overview: strip(s.summary),
  };
}

async function tvmazeSearch(q: string): Promise<(MetaHit & { imdb?: string })[]> {
  const res = await cached(`tvmaze:search:${norm(q)}`, 6 * HOUR, () => getJson<any[]>(`${TVMAZE}/search/shows`, { query: { q } }));
  return res.map((r) => tvmazeHit(r.show));
}

async function tvmazeDetail(id: string, fresh: boolean): Promise<MetaDetail> {
  const s = await cached(`tvmaze:show:${id}`, fresh ? 0 : 6 * HOUR, () =>
    getJson<any>(`${TVMAZE}/shows/${id}?embed[]=episodes&embed[]=akas`),
  );
  let items: MetaItem[] = (s._embedded?.episodes ?? [])
    .filter((e: any) => typeof e.number === 'number' && e.season >= 1)
    .map((e: any) => ({ season: e.season, episode: e.number, title: e.name ?? null, airDate: e.airdate || null }));
  // Long-running shows listed by year ("season 1999"): flatten to one season in running order,
  // which is how their releases are numbered.
  if (items.some((i) => i.season >= 1900)) {
    items = items
      .sort((a, b) => a.season - b.season || a.episode - b.episode)
      .map((i, n) => ({ ...i, season: 1, episode: n + 1 }));
  }
  const { imdb: _imdb, ...hit } = tvmazeHit(s);
  const akas: string[] = (s._embedded?.akas ?? []).map((a: any) => a.name).filter((n: any) => typeof n === 'string' && /^[\x20-\x7e]+$/.test(n));
  return {
    ...hit,
    aliases: [...new Set(akas)].slice(0, 8),
    status: s.status === 'Ended' ? 'ended' : s.status === 'Running' ? 'continuing' : s.status === 'To Be Determined' ? 'continuing' : 'upcoming',
    runtime: s.averageRuntime ?? s.runtime ?? null,
    ids: { tvmaze: s.id, imdb: s.externals?.imdb ?? undefined, tvdb: s.externals?.thetvdb ?? undefined },
    items,
  };
}

// ---------------------------------------------------------------- Cinemeta + IMDb suggestions (movies, no key)

const CINEMETA = 'https://v3-cinemeta.strem.io';

/** IMDb's title suggestions: best-known first across movies and series. Gives movie hits and a popularity order. */
async function imdbSuggest(q: string): Promise<{ id: string; title: string; year: number | null; type: string; poster: string | null }[]> {
  return cached(`imdb:suggest:${norm(q)}`, 6 * HOUR, async () => {
    const first = norm(q).charAt(0) || 'x';
    const sug = await getJson<any>(`https://v3.sg.media-imdb.com/suggestion/${first}/${encodeURIComponent(q)}.json`, { timeoutMs: 10000 });
    return (sug?.d ?? [])
      .filter((d: any) => /^tt\d+$/.test(d.id) && d.qid)
      .map((d: any) => ({ id: d.id, title: d.l, year: d.y ?? null, type: d.qid, poster: d.i?.imageUrl ?? null }));
  });
}

async function cinemetaSearch(q: string): Promise<MetaHit[]> {
  const res = await cached(`cinemeta:search:${norm(q)}`, 6 * HOUR, () =>
    getJson<any>(`${CINEMETA}/catalog/movie/top/search=${encodeURIComponent(q)}.json`),
  );
  return (res?.metas ?? []).slice(0, 10).map((m: any) => ({
    ref: `imdb:${m.id}`, kind: 'movie' as Kind, title: m.name, year: yearOf(m.releaseInfo), poster: m.poster ?? null, overview: null,
  }));
}

async function keylessSearch(q: string, kind?: Kind): Promise<MetaHit[]> {
  const [sug, shows] = await Promise.all([
    imdbSuggest(q).catch(() => []),
    kind === 'movie' ? Promise.resolve([]) : tvmazeSearch(q).catch(() => []),
  ]);
  let movies: MetaHit[] = sug
    .filter((d) => ['movie', 'tvMovie', 'short', 'video'].includes(d.type))
    .map((d) => ({ ref: `imdb:${d.id}`, kind: 'movie' as Kind, title: d.title, year: d.year, poster: d.poster, overview: null }));
  if (!movies.length && kind !== 'show' && kind !== 'anime') movies = await cinemetaSearch(q).catch(() => []);
  const rank = new Map(sug.map((d, i) => [d.id, i]));
  const ranked = [
    ...shows.map(({ imdb, ...h }, i) => ({ h: h as MetaHit, r: (imdb !== undefined ? rank.get(imdb) : undefined) ?? 20 + i })),
    ...(kind === 'show' || kind === 'anime' ? [] : movies.map((h, i) => ({ h, r: rank.get(h.ref.slice(5)) ?? 20 + i }))),
  ];
  return ranked.sort((a, b) => a.r - b.r).map((x) => x.h);
}

async function cinemetaMovie(imdb: string, fresh: boolean): Promise<MetaDetail> {
  const res = await cached(`cinemeta:movie:${imdb}`, fresh ? 0 : 24 * HOUR, () => getJson<any>(`${CINEMETA}/meta/movie/${imdb}.json`));
  const m = res?.meta;
  if (!m?.name) throw new Error(`No details found for ${imdb}`);
  const released: string | null = m.released ? String(m.released).slice(0, 10) : null;
  const year = yearOf(m.releaseInfo) ?? yearOf(released);
  const isAnime = (m.genre ?? []).includes('Animation') && /japan/i.test(m.country ?? '');
  return {
    ref: `imdb:${imdb}`,
    kind: isAnime ? 'anime' : 'movie',
    title: m.name,
    year,
    poster: m.poster ?? null,
    overview: m.description ?? null,
    aliases: [],
    status: released && released > new Date().toISOString().slice(0, 10) ? 'upcoming' : 'released',
    runtime: m.runtime ? parseInt(m.runtime, 10) || null : null,
    ids: { imdb, tmdb: m.moviedb_id ?? undefined },
    items: [{ season: 0, episode: 0, title: m.name, airDate: released ?? (year ? `${year}-01-01` : null) }],
  };
}

// ---------------------------------------------------------------- TMDB (optional key)

const TMDB = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/w342';

function tmdbGet<T = any>(path: string, query: Record<string, string | number> = {}): Promise<T> {
  const key = settings().tmdbApiKey;
  const bearer = key.length > 40;
  return getJson<T>(`${TMDB}${path}`, {
    query: bearer ? query : { ...query, api_key: key },
    headers: bearer ? { authorization: `Bearer ${key}` } : {},
  });
}

export async function tmdbCheck(key: string): Promise<void> {
  const bearer = key.length > 40;
  await getJson(`${TMDB}/configuration`, { query: bearer ? {} : { api_key: key }, headers: bearer ? { authorization: `Bearer ${key}` } : {} });
}

const tmdbIsAnime = (r: any) =>
  (r.genre_ids ?? (r.genres ?? []).map((g: any) => g.id)).includes(16) && r.original_language === 'ja';

async function tmdbSearch(q: string, kind?: Kind): Promise<MetaHit[]> {
  const res = await cached(`tmdb:search:${norm(q)}`, 6 * HOUR, () => tmdbGet<any>('/search/multi', { query: q }));
  const hits: MetaHit[] = [];
  for (const r of res.results ?? []) {
    if (r.media_type !== 'tv' && r.media_type !== 'movie') continue;
    const tv = r.media_type === 'tv';
    hits.push({
      ref: `tmdb:${r.media_type}:${r.id}`,
      kind: tmdbIsAnime(r) ? 'anime' : tv ? 'show' : 'movie',
      title: tv ? r.name : r.title,
      year: yearOf(tv ? r.first_air_date : r.release_date),
      poster: r.poster_path ? IMG + r.poster_path : null,
      overview: r.overview || null,
    });
  }
  void kind;
  return hits;
}

async function tmdbDetail(type: 'tv' | 'movie', id: string, fresh: boolean): Promise<MetaDetail> {
  const maxAge = fresh ? 0 : 6 * HOUR;
  if (type === 'movie') {
    const m = await cached(`tmdb:movie:${id}`, maxAge, () =>
      tmdbGet<any>(`/movie/${id}`, { append_to_response: 'external_ids,alternative_titles,release_dates' }),
    );
    const want = { cinema: [3, 2], digital: [4], physical: [5] }[settings().movieRelease];
    const dates: { type: number; release_date: string }[] = (m.release_dates?.results ?? []).flatMap((r: any) => r.release_dates ?? []);
    const pick = dates.filter((d) => want.includes(d.type)).map((d) => d.release_date.slice(0, 10)).sort()[0];
    // No digital/physical date known yet: assume about 45 days after cinemas.
    const fallback = m.release_date
      ? settings().movieRelease === 'cinema' ? m.release_date : new Date(Date.parse(m.release_date) + 45 * 86400_000).toISOString().slice(0, 10)
      : null;
    const airDate = pick ?? fallback;
    return {
      ref: `tmdb:movie:${id}`,
      kind: tmdbIsAnime(m) ? 'anime' : 'movie',
      title: m.title,
      year: yearOf(m.release_date),
      poster: m.poster_path ? IMG + m.poster_path : null,
      overview: m.overview || null,
      aliases: aliasList(m.original_title, m.alternative_titles?.titles),
      status: m.status === 'Released' ? 'released' : 'upcoming',
      runtime: m.runtime || null,
      ids: { tmdb: m.id, imdb: m.external_ids?.imdb_id || m.imdb_id || undefined },
      items: [{ season: 0, episode: 0, title: m.title, airDate }],
    };
  }
  const s = await cached(`tmdb:tv:${id}`, maxAge, () =>
    tmdbGet<any>(`/tv/${id}`, { append_to_response: 'external_ids,alternative_titles' }),
  );
  const seasonNumbers: number[] = (s.seasons ?? []).map((x: any) => x.season_number).filter((n: number) => n >= 1);
  const chunks: number[][] = [];
  for (let i = 0; i < seasonNumbers.length; i += 20) chunks.push(seasonNumbers.slice(i, i + 20));
  const parts = await mapLimit(chunks, 2, (chunk) =>
    cached(`tmdb:tv:${id}:seasons:${chunk.join(',')}`, maxAge, () =>
      tmdbGet<any>(`/tv/${id}`, { append_to_response: chunk.map((n) => `season/${n}`).join(',') }),
    ),
  );
  const items: MetaItem[] = [];
  for (const part of parts) {
    for (const [k, v] of Object.entries<any>(part)) {
      if (!k.startsWith('season/')) continue;
      for (const e of v.episodes ?? []) {
        items.push({ season: e.season_number, episode: e.episode_number, title: e.name ?? null, airDate: e.air_date || null });
      }
    }
  }
  return {
    ref: `tmdb:tv:${id}`,
    kind: tmdbIsAnime(s) ? 'anime' : 'show',
    title: s.name,
    year: yearOf(s.first_air_date),
    poster: s.poster_path ? IMG + s.poster_path : null,
    overview: s.overview || null,
    aliases: aliasList(s.original_name, s.alternative_titles?.results),
    status: s.status === 'Ended' || s.status === 'Canceled' ? 'ended' : s.in_production || s.status === 'Returning Series' ? 'continuing' : 'upcoming',
    runtime: s.episode_run_time?.[0] ?? null,
    ids: { tmdb: s.id, imdb: s.external_ids?.imdb_id || undefined, tvdb: s.external_ids?.tvdb_id || undefined },
    items,
  };
}

function aliasList(original: string | undefined, alts: { title: string; iso_3166_1?: string }[] | undefined): string[] {
  const keep = (alts ?? []).filter((a) => ['US', 'GB', 'JP', ''].includes(a.iso_3166_1 ?? '')).map((a) => a.title);
  return [...new Set([original, ...keep].filter((x): x is string => !!x && /[a-z]/i.test(x)))].slice(0, 12);
}

// ---------------------------------------------------------------- public API

export const usingTmdb = () => !!settings().tmdbApiKey;

export async function search(q: string, kind?: Kind): Promise<MetaHit[]> {
  q = q.trim();
  if (!q) return [];
  let hits: MetaHit[] = usingTmdb() ? await tmdbSearch(q, kind) : await keylessSearch(q, kind);
  if (kind === 'movie') hits = hits.filter((h) => h.ref.includes('movie') || h.ref.startsWith('imdb:'));
  if (kind === 'show' || kind === 'anime') hits = hits.filter((h) => !(h.ref.includes('movie') || h.ref.startsWith('imdb:')));
  return hits;
}

/** The reference for a title known only by its ids (as Sonarr and Radarr know it). */
export async function refByIds(kind: 'movie' | 'show', ids: { tvdb?: number; imdb?: string; tmdb?: number }): Promise<string | null> {
  if (kind === 'movie') {
    if (usingTmdb() && ids.tmdb) return `tmdb:movie:${ids.tmdb}`;
    return ids.imdb ? `imdb:${ids.imdb}` : null;
  }
  if (usingTmdb()) {
    if (ids.tmdb) return `tmdb:tv:${ids.tmdb}`;
    if (ids.tvdb) {
      const found = await tmdbGet<any>(`/find/${ids.tvdb}`, { external_source: 'tvdb_id' });
      if (found?.tv_results?.[0]?.id) return `tmdb:tv:${found.tv_results[0].id}`;
    }
    return null;
  }
  for (const q of [ids.tvdb ? { thetvdb: ids.tvdb } : null, ids.imdb ? { imdb: ids.imdb } : null]) {
    if (!q) continue;
    const show = await getJson<any>(`${TVMAZE}/lookup/shows`, { query: q }).catch(() => null);
    if (show?.id) return `tvmaze:${show.id}`;
  }
  return null;
}

export async function detail(ref: string, fresh = false): Promise<MetaDetail> {
  const [source, a, b] = ref.split(':');
  if (source === 'tmdb' && (a === 'tv' || a === 'movie') && b) return tmdbDetail(a, b, fresh);
  if (source === 'tvmaze' && a) return tvmazeDetail(a, fresh);
  if (source === 'imdb' && a) return cinemetaMovie(a, fresh);
  throw new Error(`Unknown title reference: ${ref}`);
}

/** Best match for a title the user typed. Exact title and year matches win; otherwise the source's own order. */
export async function resolve(title: string, year?: number | null, kind?: Kind): Promise<MetaHit | null> {
  const cleaned = title.replace(/\((19|20)\d{2}\)\s*$/, '').trim();
  const inTitle = /\((19|20)\d{2}\)\s*$/.exec(title);
  const y = year ?? (inTitle ? Number(inTitle[0].slice(1, 5)) : null);
  const hits = await search(cleaned, kind === 'anime' ? undefined : kind);
  if (!hits.length) return null;
  const want = norm(cleaned);
  const score = (h: MetaHit, i: number) => {
    const t = norm(h.title);
    let s = -3 * i; // sources list the best-known title first
    if (t === want || h.title.toLowerCase().startsWith(cleaned.toLowerCase() + ':')) s += 20;
    else if (t.startsWith(want + ' ') || want.startsWith(t + ' ')) s += 8;
    if (y && h.year) s += h.year === y ? 30 : Math.abs(h.year - y) === 1 ? 10 : -30;
    if (kind && (h.kind === kind || (kind !== 'movie' && h.kind !== 'movie'))) s += 15;
    return s;
  };
  return hits.map((h, i) => ({ h, s: score(h, i) })).sort((a, b) => b.s - a.s)[0]!.h;
}
