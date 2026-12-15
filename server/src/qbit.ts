/** qBittorrent Web API client (v4.5+ and v5). */
import { settings, type Settings } from './config.js';
import { HttpError } from './util.js';

export const CATEGORY = 'ultiarr';

export interface QTorrent {
  hash: string; name: string; state: string; progress: number; size: number; total_size: number; dlspeed: number;
  eta: number; num_seeds: number; num_complete: number; ratio: number; save_path: string; content_path: string;
  completion_on: number; added_on: number; seeding_time: number; amount_left: number; category: string;
}
export interface QFile { index: number; name: string; size: number; progress: number; priority: number }

export class QbitError extends Error {}

export class Qbit {
  private cookie = '';
  constructor(private s: Settings) {}

  private async login(): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.s.qbitUrl}/api/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', referer: this.s.qbitUrl },
        body: new URLSearchParams({ username: this.s.qbitUsername, password: this.s.qbitPassword }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new QbitError("Can't reach qBittorrent at that address");
    }
    const text = (await res.text()).trim();
    // v4 answers 200 "Ok." / "Fails."; v5.2+ answers 204, or 401 on bad credentials.
    if (!(res.status === 204 || (res.status === 200 && text !== 'Fails.'))) {
      throw new QbitError(res.status === 403 ? 'qBittorrent has temporarily blocked logins after too many failures' : 'qBittorrent rejected the username or password');
    }
    const set = res.headers.getSetCookie?.() ?? [];
    this.cookie = set.map((c) => c.split(';')[0]).join('; ');
  }

  private async call(method: 'GET' | 'POST', path: string, params?: Record<string, string>, form?: FormData): Promise<Response> {
    if (!this.s.qbitUrl) throw new QbitError('No torrent client is set up yet');
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.cookie) await this.login();
      const url = new URL(`${this.s.qbitUrl}/api/v2${path}`);
      let body: BodyInit | undefined;
      const headers: Record<string, string> = { cookie: this.cookie, referer: this.s.qbitUrl };
      if (method === 'GET') for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
      else if (form) body = form;
      else {
        body = new URLSearchParams(params ?? {});
        headers['content-type'] = 'application/x-www-form-urlencoded';
      }
      let res: Response;
      try {
        res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(30000) });
      } catch {
        throw new QbitError("Can't reach qBittorrent");
      }
      if (res.status === 403 && attempt === 0) { this.cookie = ''; continue; }
      if (res.status >= 400) throw new QbitError(`qBittorrent refused ${path} (${res.status})`);
      return res;
    }
    throw new QbitError('qBittorrent login keeps expiring');
  }

  async version(): Promise<string> {
    return (await (await this.call('GET', '/app/version')).text()).trim();
  }

  async freeSpace(): Promise<number | null> {
    try {
      const d: any = await (await this.call('GET', '/sync/maindata')).json();
      return typeof d?.server_state?.free_space_on_disk === 'number' ? d.server_state.free_space_on_disk : null;
    } catch {
      return null;
    }
  }

  /**
   * Add a torrent without letting it download yet: a .torrent starts stopped; a magnet runs only until its
   * file list arrives. Either way nothing is fetched before the file check.
   */
  async add(src: { magnet: string } | { data: Buffer; name: string }, savePath: string): Promise<void> {
    const form = new FormData();
    form.set('category', CATEGORY);
    form.set('savepath', savePath);
    form.set('autoTMM', 'false');
    if ('magnet' in src) {
      form.set('urls', src.magnet);
      form.set('stopCondition', 'MetadataReceived');
    } else {
      form.set('torrents', new Blob([new Uint8Array(src.data)], { type: 'application/x-bittorrent' }), `${src.name}.torrent`);
      form.set('paused', 'true');
      form.set('stopped', 'true');
    }
    const res = await this.call('POST', '/torrents/add', undefined, form);
    const text = (await res.text()).trim();
    let failed = /^fail/i.test(text);
    try {
      const counts = JSON.parse(text);
      if (counts && typeof counts === 'object' && counts.failure_count > 0) failed = true;
    } catch { /* v4 answers plain text */ }
    if (failed) throw new QbitError('qBittorrent refused the torrent (invalid, or already added)');
  }

  async list(hashes?: string[]): Promise<QTorrent[]> {
    const params: Record<string, string> = { category: CATEGORY };
    if (hashes?.length) params.hashes = hashes.join('|');
    return (await this.call('GET', '/torrents/info', params)).json() as Promise<QTorrent[]>;
  }

  async files(hash: string): Promise<QFile[]> {
    const list = (await (await this.call('GET', '/torrents/files', { hash })).json()) as any[];
    return list.map((f, i) => ({ index: f.index ?? i, name: f.name, size: f.size, progress: f.progress, priority: f.priority }));
  }

  async setFilePriority(hash: string, indexes: number[], priority: 0 | 1): Promise<void> {
    if (indexes.length) await this.call('POST', '/torrents/filePrio', { hash, id: indexes.join('|'), priority: String(priority) });
  }

  /** v5 renamed pause/resume to stop/start; try the new name first. */
  private async either(a: string, b: string, hash: string): Promise<void> {
    try {
      await this.call('POST', a, { hashes: hash });
    } catch {
      await this.call('POST', b, { hashes: hash });
    }
  }
  start = (hash: string) => this.either('/torrents/start', '/torrents/resume', hash);
  stop = (hash: string) => this.either('/torrents/stop', '/torrents/pause', hash);

  async remove(hash: string, deleteFiles: boolean): Promise<void> {
    // The client may be shared with Sonarr, Radarr or the user's own torrents: only ever remove ours.
    const found = (await (await this.call('GET', '/torrents/info', { hashes: hash })).json()) as QTorrent[];
    if (!found.length || found.some((t) => t.category !== CATEGORY)) return;
    await this.call('POST', '/torrents/delete', { hashes: hash, deleteFiles: String(deleteFiles) });
  }

  async ensureCategory(savePath: string): Promise<void> {
    try {
      await this.call('POST', '/torrents/createCategory', { category: CATEGORY, savePath });
    } catch { /* exists */ }
  }
}

let client: { s: Settings; q: Qbit } | null = null;
/** Shared client, rebuilt when settings change. */
export function qbit(): Qbit {
  const s = settings();
  if (!client || client.s !== s) client = { s, q: new Qbit(s) };
  return client.q;
}

export const isQbitDown = (e: unknown) => e instanceof QbitError || e instanceof HttpError;
