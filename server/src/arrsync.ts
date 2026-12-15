/**
 * Library sync with Sonarr and Radarr: every series and movie they manage appears in ultiarr with the
 * files they already have, so ultiarr can fetch subtitles for them, see what is missing, and fill gaps.
 * Nothing in Sonarr/Radarr is changed. Files stay where they are; a file ultiarr adds later goes into
 * the same folder and Sonarr/Radarr are asked to rescan it.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { rememberArrId } from './arr.js';
import { activity, changed } from './bus.js';
import { settings } from './config.js';
import { all, run } from './db.js';
import { fileExists, subtitleFileInfo } from './importer.js';
import { addMedia, getItems, isMovieMedia, mediaIds, normLang, type ItemRow, type MediaRow, type SubtitleEntry } from './library.js';
import { refByIds } from './metadata/index.js';
import { errMsg, getJson, parseJson } from './util.js';

const api = <T = any>(base: string, key: string, p: string, query?: Record<string, string | number>) =>
  getJson<T>(`${base}/api/v3${p}`, { headers: { 'x-api-key': key }, query, timeoutMs: 60000 });

export interface SyncPart { names: string[]; titles: number; added: number; files: number; newFiles: number; unreachable: number; example?: string; failed: string[] }
export interface SyncResult { sonarr: SyncPart | null; radarr: SyncPart | null; message: string }
const part = (): SyncPart => ({ names: [], titles: 0, added: 0, files: 0, newFiles: 0, unreachable: 0, failed: [] });

const SUB_FILE = /\.(srt|ass|ssa|vtt)$/i;
const seconds = (rt: unknown): number | null => {
  const p = String(rt ?? '').split(':').map(Number);
  if (!p.length || p.some((n) => !Number.isFinite(n))) return null;
  const s = p.reduce((a, n) => a * 60 + n, 0);
  return s > 0 ? Math.round(s) : null;
};
const codec = (c: unknown) => { const s = String(c ?? '').toLowerCase(); return /265|hevc/.test(s) ? 'hevc' : /264|avc/.test(s) ? 'avc' : /av1/.test(s) ? 'av1' : s || null; };

const dirs = new Map<string, string[]>(); // folder listings, for the length of one sync

/** Subtitles the file already has: tracks inside it (as Sonarr/Radarr read them) and files lying next to it. */
async function existingSubs(file: string, embedded: unknown, old: SubtitleEntry[]): Promise<SubtitleEntry[]> {
  const subs: SubtitleEntry[] = [];
  for (const code of String(embedded ?? '').split(/[\/,]/)) {
    const lang = normLang(code.trim());
    if (lang && !subs.some((x) => x.lang === lang)) subs.push({ lang, source: 'embedded', state: 'ok' });
  }
  const dir = path.dirname(file);
  const stem = path.basename(file).replace(/\.[^.]+$/, '').toLowerCase();
  if (!dirs.has(dir)) dirs.set(dir, await fs.readdir(dir).catch(() => [] as string[]));
  for (const name of dirs.get(dir)!) {
    if (!SUB_FILE.test(name) || !name.toLowerCase().startsWith(stem + '.')) continue;
    const lang = subtitleFileInfo(name).lang;
    if (!lang || subs.some((x) => x.lang === lang && x.source !== 'embedded')) continue;
    const full = path.join(dir, name);
    const was = old.find((x) => x.path === full);
    subs.push(was ?? { lang, source: 'bundled', state: 'ok', path: full });
  }
  return subs;
}

async function setFile(item: ItemRow, f: { path: string; size: number; resolution: number | null; codec: string | null; release: string; duration: number | null; embedded: unknown }, p: SyncPart): Promise<void> {
  p.files++;
  if (!(await fileExists(f.path))) { p.unreachable++; p.example ??= f.path; return; }
  const old = parseJson<SubtitleEntry[]>(item.subtitles, []);
  const subs = await existingSubs(f.path, f.embedded, old);
  // Subtitles ultiarr fetched itself are kept; ones still being looked for start over.
  for (const x of old) if (x.state === 'ok' && x.source === 'downloaded' && x.path && !subs.some((y) => y.path === x.path) && (await fileExists(x.path))) subs.push(x);
  const same = item.file_path === f.path;
  if (same && JSON.stringify(subs) === JSON.stringify(old.filter((x) => x.state === 'ok')) && item.file_size === f.size) return;
  if (!same) p.newFiles++;
  run(
    `UPDATE items SET file_path = ?, file_size = ?, resolution = ?, codec = ?, release = ?, duration = COALESCE(?, duration), subtitles = ?, wanted = 0,
       subs_next = CASE WHEN ? THEN subs_next ELSE 0 END, subs_tries = CASE WHEN ? THEN subs_tries ELSE 0 END, imported_at = COALESCE(imported_at, ?) WHERE id = ?`,
    f.path, f.size, f.resolution, f.codec, f.release, f.duration, JSON.stringify(same ? [...subs, ...old.filter((x) => x.state === 'pending' && !subs.some((y) => y.lang === x.lang))] : subs),
    same ? 1 : 0, same ? 1 : 0, Date.now(), item.id,
  );
}

