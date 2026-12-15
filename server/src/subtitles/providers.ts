/** Where subtitles come from. A keyless built-in source works out of the box; official APIs are used first when configured. */
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { settings, type Settings } from '../config.js';
import { normLang } from '../library.js';
import { getJson, norm, request } from '../util.js';
import { askModel, managerReady } from '../manager.js';
import { subscene } from './subscene.js';

export interface SubQuery {
  imdb: string;            // tt1234567
  season?: number;
  episode?: number;
  lang: string;            // ISO 639-1
  hash?: string;
  size?: number;
  title?: string;          // for sources that are searched by name
  year?: number | null;
  release?: string | null; // the release the video file came from, to find subtitles timed for it
  episodes?: number[];     // every episode held in this one video file (a double episode: [5, 6]); `episode` is the first
  titles?: string[];       // the names of the episodes in this file, in order
  guide?: string[];        // the season as the library numbers it, one line per episode, for sites that number differently
}

export interface SubCandidate {
  provider: string;
  name: string;            // release or file name, for matching against the video's release
  hashMatch: boolean;
  hearingImpaired: boolean;
  downloads: number;
  order?: number;          // set by a source that already put its results in the order to try
  fetch: () => Promise<{ data: Buffer; ext: string }>;
  good?: () => void;       // told when this one was saved, so the source can offer it first for the next file
}

const extOf = (name: string) => (/\.(srt|ass|ssa|vtt)$/i.exec(name)?.[1] ?? 'srt').toLowerCase();

/** The hash OpenSubtitles uses to recognise an exact video file: size plus checksums of the first and last 64 KiB. */
export async function movieHash(file: string): Promise<{ hash: string; size: number } | null> {
  const CHUNK = 65536;
  try {
    const fh = await fs.open(file, 'r');
    try {
      const { size } = await fh.stat();
      if (size < CHUNK * 2) return null;
      let sum = BigInt(size);
      const buf = Buffer.alloc(CHUNK);
      for (const pos of [0, size - CHUNK]) {
        await fh.read(buf, 0, CHUNK, pos);
        for (let i = 0; i < CHUNK; i += 8) sum = (sum + buf.readBigUInt64LE(i)) & 0xffffffffffffffffn;
      }
      return { hash: sum.toString(16).padStart(16, '0'), size };
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- built-in (no key)

async function builtin(q: SubQuery): Promise<SubCandidate[]> {
  const id = q.season !== undefined && q.episode !== undefined ? `${q.imdb}:${q.season}:${q.episode}` : q.imdb;
  const type = q.season !== undefined ? 'series' : 'movie';
  const extra = q.hash && q.size ? `/videoHash=${q.hash}&videoSize=${q.size}` : '';
  const res = await getJson<any>(`https://opensubtitles-v3.strem.io/subtitles/${type}/${id}${extra}.json`, { timeoutMs: 20000 });
  return (res?.subtitles ?? [])
    .filter((s: any) => normLang(String(s.lang)) === q.lang && typeof s.url === 'string')
    .map((s: any): SubCandidate => ({
      provider: 'built-in',
      name: String(s.subtitleFileName ?? s.id ?? ''),
      hashMatch: s.m === 'h',
      hearingImpaired: false,
      downloads: 0,
      fetch: async () => ({ data: Buffer.from(await (await request(s.url, { timeoutMs: 30000 })).arrayBuffer()), ext: 'srt' }),
    }));
}

// ---------------------------------------------------------------- OpenSubtitles.com (API key + account)

const OS = 'https://api.opensubtitles.com/api/v1';
let osToken: { key: string; token: string; at: number } | null = null;
const osHeaders = (s: Settings) => ({ 'api-key': s.opensubtitlesApiKey, 'user-agent': 'ultiarr v1.0', accept: 'application/json' });

async function osLogin(s: Settings): Promise<string> {
  const key = `${s.opensubtitlesApiKey}|${s.opensubtitlesUsername}|${s.opensubtitlesPassword}`;
  if (osToken && osToken.key === key && Date.now() - osToken.at < 12 * 3600_000) return osToken.token;
  const res = await getJson<any>(`${OS}/login`, { headers: osHeaders(s), json: { username: s.opensubtitlesUsername, password: s.opensubtitlesPassword } });
  if (!res?.token) throw new Error('OpenSubtitles did not accept the login');
  osToken = { key, token: res.token, at: Date.now() };
  return res.token;
}

export async function testOpenSubtitles(s: Settings): Promise<string> {
  await getJson(`${OS}/infos/formats`, { headers: osHeaders(s) });
  if (s.opensubtitlesUsername && s.opensubtitlesPassword) {
    osToken = null;
    await osLogin(s);
    return 'OpenSubtitles key and login work.';
  }
  return 'OpenSubtitles key works. Add your username and password to download.';
}

async function opensubtitles(q: SubQuery, s: Settings): Promise<SubCandidate[]> {
  const res = await getJson<any>(`${OS}/subtitles`, {
    headers: osHeaders(s),
    query: {
      [q.season !== undefined ? 'parent_imdb_id' : 'imdb_id']: Number(q.imdb.replace(/^tt0*/, '')),
      season_number: q.season, episode_number: q.episode, languages: q.lang, moviehash: q.hash, order_by: 'download_count',
    },
  });
  return (res?.data ?? []).flatMap((d: any): SubCandidate[] => {
    const a = d.attributes ?? {};
    const file = a.files?.[0];
    if (!file?.file_id) return [];
    return [{
      provider: 'OpenSubtitles',
      name: String(a.release ?? file.file_name ?? ''),
      hashMatch: !!a.moviehash_match,
      hearingImpaired: !!a.hearing_impaired,
      downloads: Number(a.download_count ?? 0),
      fetch: async () => {
        const token = await osLogin(s);
        const dl = await getJson<any>(`${OS}/download`, { headers: { ...osHeaders(s), authorization: `Bearer ${token}` }, json: { file_id: file.file_id } });
        if (!dl?.link) throw new Error(dl?.message ?? 'OpenSubtitles download limit reached');
        return { data: Buffer.from(await (await request(dl.link, { timeoutMs: 30000 })).arrayBuffer()), ext: extOf(String(dl.file_name ?? file.file_name ?? '')) };
      },
    }];
  });
}

// ---------------------------------------------------------------- SubDL (API key)

/** First subtitle file inside a zip archive. */
export function unzipFirstSubtitle(zip: Buffer): { data: Buffer; ext: string } | null {
  return unzipSubtitles(zip, 1)[0] ?? null;
}

/** Every subtitle file inside a zip archive. */
export function unzipSubtitles(zip: Buffer, max = 2000): { name: string; data: Buffer; ext: string }[] {
  const out: { name: string; data: Buffer; ext: string }[] = [];
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return out;
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && p + 46 <= zip.length; i++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) break;
    const method = zip.readUInt16LE(p + 10);
    const compSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const name = zip.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!/\.(srt|ass|ssa|vtt)$/i.test(name)) continue;
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataStart, dataStart + compSize);
    if (compSize > 20 * 1024 * 1024 || name.includes('__MACOSX')) continue;
    try {
      out.push({ name: name.slice(name.lastIndexOf('/') + 1), data: method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: 30 * 1024 * 1024 }), ext: extOf(name) });
    } catch {
      /* a damaged entry: skip it */
    }
    if (out.length >= max) break;
  }
  return out;
}

