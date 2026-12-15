/** Get subtitles for a file in the library, verify them, and keep trying later when none are good yet. */
import fs from 'node:fs/promises';
import { activity, changed } from '../bus.js';
import { settings } from '../config.js';
import { all, run } from '../db.js';
import { sidecarPath } from '../importer.js';
import { getItem as getItemRow, getItems, getMedia, isMovieMedia, mediaIds, mediaSubLangs, type ItemRow, type MediaRow, type SubtitleEntry } from '../library.js';
import { parseRelease } from '../parse.js';
import { errMsg, langName, mapLimit, norm, now, pad2, parseJson } from '../util.js';
import { findSubtitles, movieHash, type SubCandidate } from './providers.js';
import { verifySubtitle } from './verify.js';

const RETRY_HOURS = [1, 3, 6, 12, 24];
const MAX_TRIES_PER_PASS = 8;

/** Rank candidates: exact file match first, then the same release group/source as the video. */
function rank(cands: SubCandidate[], release: string | null, preferHi: boolean): SubCandidate[] {
  const rel = release ? parseRelease(release) : null;
  const relTokens = new Set(norm(release ?? '').split(' '));
  const score = (c: SubCandidate) => {
    let s = c.hashMatch ? 100 : 0;
    const p = parseRelease(c.name);
    if (rel?.group && p.group && rel.group.toLowerCase() === p.group.toLowerCase()) s += 20;
    if (rel?.source && p.source === rel.source) s += 8;
    if (rel?.resolution && p.resolution === rel.resolution) s += 2;
    s += norm(c.name).split(' ').filter((t) => t.length > 2 && relTokens.has(t)).length;
    s += c.hearingImpaired === preferHi ? 3 : 0;
    s += Math.min(5, Math.log10(1 + c.downloads));
    if (c.provider !== 'built-in') s += 1;
    return s;
  };
  const byScore = cands.filter((c) => c.order === undefined).map((c) => ({ c, s: score(c) })).sort((a, b) => b.s - a.s).map((x) => x.c);
  // An exact match on the video file itself comes first; then Sub-Scene in the order chosen for this video; then the rest.
  return [...byScore.filter((c) => c.hashMatch), ...cands.filter((c) => c.order !== undefined).sort((a, b) => a.order! - b.order!), ...byScore.filter((c) => !c.hashMatch)];
}

/** Every episode kept in the same video file as this one (a double episode, a half hour of two or three cartoons), in order. */
function sameFile(media: MediaRow, item: ItemRow): ItemRow[] {
  if (!item.file_path || isMovieMedia(media)) return [item];
  const group = getItems(media.id).filter((i) => i.file_path === item.file_path).sort((a, b) => a.season - b.season || a.episode - b.episode);
  return group.length ? group : [item];
}

/** The season as the library numbers it, for sources that count episodes differently, and how the files are cut. */
function seasonGuide(media: MediaRow, season: number): string[] {
  const items = getItems(media.id).filter((i) => i.season === season).sort((a, b) => a.episode - b.episode);
  const byFile = new Map<string, number[]>();
  for (const i of items) if (i.file_path) byFile.set(i.file_path, [...(byFile.get(i.file_path) ?? []), i.episode]);
  return items.slice(0, 400).map((i) => {
    const group = i.file_path ? byFile.get(i.file_path)! : [];
    const cut = !i.file_path ? '' : group.length > 1 ? ` [one video file together with ${group.filter((e) => e !== i.episode).map((e) => `E${pad2(e)}`).join(', ')}]` : ' [its own video file]';
    return `E${pad2(i.episode)} ${i.title ? `"${i.title}"` : ''}${i.duration && group[0] === i.episode ? ` ${Math.round(i.duration / 60)} min` : ''}${cut}`;
  });
}

const label = (m: MediaRow, i: ItemRow, group: ItemRow[] = [i]) =>
  isMovieMedia(m) ? m.title : `${m.title} S${pad2(i.season)}E${group.filter((g) => g.season === i.season).map((g) => pad2(g.episode)).join('+E')}`;

/**
 * Make sure one library file has a subtitle in every requested language.
 * Returns true when nothing is left pending.
 */
const busy = new Map<number, Promise<boolean>>();
const fileTurn = new Map<string, Promise<unknown>>();
/** How many files are worked on side by side. */
const SIDE_BY_SIDE = 6;
/** One fetch at a time per file, so two triggers never write two copies. */
export function ensureSubtitles(media: MediaRow, item: ItemRow): Promise<boolean> {
  const running = busy.get(item.id);
  if (running) return running;
  // Episodes that share one file take turns, so they never write the same subtitle file at once.
  const file = item.file_path ?? `item:${item.id}`;
  const before = fileTurn.get(file) ?? Promise.resolve();
  const p = before.then(() => ensureFile(media, getItemRow(item.id) ?? item)).finally(() => { busy.delete(item.id); if (fileTurn.get(file) === tail) fileTurn.delete(file); });
  const tail = p.catch(() => {});
  fileTurn.set(file, tail);
  busy.set(item.id, p);
  return p;
}

