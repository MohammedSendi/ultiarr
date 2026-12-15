/**
 * Sub-Scene (sub-scene.com) as the main subtitle source. Ported from the user's subscene.py: find the
 * title's page, list its subtitles, download the ZIP, take the subtitle file out of it.
 *
 * The site lists every season of a show as its own title ("Show - Fifth Season") and every subtitle by
 * the release name it was made for, single episodes and whole-season archives mixed together. Which
 * entry suits a given video is a judgement, so the AI model makes it (see manager.ts), the way a person
 * would scan the list; simple name matching is only the fallback when no model is set up.
 */
import { settings } from '../config.js';
import { askModel, managerReady } from '../manager.js';
import { norm, pad2 } from '../util.js';
import { unzipSubtitles, type SubCandidate, type SubQuery } from './providers.js';

const BASE = 'https://sub-scene.com';
const USER_AGENT = 'SubsceneSubtitleDownloader/1.0 (+https://sub-scene.com/)';
const FAST_MS = 350;   // gap between request starts; several may be in flight at once
const SLOW_MS = 1000;  // one a second, as the script does: used for a while after the site objects
let slowUntil = 0;
let nextSlot = 0;
/** Polite requests: evenly spaced starts, and back to one a second for ten minutes if the site objects. */
async function get(path: string): Promise<Response> {
  const gap = Date.now() < slowUntil ? SLOW_MS : FAST_MS;
  const at = Math.max(Date.now(), nextSlot);
  nextSlot = at + gap;
  if (at > Date.now()) await new Promise((r) => setTimeout(r, at - Date.now()));
  const res = await fetch(`${BASE}${path}`, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/json,*/*;q=0.8' }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 429 || res.status === 403) slowUntil = Date.now() + 10 * 60_000;
  if (res.status === 429) throw new Error('Sub-Scene asked to slow down');
  if (res.status === 403) throw new Error('Sub-Scene blocked the request');
  if (res.status !== 200) throw new Error(`Sub-Scene answered ${res.status}`);
  return res;
}

// Files are handled side by side, and many of them need the same page, list, model reading or archive.
// One at a time per key: the first caller does the work, the others then find it in the cache.
const locks = new Map<unknown, Promise<unknown>>();
function serial<T>(key: unknown, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const p = prev.then(fn, fn);
  const tail = p.catch(() => {});
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return p;
}
// What the site calls each language.
const SITE_LANG: Record<string, string[]> = {
  ar: ['arabic'], en: ['english'], fa: ['farsi/persian', 'persian'], fr: ['french'], es: ['spanish'], pt: ['portuguese', 'brazillian portuguese'],
  id: ['indonesian'], tr: ['turkish'], de: ['german'], it: ['italian'], nl: ['dutch'], sv: ['swedish'], da: ['danish'], no: ['norwegian'],
  fi: ['finnish'], pl: ['polish'], cs: ['czech'], el: ['greek'], he: ['hebrew'], hu: ['hungarian'], ro: ['romanian'], ru: ['russian'],
  uk: ['ukrainian'], bg: ['bulgarian'], hr: ['croatian'], sr: ['serbian'], sk: ['slovak'], sl: ['slovenian'], ko: ['korean'], ja: ['japanese'],
  zh: ['chinese bg code', 'big 5 code', 'chinese'], vi: ['vietnamese'], th: ['thai'], ms: ['malay'], bn: ['bengali'], hi: ['hindi'], ur: ['urdu'],
  ku: ['kurdish'], et: ['estonian'], lt: ['lithuanian'], lv: ['latvian'], is: ['icelandic'], ta: ['tamil'], te: ['telugu'], ml: ['malayalam'],
  sq: ['albanian'], bs: ['bosnian'], mk: ['macedonian'], ca: ['catalan'], tl: ['tagalog'], sw: ['swahili'], az: ['azerbaijani'], ka: ['georgian'],
};

const ONES = ['', 'First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth', 'Tenth', 'Eleventh', 'Twelfth', 'Thirteenth',
  'Fourteenth', 'Fifteenth', 'Sixteenth', 'Seventeenth', 'Eighteenth', 'Nineteenth'];
const TENS: Record<number, [string, string]> = { 2: ['Twentieth', 'Twenty'], 3: ['Thirtieth', 'Thirty'], 4: ['Fortieth', 'Forty'], 5: ['Fiftieth', 'Fifty'] };
function ordinal(n: number): string | null {
  if (n >= 1 && n < 20) return ONES[n]!;
  const t = TENS[Math.floor(n / 10)];
  if (!t) return null;
  return n % 10 === 0 ? t[0] : `${t[1]}-${ONES[n % 10]}`;
}

interface Suggested { id: number; name: string; year?: string; imdb?: string }
async function suggest(query: string): Promise<{ film: Suggested[]; tv: Suggested[] }> {
  const res = await get(`/suggest?query=${encodeURIComponent(query)}`);
  const d = (await res.json().catch(() => null)) as { film?: Suggested[]; tv?: Suggested[] } | null;
  return { film: d?.film ?? [], tv: d?.tv ?? [] };
}

const pageCache = new Map<string, { at: number; ids: number[] }>();
/** The site's page(s) for a movie, or for one season of a show. */
function findPages(q: SubQuery): Promise<number[]> {
  return serial(`pages:${q.imdb}|${q.season ?? 'm'}`, () => findPagesRaw(q));
}
async function findPagesRaw(q: SubQuery): Promise<number[]> {
  const key = `${q.imdb}|${q.season ?? 'm'}`;
  const hit = pageCache.get(key);
  if (hit && Date.now() - hit.at < (hit.ids.length ? 24 : 2) * 3600_000) return hit.ids;
  const imdbNum = Number(q.imdb.replace(/^tt/, ''));
  const same = (s: Suggested) => (s.imdb ? Number(s.imdb) === imdbNum : !!q.title && norm(s.name.split(' - ')[0]!) === norm(q.title) && (!q.year || !s.year || Math.abs(Number(s.year) - q.year) <= 1));
  let ids: number[] = [];
  if (q.season === undefined) {
    for (const query of [q.title, q.imdb].filter((x): x is string => !!x)) {
      ids = (await suggest(query)).film.filter(same).map((s) => s.id);
      if (ids.length) break;
    }
  } else {
    const ord = ordinal(q.season);
    const seasonName = ord ? new RegExp(`\\b${ord}\\s+Season\\s*$`, 'i') : null;
    const tried: Suggested[] = [];
    for (const query of [q.title && ord ? `${q.title} ${ord} Season` : null, q.title ? `${q.title} Season ${q.season}` : null, q.title, q.imdb].filter((x): x is string => !!x)) {
      const found = (await suggest(query)).tv.filter(same);
      tried.push(...found);
      ids = found.filter((s) => seasonName?.test(s.name)).map((s) => s.id);
      if (ids.length) break;
    }
    // A show the site keeps on a single page (a miniseries) has no "... Season" in its name.
    if (!ids.length) ids = [...new Set(tried.filter((s) => !/\bSeason\s*$/i.test(s.name)).map((s) => s.id))].slice(0, 2);
  }
  ids = [...new Set(ids)].slice(0, 3);
  pageCache.set(key, { at: Date.now(), ids });
  return ids;
}

export interface SiteSub { id: number; language: string; release: string; files: number; hearingImpaired: boolean; comment: string }
const clean = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

export function parseTitlePage(html: string): SiteSub[] {
  const byId = new Map<number, SiteSub>();
  for (const row of html.split(/<tr[\s>]/).slice(1)) {
    const id = Number(/href="\/subtitle\/(\d+)\/?"/.exec(row)?.[1]);
    if (!id) continue;
    const release = clean(/class="new">([\s\S]*?)<\/span>/.exec(row)?.[1] ?? '');
    const prev = byId.get(id);
    if (prev) { // the same subtitle listed under another release name it also fits
      if (release && !prev.release.includes(release) && prev.release.length < 300) prev.release += ` | ${release}`;
      continue;
    }
    byId.set(id, {
      id,
      language: clean(/class="l[^"]*">([\s\S]*?)<\/span>/.exec(row)?.[1] ?? ''),
      release,
      files: Number(/class="a3"[^>]*>\s*(\d+)/.exec(row)?.[1] ?? 1) || 1,
      hearingImpaired: /class="a41"/.test(row),
      comment: clean(/class="a6"[^>]*>\s*<div title="([^"]*)"/.exec(row)?.[1] ?? '').slice(0, 140),
    });
  }
  return [...byId.values()];
}

const listCache = new Map<number, { at: number; subs: SiteSub[] }>();
function listSubtitles(pageId: number): Promise<SiteSub[]> {
  return serial(`list:${pageId}`, () => listSubtitlesRaw(pageId));
}
async function listSubtitlesRaw(pageId: number): Promise<SiteSub[]> {
  const hit = listCache.get(pageId);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.subs;
  const subs = parseTitlePage(await (await get(`/subscene/${pageId}`)).text());
  if (listCache.size > 60) listCache.clear();
  listCache.set(pageId, { at: Date.now(), subs });
  return subs;
}

// ---------------------------------------------------------------------------------------------
// Which entries suit this video: the model reads the list once per page, language and video release.

const RANK_SYSTEM = `You are picking subtitles on a subtitle site for someone's video, the way a careful person would scan the list. Each entry is named after the video release it was timed for. Subtitles only stay in sync with a video cut the same way, so the best entry is the one made for the same release (same group, same source such as WEB-DL / AMZN / BluRay / HDTV), then one for the same kind of source, then any other.

For a series you are looking at one season's page. Entries are a mix of single episodes and archives holding many episodes ("Files" tells you how many subtitle files are inside). For every entry worth using, say which episodes of this season it covers: "all" for a whole-season archive (or one spanning several seasons that includes this one), or the episode numbers. Leave out entries that are for something else entirely, that are machine translations or marked as bad or unfinished in the comment, and partial collections you cannot place.

"fit" says how well it should sync with the person's video: 3 = made for the same release, 2 = same kind of source, 1 = unknown or a different source, but still worth trying.
Answer with subtitles_ranked. For a movie leave "episodes" out.

Numbering. The person's library numbers this season as listed under "Their episodes", and that list also says which episodes sit together in one video file of theirs. Always answer in THEIR numbering. Cartoons are often made of two or three short stories per half hour, and sites disagree about what one episode is: one counts every story, another counts the half hour ("5", or "5a" and "5b" for its parts). Work out which numbering an entry uses from the story titles in its name when it has them, and otherwise from how many entries there are compared with how many episodes they have. An entry for a half hour holding their episodes 9 and 10 covers "9,10"; an entry for part b alone covers just "10". Never guess: an entry you cannot place in their numbering is left out.`;

const RANK_TOOL = {
  name: 'subtitles_ranked',
  description: 'The entries worth using.',
  parameters: {
    type: 'object',
    properties: {
      list: {
        type: 'array',
        items: {
          type: 'object',
          properties: { n: { type: 'integer' }, episodes: { type: 'string', description: '"all", or episode numbers of this season like "5" or "5,6" or "1-13".' }, fit: { type: 'integer' } },
          required: ['n', 'fit'],
        },
      },
    },
    required: ['list'],
  },
};

interface Ranked { sub: SiteSub; episodes: 'all' | Set<number>; fit: number }

function episodeSet(text: string): 'all' | Set<number> {
  if (!text || /all/i.test(text)) return 'all';
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /(\d+)\s*(?:-\s*(\d+))?/.exec(part);
    if (!m) continue;
    for (let n = Number(m[1]); n <= Number(m[2] ?? m[1]) && out.size < 400; n++) out.add(n);
  }
  return out.size ? out : 'all';
}

