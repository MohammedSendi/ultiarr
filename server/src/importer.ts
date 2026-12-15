/** Move a finished, verified file into the library under the right name. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { settings } from './config.js';
import { run } from './db.js';
import { SUB_EXT } from './filecheck.js';
import { libraryPath, mediaFolder, normLang, type ItemRow, type MediaRow, type SubtitleEntry } from './library.js';
import { fileExt } from './parse.js';
import { codecName, resolutionClass, type Probe } from './probe.js';
import { now, parseJson } from './util.js';

async function place(src: string, dest: string, mode: 'hardlink' | 'copy' | 'move'): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.rm(dest, { force: true });
  if (mode === 'move') {
    try {
      await fs.rename(src, dest);
      return;
    } catch { /* different disk: copy then delete */ }
    await fs.copyFile(src, dest);
    await fs.rm(src, { force: true });
    return;
  }
  if (mode === 'hardlink') {
    try {
      await fs.link(src, dest);
      return;
    } catch { /* different disk or filesystem without hardlinks: fall back to a copy */ }
  }
  await fs.copyFile(src, dest);
}

/** "Movie.en.srt", "Movie.English.forced.srt", "Subs/English.srt" -> { lang, forced, sdh } */
export function subtitleFileInfo(file: string): { lang: string | null; forced: boolean; sdh: boolean } {
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  const tokens = base.toLowerCase().split(/[._\-\s\[\]()]+/).filter(Boolean).reverse();
  let lang: string | null = null;
  for (const t of tokens.slice(0, 4)) {
    lang = normLang(t);
    if (lang) break;
  }
  return { lang, forced: tokens.includes('forced'), sdh: tokens.some((t) => t === 'sdh' || t === 'hi' || t === 'cc') };
}

export function sidecarPath(videoDest: string, lang: string, ext: string, flags: { forced?: boolean; sdh?: boolean } = {}): string {
  const stem = videoDest.replace(/\.[^.\/]+$/, '');
  return `${stem}.${lang}${flags.forced ? '.forced' : ''}${flags.sdh ? '.sdh' : ''}.${ext}`;
}

export interface ImportInput {
  media: MediaRow;
  items: ItemRow[];          // the item(s) this file holds
  src: string;               // finished file as this process sees it
  release: string;
  probe: Probe | null;
  bundledSubs: string[];     // subtitle files that came with it
  size: number;
}

/** Returns the library path of the video. */
export async function importFile(input: ImportInput): Promise<string> {
  const s = settings();
  const { media, items } = input;
  const dest = libraryPath(media, items, fileExt(input.src) || 'mkv');
  // Replacing an earlier copy that had a different name or extension: remove the old file and its subtitles.
  for (const it of items) {
    if (it.file_path && it.file_path !== dest) {
      await fs.rm(it.file_path, { force: true });
      for (const sub of parseJson<SubtitleEntry[]>(it.subtitles, [])) if (sub.path) await fs.rm(sub.path, { force: true });
    }
  }
  await place(input.src, dest, s.importMode);

  const subs: SubtitleEntry[] = [];
  for (const code of input.probe?.subtitleLangs ?? []) {
    const lang = normLang(code);
    if (lang && !subs.some((x) => x.lang === lang)) subs.push({ lang, source: 'embedded', state: 'ok' });
  }
  for (const file of input.bundledSubs) {
    const ext = fileExt(file);
    if (!SUB_EXT.has(ext) || ext === 'idx' || ext === 'sub' || ext === 'sup') continue; // image subtitles are not text we can verify
    const info = subtitleFileInfo(file);
    if (!info.lang || subs.some((x) => x.lang === info.lang && x.source !== 'embedded')) continue;
    const subDest = sidecarPath(dest, info.lang, ext, info);
    try {
      await place(file, subDest, s.importMode === 'move' ? 'move' : 'copy');
      subs.push({ lang: info.lang, source: 'bundled', state: 'ok', path: subDest });
    } catch { /* a missing extra subtitle is not worth failing the import */ }
  }

  if (!media.path) run('UPDATE media SET path = ? WHERE id = ?', mediaFolder(media), media.id);
  for (const it of items) {
    run(
      `UPDATE items SET file_path = ?, file_size = ?, resolution = ?, codec = ?, release = ?, duration = ?, subtitles = ?,
         wanted = 0, subs_next = 0, subs_tries = 0, imported_at = ? WHERE id = ?`,
      dest, input.size, input.probe ? resolutionClass(input.probe) : null, input.probe ? codecName(input.probe.videoCodec) : null,
      input.release, input.probe?.duration ?? null, JSON.stringify(subs), now(), it.id,
    );
  }
  return dest;
}

export async function fileExists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

/** Free space (bytes) on the disk holding a folder, or null when it can't be read. */
export async function freeSpace(dir: string): Promise<number | null> {
  try {
    const st = await fs.statfs(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}
