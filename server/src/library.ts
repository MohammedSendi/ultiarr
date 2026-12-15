/** The library: titles, their episodes ("items"), and where their files live. */
import path from 'node:path';
import { changed } from './bus.js';
import { cleanProfile, settings, type Profile } from './config.js';
import { all, get, run, tx } from './db.js';
import * as metadata from './metadata/index.js';
import type { Kind, MetaDetail } from './metadata/index.js';
import { now, pad2, parseJson, today } from './util.js';

export interface MediaRow {
  id: number; ref: string; kind: Kind; title: string; year: number | null; poster: string | null;
  overview: string | null; status: string | null; runtime: number | null; ids: string; aliases: string;
  profile: string; tracked: number; track_scope: 'all' | 'future'; subtitle_langs: string; path: string | null;
  added_at: number; refreshed_at: number; checked_at: number; tracked_since: number | null;
}
export interface ItemRow {
  id: number; media_id: number; season: number; episode: number; absolute: number | null; title: string | null;
  air_date: string | null; wanted: number; attempts: number; file_path: string | null; file_size: number | null;
  resolution: number | null; codec: string | null; release: string | null; duration: number | null;
  subtitles: string; subs_next: number; subs_tries: number; imported_at: number | null; subs_skip?: string;
}
export interface SubtitleEntry { lang: string; source: 'embedded' | 'bundled' | 'downloaded'; state: 'ok' | 'pending'; path?: string; from?: string }
export type ItemState = 'unaired' | 'missing' | 'wanted' | 'downloading' | 'available';
export interface Counts { total: number; available: number; downloading: number; wanted: number; missing: number; unaired: number }

export const ACTIVE_DOWNLOAD = ['checking', 'downloading', 'stalled', 'paused', 'importing'];

export const getMedia = (id: number) => get<MediaRow>('SELECT * FROM media WHERE id = ?', id);
export const getMediaByRef = (ref: string) => get<MediaRow>('SELECT * FROM media WHERE ref = ?', ref);
export const getItems = (mediaId: number) =>
  all<ItemRow>('SELECT * FROM items WHERE media_id = ? ORDER BY season, episode', mediaId);
export const getItem = (id: number) => get<ItemRow>('SELECT * FROM items WHERE id = ?', id);
export const mediaIds = (m: MediaRow) => parseJson<MetaDetail['ids']>(m.ids, {});
export const mediaProfile = (m: MediaRow) => parseJson<Profile>(m.profile, {});
export const mediaSubLangs = (m: MediaRow) => parseJson<string[]>(m.subtitle_langs, []);
export const mediaTitles = (m: MediaRow) => [m.title, ...parseJson<string[]>(m.aliases, [])];

export const isAired = (i: Pick<ItemRow, 'air_date'>) => !!i.air_date && i.air_date <= today();

/** Item ids that some unfinished download is expected to deliver. */
export function downloadingItemIds(mediaId?: number): Set<number> {
  const rows = all<{ covers: string }>(
    `SELECT covers FROM downloads WHERE state IN (${ACTIVE_DOWNLOAD.map(() => '?').join(',')})` + (mediaId ? ' AND media_id = ?' : ''),
    ...ACTIVE_DOWNLOAD, ...(mediaId ? [mediaId] : []),
  );
  const ids = new Set<number>();
  for (const r of rows) for (const id of parseJson<number[]>(r.covers, [])) ids.add(id);
  return ids;
}

export function itemState(i: ItemRow, downloading: Set<number>): ItemState {
  if (i.file_path) return 'available';
  if (downloading.has(i.id)) return 'downloading';
  if (i.wanted) return 'wanted';
  return isAired(i) ? 'missing' : 'unaired';
}

export function countItems(items: ItemRow[], downloading: Set<number>): Counts {
  const c: Counts = { total: items.length, available: 0, downloading: 0, wanted: 0, missing: 0, unaired: 0 };
  for (const i of items) c[itemState(i, downloading)]++;
  return c;
}

// ---------------------------------------------------------------- adding and refreshing