const tokens = (s: string) => new Set(norm(s).split(' ').filter((t) => t.length > 1));
const overlap = (a: string, b: string) => { const B = tokens(b); return [...tokens(a)].filter((t) => B.has(t)).length; };

/** Without a model: read the episode from the entry's name, and prefer names that share words with the video's. */
function rankByRules(subs: SiteSub[], q: SubQuery): Ranked[] {
  return subs.map((sub): Ranked => {
    const m = /s(\d{1,2})[ ._-]?e(\d{1,3})(?:[ ._-]?e?(\d{1,3}))?/i.exec(sub.release) ?? /(\d{1,2})x(\d{1,3})/.exec(sub.release);
    const eps = m && sub.files <= 2 ? new Set([Number(m[2]), ...(m[3] ? [Number(m[3])] : [])]) : null;
    return { sub, episodes: q.season === undefined || !eps ? 'all' : eps, fit: Math.min(3, 1 + Math.floor(overlap(sub.release, q.release ?? '') / 3)) };
  }).filter((r) => q.season === undefined || r.episodes !== 'all' || r.sub.files > 1);
}

const rankCache = new Map<string, { at: number; ranked: Ranked[] }>();
function rankFor(pages: number[], subs: SiteSub[], q: SubQuery): Promise<Ranked[]> {
  return serial(`rank:${pages.join(',')}|${q.lang}|${q.season !== undefined ? '' : q.release ?? ''}`, () => rankForRaw(pages, subs, q));
}
async function rankForRaw(pages: number[], subs: SiteSub[], q: SubQuery): Promise<Ranked[]> {
  // A season's list is read once per language (not once per episode): the model says what each entry
  // covers, and how well an entry suits one particular video file is then a matter of comparing names.
  const series = q.season !== undefined;
  const key = `${pages.join(',')}|${q.lang}|${series ? '' : q.release ?? ''}|${subs.length}|${q.guide?.join('|').length ?? 0}`;
  const hit = rankCache.get(key);
  const fitted = (list: Ranked[]) => (series ? list.map((r) => ({ ...r, fit: Math.min(3, 1 + Math.floor(overlap(r.sub.release, q.release ?? '') / 2)) })) : list);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return fitted(hit.ranked);
  let ranked: Ranked[] | null = null;
  if (managerReady()) {
    const list = subs.slice(0, 400);
    const call = await askModel(RANK_SYSTEM, [
      `Video: ${q.title ?? 'the title'}${q.year ? ` (${q.year})` : ''}${q.season !== undefined ? `, season ${q.season} (this page is for that season)` : ', a movie'}.`,
      series ? 'Several different video files will be matched against your answer, so judge each entry on its own and give every usable one fit 1.' : `The person's video file comes from this release: "${q.release ?? 'unknown'}"`,
      `Language wanted: ${subs[0]?.language ?? q.lang}.`,
      ...(series && q.guide?.length ? ['', 'Their episodes:', ...q.guide] : []),
      '',
      'Entries (n | made for release | files | for hard of hearing | uploader comment):',
      ...list.map((s, n) => `${n + 1} | ${s.release.slice(0, 200)} | ${s.files} | ${s.hearingImpaired ? 'yes' : 'no'} | ${s.comment || '-'}`),
    ].join('\n'), [RANK_TOOL], 120_000).catch(() => null);
    if (call && Array.isArray(call.args.list)) {
      ranked = [];
      for (const r of call.args.list as { n?: unknown; episodes?: unknown; fit?: unknown }[]) {
        const sub = list[Number(r?.n) - 1];
        if (sub && !ranked.some((x) => x.sub === sub)) ranked.push({ sub, episodes: q.season === undefined ? 'all' : episodeSet(String(r.episodes ?? 'all')), fit: Math.max(1, Math.min(3, Number(r.fit) || 1)) });
      }
    }
  }
  ranked ??= rankByRules(subs, q);
  if (rankCache.size > 80) rankCache.clear();
  rankCache.set(key, { at: Date.now(), ranked });
  return fitted(ranked);
}

