/** Tell Plex / Jellyfin / Emby to scan just the folder that changed. */
import { activity } from './bus.js';
import { settings, type Settings } from './config.js';
import { errMsg, getJson, request } from './util.js';

export async function testJellyfin(s: Settings): Promise<string> {
  const info = await getJson<any>(`${s.jellyfinUrl}/System/Info`, { headers: { 'x-emby-token': s.jellyfinApiKey } });
  return `${info.ProductName ?? 'Jellyfin'} ${info.Version ?? ''}`.trim();
}

export async function testPlex(s: Settings): Promise<string> {
  const info = await getJson<any>(`${s.plexUrl}/identity`, { headers: { accept: 'application/json', 'x-plex-token': s.plexToken } });
  await getJson(`${s.plexUrl}/library/sections`, { headers: { accept: 'application/json', 'x-plex-token': s.plexToken } });
  return `Plex ${info?.MediaContainer?.version ?? ''}`.trim();
}

async function refreshJellyfin(s: Settings, folder: string): Promise<void> {
  await request(`${s.jellyfinUrl}/Library/Media/Updated`, {
    headers: { 'x-emby-token': s.jellyfinApiKey },
    json: { Updates: [{ Path: folder, UpdateType: 'Created' }] },
  });
}

async function refreshPlex(s: Settings, folder: string): Promise<void> {
  const headers = { accept: 'application/json', 'x-plex-token': s.plexToken };
  const sections = await getJson<any>(`${s.plexUrl}/library/sections`, { headers });
  for (const dir of sections?.MediaContainer?.Directory ?? []) {
    const roots: string[] = (dir.Location ?? []).map((l: any) => String(l.path).replace(/\/+$/, ''));
    if (roots.some((r) => folder === r || folder.startsWith(r + '/'))) {
      await request(`${s.plexUrl}/library/sections/${dir.key}/refresh`, { headers, query: { path: folder } });
      return;
    }
  }
}

/** Best effort: a media server being down must never hold up an import. */
export async function refreshMediaServers(folder: string, mediaId: number | null): Promise<void> {
  const s = settings();
  const jobs: [string, Promise<void>][] = [];
  if (s.jellyfinUrl && s.jellyfinApiKey) jobs.push(['Jellyfin', refreshJellyfin(s, folder)]);
  if (s.plexUrl && s.plexToken) jobs.push(['Plex', refreshPlex(s, folder)]);
  for (const [name, p] of jobs) {
    try {
      await p;
    } catch (e) {
      activity('error', `Could not tell ${name} about the new files: ${errMsg(e)}`, mediaId);
    }
  }
}