function applyDetail(mediaId: number, d: MetaDetail): void {
  tx(() => {
    run(
      `UPDATE media SET title = ?, year = ?, poster = ?, overview = ?, status = ?, runtime = ?, ids = ?, aliases = ?, refreshed_at = ? WHERE id = ?`,
      d.title, d.year, d.poster, d.overview, d.status, d.runtime, JSON.stringify(d.ids), JSON.stringify(d.aliases), now(), mediaId,
    );
    const sorted = [...d.items].sort((a, b) => a.season - b.season || a.episode - b.episode);
    let abs = 0;
    for (const it of sorted) {
      const absolute = it.season >= 1 ? ++abs : null;
      run(
        `INSERT INTO items (media_id, season, episode, absolute, title, air_date) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (media_id, season, episode) DO UPDATE SET absolute = excluded.absolute, title = excluded.title, air_date = excluded.air_date`,
        mediaId, it.season, it.episode, absolute, it.title, it.airDate,
      );
    }
    // Episodes the source no longer lists (renumbered or removed) go, unless we hold a file for them.
    const keep = new Set(sorted.map((i) => `${i.season}:${i.episode}`));
    for (const row of all<ItemRow>('SELECT * FROM items WHERE media_id = ?', mediaId)) {
      if (!keep.has(`${row.season}:${row.episode}`) && !row.file_path) run('DELETE FROM items WHERE id = ?', row.id);
    }
  });
}

export interface AddOptions { kind?: Kind; profile?: Profile; tracked?: boolean; trackScope?: 'all' | 'future'; subtitleLangs?: string[] }