// ---------------------------------------------------------------------------------------------
// Inside an archive: which file is which episode.

const FILES_SYSTEM = `These are the subtitle files inside one archive from a subtitle site. Say which episode each file is for, going by its name ("S01E05", "1x05", "105", "Episode 5", an episode title).

Answer in the person's own numbering, given under "Their episodes" when there is such a list. Cartoons are often two or three short stories per half hour, and archives disagree about what one episode is: some have one file per story, some one file per half hour ("05", or "05a" and "05b" for its parts). Use the story titles in the file names when they are there; otherwise compare how many files the archive has for the season with how many episodes the person has. A file for a half hour that holds their episodes 9 and 10 is S01E09+S01E10. A file for one story is that one episode. Never guess: skip files you cannot place.

Answer with files_mapped: one line per file you can place, as the file number, "=", and the episode like S01E05 (a file covering several: S01E05+S01E06).`;
const FILES_TOOL = { name: 'files_mapped', description: 'Which file is which episode.', parameters: { type: 'object', properties: { map: { type: 'string' } }, required: ['map'] } };

interface Archive { files: { name: string; data: Buffer; ext: string }[]; map: Map<string, number[]> | null; covers: Map<number, Set<string>> }
const archives = new Map<number, Archive>();

function archive(id: number): Promise<Archive> {
  return serial(`arc:${id}`, () => archiveRaw(id));
}
async function archiveRaw(id: number): Promise<Archive> {
  const hit = archives.get(id);
  if (hit) return hit;
  const zip = Buffer.from(await (await get(`/download/${id}`)).arrayBuffer());
  const files = unzipSubtitles(zip);
  if (!files.length) throw new Error('the archive had no subtitle file in it');
  const a: Archive = { files, map: null, covers: new Map() };
  if (archives.size >= 12) archives.delete(archives.keys().next().value!);
  archives.set(id, a);
  return a;
}

