/** Release search through Prowlarr (each indexer queried separately, in parallel) or any Torznab endpoint. */
import { XMLParser } from 'fast-xml-parser';
import { settings, type Settings } from './config.js';
import { errMsg, getJson, HttpError, mapLimit, request } from './util.js';
import { EXT_NAME, extEnabled, searchExt } from './extto.js';

export interface RawRelease {
  title: string;
  size: number;
  seeders: number;
  indexer: string;
  downloadUrl: string | null;
  magnet: string | null;
  hash: string | null;
  guid: string;
  published: string | null;
}

export const releaseKey = (r: RawRelease) => (r.hash ?? '').toLowerCase() || r.guid || r.title;

interface ProwlarrIndexer { id: number; name: string; enable: boolean; protocol: string; privacy?: string }

const cooloff = new Map<string, number>(); // indexer -> skip until (after a timeout)
let indexerCache: { at: number; key: string; list: ProwlarrIndexer[] } | null = null;

function prowlarr<T = any>(s: Settings, path: string, o: Parameters<typeof getJson>[1] = {}): Promise<T> {
  return getJson<T>(`${s.indexerUrl}/api/v1${path}`, { ...o, headers: { 'x-api-key': s.indexerApiKey, ...o.headers } });
}

export async function prowlarrIndexers(s = settings(), fresh = false): Promise<ProwlarrIndexer[]> {
  const key = `${s.indexerUrl}|${s.indexerApiKey}`;
  if (!fresh && indexerCache && indexerCache.key === key && Date.now() - indexerCache.at < 60_000) return indexerCache.list;
  const list = await prowlarr<ProwlarrIndexer[]>(s, '/indexer');
  indexerCache = { at: Date.now(), key, list };
  return list;
}

async function searchProwlarr(s: Settings, query: string, skipped: Set<string>): Promise<RawRelease[]> {
  const indexers = (await prowlarrIndexers(s)).filter((i) => i.enable && i.protocol === 'torrent');
  if (!indexers.length) throw new Error('No search sites are set up yet. Add some in Settings → Indexers.');
  const batches = await mapLimit(indexers, 12, async (ix) => {
    const ck = `${s.indexerUrl}|${ix.id}`;
    if ((cooloff.get(ck) ?? 0) > Date.now()) { skipped.add(ix.name); return []; }
    try {
      return await prowlarr<any[]>(s, '/search', {
        query: [['query', query], ['type', 'search'], ['limit', 200], ['indexerIds', ix.id], ['categories', 2000], ['categories', 5000]],
        timeoutMs: 80000, // sites behind Cloudflare go through the helper, which needs 10-30 s to pass the check
      });
    } catch (e) {
      if (e instanceof HttpError && e.status === 0) cooloff.set(ck, Date.now() + 10 * 60_000);
      skipped.add(ix.name);
      return [];
    }
  });
  return batches.flat().filter((it) => (it.protocol ?? 'torrent') === 'torrent').map((it) => ({
    title: String(it.title ?? ''),
    size: Number(it.size ?? 0),
    seeders: Number(it.seeders ?? 0),
    indexer: String(it.indexer ?? '?'),
    downloadUrl: it.downloadUrl ?? null,
    magnet: it.magnetUrl ?? (String(it.guid ?? '').startsWith('magnet:') ? it.guid : null),
    hash: it.infoHash ? String(it.infoHash).toLowerCase() : null,
    guid: String(it.guid ?? it.downloadUrl ?? it.title ?? ''),
    published: it.publishDate ?? null,
  }));
}

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (name) => name === 'item' || name === 'torznab:attr' });

async function searchTorznab(s: Settings, query: string): Promise<RawRelease[]> {
  const res = await request(s.indexerUrl, { query: { apikey: s.indexerApiKey, t: 'search', q: query, cat: '2000,5000', limit: 200 }, timeoutMs: 45000 });
  const doc = xml.parse(await res.text());
  if (doc.error) throw new Error(`The search endpoint refused the request: ${doc.error.description ?? 'error'}`);
  const items: any[] = doc?.rss?.channel?.item ?? [];
  return items.map((it) => {
    const attrs: Record<string, string> = {};
    for (const a of it['torznab:attr'] ?? []) attrs[a.name] = a.value;
    const link: string | undefined = typeof it.link === 'string' ? it.link : it.enclosure?.url;
    const magnet = attrs.magneturl ?? (link?.startsWith('magnet:') ? link : null);
    return {
      title: String(it.title ?? ''),
      size: Number(it.size ?? attrs.size ?? it.enclosure?.length ?? 0),
      seeders: Number(attrs.seeders ?? 0),
      indexer: String(it.jackettindexer?.['#text'] ?? it.jackettindexer ?? attrs.indexer ?? 'torznab'),
      downloadUrl: link && !link.startsWith('magnet:') ? link : null,
      magnet,
      hash: attrs.infohash ? attrs.infohash.toLowerCase() : null,
      guid: String(it.guid?.['#text'] ?? it.guid ?? link ?? it.title),
      published: it.pubDate ?? null,
    };
  });
}

