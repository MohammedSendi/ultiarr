/** Optional Sonarr / Radarr awareness: never fetch what they already have or are fetching. */
import { settings, type Settings } from './config.js';
import { isMovieMedia, mediaIds, type ItemRow, type MediaRow } from './library.js';
import { getJson } from './util.js';

const api = <T = any>(base: string, key: string, path: string, o: Parameters<typeof getJson>[1] = {}) =>
  getJson<T>(`${base}/api/v3${path}`, { ...o, headers: { 'x-api-key': key }, timeoutMs: 20000 });

export async function testArr(name: 'Sonarr' | 'Radarr', s: Settings): Promise<string> {
  const [url, key] = name === 'Sonarr' ? [s.sonarrUrl, s.sonarrApiKey] : [s.radarrUrl, s.radarrApiKey];
  const st = await api<any>(url, key, '/system/status');
  return `Connected to ${name} ${st?.version ?? ''}`.trim();
}

const cache = new Map<number, { at: number; ids: Set<number>; arrId: number | null }>();
const arrIds = new Map<number, number>();
/** The sync tells us which Sonarr/Radarr entry a title is, so a later import can ask for a rescan. */
export const rememberArrId = (mediaId: number, arrId: number) => void arrIds.set(mediaId, arrId);
export const forgetArrCache = (mediaId: number) => void cache.delete(mediaId);

/** Item ids that Sonarr/Radarr already has on disk or in its own download queue. Empty when they are not set up. */
export async function ownedByArr(media: MediaRow, items: ItemRow[]): Promise<Set<number>> {
  const s = settings();
  const hit = cache.get(media.id);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.ids;
  const ids = new Set<number>();
  let arrId: number | null = null;
  const ext = mediaIds(media);
  try {
    if (isMovieMedia(media)) {
      if (!s.radarrUrl || !s.radarrApiKey || !ext.tmdb) return ids;
      const movies = await api<any[]>(s.radarrUrl, s.radarrApiKey, '/movie', { query: { tmdbId: ext.tmdb } });
      const movie = movies?.[0];
      if (movie) {
        arrId = movie.id;
        const queue = await api<any>(s.radarrUrl, s.radarrApiKey, '/queue', { query: { pageSize: 500 } }).catch(() => null);
        const queued = (queue?.records ?? []).some((r: any) => r.movieId === movie.id);
        if (movie.hasFile || queued) for (const i of items) ids.add(i.id);
      }
    } else {
      if (!s.sonarrUrl || !s.sonarrApiKey || !ext.tvdb) return ids;
      const series = (await api<any[]>(s.sonarrUrl, s.sonarrApiKey, '/series', { query: { tvdbId: ext.tvdb } }))?.[0];
      if (series) {
        arrId = series.id;
        const [episodes, queue] = await Promise.all([
          api<any[]>(s.sonarrUrl, s.sonarrApiKey, '/episode', { query: { seriesId: series.id } }),
          api<any>(s.sonarrUrl, s.sonarrApiKey, '/queue', { query: { pageSize: 1000, includeEpisode: true } }).catch(() => null),
        ]);
        const have = new Set<string>();
        for (const e of episodes ?? []) if (e.hasFile) have.add(`${e.seasonNumber}:${e.episodeNumber}`);
        for (const r of queue?.records ?? []) if (r.seriesId === series.id && r.episode) have.add(`${r.episode.seasonNumber}:${r.episode.episodeNumber}`);
        for (const i of items) if (have.has(`${i.season}:${i.episode}`)) ids.add(i.id);
      }
    }
  } catch {
    return ids; // if they can't be reached, carry on without them
  }
  cache.set(media.id, { at: Date.now(), ids, arrId });
  return ids;
}

/** Hand-off mode: after ultiarr imports a file, ask Sonarr/Radarr to rescan so they see it. */
export async function notifyArr(media: MediaRow): Promise<void> {
  const s = settings();
  const arrId = cache.get(media.id)?.arrId ?? arrIds.get(media.id);
  // A title that lives in Sonarr's/Radarr's own folder always gets a rescan, so they see the new file.
  if (!arrId || (s.arrMode !== 'handoff' && !arrIds.has(media.id))) return;
  cache.delete(media.id);
  try {
    if (isMovieMedia(media)) await api(s.radarrUrl, s.radarrApiKey, '/command', { json: { name: 'RescanMovie', movieId: arrId } });
    else await api(s.sonarrUrl, s.sonarrApiKey, '/command', { json: { name: 'RescanSeries', seriesId: arrId } });
  } catch { /* best effort */ }
}

/**
 * After ultiarr deleted files of a title that Sonarr/Radarr manage: have them rescan and wait until they
 * have noticed, so they no longer count as having the file.
 */
export async function rescanArrNow(media: MediaRow): Promise<void> {
  const s = settings();
  const arrId = arrIds.get(media.id) ?? cache.get(media.id)?.arrId;
  cache.delete(media.id);
  if (!arrId) return;
  const movie = isMovieMedia(media);
  const [url, key] = movie ? [s.radarrUrl, s.radarrApiKey] : [s.sonarrUrl, s.sonarrApiKey];
  if (!url || !key) return;
  try {
    const cmd = await api<any>(url, key, '/command', { json: movie ? { name: 'RescanMovie', movieId: arrId } : { name: 'RescanSeries', seriesId: arrId } });
    for (let i = 0; i < 20 && cmd?.id; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const st = await api<any>(url, key, `/command/${cmd.id}`).catch(() => null);
      if (st?.status === 'completed' || st?.status === 'failed') break;
    }
  } catch { /* best effort */ }
  cache.delete(media.id);
}