function episodeMap(a: Archive, q: SubQuery): Promise<Map<string, number[]>> {
  return serial(a, () => episodeMapRaw(a, q));
}
async function episodeMapRaw(a: Archive, q: SubQuery): Promise<Map<string, number[]>> {
  if (a.map) return a.map;
  const map = new Map<string, number[]>();
  const add = (key: string, i: number) => { map.set(key, [...(map.get(key) ?? []), i]); a.covers.set(i, (a.covers.get(i) ?? new Set()).add(key)); };
  let done = false;
  if (managerReady()) {
    for (let from = 0; from < a.files.length; from += 300) {
      const call = await askModel(FILES_SYSTEM, [
        `Show: ${q.title ?? ''}. The archive was listed on the page for season ${q.season}.`,
        ...(q.guide?.length ? ['', 'Their episodes:', ...q.guide] : []),
        '', 'Files (number | name):', ...a.files.slice(from, from + 300).map((f, i) => `${from + i} | ${f.name}`),
      ].join('\n'), [FILES_TOOL], 120_000).catch(() => null);
      if (!call) continue;
      done = true;
      for (const row of String(call.args.map ?? '').split(/\r?\n/)) {
        const m = /^\s*(\d+)\s*=\s*(.+)$/.exec(row);
        if (!m || !a.files[Number(m[1])]) continue;
        for (const e of m[2]!.split('+')) {
          const x = /S(\d{1,3})E(\d{1,4})/i.exec(e);
          if (x) add(`${Number(x[1])}:${Number(x[2])}`, Number(m[1]));
        }
      }
    }
  }
  if (!done) {
    a.files.forEach((f, i) => {
      const x = /s(\d{1,2})[ ._-]?e(\d{1,3})/i.exec(f.name) ?? /(?:^|\D)(\d{1,2})x(\d{1,3})(?:\D|$)/.exec(f.name);
      if (!x) return;
      add(`${Number(x[1])}:${Number(x[2])}`, i);
      // "S01E01-E03", "S01E04E05": the further episodes held in the same file
      const tail = f.name.slice(x.index + x[0].length);
      const more = /^(?:[ ._-]*e?(\d{1,3}))?(?:[ ._-]*e(\d{1,3}))?/i.exec(tail);
      const range = /^-e?(\d{1,3})/i.exec(tail);
      if (range) for (let n = Number(x[2]) + 1; n <= Number(range[1]) && n < Number(x[2]) + 6; n++) add(`${Number(x[1])}:${n}`, i);
      else if (more?.[1] && /^[ ._-]*e/i.test(tail)) for (const n of [more[1], more[2]]) if (n) add(`${Number(x[1])}:${Number(n)}`, i);
    });
  }
  a.map = map;
  return map;
}

