/** Read .torrent files (bencode) and magnet links: info hash and file list, without a torrent client. */
import { resolveExt } from './extto.js';
import crypto from 'node:crypto';
import { HttpError } from './util.js';

export interface TorrentFile { path: string; size: number }
export interface TorrentInfo { hash: string; name: string; files: TorrentFile[] }

type Node = number | Buffer | Node[] | Map<string, Node>;

function decode(buf: Buffer, i: number, spans?: Map<string, [number, number]>): [Node, number] {
  const c = buf[i];
  if (c === undefined) throw new Error('unexpected end');
  if (c === 0x69) { // i
    const end = buf.indexOf(0x65, i);
    return [Number(buf.toString('latin1', i + 1, end)), end + 1];
  }
  if (c === 0x6c) { // l
    const out: Node[] = [];
    i++;
    while (buf[i] !== 0x65) {
      const [v, n] = decode(buf, i);
      out.push(v);
      i = n;
    }
    return [out, i + 1];
  }
  if (c === 0x64) { // d
    const out = new Map<string, Node>();
    i++;
    while (buf[i] !== 0x65) {
      const [k, n] = decode(buf, i);
      const key = (k as Buffer).toString('utf8');
      const [v, n2] = decode(buf, n);
      out.set(key, v);
      if (spans && key === 'info') spans.set('info', [n, n2]);
      i = n2;
    }
    return [out, i + 1];
  }
  if (c >= 0x30 && c <= 0x39) {
    const colon = buf.indexOf(0x3a, i);
    const len = Number(buf.toString('latin1', i, colon));
    if (!Number.isFinite(len) || colon < 0 || colon + 1 + len > buf.length) throw new Error('bad string');
    return [buf.subarray(colon + 1, colon + 1 + len), colon + 1 + len];
  }
  throw new Error(`bad bencode at ${i}`);
}

export function readTorrent(data: Buffer): TorrentInfo {
  try {
    const spans = new Map<string, [number, number]>();
    const [root] = decode(data, 0, spans);
    const info = (root as Map<string, Node>).get('info') as Map<string, Node>;
    const span = spans.get('info');
    if (!info || !span) throw new Error('no info');
    const str = (n: Node | undefined) => (Buffer.isBuffer(n) ? n.toString('utf8') : '');
    const name = str(info.get('name.utf-8') ?? info.get('name'));
    const list = info.get('files') as Map<string, Node>[] | undefined;
    const files: TorrentFile[] = list
      ? list.map((f) => ({
          path: ((f.get('path.utf-8') ?? f.get('path')) as Node[]).map(str).join('/'),
          size: Number(f.get('length') ?? 0),
        }))
      : [{ path: name, size: Number(info.get('length') ?? 0) }];
    const hash = crypto.createHash('sha1').update(data.subarray(span[0], span[1])).digest('hex');
    return { hash, name, files: list ? files.map((f) => ({ ...f, path: `${name}/${f.path}` })) : files };
  } catch (e) {
    throw new Error('The site did not send a valid torrent file');
  }
}

export function magnetHash(magnet: string): string | null {
  const m = /xt=urn:btih:([a-z0-9]+)/i.exec(magnet);
  if (!m) return null;
  const h = m[1]!;
  if (h.length === 40) return h.toLowerCase();
  if (h.length === 32) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const ch of h.toUpperCase()) {
      const v = alphabet.indexOf(ch);
      if (v < 0) return null;
      bits += v.toString(2).padStart(5, '0');
    }
    return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2))).toString('hex');
  }
  return null;
}

/** Fetch what an indexer link points at. Some redirect to a magnet, which fetch can't follow, so redirects are walked by hand. */
export async function fetchTorrent(url: string): Promise<{ magnet: string } | { data: Buffer }> {
  if (url.startsWith('ext:')) return { magnet: await resolveExt(url) };
  for (let hop = 0; hop < 6; hop++) {
    let res: Response;
    try {
      res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(45000), headers: { 'user-agent': 'ultiarr/1.0' } });
    } catch {
      throw new HttpError('The site did not send the torrent in time');
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') ?? '';
      if (loc.startsWith('magnet:')) return { magnet: loc };
      url = new URL(loc, url).toString();
      continue;
    }
    if (res.status >= 400) throw new HttpError(`The site refused to send the torrent (${res.status})`, res.status);
    const data = Buffer.from(await res.arrayBuffer());
    if (data[0] !== 0x64) {
      const text = data.subarray(0, 2000).toString('utf8');
      const m = /magnet:\?xt=urn:btih:[^"'\s<]+/.exec(text);
      if (m) return { magnet: m[0].replace(/&amp;/g, '&') };
      throw new Error('The site did not send a valid torrent file');
    }
    return { data };
  }
  throw new Error('Too many redirects while fetching the torrent');
}
