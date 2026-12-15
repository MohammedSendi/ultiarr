/**
 * Choosing releases. Plain code, no AI: filter indexer results against a title, the wanted
 * episodes and a quality profile, then pick the smallest set of downloads that covers everything.
 */
import type { Profile } from './config.js';
import { releaseKey, type RawRelease } from './indexers.js';
import { isMovieMedia, isAired, mediaTitles, type ItemRow, type MediaRow } from './library.js';
import { isPack, parseRelease, type Parsed } from './parse.js';
import { GB, norm, pad2 } from './util.js';

export interface Target {
  media: MediaRow;
  items: ItemRow[];        // every item of the title
  wanted: Set<number>;     // item ids still needed
  profile: Profile;
}

export interface Candidate {
  release: RawRelease;
  parsed: Parsed;
  covers: number[];        // items the release contains
  useful: number[];        // of those, the ones still wanted
  assign: number[];        // set by plan(): the items this download is responsible for
  misses: string[];        // profile requirements it does not meet (empty = acceptable)
  notes: string[];         // things worth telling the user that do not rule it out
  relax: Relax[];          // what would have to be loosened for it to be acceptable
  score: number;
  perItemGb: number;
}

export type Relax =
  | { kind: 'resolution'; value: number | null }
  | { kind: 'maxGb' | 'minGb'; value: number }
  | { kind: 'codec' }
  | { kind: 'mustContain' | 'mustNotContain'; value: string }
  | { kind: 'seeders' };

/** A way to loosen the request so that more releases fit, and what that would get. */
export interface Alternative {
  example: RawRelease;
  covers: number[];        // wanted items it would deliver
  misses: string[];
  relax: Relax[];
  perItemGb: number;
  seeders: number;
}

export function applyRelax(p: Profile, relax: Relax[]): Profile {
  const out: Profile = { ...p };
  for (const r of relax) {
    if (r.kind === 'resolution') out.resolutions = r.value === null ? [] : [...new Set([...(out.resolutions ?? []), r.value])];
    else if (r.kind === 'maxGb') { out.maxGb = Math.max(out.maxGb ?? 0, Math.ceil(r.value * 10) / 10); if (!p.maxGb) delete out.targetGb; }
    else if (r.kind === 'minGb') { out.minGb = Math.min(out.minGb ?? Infinity, Math.floor(r.value * 10) / 10); if (!p.minGb) delete out.targetGb; }
    else if (r.kind === 'codec') delete out.codec;
    else if (r.kind === 'mustContain') out.mustContain = (out.mustContain ?? []).filter((x) => x !== r.value);
    else if (r.kind === 'mustNotContain') out.mustNotContain = (out.mustNotContain ?? []).filter((x) => x !== r.value);
    else if (r.kind === 'seeders') out.minSeeders = 1;
  }
  if (out.resolutions?.includes(0)) out.resolutions = [];
  return out;
}

const SOURCE_SCORE: Record<string, number> = { remux: 1.0, bluray: 0.9, 'web-dl': 0.9, webrip: 0.6, hdtv: 0.2, dvd: 0 };
const SYNONYMS = [
  ['x265', 'h265', 'h 265', 'hevc'], ['x264', 'h264', 'h 264', 'avc'], ['web dl', 'webdl', 'web'], ['blu ray', 'bluray', 'bdrip', 'brrip'],
  ['dv', 'dovi', 'dolby vision'], ['dual audio', 'dual', 'multi audio'], ['hdr', 'hdr10', 'hdr10plus'],
];

function contains(haystack: string, needle: string): boolean {
  const n = norm(needle);
  if (!n) return true;
  const group = SYNONYMS.find((g) => g.includes(n)) ?? [n];
  return group.some((v) => haystack.includes(` ${v} `));
}

export function titleVariants(m: MediaRow): Set<string> {
  const out = new Set<string>();
  for (const raw of mediaTitles(m)) {
    const t = norm(raw);
    if (!t) continue;
    out.add(t);
    out.add(t.replace(/ (19|20)\d{2}$/, ''));
    if (t.startsWith('the ')) out.add(t.slice(4));
    if (m.year) out.add(`${t} ${m.year}`);
    // "Frieren: Beyond Journey's End" is often released as just "Frieren".
    if (!isMovieMedia(m) && /[:–-] /.test(raw)) out.add(norm(raw.split(/[:–] | - /)[0]!));
    out.add(t.replace(/ (us|uk)$/, ''));
  }
  out.delete('');
  return out;
}

const resLabel = (r: number | null) => (r ? `${r}p` : 'unknown resolution');