/** Subtitles for one movie or episode, best first. */
export async function subscene(q: SubQuery): Promise<SubCandidate[]> {
  if (!settings().subscene) return [];
  const names = SITE_LANG[q.lang];
  if (!names) return [];
  const pages = await findPages(q);
  if (!pages.length) return [];
  const all = (await Promise.all(pages.map(listSubtitles))).flat();
  const subs = all.filter((s) => names.some((n) => s.language.toLowerCase() === n || s.language.toLowerCase().startsWith(n)));
  if (!subs.length) return [];
  // The file as the person has it: usually one episode, but a double episode or a half hour of two or
  // three cartoons is one file holding several. Only a subtitle cut the same way can be used for it.
  const want = q.episode === undefined ? [] : [...new Set(q.episodes?.length ? q.episodes : [q.episode])].sort((x, y) => x - y);
  const same = (set: Set<number>) => set.size === want.length && want.every((e) => set.has(e));
  const stickyKey = `${pages.join(',')}|${q.lang}`;
  const ranked = (await rankFor(pages, subs, q))
    .filter((r) => {
      if (!want.length || r.episodes === 'all') return true;
      // An archive of many files is opened and searched; a single subtitle must cover exactly this file.
      return r.sub.files > 1 ? want.every((e) => (r.episodes as Set<number>).has(e)) : same(r.episodes);
    })
    // The archive that already gave a good subtitle for this season first, then best sync; at equal fit a
    // whole-season archive before single uploads (they are usually one careful person's consistent work).
    .sort((a, b) => Number(lastGood.get(stickyKey) === b.sub.id) - Number(lastGood.get(stickyKey) === a.sub.id)
      || b.fit - a.fit || Number(b.sub.files > 1) - Number(a.sub.files > 1) || b.sub.files - a.sub.files);
  const label = want.length > 1 ? `S${pad2(q.season!)}E${want.map(pad2).join('+E')} in one file` : want.length ? `S${pad2(q.season!)}E${pad2(want[0]!)}` : '';
  return ranked.slice(0, 10).map((r, order): SubCandidate => ({
    provider: 'Sub-Scene',
    name: r.sub.release,
    hashMatch: false,
    hearingImpaired: r.sub.hearingImpaired,
    downloads: 0,
    order,
    good: () => { if (r.sub.files > 1) lastGood.set(stickyKey, r.sub.id); },
    fetch: async () => {
      const a = await archive(r.sub.id);
      let pool = a.files;
      if (want.length && a.files.length > 1) {
        await episodeMap(a, q);
        const keys = want.map((e) => `${q.season}:${e}`);
        pool = a.files.filter((_, i) => { const c = a.covers.get(i); return !!c && c.size === keys.length && keys.every((k) => c.has(k)); });
        if (!pool.length) {
          const split = a.files.some((_, i) => { const c = a.covers.get(i); return !!c && keys.some((k) => c.has(k)); });
          throw new Error(split ? `the archive has ${label.replace(' in one file', '')} only cut differently from this video file` : `the archive has no file for ${label}`);
        }
      }
      // Several files for the same thing are the same subtitle timed for different releases.
      const best = pool.slice().sort((x, y) => overlap(y.name, q.release ?? '') - overlap(x.name, q.release ?? ''))[0]!;
      return { data: best.data, ext: best.ext };
    },
  }));
}

/** Per season page and language: the archive that last gave a subtitle which passed its check. */
const lastGood = new Map<string, number>();

export async function testSubscene(): Promise<string> {
  const found = await suggest('The Matrix');
  if (!found.film.length) throw new Error('Sub-Scene answered, but with no results');
  return 'Sub-Scene is reachable.';
}