async function subdl(q: SubQuery, s: Settings): Promise<SubCandidate[]> {
  const res = await getJson<any>('https://api.subdl.com/api/v1/subtitles', {
    query: {
      api_key: s.subdlApiKey, imdb_id: q.imdb, languages: q.lang.toUpperCase(), subs_per_page: 30,
      type: q.season !== undefined ? 'tv' : 'movie', season_number: q.season, episode_number: q.episode,
    },
  });
  return (res?.subtitles ?? []).filter((x: any) => x.url).map((x: any): SubCandidate => ({
    provider: 'SubDL',
    name: String(x.release_name ?? x.name ?? ''),
    hashMatch: false,
    hearingImpaired: !!x.hi,
    downloads: 0,
    fetch: async () => {
      const zip = Buffer.from(await (await request(`https://dl.subdl.com${x.url}`, { timeoutMs: 30000 })).arrayBuffer());
      const file = unzipFirstSubtitle(zip);
      if (!file) throw new Error('the archive had no subtitle file in it');
      return file;
    },
  }));
}

export async function testSubdl(s: Settings): Promise<string> {
  const res = await getJson<any>('https://api.subdl.com/api/v1/subtitles', { query: { api_key: s.subdlApiKey, imdb_id: 'tt0133093', languages: 'EN', type: 'movie' } });
  if (res?.status === false) throw new Error(res.error ?? 'SubDL rejected the key');
  return 'SubDL key works.';
}

export async function testBuiltin(): Promise<string> {
  const res = await getJson<any>('https://opensubtitles-v3.strem.io/subtitles/movie/tt0133093.json', { timeoutMs: 15000 });
  if (!Array.isArray(res?.subtitles)) throw new Error('unexpected answer');
  return 'The built-in subtitle source is reachable.';
}

