/** Is everything the app depends on working? Used by the status light, the setup checklist and the Test buttons. */
import fs from 'node:fs/promises';
import { testArr } from './arr.js';
import { settings, type Settings } from './config.js';
import { prowlarrIndexers } from './indexers.js';
import { ffprobeAvailable } from './probe.js';
import { llmConfigured, testLlm } from './llm.js';
import { testJellyfin, testPlex } from './mediaserver.js';
import { tmdbCheck } from './metadata/index.js';
import { Qbit } from './qbit.js';
import { testBuiltin, testOpenSubtitles, testSubdl } from './subtitles/providers.js';
import { errMsg, getJson, HttpError, request } from './util.js';

export interface ServiceCheck { ok: boolean; configured: boolean; message: string }
const ok = (message: string): ServiceCheck => ({ ok: true, configured: true, message });
const bad = (message: string): ServiceCheck => ({ ok: false, configured: true, message });
const unset = (message: string): ServiceCheck => ({ ok: false, configured: false, message });

function explain(name: string, e: unknown): ServiceCheck {
  if (e instanceof HttpError) {
    if (e.status === 401 || e.status === 403) return bad(`${name} rejected the key or login.`);
    if (e.status === 0) return bad(`Can't reach ${name} at that address.`);
    return bad(`${name} answered with an error (${e.status}).`);
  }
  return bad(errMsg(e));
}

async function checkIndexers(s: Settings): Promise<ServiceCheck> {
  if (!s.indexerUrl) return unset('No search source is set up.');
  try {
    if (s.indexerType === 'prowlarr') {
      if (!s.indexerApiKey) return unset('The Prowlarr API key is missing.');
      const list = (await prowlarrIndexers(s, true)).filter((i) => i.enable);
      if (!list.length) return bad('Connected to Prowlarr, but no search sites are added yet.');
      return ok(`${list.length} search site${list.length === 1 ? '' : 's'} ready.`);
    }
    const res = await request(s.indexerUrl, { query: { apikey: s.indexerApiKey, t: 'caps' }, timeoutMs: 15000 });
    if ((await res.text()).slice(0, 300).includes('<error')) return bad('The search endpoint rejected the key.');
    return ok('Search endpoint ready.');
  } catch (e) {
    return explain(s.indexerType === 'prowlarr' ? 'Prowlarr' : 'the search endpoint', e);
  }
}

async function checkTorrent(s: Settings): Promise<ServiceCheck> {
  if (!s.qbitUrl) return unset('No torrent client is set up.');
  try {
    return ok(`qBittorrent ${await new Qbit(s).version()} ready.`);
  } catch (e) {
    return bad(errMsg(e) + '.');
  }
}

async function checkLlm(s: Settings, live: boolean): Promise<ServiceCheck> {
  const missing = llmConfigured(s);
  if (missing) return unset(missing);
  if (!live) return ok(`${s.llmModel} is set up.`);
  try {
    return ok(await testLlm(s));
  } catch (e) {
    return bad(errMsg(e));
  }
}

async function checkMetadata(s: Settings): Promise<ServiceCheck> {
  try {
    if (s.tmdbApiKey) {
      await tmdbCheck(s.tmdbApiKey);
      return ok('Using TMDB.');
    }
    await getJson('https://api.tvmaze.com/shows/1', { timeoutMs: 10000 });
    return ok('Using the built-in sources (no key needed).');
  } catch (e) {
    return explain(s.tmdbApiKey ? 'TMDB' : 'the built-in metadata source', e);
  }
}

async function checkSubtitles(s: Settings): Promise<ServiceCheck> {
  try {
    const parts: string[] = [];
    if (s.opensubtitlesApiKey) parts.push(await testOpenSubtitles(s));
    if (s.subdlApiKey) parts.push(await testSubdl(s));
    parts.push(await testBuiltin());
    return ok(parts.join(' '));
  } catch (e) {
    return explain('The subtitle source', e);
  }
}

async function checkLibrary(s: Settings): Promise<ServiceCheck> {
  const dirs: [string, string][] = [['Downloads', s.downloadsDir], ['Movies', s.moviesDir], ['TV', s.tvDir], ['Anime', s.animeDir]];
  const devs = new Set<number>();
  for (const [name, dir] of dirs) {
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.access(dir, fs.constants.W_OK);
      devs.add((await fs.stat(dir)).dev);
    } catch {
      return bad(`The ${name} folder (${dir}) can't be written to.`);
    }
  }
  const probe = (await ffprobeAvailable()) ? '' : ' Video checking is off because ffprobe is not installed.';
  if (s.importMode === 'hardlink' && devs.size > 1) return ok(`Folders are writable. They are on different disks, so files are copied instead of linked.${probe}`);
  return ok(`Folders are writable.${probe}`);
}

async function optional(name: string, set: boolean, test: () => Promise<string>): Promise<ServiceCheck> {
  if (!set) return unset('Not set up (optional).');
  try {
    return ok(await test());
  } catch (e) {
    return explain(name, e);
  }
}

const CHECKS: Record<string, (s: Settings, live: boolean) => Promise<ServiceCheck>> = {
  llm: checkLlm,
  indexers: checkIndexers,
  torrent: checkTorrent,
  metadata: checkMetadata,
  subtitles: checkSubtitles,
  library: checkLibrary,
  plex: (s) => optional('Plex', !!(s.plexUrl && s.plexToken), () => testPlex(s)),
  jellyfin: (s) => optional('Jellyfin', !!(s.jellyfinUrl && s.jellyfinApiKey), () => testJellyfin(s)),
  sonarr: (s) => optional('Sonarr', !!(s.sonarrUrl && s.sonarrApiKey), () => testArr('Sonarr', s)),
  radarr: (s) => optional('Radarr', !!(s.radarrUrl && s.radarrApiKey), () => testArr('Radarr', s)),
};

export const isService = (name: string) => name in CHECKS;
export const testService = (name: string, s: Settings) => CHECKS[name]!(s, true);

let cache: { at: number; s: Settings; value: Awaited<ReturnType<typeof compute>> } | null = null;

async function compute(s: Settings) {
  const names = Object.keys(CHECKS);
  const results = await Promise.all(names.map((n) => CHECKS[n]!(s, false).catch((e) => bad(errMsg(e)))));
  const services = Object.fromEntries(names.map((n, i) => [n, results[i]!])) as Record<string, ServiceCheck>;
  const ready = {
    search: services.indexers!.ok,
    chat: services.llm!.ok,
    download: services.torrent!.ok,
    library: services.library!.ok,
  };
  const setup = [
    { step: 'llm', done: services.llm!.ok, message: services.llm!.ok ? 'AI model connected' : 'Choose an AI model so you can chat' },
    { step: 'indexers', done: services.indexers!.ok, message: services.indexers!.ok ? services.indexers!.message : services.indexers!.message },
    { step: 'torrent', done: services.torrent!.ok, message: services.torrent!.ok ? 'Torrent client connected' : services.torrent!.message },
    { step: 'library', done: services.library!.ok, message: services.library!.ok ? 'Library folders ready' : services.library!.message },
  ];
  return { services, ready, setup };
}

export async function status(force = false) {
  const s = settings();
  if (!force && cache && cache.s === s && Date.now() - cache.at < 20_000) return cache.value;
  const value = await compute(s);
  cache = { at: Date.now(), s, value };
  return value;
}
export const clearStatusCache = () => { cache = null; };