/** Files that are gone from disk (deleted in Sonarr/Radarr, or by hand) stop counting as available. */
async function dropVanished(mediaId: number, keep: Set<string>): Promise<void> {
  for (const it of getItems(mediaId)) {
    if (it.file_path && !keep.has(it.file_path) && !(await fileExists(it.file_path))) {
      run('UPDATE items SET file_path = NULL, file_size = NULL, resolution = NULL, codec = NULL, release = NULL, subtitles = ? WHERE id = ?', '[]', it.id);
    }
  }
}

function findExisting(kind: 'movie' | 'show', ids: { tvdb?: number; imdb?: string; tmdb?: number }): MediaRow | undefined {
  return all<MediaRow>('SELECT * FROM media').find((m) => {
    if (isMovieMedia(m) !== (kind === 'movie')) return false;
    const have = mediaIds(m);
    return (!!ids.tvdb && have.tvdb === ids.tvdb) || (!!ids.imdb && have.imdb === ids.imdb) || (kind === 'movie' && !!ids.tmdb && have.tmdb === ids.tmdb);
  });
}

async function adopt(kind: 'movie' | 'show', ids: { tvdb?: number; imdb?: string; tmdb?: number }, title: string, folder: string | null, anime: boolean, p: SyncPart): Promise<MediaRow | null> {
  let m = findExisting(kind, ids);
  if (!m) {
    const ref = await refByIds(kind, ids).catch(() => null);
    if (!ref) { p.failed.push(title); return null; }
    m = await addMedia(ref, { kind: anime ? 'anime' : undefined, tracked: false });
    p.added++;
    activity('info', `${m.title} was added from ${kind === 'movie' ? 'Radarr' : 'Sonarr'}`, m.id);
  }
  // Keep the title where Sonarr/Radarr keep it, so anything ultiarr adds lands in the same folder.
  // (Sonarr/Radarr only create that folder with the first file, so its parent being there is enough.)
  if (folder && m.path !== folder && ((await fileExists(folder)) || (await fileExists(path.dirname(folder))))) {
    const own = getItems(m.id).some((i) => i.file_path && !i.file_path.startsWith(folder + '/'));
    if (!own) run('UPDATE media SET path = ? WHERE id = ?', folder, m.id);
  }
  return m;
}

async function syncSonarr(url: string, key: string): Promise<SyncPart> {
  const p = part();
  const series = await api<any[]>(url, key, '/series');
  for (const s of series ?? []) {
    try {
      const m = await adopt('show', { tvdb: s.tvdbId || undefined, imdb: s.imdbId || undefined, tmdb: s.tmdbId || undefined }, s.title, s.path ?? null, s.seriesType === 'anime', p);
      if (!m) continue;
      p.titles++;
      p.names.push(m.title);
      rememberArrId(m.id, s.id);
      const keep = new Set<string>();
      if ((s.statistics?.episodeFileCount ?? 1) > 0) {
        const [episodes, files] = await Promise.all([api<any[]>(url, key, '/episode', { seriesId: s.id }), api<any[]>(url, key, '/episodefile', { seriesId: s.id })]);
        const items = getItems(m.id);
        for (const f of files ?? []) {
          if (!f.path) continue;
          keep.add(f.path);
          for (const e of (episodes ?? []).filter((x) => x.episodeFileId === f.id)) {
            const item = items.find((i) => i.season === e.seasonNumber && i.episode === e.episodeNumber);
            if (!item) continue;
            await setFile(item, {
              path: f.path, size: f.size ?? 0, resolution: f.quality?.quality?.resolution || null, codec: codec(f.mediaInfo?.videoCodec),
              release: f.sceneName || path.basename(f.relativePath ?? f.path).replace(/\.[^.]+$/, ''), duration: seconds(f.mediaInfo?.runTime), embedded: f.mediaInfo?.subtitles,
            }, p);
          }
        }
      }
      await dropVanished(m.id, keep);
    } catch (e) {
      p.failed.push(`${s.title} (${errMsg(e)})`);
    }
  }
  return p;
}