export function coversText(m: MediaRow, all: ItemRow[], ids: number[]): string {
  if (isMovieMedia(m)) return 'Movie';
  const set = new Set(ids);
  const picked = all.filter((i) => set.has(i.id));
  if (!picked.length) return '';
  const bySeason = new Map<number, ItemRow[]>();
  for (const i of picked) bySeason.set(i.season, [...(bySeason.get(i.season) ?? []), i]);
  const airedIn = (s: number) => all.filter((i) => i.season === s && isAired(i)).length;
  const parts: string[] = [];
  const fullSeasons: number[] = [];
  for (const [s, list] of [...bySeason.entries()].sort((a, b) => a[0] - b[0])) {
    if (list.length >= airedIn(s) && list.length > 1) fullSeasons.push(s);
    else if (list.length === 1) parts.push(`S${pad2(s)}E${pad2(list[0]!.episode)}`);
    else parts.push(`S${pad2(s)}E${pad2(list[0]!.episode)}-E${pad2(list[list.length - 1]!.episode)}`);
  }
  const totalSeasons = new Set(all.filter((i) => i.season >= 1 && isAired(i)).map((i) => i.season)).size;
  if (fullSeasons.length && fullSeasons.length === totalSeasons && !parts.length) return totalSeasons > 1 ? 'Whole series' : `Season ${fullSeasons[0]}`;
  if (fullSeasons.length) {
    const run = fullSeasons.length > 2 && fullSeasons[fullSeasons.length - 1]! - fullSeasons[0]! === fullSeasons.length - 1;
    parts.unshift(run ? `Seasons ${fullSeasons[0]}-${fullSeasons[fullSeasons.length - 1]}` : fullSeasons.map((s) => `Season ${s}`).join(', '));
  }
  return parts.slice(0, 4).join(', ') + (parts.length > 4 ? ` and ${parts.length - 4} more` : '');
}

export interface Evaluation { accepted: Candidate[]; near: Candidate[]; rejected: Record<string, number>; found: number }