/**
 * One video file gets one subtitle, however many episodes it holds: the first episode in the file does
 * the looking, and the others then show the same result.
 */
async function ensureFile(media: MediaRow, item: ItemRow): Promise<boolean> {
  const group = sameFile(media, item);
  const lead = group[0]!;
  const done = await ensureOnce(media, getItemRow(lead.id) ?? lead, group);
  const after = getItemRow(lead.id);
  if (after) for (const g of group) if (g.id !== lead.id) run('UPDATE items SET subtitles = ?, subs_tries = ?, subs_next = ? WHERE id = ?', after.subtitles, after.subs_tries, after.subs_next, g.id);
  return done;
}

async function ensureOnce(media: MediaRow, item: ItemRow, group: ItemRow[]): Promise<boolean> {
  const wanted = mediaSubLangs(media);
  if (!item.file_path || !wanted.length) return true;
  const skip = new Set(parseJson<string[]>(item.subs_skip, []));
  const s = settings();
  let subs = parseJson<SubtitleEntry[]>(item.subtitles, []).filter((x) => x.state === 'ok');
  const missing = wanted.filter((l) => !subs.some((x) => x.lang === l));
  if (!missing.length) {
    run('UPDATE items SET subtitles = ? WHERE id = ?', JSON.stringify(subs), item.id);
    return true;
  }
  const imdb = mediaIds(media).imdb;
  const hash = await movieHash(item.file_path);
  const found = await Promise.all(missing.map(async (lang): Promise<SubtitleEntry> => {
    const name = langName(lang);
    let done = false;
    let got: SubtitleEntry | null = null;
    let lastProblem = '';
    if (!imdb) {
      lastProblem = 'this title has no IMDb id to look subtitles up by';
    } else {
      try {
        const { candidates, problems } = await findSubtitles({
          imdb, lang, hash: hash?.hash, size: hash?.size, title: media.title, year: media.year, release: item.release,
          ...(isMovieMedia(media) ? {} : {
            season: item.season, episode: item.episode,
            episodes: group.filter((g) => g.season === item.season).map((g) => g.episode), titles: group.map((g) => g.title ?? '').filter(Boolean), guide: seasonGuide(media, item.season),
          }),
        });
        if (!candidates.length) lastProblem = problems.length ? `${problems.join(' and ')} did not answer` : 'none exist yet';
        const usable = candidates.filter((c) => !skip.has(`${c.provider}|${c.name}`));
        if (candidates.length && !usable.length) lastProblem = 'every one found was already tried and turned down';
        for (const cand of rank(usable, item.release, s.subtitleHearingImpaired).slice(0, MAX_TRIES_PER_PASS)) {
          try {
            const { data, ext } = await cand.fetch();
            const check = verifySubtitle(data, lang, item.duration);
            if (!check.ok) { lastProblem = check.reason; continue; }
            const dest = sidecarPath(item.file_path!, lang, ext, { sdh: cand.hearingImpaired });
            await fs.writeFile(dest, check.text, 'utf8'); // always saved as UTF-8
            got = { lang, source: 'downloaded', state: 'ok', path: dest, from: `${cand.provider}|${cand.name}` };
            cand.good?.();
            activity('subtitle', `${label(media, item, group)}: ${name} subtitles added and checked (${check.cues} lines, from ${cand.provider})`, media.id);
            done = true;
            break;
          } catch (e) {
            lastProblem = errMsg(e);
          }
        }
      } catch (e) {
        lastProblem = errMsg(e);
      }
    }
    if (done && got) return got;
    if (item.subs_tries === 0) activity('subtitle', `${label(media, item, group)}: no good ${name} subtitles yet (${lastProblem}); will keep checking`, media.id);
    return { lang, source: 'downloaded', state: 'pending' };
  }));
  subs.push(...found);
  const pending = subs.some((x) => x.state === 'pending');
  const wait = RETRY_HOURS[Math.min(item.subs_tries, RETRY_HOURS.length - 1)]! * 3600_000;
  run('UPDATE items SET subtitles = ?, subs_tries = subs_tries + 1, subs_next = ? WHERE id = ?', JSON.stringify(subs), pending ? now() + wait : 0, item.id);
  changed('library', 'jobs');
  return !pending;
}

/** Items in the library still missing a requested subtitle language and due for another try. */
export function dueSubtitleItems(limit: number): ItemRow[] {
  const rows = all<ItemRow & { subtitle_langs: string }>(
    `SELECT items.*, media.subtitle_langs FROM items JOIN media ON media.id = items.media_id
     WHERE items.file_path IS NOT NULL AND media.subtitle_langs != '[]' AND items.subs_next <= ? ORDER BY items.subs_next LIMIT 200`,
    now(),
  );
  return rows
    .filter((r) => {
      const want = parseJson<string[]>(r.subtitle_langs, []);
      const have = parseJson<SubtitleEntry[]>(r.subtitles, []).filter((x) => x.state === 'ok').map((x) => x.lang);
      return want.some((l) => !have.includes(l));
    })
    // Episodes sharing a file are one job.
    .filter((r, i, list) => list.findIndex((x) => x.file_path === r.file_path) === i)
    .slice(0, limit);
}