/** Run several queries at once and merge the results. Returns releases plus plain-language notes about problems. */
export async function searchReleases(queries: string[], s = settings()): Promise<{ releases: RawRelease[]; notes: string[] }> {
  if (!s.indexerUrl) throw new Error('No search source is set up yet. See Settings → Indexers.');
  const skipped = new Set<string>();
  const notes: string[] = [];
  const seen = new Map<string, RawRelease>();
  const unique = [...new Set(queries.map((q) => q.trim()).filter(Boolean))];
  let failures = 0;
  // The extra source is slow (a browser check per page), so it runs beside the others, not after them.
  // For the plain title it is read four ways: best-seeded and biggest, two pages each. The biggest ones are
  // the whole-series and multi-season packs, which never make the best-seeded page of a long show.
  const extJobs: [string, 'seeds' | 'size', number][] = unique.length
    ? [[unique[0]!, 'size', 1], [unique[0]!, 'seeds', 1], [unique[0]!, 'size', 2], [unique[0]!, 'seeds', 2], ...unique.slice(1, 6).map((q): [string, 'seeds', number] => [q, 'seeds', 1])]
    : [];
  const extra = extEnabled()
    ? mapLimit(extJobs, 3, ([q, sort, page]) => searchExt(q, sort, page).catch(() => { skipped.add(EXT_NAME); return [] as RawRelease[]; }))
    : Promise.resolve([] as RawRelease[][]);
  await mapLimit(unique, 12, async (q) => {
    try {
      const found = s.indexerType === 'prowlarr' ? await searchProwlarr(s, q, skipped) : await searchTorznab(s, q);
      for (const r of found) {
        if (!r.title) continue;
        const k = releaseKey(r);
        const prev = seen.get(k);
        if (!prev || r.seeders > prev.seeders) seen.set(k, r);
      }
    } catch (e) {
      failures++;
      const msg = errMsg(e);
      if (!notes.includes(msg)) notes.push(msg);
    }
  });
  for (const r of (await extra).flat()) {
    if (r.title && !seen.has(releaseKey(r))) seen.set(releaseKey(r), r);
  }
  if (failures === unique.length && unique.length && !seen.size) throw new Error(notes[0] ?? 'Search failed');
  if (skipped.size) notes.push(`Not answering right now: ${[...skipped].sort().join(', ')}`);
  return { releases: [...seen.values()], notes };
}

// ---------------------------------------------------------------- Prowlarr indexer management (Settings)

let schemaCache: { at: number; list: any[] } | null = null;
async function schema(s: Settings): Promise<any[]> {
  if (!schemaCache || Date.now() - schemaCache.at > 3600_000) {
    schemaCache = { at: Date.now(), list: await prowlarr<any[]>(s, '/indexer/schema', { timeoutMs: 60000 }) };
  }
  return schemaCache.list;
}

const carriesVideo = (d: any) => (d.capabilities?.categories ?? []).some((c: any) => (c.id >= 2000 && c.id < 3000) || (c.id >= 5000 && c.id < 6000));

export interface SiteField { name: string; label: string; type: 'text' | 'password' | 'checkbox' | 'select'; help: string | null; value: unknown; options?: { value: unknown; name: string }[] }

/** The settings a person has to fill in for a site (login, cookie, key...), leaving out Prowlarr's tuning knobs. */
function userFields(d: any): SiteField[] {
  const out: SiteField[] = [];
  for (const f of d.fields ?? []) {
    if (f.advanced || f.hidden || !f.name || /^(definitionFile|baseUrl|baseSettings\.|torrentBaseSettings\.)/.test(f.name)) continue;
    const type = f.type === 'password' || f.privacy === 'password' || f.privacy === 'apiKey' ? 'password'
      : f.type === 'textbox' ? 'text' : f.type === 'checkbox' ? 'checkbox' : f.type === 'select' ? 'select' : null;
    if (!type) continue;
    out.push({
      name: f.name, label: f.label ?? f.name, type, help: f.helpText ?? null, value: f.value ?? (type === 'checkbox' ? false : ''),
      ...(type === 'select' ? { options: (f.selectOptions ?? []).map((o: any) => ({ value: o.value, name: o.name })) } : {}),
    });
  }
  return out;
}

/** Every torrent site Prowlarr knows, public and private. */
export async function availableIndexers(s = settings()) {
  const have = new Set((await prowlarrIndexers(s, true)).map((i) => i.name.toLowerCase()));
  const order: Record<string, number> = { public: 0, semiPrivate: 1, private: 2 };
  const seen = new Set<string>();
  return (await schema(s))
    .filter((d) => d.protocol === 'torrent' && !seen.has(String(d.name)) && seen.add(String(d.name)))
    .map((d) => {
      const priv = d.privacy !== 'public';
      const captcha = (d.fields ?? []).some((f: any) => f.type === 'cardigannCaptcha');
      return {
        name: String(d.name), description: d.description ?? null, language: d.language ?? null,
        privacy: (d.privacy ?? 'public') as 'public' | 'semiPrivate' | 'private',
        video: carriesVideo(d), captcha,
        fields: priv ? userFields(d) : [],
        added: have.has(String(d.name).toLowerCase()),
      };
    })
    .sort((a, b) => order[a.privacy]! - order[b.privacy]! || Number(!a.video) - Number(!b.video) || Number(a.language !== 'en-US') - Number(b.language !== 'en-US') || a.name.localeCompare(b.name));
}