async function syncRadarr(url: string, key: string): Promise<SyncPart> {
  const p = part();
  const movies = await api<any[]>(url, key, '/movie');
  for (const mv of movies ?? []) {
    try {
      const m = await adopt('movie', { imdb: mv.imdbId || undefined, tmdb: mv.tmdbId || undefined }, mv.title, mv.path ?? null, false, p);
      if (!m) continue;
      p.titles++;
      p.names.push(m.title);
      rememberArrId(m.id, mv.id);
      const keep = new Set<string>();
      const f = mv.movieFile;
      const item = getItems(m.id)[0];
      if (mv.hasFile && f?.path && item) {
        keep.add(f.path);
        await setFile(item, {
          path: f.path, size: f.size ?? 0, resolution: f.quality?.quality?.resolution || null, codec: codec(f.mediaInfo?.videoCodec),
          release: f.sceneName || path.basename(f.relativePath ?? f.path).replace(/\.[^.]+$/, ''), duration: seconds(f.mediaInfo?.runTime), embedded: f.mediaInfo?.subtitles,
        }, p);
      }
      await dropVanished(m.id, keep);
    } catch (e) {
      p.failed.push(`${mv.title} (${errMsg(e)})`);
    }
  }
  return p;
}

const describe = (name: string, p: SyncPart) =>
  `${name}: ${p.titles} title${p.titles === 1 ? '' : 's'}${p.added ? ` (${p.added} new)` : ''}, ${p.files - p.unreachable} file${p.files - p.unreachable === 1 ? '' : 's'}${p.newFiles ? ` (${p.newFiles} new)` : ''}` +
  (p.unreachable ? `. ${p.unreachable} file${p.unreachable === 1 ? '' : 's'} cannot be seen by ultiarr, e.g. ${p.example}: give ultiarr the same folder at the same path as ${name} has it` : '') +
  (p.failed.length ? `. Could not match: ${p.failed.slice(0, 5).join(', ')}` : '');

let running: Promise<SyncResult> | null = null;
export const arrConfigured = () => { const s = settings(); return !!((s.sonarrUrl && s.sonarrApiKey) || (s.radarrUrl && s.radarrApiKey)); };

/** Bring everything Sonarr and Radarr have into the library. Safe to run as often as wanted. */
export function syncArr(): Promise<SyncResult> {
  running ??= (async (): Promise<SyncResult> => {
    const s = settings();
    dirs.clear();
    const out: SyncResult = { sonarr: null, radarr: null, message: '' };
    const notes: string[] = [];
    if (s.sonarrUrl && s.sonarrApiKey) {
      try { out.sonarr = await syncSonarr(s.sonarrUrl, s.sonarrApiKey); notes.push(describe('Sonarr', out.sonarr)); } catch (e) { notes.push(`Sonarr could not be read (${errMsg(e)})`); }
    }
    if (s.radarrUrl && s.radarrApiKey) {
      try { out.radarr = await syncRadarr(s.radarrUrl, s.radarrApiKey); notes.push(describe('Radarr', out.radarr)); } catch (e) { notes.push(`Radarr could not be read (${errMsg(e)})`); }
    }
    out.message = notes.join('. ') || 'Neither Sonarr nor Radarr is set up yet (Settings, Sonarr and Radarr).';
    const news = (out.sonarr?.added ?? 0) + (out.radarr?.added ?? 0) + (out.sonarr?.newFiles ?? 0) + (out.radarr?.newFiles ?? 0);
    const trouble = (out.sonarr?.unreachable ?? 0) + (out.radarr?.unreachable ?? 0) + (out.sonarr?.failed.length ?? 0) + (out.radarr?.failed.length ?? 0);
    if (news || (trouble && out.message !== lastMessage)) activity(trouble ? 'error' : 'info', `Synced with ${out.message}`, null);
    lastMessage = out.message;
    changed('library');
    return out;
  })().finally(() => { running = null; });
  return running;
}
let lastMessage = '';