export async function runSubtitleQueue(limit = 4): Promise<void> {
  await mapLimit(dueSubtitleItems(limit), SIDE_BY_SIDE, async (item) => {
    const media = getMedia(item.media_id);
    if (media) await ensureSubtitles(media, item).catch((e) => activity('error', `Subtitles for ${media.title}: ${errMsg(e)}`, media.id));
  });
}

export function pendingSubtitleCount(itemIds: number[]): number {
  if (!itemIds.length) return 0;
  const rows = all<ItemRow & { subtitle_langs: string }>(
    `SELECT items.*, media.subtitle_langs FROM items JOIN media ON media.id = items.media_id WHERE items.id IN (${itemIds.map(() => '?').join(',')})`,
    ...itemIds,
  );
  return rows.filter((r) => {
    if (!r.file_path) return false;
    const want = parseJson<string[]>(r.subtitle_langs, []);
    const have = parseJson<SubtitleEntry[]>(r.subtitles, []).filter((x) => x.state === 'ok').map((x) => x.lang);
    return want.some((l) => !have.includes(l));
  }).length;
}

/**
 * Throw away the subtitles fetched for these files (in the given languages, or all wanted ones) and get
 * different ones: the ones thrown away are remembered and not picked again.
 */
export async function redoSubtitles(media: MediaRow, items: ItemRow[], langs?: string[]): Promise<void> {
  for (const item of items) {
    if (!item.file_path) continue;
    const subs = parseJson<SubtitleEntry[]>(item.subtitles, []);
    const skip = new Set(parseJson<string[]>(item.subs_skip, []));
    const keep: SubtitleEntry[] = [];
    for (const x of subs) {
      const hit = (!langs?.length || langs.includes(x.lang)) && x.source !== 'embedded';
      if (!hit) { keep.push(x); continue; }
      if (x.from) skip.add(x.from);
      if (x.path) await fs.rm(x.path, { force: true });
    }
    run('UPDATE items SET subtitles = ?, subs_skip = ?, subs_next = 0, subs_tries = 0 WHERE id = ?', JSON.stringify(keep), JSON.stringify([...skip].slice(-40)), item.id);
  }
  changed('library');
}

/** Fetch subtitles now for these files; the ones not reached in time stay queued. Returns what each file has afterwards. */
export async function fetchSubtitlesNow(media: MediaRow, items: ItemRow[], budgetMs = 150_000): Promise<{ item: ItemRow; have: string[]; pending: string[] }[]> {
  const started = Date.now();
  const withFile = items.filter((it) => it.file_path);
  await mapLimit(withFile, SIDE_BY_SIDE, async (it) => {
    if (Date.now() - started < budgetMs) await ensureSubtitles(getMedia(media.id) ?? media, it).catch(() => false);
  });
  const out: { item: ItemRow; have: string[]; pending: string[] }[] = [];
  for (const it of withFile) {
    const after = getItemRow(it.id) ?? it;
    const subs = parseJson<SubtitleEntry[]>(after.subtitles, []);
    const want = mediaSubLangs(getMedia(media.id) ?? media);
    const have = [...new Set(subs.filter((x) => x.state === 'ok').map((x) => x.lang))];
    out.push({ item: after, have, pending: want.filter((l) => !have.includes(l)) });
  }
  return out;
}

/**
 * What would be fetched for this file in one language, without saving anything: each subtitle tried, in
 * order, and what its check said. Stops at the first good one.
 */
export async function previewSubtitles(media: MediaRow, item: ItemRow, lang: string): Promise<{ file: string; tried: { from: string; name: string; ok: boolean; note: string }[]; problems: string[] }> {
  const group = sameFile(media, item);
  const lead = group[0]!;
  const imdb = mediaIds(media).imdb;
  const tried: { from: string; name: string; ok: boolean; note: string }[] = [];
  if (!imdb || !lead.file_path) return { file: label(media, lead, group), tried, problems: ['no IMDb id or no file'] };
  const hash = await movieHash(lead.file_path);
  const { candidates, problems } = await findSubtitles({
    imdb, lang, hash: hash?.hash, size: hash?.size, title: media.title, year: media.year, release: lead.release,
    ...(isMovieMedia(media) ? {} : { season: lead.season, episode: lead.episode, episodes: group.filter((g) => g.season === lead.season).map((g) => g.episode), titles: group.map((g) => g.title ?? '').filter(Boolean), guide: seasonGuide(media, lead.season) }),
  });
  for (const cand of rank(candidates, lead.release, settings().subtitleHearingImpaired).slice(0, MAX_TRIES_PER_PASS)) {
    try {
      const { data } = await cand.fetch();
      const check = verifySubtitle(data, lang, lead.duration);
      tried.push({ from: cand.provider, name: cand.name, ok: check.ok, note: check.ok ? `${check.cues} lines` : check.reason });
      if (check.ok) break;
    } catch (e) {
      tried.push({ from: cand.provider, name: cand.name, ok: false, note: errMsg(e) });
    }
  }
  return { file: label(media, lead, group), tried, problems };
}
