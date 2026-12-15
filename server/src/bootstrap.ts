/**
 * First-run wiring for the bundled Prowlarr + qBittorrent. This process starts before them, writes their
 * initial config with generated credentials, and saves the connection details, so the stack comes up
 * already connected. Existing config and saved settings are never overwritten.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { activity, changed } from './bus.js';
import { saveSettings, settings } from './config.js';
import { cacheGet, cacheSet } from './db.js';
import { addIndexers, availableIndexers, prowlarrIndexers, tagIndexersForHelper } from './indexers.js';
import { qbit } from './qbit.js';
import { clearStatusCache } from './services.js';
import { errMsg, sleep } from './util.js';

const PROWLARR_URL = process.env.ULTIARR_PROWLARR_URL || 'http://prowlarr:9696';
const QBIT_URL = process.env.ULTIARR_QBIT_URL || 'http://qbittorrent:8080';

const prowlarrXml = (key: string) => `<Config>
  <BindAddress>*</BindAddress>
  <Port>9696</Port>
  <EnableSsl>False</EnableSsl>
  <LaunchBrowser>False</LaunchBrowser>
  <ApiKey>${key}</ApiKey>
  <AuthenticationMethod>External</AuthenticationMethod>
  <AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired>
  <Branch>master</Branch>
  <LogLevel>info</LogLevel>
  <UrlBase></UrlBase>
  <InstanceName>Prowlarr</InstanceName>
  <UpdateMechanism>Docker</UpdateMechanism>
</Config>
`;

function qbitConf(password: string, downloads: string): string {
  const salt = crypto.randomBytes(16);
  const digest = crypto.pbkdf2Sync(password, salt, 100_000, 64, 'sha512');
  return `[LegalNotice]
Accepted=true

[BitTorrent]
Session\\DefaultSavePath=${downloads}
Session\\Port=6881
Session\\TempPathEnabled=false

[Preferences]
WebUI\\Username=admin
WebUI\\Password_PBKDF2="@ByteArray(${salt.toString('base64')}:${digest.toString('base64')})"
WebUI\\Port=8080
WebUI\\HostHeaderValidation=false
WebUI\\LocalHostAuth=true
`;
}

/** Runs before the HTTP server reports healthy. Only touches files that do not exist yet. */
export function seedStack(): void {
  const stack = process.env.ULTIARR_STACK_DIR;
  if (!stack) return;
  const s = settings();
  const updates: Record<string, unknown> = {};

  const xml = path.join(stack, 'prowlarr', 'config.xml');
  let key = '';
  if (fs.existsSync(xml)) key = /<ApiKey>([^<]+)<\/ApiKey>/.exec(fs.readFileSync(xml, 'utf8'))?.[1] ?? '';
  else {
    key = crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(path.dirname(xml), { recursive: true });
    fs.writeFileSync(xml, prowlarrXml(key));
  }
  if (key && !s.indexerUrl) Object.assign(updates, { indexerType: 'prowlarr', indexerUrl: PROWLARR_URL, indexerApiKey: key });

  const conf = path.join(stack, 'qbittorrent', 'qBittorrent', 'qBittorrent.conf');
  if (!fs.existsSync(conf)) {
    const password = crypto.randomBytes(9).toString('base64url');
    fs.mkdirSync(path.dirname(conf), { recursive: true });
    fs.writeFileSync(conf, qbitConf(password, s.downloadsDir));
    fs.writeFileSync(
      path.join(stack, 'credentials.txt'),
      `Logins for the bundled apps (generated on first start)\n\nqBittorrent  http://localhost:8091   user: admin   password: ${password}\nProwlarr     http://localhost:9696   (no login; reachable from this machine only)\n`,
      { mode: 0o600 },
    );
    if (!s.qbitUrl) Object.assign(updates, { qbitUrl: QBIT_URL, qbitUsername: 'admin', qbitPassword: password });
  }
  if (Object.keys(updates).length) saveSettings(updates);

  for (const dir of [s.moviesDir, s.tvDir, s.animeDir, path.join(s.downloadsDir, 'ultiarr')]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* reported by the library status check */ }
  }
}

// Public sites to try on first start so search works without any setup. Whichever pass Prowlarr's own test are kept.
const STARTER = ['The Pirate Bay', 'YTS', 'EZTV', 'Nyaa.si', 'LimeTorrents', '1337x', 'Knaben', 'BitSearch', 'TheRARBG', 'Uindex', 'SubsPlease', 'Internet Archive', 'kickasstorrents.to', 'ExtraTorrent.st', 'Torrent Downloads', 'TorrentDownload', 'Anime Tosho'];;

/** In the background after start: once Prowlarr answers, add a starter set of search sites if it has none. */
export async function finishSetup(): Promise<void> {
  const s = settings();
  if (!process.env.ULTIARR_STACK_DIR) return;
  for (let i = 0; i < 60; i++) {
    try {
      await qbit().ensureCategory(path.posix.join(s.downloadsDir, 'ultiarr'));
      break;
    } catch {
      await sleep(5000);
    }
  }
  if (s.indexerType !== 'prowlarr') return;
  // Sites already present get the Cloudflare helper too (it may have been added in a later version).
  void (async () => {
    for (let i = 0; i < 30; i++) {
      try { await tagIndexersForHelper(settings()); return; } catch { await sleep(10_000); }
    }
  })();
  if (cacheGet<boolean>('setup:starter-indexers', Infinity)) return;
  for (let i = 0; i < 60; i++) {
    try {
      const have = await prowlarrIndexers(settings(), true);
      if (have.length) { cacheSet('setup:starter-indexers', true); return; }
      const available = new Set((await availableIndexers()).map((a) => a.name));
      const names = STARTER.filter((n) => available.has(n));
      activity('info', `First start: adding search sites (${names.length} to test, this takes a minute or two)`);
      const results = await addIndexers(names);
      const added = results.filter((r) => r.ok).map((r) => r.name);
      cacheSet('setup:starter-indexers', true);
      activity('info', added.length ? `Search is ready with ${added.length} sites: ${added.join(', ')}` : 'None of the starter search sites could be reached. Add some in Settings → Indexers.');
      clearStatusCache();
      changed('status');
      return;
    } catch (e) {
      if (i === 59) activity('error', `Could not finish setting up search: ${errMsg(e)}`);
      await sleep(5000);
    }
  }
}
