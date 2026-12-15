import fs from 'node:fs/promises';
import path from 'node:path';
import { activity, changed } from './bus.js';
import { settings } from './config.js';
import { all, run } from './db.js';
import { ACTIVE_DOWNLOAD, getItems, getMedia, type SubtitleEntry } from './library.js';
import { rescanArrNow } from './arr.js';
import { qbit } from './qbit.js';
import { parseJson } from './util.js';

/** Take a title out of the library. Optionally delete its files (never the whole folder blindly: only files we placed). */
export async function removeMedia(id: number, deleteFiles: boolean): Promise<void> {
  const m = getMedia(id);
  if (!m) return;
  for (const d of all<{ hash: string }>(`SELECT hash FROM downloads WHERE media_id = ? AND state IN (${[...ACTIVE_DOWNLOAD, 'seeding'].map(() => '?').join(',')})`, id, ...ACTIVE_DOWNLOAD, 'seeding')) {
    await qbit().remove(d.hash, true).catch(() => {});
  }
  if (deleteFiles) {
    const dirs = new Set<string>();
    for (const it of getItems(id)) {
      if (!it.file_path) continue;
      await fs.rm(it.file_path, { force: true });
      dirs.add(it.file_path.slice(0, it.file_path.lastIndexOf('/')));
      for (const sub of parseJson<SubtitleEntry[]>(it.subtitles, [])) if (sub.path) await fs.rm(sub.path, { force: true });
    }
    // The title's own folder goes entirely (artwork, extra subtitles, leftovers), but only when it
    // really is a folder of its own inside one of the library folders.
    const st = settings();
    const roots = [st.moviesDir, st.tvDir, st.animeDir].map((r) => path.resolve(r));
    const own = m.path ? path.resolve(m.path) : '';
    if (own && roots.some((r) => own.startsWith(r + path.sep) && own !== r)) await fs.rm(own, { recursive: true, force: true });
    // Remove folders only if they ended up empty.
    for (const dir of [...dirs, ...(m.path ? [m.path] : [])].sort((a, b) => b.length - a.length)) await fs.rmdir(dir).catch(() => {});
  }
  run('DELETE FROM media WHERE id = ?', id);
  activity('info', `${m.title} was removed from the library${deleteFiles ? ' along with its files' : ''}`, null);
  changed('library', 'jobs', 'downloads');
}

/** Delete the video files (and fetched subtitles) of some episodes or a movie, keeping the title in the library. */
export async function deleteItemFiles(mediaId: number, itemIds: number[]): Promise<number> {
  let n = 0;
  for (const it of getItems(mediaId)) {
    if (!itemIds.includes(it.id) || !it.file_path) continue;
    await fs.rm(it.file_path, { force: true });
    for (const sub of parseJson<SubtitleEntry[]>(it.subtitles, [])) if (sub.path) await fs.rm(sub.path, { force: true });
    await fs.rmdir(path.dirname(it.file_path)).catch(() => {});
    run(`UPDATE items SET file_path = NULL, file_size = NULL, resolution = NULL, codec = NULL, release = NULL, duration = NULL, subtitles = '[]', subs_skip = '[]', imported_at = NULL WHERE id = ?`, it.id);
    n++;
  }
  if (n) {
    changed('library');
    const m = getMedia(mediaId);
    if (m) await rescanArrNow(m); // Sonarr/Radarr must stop counting the deleted files as theirs
  }
  return n;
}