/**
 * Many big public sites sit behind Cloudflare's browser check. The bundled FlareSolverr passes it; this
 * registers it in Prowlarr once (under a tag) and returns the tag to put on sites that need it.
 */
let flareTag: number | null | undefined;
let flarePending: Promise<number | null> | null = null;
function flareSolverrTag(s: Settings): Promise<number | null> {
  flarePending ??= flareSetup(s).finally(() => { flarePending = null; });
  return flarePending;
}
async function flareSetup(s: Settings): Promise<number | null> {
  if (flareTag !== undefined) return flareTag;
  const url = process.env.ULTIARR_FLARESOLVERR_URL || (process.env.ULTIARR_STACK_DIR ? 'http://flaresolverr:8191' : '');
  if (!url) return (flareTag = null);
  try {
    await request(url, { timeoutMs: 8000 }); // not running: sites behind the check simply stay unavailable
    const tags = await prowlarr<{ id: number; label: string }[]>(s, '/tag');
    const tag = tags.find((t) => t.label === 'flaresolverr') ?? (await prowlarr<{ id: number }>(s, '/tag', { method: 'POST', json: { label: 'flaresolverr' } }));
    const proxies = await prowlarr<any[]>(s, '/indexerProxy');
    if (!proxies.some((p) => p.implementation === 'FlareSolverr')) {
      const def = (await prowlarr<any[]>(s, '/indexerProxy/schema')).find((p) => p.implementation === 'FlareSolverr');
      if (!def) return (flareTag = null);
      await prowlarr(s, '/indexerProxy', {
        method: 'POST',
        json: { ...def, name: 'FlareSolverr', tags: [tag.id], fields: def.fields.map((f: any) => (f.name === 'host' ? { ...f, value: `${url}/` } : f.name === 'requestTimeout' ? { ...f, value: 90 } : f)) },
        timeoutMs: 60000,
      });
    }
    return (flareTag = tag.id);
  } catch {
    return null; // try again next time
  }
}

/** Put the helper's tag on sites added before it existed. */
export async function tagIndexersForHelper(s = settings()): Promise<number> {
  const tag = await flareSolverrTag(s);
  if (tag === null) return 0;
  let n = 0;
  for (const ix of await prowlarr<any[]>(s, '/indexer')) {
    if (ix.protocol !== 'torrent' || (ix.tags ?? []).includes(tag)) continue;
    try {
      await prowlarr(s, `/indexer/${ix.id}`, { method: 'PUT', query: { forceSave: 'true' }, json: { ...ix, tags: [...(ix.tags ?? []), tag] }, timeoutMs: 60000 });
      n++;
    } catch { /* leave it as it is */ }
  }
  return n;
}

export async function addIndexers(names: string[], s = settings(), values: Record<string, unknown> = {}) {
  const defs = new Map((await schema(s)).map((d) => [String(d.name), d]));
  const profiles = await prowlarr<any[]>(s, '/appprofile').catch(() => []);
  const profileId = profiles[0]?.id ?? 1;
  const results = await mapLimit(names, 4, async (name) => {
    const d = defs.get(name);
    if (!d) return { name, ok: false, message: 'Unknown site' };
    // Prowlarr runs a live test against the site before saving; slow sites take a while.
    const fields = (d.fields ?? []).map((f: any) => (f.name in values ? { ...f, value: values[f.name] } : f));
    const post = (tags: number[]) => prowlarr(s, '/indexer', { method: 'POST', json: { ...d, fields, tags, id: 0, enable: true, appProfileId: profileId, priority: 25 }, timeoutMs: 180000 });
    // With the helper present every site carries its tag: Prowlarr only uses the helper when a site
    // actually shows the Cloudflare check, so it costs nothing for the others.
    const tag = await flareSolverrTag(s);
    try {
      await post(tag === null ? [] : [tag]);
      return { name, ok: true, message: 'Added' };
    } catch (e) {
      let detail = '';
      if (e instanceof HttpError) {
        try {
          const body = JSON.parse(e.body);
          detail = Array.isArray(body) ? body.map((x: any) => x.errorMessage).filter(Boolean).join('; ') : body.message ?? '';
        } catch { /* not JSON */ }
      }
      return { name, ok: false, message: detail ? `Not added: ${detail.slice(0, 220)}` : 'Could not be reached' };
    }
  });
  indexerCache = null;
  return results;
}

export async function removeIndexer(id: number, s = settings()): Promise<void> {
  await request(`${s.indexerUrl}/api/v1/indexer/${id}`, { method: 'DELETE', headers: { 'x-api-key': s.indexerApiKey } });
  indexerCache = null;
}