export function evaluate(releases: RawRelease[], t: Target, blocked: Set<string>): Evaluation {
  const movie = isMovieMedia(t.media);
  const titles = titleVariants(t.media);
  const regular = t.items.filter((i) => i.season >= 1 && isAired(i));
  const bySE = new Map(t.items.map((i) => [`${i.season}:${i.episode}`, i]));
  const byAbs = new Map(regular.filter((i) => i.absolute).map((i) => [i.absolute!, i]));
  const seasonCount = new Set(regular.map((i) => i.season)).size;
  const p = t.profile;
  const lo = p.minGb ?? (p.targetGb && !p.maxGb ? p.targetGb * 0.5 : undefined);
  const hi = p.maxGb ?? (p.targetGb && !p.minGb ? p.targetGb * 1.5 : undefined);
  const rejected: Record<string, number> = {};
  const accepted: Candidate[] = [];
  const near: Candidate[] = [];
  const reject = (why: string) => { rejected[why] = (rejected[why] ?? 0) + 1; };

  for (const release of releases) {
    const r = parseRelease(release.title);
    if (blocked.has(releaseKey(release).toLowerCase()) || blocked.has(release.title.toLowerCase())) { reject('failed a check before'); continue; }
    if (!titles.has(r.title)) { reject('a different title'); continue; }
    if (r.junk) { reject(r.junk === 'cam' ? 'cinema recording' : 'sample or trailer'); continue; }
    if (r.year && t.media.year && Math.abs(r.year - t.media.year) > 1 && (movie || !r.seasons.length || r.seasons[0] === 1)) { reject('a different year'); continue; }
    if (release.seeders <= 0) { reject('nobody is sharing it'); continue; }

    let covers: ItemRow[] = [];
    if (movie) {
      if (r.seasons.length || r.episodes.length || r.complete) { reject('a series, not the movie'); continue; }
      covers = t.items.slice(0, 1);
    } else if (r.episodes.length && r.seasons.length === 1) {
      covers = r.episodes.map((e) => bySE.get(`${r.seasons[0]}:${e}`)).filter((i): i is ItemRow => !!i);
      // Some groups number a later season by running count: "S02E25" meaning episode 25 overall.
      if (!covers.length && t.media.kind === 'anime') covers = r.episodes.map((e) => byAbs.get(e)).filter((i): i is ItemRow => !!i);
    } else if (r.absolute.length) {
      covers = r.absolute.map((n) => (seasonCount === 1 ? bySE.get(`${regular[0]?.season}:${n}`) ?? byAbs.get(n) : byAbs.get(n))).filter((i): i is ItemRow => !!i);
    } else if (r.seasons.length) {
      const set = new Set(r.seasons);
      covers = regular.filter((i) => set.has(i.season));
    } else if (r.complete || (t.media.kind === 'anime' && !/movie|ova|special/i.test(release.title))) {
      covers = regular;
    }
    if (!covers.length) { reject(movie ? 'not the movie' : "can't tell which episodes it has"); continue; }
    const useful = covers.filter((i) => t.wanted.has(i.id));
    if (!useful.length) { reject('episodes that are not needed'); continue; }

    const hay = ` ${norm(release.title)} `;
    const perItemGb = release.size / GB / covers.length;
    const misses: string[] = [];
    const notes: string[] = [];
    const relax: Relax[] = [];
    if (p.resolutions?.length && !(r.resolution && p.resolutions.includes(r.resolution))) {
      misses.push(`${resLabel(r.resolution)} instead of ${p.resolutions.map((x) => `${x}p`).join(' or ')}`);
      relax.push({ kind: 'resolution', value: r.resolution });
    }
    if (p.codec && r.codec !== p.codec) { misses.push(`${r.codec ?? 'unknown codec'} instead of ${p.codec}`); relax.push({ kind: 'codec' }); }
    for (const s of p.mustContain ?? []) if (!contains(hay, s)) { misses.push(`does not say "${s}"`); relax.push({ kind: 'mustContain', value: s }); }
    for (const s of p.mustNotContain ?? []) if (contains(hay, s)) { misses.push(`contains "${s}"`); relax.push({ kind: 'mustNotContain', value: s }); }
    const unit = movie ? '' : ' per episode';
    if (release.size > 0) {
      // Size limits are guides, not walls: a little over or under is fine (900 MB asked, 950 MB is OK).
      // Packs get more room, because their per-episode figure is an average over a whole season.
      const pack = covers.length > 1;
      const hiT = hi === undefined ? undefined : hi * (pack ? 1.3 : 1.15);
      const loT = lo === undefined ? undefined : lo * (pack ? 0.5 : 0.85);
      if (hiT !== undefined && perItemGb > hiT) {
        misses.push(`${perItemGb.toFixed(1)} GB${unit}, over your ${p.maxGb ? `${p.maxGb} GB limit` : `~${p.targetGb} GB target`}`);
        relax.push({ kind: 'maxGb', value: perItemGb });
      } else if (loT !== undefined && perItemGb < loT && new Set(covers.map((i) => i.season)).size > 1) {
        // A pack spanning several seasons is worth more than the size wish: keep it, and say so.
        notes.push(`about ${Math.round(perItemGb * 1024)} MB per episode, smaller than the ${p.minGb ? `${p.minGb} GB` : `~${p.targetGb} GB`} you asked for`);
      } else if (loT !== undefined && perItemGb < loT) {
        misses.push(`${perItemGb.toFixed(1)} GB${unit}, under your ${p.minGb ? `${p.minGb} GB minimum` : `~${p.targetGb} GB target`}`);
        relax.push({ kind: 'minGb', value: perItemGb });
      }
    }
    if (release.seeders < (p.minSeeders ?? 1)) { misses.push(`only ${release.seeders} seeder${release.seeders === 1 ? '' : 's'}`); relax.push({ kind: 'seeders' }); }

    let score = Math.log1p(release.seeders) * 1.5;
    score += SOURCE_SCORE[r.source ?? ''] ?? 0.3;
    score += (p.prefer ?? []).filter((s) => contains(hay, s)).length * 2;
    if (p.targetGb && release.size > 0) score -= Math.abs(Math.log(perItemGb / p.targetGb)) * 4;
    // Inside the tolerance but outside the stated range: allowed, slightly less preferred.
    if (release.size > 0 && ((hi !== undefined && perItemGb > hi) || (lo !== undefined && perItemGb < lo))) score -= 1;
    if (r.proper) score += 0.5;
    if (!r.resolution) score -= 1;
    else if (!p.resolutions?.length) score += r.resolution >= 1080 ? 1 : 0;
    else score += (p.resolutions.length - p.resolutions.indexOf(r.resolution)) * 0.5; // earlier in the list = preferred
    if (movie && !r.year) score -= 2;
    if (useful.length / covers.length < 0.5) score -= 3; // mostly things already in the library

    const c: Candidate = {
      release, parsed: r, covers: covers.map((i) => i.id), useful: useful.map((i) => i.id), assign: [], misses, notes, relax, score, perItemGb,
    };
    (misses.length ? near : accepted).push(c);
  }
  accepted.sort((a, b) => b.score - a.score);
  near.sort((a, b) => a.misses.length - b.misses.length || b.useful.length - a.useful.length || b.score - a.score);
  return { accepted, near, rejected, found: releases.length };
}

/**
 * Cover the wanted items with as few downloads as possible: the release that fills the most gaps wins
 * each round (a complete pack, then season packs, then single episodes), with poorly seeded packs marked down.
 */