/** Add a title to the library (or return it if already there), with its episode list. */
export async function addMedia(ref: string, o: AddOptions = {}): Promise<MediaRow> {
  let m = getMediaByRef(ref);
  if (!m) {
    const d = await metadata.detail(ref);
    const kind: Kind = o.kind === 'anime' && d.kind !== 'movie' ? 'anime' : d.kind;
    const s = settings();
    const info = run(
      `INSERT INTO media (ref, kind, title, year, profile, subtitle_langs, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ref, kind, d.title, d.year, JSON.stringify(cleanProfile(o.profile ?? {})), JSON.stringify(o.subtitleLangs ?? s.subtitleLangs), now(),
    );
    applyDetail(Number(info.lastInsertRowid), d);
    m = getMedia(Number(info.lastInsertRowid))!;
  }
  updateMedia(m.id, o);
  changed('library');
  return getMedia(m.id)!;
}

export function updateMedia(id: number, o: Omit<AddOptions, 'kind'>): void {
  if (o.profile !== undefined) run('UPDATE media SET profile = ? WHERE id = ?', JSON.stringify(cleanProfile(o.profile)), id);
  if (o.tracked !== undefined) {
    run('UPDATE media SET tracked = ?, tracked_since = CASE WHEN ? = 1 THEN COALESCE(tracked_since, ?) ELSE NULL END, checked_at = 0 WHERE id = ?', o.tracked ? 1 : 0, o.tracked ? 1 : 0, now(), id);
  }
  if (o.trackScope !== undefined) run('UPDATE media SET track_scope = ? WHERE id = ?', o.trackScope === 'all' ? 'all' : 'future', id);
  if (o.subtitleLangs !== undefined) {
    run('UPDATE media SET subtitle_langs = ? WHERE id = ?', JSON.stringify(normLangs(o.subtitleLangs)), id);
    run('UPDATE items SET subs_next = 0, subs_tries = 0 WHERE media_id = ? AND file_path IS NOT NULL', id);
  }
  changed('library');
}

export async function refreshMedia(id: number, fresh = true): Promise<MediaRow> {
  const m = getMedia(id);
  if (!m) throw new Error('That title is not in the library');
  applyDetail(id, await metadata.detail(m.ref, fresh));
  changed('library');
  return getMedia(id)!;
}

const LANG_ALIASES: Record<string, string> = {
  arabic: 'ar', english: 'en', french: 'fr', spanish: 'es', german: 'de', italian: 'it', portuguese: 'pt', russian: 'ru',
  japanese: 'ja', korean: 'ko', chinese: 'zh', turkish: 'tr', dutch: 'nl', swedish: 'sv', polish: 'pl', hebrew: 'he',
  persian: 'fa', farsi: 'fa', hindi: 'hi', greek: 'el', indonesian: 'id', ukrainian: 'uk', romanian: 'ro', danish: 'da',
  norwegian: 'no', finnish: 'fi', czech: 'cs', hungarian: 'hu', thai: 'th', vietnamese: 'vi', urdu: 'ur', bengali: 'bn',
  ara: 'ar', eng: 'en', fre: 'fr', fra: 'fr', spa: 'es', ger: 'de', deu: 'de', ita: 'it', por: 'pt', rus: 'ru', jpn: 'ja',
  kor: 'ko', chi: 'zh', zho: 'zh', tur: 'tr', dut: 'nl', nld: 'nl', swe: 'sv', pol: 'pl', heb: 'he', per: 'fa', fas: 'fa',
  hin: 'hi', gre: 'el', ell: 'el', ind: 'id', ukr: 'uk', rum: 'ro', ron: 'ro', dan: 'da', nor: 'no', fin: 'fi', cze: 'cs',
  ces: 'cs', hun: 'hu', tha: 'th', vie: 'vi', urd: 'ur', ben: 'bn', pob: 'pt', 'pt-br': 'pt',
};
/** Accepts "Arabic", "ara", "AR" and returns ISO 639-1 codes. */
export function normLangs(langs: string[] | undefined | null): string[] {
  const out: string[] = [];
  for (const raw of langs ?? []) {
    const k = String(raw).trim().toLowerCase();
    const code = LANG_ALIASES[k] ?? (/^[a-z]{2}$/.test(k) ? k : null);
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}
export const normLang = (raw: string | undefined | null): string | null => normLangs(raw ? [raw] : [])[0] ?? null;

// ---------------------------------------------------------------- naming (Plex / Jellyfin / Emby conventions)

export function safeName(name: string): string {
  return (
    name
      .replace(/\s*:\s*/g, ' - ')
      .replace(/[<>"/\\|?*\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/, '')
      .trim() || 'Unknown'
  );
}

function idTag(m: MediaRow): string {
  const ids = mediaIds(m);
  const pick: [string, string | number] | null = ids.tmdb ? ['tmdb', ids.tmdb] : ids.tvdb && m.kind !== 'movie' ? ['tvdb', ids.tvdb] : ids.imdb ? ['imdb', ids.imdb] : null;
  if (!pick) return '';
  switch (settings().namingPreset) {
    case 'plex': return ` {${pick[0]}-${pick[1]}}`;
    case 'emby': return ` [${pick[0]}id=${pick[1]}]`;
    default: return ` [${pick[0]}id-${pick[1]}]`;
  }
}

export function rootDir(kind: Kind, isMovie: boolean): string {
  const s = settings();
  if (kind === 'anime' && !isMovie) return s.animeDir;
  return isMovie ? s.moviesDir : s.tvDir;
}

export const isMovieMedia = (m: MediaRow) => m.ref.startsWith('imdb:') || m.ref.startsWith('tmdb:movie:');
const baseName = (m: MediaRow) => safeName(m.title) + (m.year ? ` (${m.year})` : '');

/** The title's folder in the library. Reuses the stored one so a preset change never splits a show. */
export function mediaFolder(m: MediaRow): string {
  if (m.path) return m.path;
  return path.join(rootDir(m.kind, isMovieMedia(m)), baseName(m) + idTag(m));
}

/** Full destination path for a video file covering the given items (several for multi-episode files). */
export function libraryPath(m: MediaRow, items: ItemRow[], ext: string): string {
  const folder = mediaFolder(m);
  const base = baseName(m);
  if (isMovieMedia(m)) return path.join(folder, `${base}.${ext}`);
  const first = items[0]!;
  const last = items[items.length - 1]!;
  // A season that already has files keeps its folder, however it is spelled ("Season 1", "S01"...).
  const sibling = getItems(m.id).find((i) => i.season === first.season && i.file_path && i.file_path.startsWith(folder + path.sep) && !items.some((x) => x.id === i.id));
  if (sibling) return path.join(path.dirname(sibling.file_path!), `${base} - S${pad2(first.season)}E${pad2(first.episode)}${items.length > 1 ? `-E${pad2(last.episode)}` : ''}${items.length === 1 && first.title && !/^episode \d+$/i.test(first.title) ? ` - ${safeName(first.title).slice(0, 80)}` : ''}.${ext}`);
  const season = `Season ${pad2(first.season)}`;
  const title = items.length === 1 && first.title && !/^episode \d+$/i.test(first.title) ? ` - ${safeName(first.title).slice(0, 80)}` : '';
  let code = `S${pad2(first.season)}E${pad2(first.episode)}` + (items.length > 1 ? `-E${pad2(last.episode)}` : '');
  if (m.kind === 'anime' && settings().animeNumbering === 'absolute' && first.absolute) {
    code = String(first.absolute).padStart(2, '0') + (items.length > 1 && last.absolute ? `-${String(last.absolute).padStart(2, '0')}` : '');
  }
  return path.join(folder, season, `${base} - ${code}${title}.${ext}`);
}

// ---------------------------------------------------------------- API shapes

function itemJson(i: ItemRow, downloading: Set<number>) {
  return {
    id: i.id, season: i.season, episode: i.episode, absolute: i.absolute, title: i.title, airDate: i.air_date,
    state: itemState(i, downloading),
    file: i.file_path ? { path: i.file_path, size: i.file_size ?? 0, resolution: i.resolution, codec: i.codec } : null,
    subtitles: parseJson<SubtitleEntry[]>(i.subtitles, []).map(({ lang, source, state }) => ({ lang, source, state })),
  };
}

export function mediaSummary(m: MediaRow, items = getItems(m.id), downloading = downloadingItemIds(m.id)) {
  return {
    id: m.id, kind: m.kind, title: m.title, year: m.year, poster: m.poster, status: m.status,
    tracked: !!m.tracked, subtitleLangs: mediaSubLangs(m), counts: countItems(items, downloading), addedAt: m.added_at,
  };
}

export function mediaDetailJson(m: MediaRow, extra: { jobs: unknown[]; downloads: unknown[] }) {
  const items = getItems(m.id);
  const downloading = downloadingItemIds(m.id);
  const seasons = new Map<number, ReturnType<typeof itemJson>[]>();
  for (const i of items) {
    if (!seasons.has(i.season)) seasons.set(i.season, []);
    seasons.get(i.season)!.push(itemJson(i, downloading));
  }
  return {
    ...mediaSummary(m, items, downloading),
    overview: m.overview, ids: mediaIds(m), profile: mediaProfile(m), trackScope: m.track_scope, path: m.path,
    seasons: [...seasons.entries()].sort((a, b) => a[0] - b[0]).map(([season, list]) => ({ season, items: list })),
    ...extra,
  };
}

export function listMedia(kind?: string, q?: string) {
  let rows = all<MediaRow>('SELECT * FROM media ORDER BY added_at DESC');
  if (kind === 'movie') rows = rows.filter(isMovieMedia);
  else if (kind === 'show') rows = rows.filter((m) => m.kind === 'show');
  else if (kind === 'anime') rows = rows.filter((m) => m.kind === 'anime');
  if (q) rows = rows.filter((m) => m.title.toLowerCase().includes(q.toLowerCase()));
  const downloading = downloadingItemIds();
  return rows.map((m) => mediaSummary(m, getItems(m.id), downloading));
}

export function findMediaByTitle(title: string): MediaRow | undefined {
  const t = title.trim().toLowerCase();
  const rows = all<MediaRow>('SELECT * FROM media');
  return rows.find((m) => m.title.toLowerCase() === t) ?? rows.find((m) => m.title.toLowerCase().includes(t) || mediaTitles(m).some((a) => a.toLowerCase() === t));
}
