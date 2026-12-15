/**
 * Release and file name parser. Turns "Show.S01E02.1080p.WEB-DL.x265-GRP" or
 * "[Group] Title - 12v2 (1080p) [ABCD1234].mkv" into structured fields.
 */
import { norm } from './util.js';

export interface Parsed {
  raw: string;
  title: string;            // normalised title text
  year: number | null;
  seasons: number[];
  episodes: number[];       // with exactly one season
  absolute: number[];       // anime-style absolute episode numbers
  complete: boolean;        // "complete series" / batch without season numbers
  resolution: number | null;
  source: string | null;
  codec: 'hevc' | 'avc' | 'av1' | null;
  hdr: string | null;
  group: string | null;
  proper: boolean;
  junk: string | null;      // cam, telesync, sample, trailer...
}

const B = '(?<![a-z0-9])';
const E = '(?![a-z0-9])';
const RES = new RegExp(`${B}(2160|1440|1080|720|576|480)[pi]${E}`, 'i');
const RES_WxH = /(?<!\d)(3840|1920|1280)\s?x\s?(2160|1080|720)(?!\d)/i;
const UHD = new RegExp(`${B}(4k|uhd)${E}`, 'i');
const SXE = new RegExp(`${B}s(\\d{1,2})[ ._-]?e(\\d{1,4})((?:[ ._-]*(?:-|e|&|\\+)[ ._-]*e?\\d{1,4})*)${E}`, 'i');
const NXN = new RegExp(`${B}(\\d{1,2})x(\\d{2,3})((?:-\\d{2,3})?)${E}`, 'i');
const S_RANGE = new RegExp(`${B}s(\\d{1,2})(?:[ ._]*(?:-|to|thru|through|~)[ ._]*s(\\d{1,2})|-(\\d{2}))${E}`, 'i');
const SEASON_WORD = new RegExp(`${B}(?:season|saison|temporada|staffel)s?[ ._-]*(\\d{1,2})(?:[ ._]*(?:-|to|&|and)[ ._]*(\\d{1,2}))?${E}`, 'i');
const S_LIST = new RegExp(`${B}s(\\d{1,2})${E}`, 'gi');
const ORDINAL_SEASON = new RegExp(`${B}(\\d{1,2})(?:st|nd|rd|th)[ ._-]season${E}`, 'i');
const COMPLETE = new RegExp(`${B}(complete|integrale|full[ ._-]series|the[ ._-]complete[ ._-]series|all[ ._-]seasons|batch|collection)${E}`, 'i');
const YEAR = /(?<![a-z0-9])(19[2-9]\d|20[0-4]\d)(?![a-z0-9])/gi;
const EP_WORD = new RegExp(`${B}(?:e|ep|episode)[ ._-]?(\\d{1,4})(?:[ ._]*-[ ._]*(?:e|ep)?(\\d{1,4}))?${E}`, 'i');
// " - 12", " - 12v2", " - 01-12", " - 01 ~ 12"
const DASH_ABS = /\s-\s(\d{1,4})(?:v\d)?(?:\s?[-~]\s?(\d{1,4})(?:v\d)?)?(?=$|[\s\[\(.])/;
const TAIL_ABS = /(?:^|\s)(\d{2,4})(?:v\d)?(?=\s*(?:[\[\(]|$))/;
const RANGE_PAREN = /[\[\(](\d{1,4})\s?[-~]\s?(\d{1,4})[\]\)]/;

const SOURCES: [string, RegExp][] = [
  ['remux', /remux/i],
  ['bluray', /blu-?ray|bdrip|brrip|bdremux|(?<![a-z])bd(?![a-z])/i],
  ['web-dl', /web-?dl|(?<![a-z])web(?![a-z-])|amzn|nf\b|dsnp|hmax|atvp/i],
  ['webrip', /web-?rip/i],
  ['hdtv', /hdtv|pdtv/i],
  ['dvd', /dvd-?rip|dvd/i],
];
const CODECS: ['hevc' | 'avc' | 'av1', RegExp][] = [
  ['hevc', /x\.?265|h\.?265|hevc/i],
  ['avc', /x\.?264|h\.?264|avc/i],
  ['av1', new RegExp(`${B}av1${E}`, 'i')],
];
const JUNK: [string, RegExp][] = [
  ['cam', new RegExp(`${B}(cam|camrip|hdcam|hd-cam|telesync|hdts|hd-ts|telecine|tc|ts|tsrip|screener|dvdscr|scr|r5|workprint)${E}`, 'i')],
  ['sample', new RegExp(`${B}(sample|trailer|teaser|promo)${E}`, 'i')],
];
const DV = new RegExp(`${B}(dv|dovi|dolby[ ._-]?vision)${E}`, 'i');
const HDR = new RegExp(`${B}hdr(10\\+?|10plus)?${E}`, 'i');
const PROPER = new RegExp(`${B}(proper|repack|rerip|real)${E}`, 'i');
const EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|wmv|mov|torrent|srt|ass|ssa|sub|vtt)$/i;
const GROUP_TAIL = /-([a-z0-9]{2,})(?:\[[^\]]*\])?\s*$/i;
const NOT_GROUP = /^(dl|rip|hd|x264|x265|h264|h265|hevc|avc|aac|ac3|dts|web|bluray|[0-9]+)$/i;

function range(a: number, b: number): number[] {
  if (b < a || b - a > 500) return [a];
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}

function expandEpisodes(first: number, tail: string): number[] {
  const eps = [first];
  for (const m of tail.matchAll(/(-|e|&|\+)[ ._-]*e?(\d{1,4})/gi)) {
    const n = Number(m[2]);
    const last = eps[eps.length - 1]!;
    if (m[1] === '-' && n > last) eps.push(...range(last + 1, n));
    else if (!eps.includes(n)) eps.push(n);
  }
  return eps;
}

export function parseRelease(name: string): Parsed {
  const raw = name.trim();
  let t = raw.replace(EXT, '').replace(/_/g, ' ');
  const p: Parsed = {
    raw, title: '', year: null, seasons: [], episodes: [], absolute: [], complete: false,
    resolution: null, source: null, codec: null, hdr: null, group: null, proper: false, junk: null,
  };

  // Fansub style: "[Group] Title - 12 [1080p]".
  const lead = /^\[([^\]]+)\]\s*/.exec(t);
  if (lead) {
    p.group = lead[1]!.trim();
    t = t.slice(lead[0].length);
  }
  // Site prefixes such as "www.site.org - "
  t = t.replace(/^www\.[a-z0-9-]+\.[a-z]{2,4}\s*-\s*/i, '');

  const res = RES.exec(t);
  const wxh = RES_WxH.exec(t);
  if (res) p.resolution = Number(res[1]);
  else if (wxh) p.resolution = Number(wxh[2]);
  else if (UHD.test(t)) p.resolution = 2160;

  let cut = t.length; // where the title ends
  const mark = (i: number) => { if (i >= 0 && i < cut) cut = i; };

  let m: RegExpExecArray | null;
  if ((m = SXE.exec(t))) {
    p.seasons = [Number(m[1])];
    p.episodes = expandEpisodes(Number(m[2]), m[3] ?? '');
    mark(m.index);
  } else if ((m = NXN.exec(t)) && !RES_WxH.test(m[0])) {
    p.seasons = [Number(m[1])];
    const a = Number(m[2]);
    p.episodes = m[3] ? range(a, Number(m[3].slice(1))) : [a];
    mark(m.index);
  } else {
    if ((m = S_RANGE.exec(t)) && Number(m[1]) <= Number(m[2] ?? m[3])) {
      p.seasons = range(Number(m[1]), Number(m[2] ?? m[3]));
      mark(m.index);
    } else if ((m = SEASON_WORD.exec(t))) {
      const a = Number(m[1]);
      p.seasons = range(a, m[2] ? Math.max(a, Number(m[2])) : a);
      mark(m.index);
    } else if ((m = ORDINAL_SEASON.exec(t))) {
      p.seasons = [Number(m[1])];
      mark(m.index);
    } else {
      const found = [...t.matchAll(S_LIST)];
      // "S01 S15" / "S01.S15" is "S01-S15" with the dash lost on the way: a range, not two seasons.
      const pair = found.length === 2 ? /s(\d{1,2})[ ._]+s(\d{1,2})/i.exec(t.slice(found[0]!.index!)) : null;
      if (pair && pair.index <= 1 && Number(pair[2]) > Number(pair[1])) {
        p.seasons = range(Number(pair[1]), Number(pair[2]));
        mark(found[0]!.index!);
      } else if (found.length) {
        p.seasons = [...new Set(found.map((x) => Number(x[1])))].sort((a, b) => a - b);
        mark(found[0]!.index!);
      }
    }
    // Episode numbers without SxxEyy: "Episode 12", "E12", " - 12", "[01-12]".
    if ((m = EP_WORD.exec(t))) {
      const a = Number(m[1]);
      const eps = m[2] ? range(a, Number(m[2])) : [a];
      if (p.seasons.length === 1) p.episodes = eps;
      else p.absolute = eps;
      mark(m.index);
    } else if ((m = DASH_ABS.exec(t))) {
      const a = Number(m[1]);
      const looksLikeYear = !m[2] && a >= 1920 && a <= 2049;
      if (!looksLikeYear) {
        const eps = m[2] ? range(a, Number(m[2])) : [a];
        if (p.seasons.length === 1) p.episodes = eps;
        else p.absolute = eps;
        mark(m.index);
      }
    } else if ((m = RANGE_PAREN.exec(t)) && Number(m[1]) < Number(m[2])) {
      const eps = range(Number(m[1]), Number(m[2]));
      if (p.seasons.length === 1) p.episodes = eps;
      else p.absolute = eps;
      mark(m.index);
    } else if (lead && !p.seasons.length) {
      // "[Group] Title 12 [1080p]": a bare trailing number before the tags.
      const head = t.replace(/[\[\(].*$/, '').trim();
      if ((m = TAIL_ABS.exec(head)) && !(Number(m[1]) >= 1920 && Number(m[1]) <= 2049)) {
        p.absolute = [Number(m[1])];
        mark(head.lastIndexOf(m[1]!));
      }
    }
    if ((m = COMPLETE.exec(t))) {
      if (!p.seasons.length && !p.absolute.length && !p.episodes.length) p.complete = true;
      mark(m.index);
    }
  }

  for (const rx of [RES, RES_WxH, UHD]) {
    const r = rx.exec(t);
    if (r) mark(r.index);
  }
  const bracket = t.search(/[\[\(]/);
  let head = t.slice(0, cut);
  // A bracket ends the title unless it is just the year: "Title (2019)".
  if (bracket > 0 && bracket < cut && !/^[\[\(](19|20)\d{2}[\]\)]/.test(t.slice(bracket))) head = t.slice(0, bracket);

  let titleEnd = head.length;
  const years = [...head.matchAll(YEAR)];
  if (years.length) {
    const last = years[years.length - 1]!;
    // Keep a year that is the whole title ("1883", "2012").
    if (norm(head.slice(0, last.index))) {
      p.year = Number(last[1]);
      head = head.slice(0, last.index);
      titleEnd = last.index! + 4;
    }
  } else {
    const after = YEAR.exec(t.slice(cut));
    YEAR.lastIndex = 0;
    if (after) p.year = Number(after[1]);
  }
  YEAR.lastIndex = 0;
  p.title = norm(head.replace(/[-–\s]+$/, ''));

  for (const [name, rx] of SOURCES) if (rx.test(t)) { p.source = name; break; }
  for (const [name, rx] of CODECS) if (rx.test(t)) { p.codec = name; break; }
  if (DV.test(t)) p.hdr = 'dv';
  else if ((m = HDR.exec(t))) p.hdr = /\+|plus/i.test(m[1] ?? '') ? 'hdr10+' : 'hdr';
  p.proper = PROPER.test(t) || /\dv[2-9](?![a-z0-9])/i.test(t);
  const rest = t.slice(titleEnd);
  for (const [name, rx] of JUNK) if (rx.test(rest)) { p.junk = name; break; }
  if (!p.group && (m = GROUP_TAIL.exec(t)) && !NOT_GROUP.test(m[1]!)) p.group = m[1]!;
  return p;
}

export const isPack = (p: Parsed) => !p.episodes.length && !p.absolute.length && (p.seasons.length > 0 || p.complete);

export function fileExt(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}
