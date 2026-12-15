/** Inspect a torrent's file list before anything downloads, and work out which file is which episode. */
import { settings } from './config.js';
import { isMovieMedia, type ItemRow, type MediaRow } from './library.js';
import { fileExt, parseRelease } from './parse.js';
import type { TorrentFile } from './torrent.js';

export const VIDEO_EXT = new Set(['mkv', 'mp4', 'm4v', 'avi', 'ts', 'm2ts', 'webm', 'mov', 'wmv', 'mpg', 'mpeg']);
export const SUB_EXT = new Set(['srt', 'ass', 'ssa', 'vtt', 'sub', 'idx', 'sup']);
const ARCHIVE_EXT = new Set(['rar', 'zip', '7z', 'tar', 'gz', 'bz2', 'xz', 'cab', 'arj', 'ace']);
export const ARCHIVE_EXT_RE = /\.(rar|zip|7z|tar|gz|r\d{2,3})$/i;
const RAR_PART = /\.(r\d{2,3}|part\d+\.rar|\d{3})$/i;
const SAMPLE = /(^|[\/\\._ -])(sample|trailer|preview|teaser)([\/\\._ -]|$)/i;
const EXTRAS_DIR = /(^|\/)(extras?|featurettes?|behind the scenes|deleted scenes|interviews?|bonus|specials?|nc(op|ed)s?|creditless|menus?)(\/|$)/i;
const MB = 1024 ** 2;

export interface FileVerdict {
  ok: boolean;
  reason: string;
  /** file index -> item ids it holds */
  map: Record<number, number[]>;
  /** file indexes to download (mapped videos and their subtitles) */
  keep: number[];
  delivered: number[];
}

const fail = (reason: string): FileVerdict => ({ ok: false, reason, map: {}, keep: [], delivered: [] });

export function checkFiles(files: TorrentFile[], media: MediaRow, items: ItemRow[], expected: number[]): FileVerdict {
  if (!files.length) return fail('it has no files');
  const blocked = new Set(settings().blockedExtensions.split(',').map((e) => e.trim().toLowerCase().replace(/^\./, '')).filter(Boolean));
  const total = files.reduce((n, f) => n + f.size, 0) || 1;
  const videos: { index: number; path: string; size: number }[] = [];
  const subs: { index: number; path: string }[] = [];
  let archiveBytes = 0;

  for (const [index, f] of files.entries()) {
    const ext = fileExt(f.path);
    const name = f.path.slice(f.path.lastIndexOf('/') + 1);
    if (blocked.has(ext)) return fail(`it contains a file that should not be in a video release (${name})`);
    if (ARCHIVE_EXT.has(ext) || RAR_PART.test(f.path)) { archiveBytes += f.size; continue; }
    if (VIDEO_EXT.has(ext)) { videos.push({ index, path: f.path, size: f.size }); continue; }
    if (SUB_EXT.has(ext)) { subs.push({ index, path: f.path }); continue; }
    if (f.size > 100 * MB) return fail(`it contains a large file that is not video (${name})`);
  }
  if (!videos.length) return fail(archiveBytes ? 'it is packed in archives instead of plain video files' : 'it has no video files');
  if (archiveBytes > 50 * MB) return fail('it contains archives alongside the video');
  const videoBytes = videos.reduce((n, v) => n + v.size, 0);
  if (videoBytes / total < 0.6) return fail(`only ${Math.round((videoBytes / total) * 100)}% of it is video`);

  const largest = Math.max(...videos.map((v) => v.size));
  const real = videos.filter((v) => !(SAMPLE.test(v.path) && v.size < largest * 0.3) && !EXTRAS_DIR.test(v.path.toLowerCase()));
  const pool = real.length ? real : videos;
  const want = new Set(expected);
  const map: Record<number, number[]> = {};
  const owner = new Map<number, { index: number; size: number }>(); // item id -> best file

  if (isMovieMedia(media)) {
    const main = pool.reduce((a, b) => (b.size > a.size ? b : a));
    if (main.size < 30 * MB) return fail('the video file is too small to be a real movie');
    const item = items[0]!;
    map[main.index] = [item.id];
    owner.set(item.id, main);
  } else {
    const bySE = new Map(items.map((i) => [`${i.season}:${i.episode}`, i]));
    const byAbs = new Map(items.filter((i) => i.absolute && i.season >= 1).map((i) => [i.absolute!, i]));
    const expectedItems = items.filter((i) => want.has(i.id));
    const onlySeason = new Set(expectedItems.map((i) => i.season)).size === 1 ? expectedItems[0]!.season : null;
    for (const v of pool) {
      const base = v.path.slice(v.path.lastIndexOf('/') + 1);
      const dir = v.path.slice(0, v.path.lastIndexOf('/') + 1);
      const p = parseRelease(base);
      let found: ItemRow[] = [];
      if (p.seasons.length === 1 && p.episodes.length) {
        found = p.episodes.map((e) => bySE.get(`${p.seasons[0]}:${e}`)).filter((i): i is ItemRow => !!i);
        if (!found.length && media.kind === 'anime') found = p.episodes.map((e) => byAbs.get(e)).filter((i): i is ItemRow => !!i);
      } else {
        let nums = p.absolute.length ? p.absolute : p.episodes;
        if (!nums.length) {
          // "03. Title.mkv", "Show 03.mkv", "E03.mkv"
          const m = /^(?:\D{0,30}?)(\d{1,4})(?:v\d)?(?=\D|$)/.exec(base.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/(2160|1080|720|480)p?/gi, ' ').trim());
          if (m) nums = [Number(m[1])];
        }
        const dirSeason = /(?:season|saison|s)[ ._-]?(\d{1,2})(?=\D|$)/i.exec(dir.split('/').slice(-2).join('/'));
        const season = dirSeason ? Number(dirSeason[1]) : onlySeason;
        if (nums.length) {
          if (season !== null) found = nums.map((e) => bySE.get(`${season}:${e}`)).filter((i): i is ItemRow => !!i);
          if (!found.length || (season === null && media.kind === 'anime')) found = nums.map((n) => byAbs.get(n)).filter((i): i is ItemRow => !!i);
        }
      }
      if (!found.length && pool.length === 1 && expected.length === 1) found = expectedItems;
      found = found.filter((i) => want.has(i.id));
      if (!found.length) continue;
      const prev = found.map((i) => owner.get(i.id)).find(Boolean);
      if (prev && prev.size >= v.size) continue; // a duplicate of an episode we already have a bigger file for
      if (prev) delete map[prev.index];
      map[v.index] = found.map((i) => i.id);
      for (const i of found) owner.set(i.id, v);
    }
  }

  const delivered = [...owner.keys()].filter((id) => want.has(id));
  if (!delivered.length) return fail('none of the wanted episodes are in it');
  if (delivered.length < Math.ceil(expected.length * 0.5)) return fail(`it has only ${delivered.length} of the ${expected.length} episodes it should`);

  const keep = Object.keys(map).map(Number);
  // Subtitles that sit next to a kept video (same folder, name starts with the video's name) come along.
  const stems = keep.map((i) => files[i]!.path.replace(/\.[^.\/]+$/, '').toLowerCase());
  for (const s of subs) {
    const low = s.path.toLowerCase();
    if (stems.some((stem) => low.startsWith(stem)) || (keep.length === 1 && /(^|\/)subs?\//i.test(s.path))) keep.push(s.index);
  }
  return { ok: true, reason: '', map, keep: keep.sort((a, b) => a - b), delivered };
}