export function plan(accepted: Candidate[], wanted: Set<number>): { picks: Candidate[]; uncovered: Set<number> } {
  const left = new Set(wanted);
  const picks: Candidate[] = [];
  const pool = [...accepted];
  const seenHash = new Set<string>();
  while (left.size && pool.length) {
    let best: Candidate | null = null;
    let bestValue = 0;
    for (const c of pool) {
      const gain = c.useful.filter((id) => left.has(id)).length;
      if (!gain) continue;
      // Coverage decides: one torrent for the whole series beats season packs, which beat single episodes.
      // Seeders and quality only break ties, except that a nearly dead torrent counts for half.
      const value = gain * (c.release.seeders >= 3 ? 1 : 0.5) * 1000 + c.score;
      if (value > bestValue) { best = c; bestValue = value; }
    }
    if (!best) break;
    pool.splice(pool.indexOf(best), 1);
    const key = releaseKey(best.release);
    if (seenHash.has(key)) continue;
    seenHash.add(key);
    best.assign = best.useful.filter((id) => left.has(id));
    for (const id of best.assign) left.delete(id);
    picks.push(best);
  }
  return { picks, uncovered: left };
}

/**
 * When nothing acceptable covers some items: the distinct ways the request could be loosened
 * (720p instead of 1080p, a bigger size...), each with how much of the gap it would fill. Best first.
 */
export function alternatives(near: Candidate[], uncovered: Set<number>, max = 4): Alternative[] {
  const groups = new Map<string, Alternative & { best: number }>();
  for (const c of near) {
    const gain = c.useful.filter((id) => uncovered.has(id));
    if (!gain.length) continue;
    const sig = c.relax.map((r) => `${r.kind}:${'value' in r && typeof r.value !== 'number' ? r.value : r.kind === 'resolution' ? r.value : ''}`).sort().join('|');
    const g = groups.get(sig);
    if (!g) {
      groups.set(sig, { example: c.release, covers: gain, misses: c.misses, relax: c.relax.map((r) => ({ ...r })), perItemGb: c.perItemGb, seeders: c.release.seeders, best: c.score });
      continue;
    }
    g.covers = [...new Set([...g.covers, ...gain])];
    g.seeders = Math.max(g.seeders, c.release.seeders);
    for (const r of c.relax) {
      const mine = g.relax.find((x) => x.kind === r.kind);
      if (mine && r.kind === 'maxGb' && mine.kind === 'maxGb') mine.value = Math.max(mine.value, r.value);
      if (mine && r.kind === 'minGb' && mine.kind === 'minGb') mine.value = Math.min(mine.value, r.value);
    }
    if (c.score > g.best) { g.best = c.score; g.example = c.release; g.misses = c.misses; g.perItemGb = c.perItemGb; }
  }
  return [...groups.values()]
    .sort((a, b) => b.covers.length - a.covers.length || a.relax.length - b.relax.length || b.best - a.best)
    .slice(0, max)
    .map(({ best: _best, ...alt }) => alt);
}

export function buildQueries(t: Target): string[] {
  const m = t.media;
  const clean = (s: string) => s.replace(/[:!?,.'’()]/g, ' ').replace(/\s+/g, ' ').trim();
  const names = [clean(m.title)];
  const aliases = mediaTitles(m).slice(1).map(clean).filter((a) => a && !names.includes(a));
  names.push(...aliases.slice(0, m.kind === 'anime' ? 2 : 1));
  const short = !isMovieMedia(m) && /[:–] | - /.test(m.title) ? clean(m.title.split(/[:–] | - /)[0]!) : null;
  if (short && !names.includes(short)) names.push(short);
  const q = new Set<string>(names);
  if (isMovieMedia(m)) {
    if (m.year) q.add(`${names[0]} ${m.year}`);
    return [...q];
  }
  const wanted = t.items.filter((i) => t.wanted.has(i.id));
  const seasons = [...new Set(wanted.map((i) => i.season))].sort((a, b) => a - b);
  const main = names[0]!;
  if (seasons.length > 1) q.add(`${main} complete`);
  for (const s of seasons.slice(0, 8)) q.add(`${main} S${pad2(s)}`);
  if (wanted.length <= 6) {
    for (const i of wanted) {
      q.add(`${main} S${pad2(i.season)}E${pad2(i.episode)}`);
      if (m.kind === 'anime' && i.absolute) for (const n of names.slice(0, 2)) q.add(`${n} ${String(i.absolute).padStart(2, '0')}`);
    }
  }
  if (m.kind === 'anime') q.add(`${main} batch`);
  return [...q];
}

export { isPack };
