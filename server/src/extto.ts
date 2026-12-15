/**
 * EXT Torrents (ext.to) as an extra search source. Neither Prowlarr nor Jackett supports it, because the
 * site sits behind Cloudflare and hands out magnet links only to its own page script. So it is read
 * through the bundled FlareSolverr: one page load per search, and one more for each torrent that is
 * actually chosen, to get its magnet link. Fragile by nature: if the site changes, this source simply
 * reports that it is not answering and everything else carries on.
 */
import crypto from 'node:crypto';
import { settings } from './config.js';
import type { RawRelease } from './indexers.js';
import { HttpError } from './util.js';

const BASE = 'https://ext.to';
export const EXT_NAME = 'EXT Torrents';
const helperUrl = () => process.env.ULTIARR_FLARESOLVERR_URL || (process.env.ULTIARR_STACK_DIR ? 'http://flaresolverr:8191' : '');
export const extAvailable = () => !!helperUrl();
export const extEnabled = () => settings().extTo && extAvailable();

async function helper(body: Record<string, unknown>, timeoutMs = 100_000): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${helperUrl()}/v1`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxTimeout: timeoutMs - 10_000, ...body }), signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new HttpError('EXT Torrents did not answer in time');
  }
  const json = (await res.json().catch(() => null)) as any;
  if (!json || json.status !== 'ok') throw new HttpError(`EXT Torrents could not be read (${String(json?.message ?? res.status).slice(0, 120)})`);
  return json;
}

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
const text = (s: string) => decode(decode(s).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
const UNITS: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
function bytes(s: string | undefined): number {
  const m = /([\d.,]+)\s*([KMGT]?B)/i.exec(s ?? '');
  return m ? Math.round(parseFloat(m[1]!.replace(',', '')) * (UNITS[m[2]!.toUpperCase()] ?? 1)) : 0;
}

export function parseExtRows(html: string): RawRelease[] {
  const out: RawRelease[] = [];
  for (const row of html.split(/<tr[\s>]/).slice(1)) {
    const link = /<a href="(\/[^"]+-(\d+)\/)" class="torrent-title-link"[^>]*>([\s\S]*?)<\/a>/.exec(row);
    if (!link) continue;
    const cell = (label: string) => new RegExp(`<span class="add-block">${label}</span>\\s*<span[^>]*>([^<]*)</span>`).exec(row)?.[1];
    const age = /<span class="add-block">Age<\/span>\s*<span title="([^"]*)"/.exec(row)?.[1];
    const when = age ? new Date(`${age} UTC`) : null;
    out.push({
      title: text(link[3]!),
      size: bytes(cell('Size')),
      seeders: Number(cell('Seeds') ?? 0) || 0,
      indexer: EXT_NAME,
      downloadUrl: `ext:${link[1]}`,
      magnet: null,
      hash: null,
      guid: `ext:${link[2]}`,
      published: when && !Number.isNaN(when.getTime()) ? when.toISOString() : null,
    });
  }
  return out;
}

let cooloffUntil = 0;

/**
 * One page (50 rows) of results. The site lists the best-seeded first, which for a long show is all single
 * episodes; `size` lists the biggest first instead, and that is where the multi-season packs are.
 */
export async function searchExt(query: string, sort: 'seeds' | 'size' = 'seeds', page = 1): Promise<RawRelease[]> {
  if (Date.now() < cooloffUntil) throw new HttpError('EXT Torrents is paused after an error');
  try {
    const got = await helper({ cmd: 'request.get', url: `${BASE}/browse/?${page > 1 ? `page=${page}&` : ''}q=${encodeURIComponent(query).replace(/%20/g, '+')}&sort=${sort}&order=desc` });
    const html = String(got.solution?.response ?? '');
    if (got.solution?.status >= 400 || !html.includes('torrent-title-link') && !/no torrents|nothing found|0 results/i.test(html) && !html.includes('js-header-form')) {
      throw new HttpError('EXT Torrents sent a page that could not be read');
    }
    return parseExtRows(html);
  } catch (e) {
    cooloffUntil = Date.now() + 5 * 60_000;
    throw e;
  }
}

/** Turn an `ext:/path-123/` reference into its magnet link, the way the site's own page does it. */
export async function resolveExt(ref: string): Promise<string> {
  const path = ref.replace(/^ext:/, '');
  const id = /-(\d+)\/?$/.exec(path)?.[1];
  if (!id) throw new HttpError('EXT Torrents link is not valid');
  const session = `ultiarr-ext-${crypto.randomBytes(4).toString('hex')}`;
  await helper({ cmd: 'sessions.create', session }, 60_000);
  try {
    const page = await helper({ cmd: 'request.get', session, url: `${BASE}${path}` });
    const html = String(page.solution?.response ?? '');
    const pageToken = /pageToken\s*=\s*['"]([^'"]+)['"]/.exec(html)?.[1];
    const sessid = /csrfToken\s*=\s*['"]([^'"]+)['"]/.exec(html)?.[1] ?? /name="csrf-token" content="([^"]+)"/.exec(html)?.[1];
    if (!pageToken || !sessid) throw new HttpError('EXT Torrents changed its page; the magnet link could not be read');
    const ts = Math.floor(Date.now() / 1000);
    const hmac = crypto.createHash('sha256').update(`${id}|${ts}|${pageToken}`).digest('hex');
    const res = await helper({
      cmd: 'request.post', session, url: `${BASE}/ajax/getTorrentMagnet.php`,
      postData: `torrent_id=${id}&download_type=magnet&timestamp=${ts}&hmac=${hmac}&sessid=${encodeURIComponent(sessid)}`,
    }, 60_000);
    const body = text(String(res.solution?.response ?? ''));
    const json = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)) as { success?: boolean; url?: string; hash?: string; error?: string };
    const magnet = json.url?.startsWith('magnet:') ? json.url : json.hash ? `magnet:?xt=urn:btih:${json.hash}` : null;
    if (!magnet) throw new HttpError(`EXT Torrents would not give the magnet link (${json.error ?? 'no reason given'})`);
    return magnet;
  } finally {
    void helper({ cmd: 'sessions.destroy', session }, 20_000).catch(() => {});
  }
}

export async function testExt(): Promise<string> {
  const found = await searchExt('big buck bunny');
  return `EXT Torrents answered with ${found.length} results.`;
}