/** Every configured source, queried together. A source that fails is skipped and named in `problems`. */
export async function findSubtitles(q: SubQuery): Promise<{ candidates: SubCandidate[]; problems: string[] }> {
  const s = settings();
  const sources: [string, Promise<SubCandidate[]>][] = [];
  if (s.subscene) sources.push(['Sub-Scene', subscene(q)]);
  if (s.opensubtitlesApiKey && s.opensubtitlesUsername && s.opensubtitlesPassword) sources.push(['OpenSubtitles', opensubtitles(q, s)]);
  if (s.subdlApiKey) sources.push(['SubDL', subdl(q, s)]);
  sources.push(['the built-in source', builtin(q)]);
  // A file of several short stories is often listed elsewhere as ONE episode under the half hour's own
  // number (stories 4 and 5 are "episode 2"). Look under those numbers too, but from there take only
  // uploads that name one of this file's stories, so a different half hour can never slip in.
  if ((q.episodes?.length ?? 0) > 1 && q.episode !== undefined && q.titles?.some((t) => norm(t).length > 3)) {
    const wanted = q.titles.map((t) => norm(t)).filter((t) => t.length > 3);
    const named = (list: SubCandidate[]) => list.filter((c) => wanted.some((t) => norm(c.name).includes(t)));
    for (const n of new Set([Math.ceil(q.episode / 2), Math.ceil(q.episode / 3)])) {
      if (n === q.episode || n < 1) continue;
      const alt = { ...q, episode: n, hash: undefined, size: undefined };
      if (s.opensubtitlesApiKey && s.opensubtitlesUsername && s.opensubtitlesPassword) sources.push(['OpenSubtitles', opensubtitles(alt, s).then(named)]);
      if (s.subdlApiKey) sources.push(['SubDL', subdl(alt, s).then(named)]);
      sources.push(['the built-in source', builtin(alt).then(named)]);
    }
  }
  const candidates: SubCandidate[] = [];
  const problems: string[] = [];
  for (const [name, p] of sources) {
    try {
      candidates.push(...(await p));
    } catch {
      if (!problems.includes(name)) problems.push(name);
    }
  }
  // A video file holding several episodes needs a subtitle made for that same combined file. These
  // sources are asked by episode number, so what they return is checked by name before it is tried.
  if ((q.episodes?.length ?? 0) > 1) {
    const mine = candidates.filter((c) => c.provider === 'Sub-Scene');
    const rest = candidates.filter((c) => c.provider !== 'Sub-Scene');
    return { candidates: [...mine, ...(await sameCut(rest, q))], problems };
  }
  return { candidates, problems };
}

const CUT_SYSTEM = `Someone has ONE video file that holds several episodes of a show back to back (a double episode, or a half hour made of two or three short cartoons). You get subtitle uploads by the name of the video release each was made for. Pick the ones made for a video holding exactly the same episodes: the name shows a range or several episode numbers ("S01E01-E03", "S01E04E05", "1x01-02"), or the titles of all the stories in the file. A name with one episode number and one story title is a subtitle for a single story and does not fit. Some sites number the half hour as one episode: a name with a single number can still fit when nothing in it points at one story and the person's file is the half hour that number would be; include it only when you are confident. Answer with same_cut: the numbers of the uploads that fit, best first, comma separated; empty when none fit.`;
const CUT_TOOL = { name: 'same_cut', description: 'Uploads made for a video holding exactly these episodes.', parameters: { type: 'object', properties: { fit: { type: 'string' } }, required: ['fit'] } };

async function sameCut(cands: SubCandidate[], q: SubQuery): Promise<SubCandidate[]> {
  if (!cands.length) return [];
  const eps = q.episodes!;
  const list = cands.slice(0, 80);
  if (managerReady()) {
    const call = await askModel(CUT_SYSTEM, [
      `Show: ${q.title ?? ''}, season ${q.season}. The person's video file holds episodes ${eps.join(', ')} of the season as their library numbers it.`,
      `Their file comes from this release: "${q.release ?? 'unknown'}"`,
      ...(q.guide?.length ? ['', 'Their episodes:', ...q.guide] : []),
      '', 'Uploads (number | made for release):', ...list.map((c, i) => `${i + 1} | ${c.name.slice(0, 200)}`),
    ].join('\n'), [CUT_TOOL], 90_000).catch(() => null);
    if (call) {
      const picked = String(call.args.fit ?? '').split(/[^0-9]+/).filter(Boolean).map((n) => list[Number(n) - 1]).filter((c): c is SubCandidate => !!c);
      return [...new Set(picked)];
    }
  }
  // Without a model: only names that spell out the same range.
  const first = eps[0]!, last = eps[eps.length - 1]!;
  const range = new RegExp(`e0*${first}(?:[ ._-]*e0*\\d+)*[ ._-]*-?[ ._-]*e?0*${last}(?!\\d)`, 'i');
  return list.filter((c) => range.test(c.name));
}
