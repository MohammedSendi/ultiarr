import { all, run, tx } from './db.js';

export interface Profile {
  resolutions?: number[];
  targetGb?: number;
  minGb?: number;
  maxGb?: number;
  codec?: 'hevc' | 'avc' | 'av1';
  mustContain?: string[];
  mustNotContain?: string[];
  prefer?: string[];
  minSeeders?: number;
  notes?: string;            // anything else the person said, in their words; read by the AI manager
}

export interface Settings {
  llmProvider: string;
  llmModel: string;
  llmBaseUrl: string;
  llmReasoning: 'off' | 'minimal' | 'low' | 'medium' | 'high';
  llmKeys: Record<string, string>;

  indexerType: 'prowlarr' | 'torznab';
  indexerUrl: string;
  indexerApiKey: string;

  qbitUrl: string;
  qbitUsername: string;
  qbitPassword: string;

  moviesDir: string;
  tvDir: string;
  animeDir: string;
  downloadsDir: string;
  namingPreset: 'plex' | 'jellyfin' | 'emby';
  animeNumbering: 'season' | 'absolute';
  importMode: 'hardlink' | 'copy' | 'move';

  removeAfterImport: boolean;
  extTo: boolean;            // also search EXT Torrents (ext.to) through the Cloudflare helper
  aiManages: boolean;        // the AI model reads results, picks torrents and checks files; off = built-in rules
  autoDownload: boolean;     // start downloads without waiting for approval
  seedRatio: number;
  seedMinutes: number;
  stalledMinutes: number;
  maxAttempts: number;
  blockedExtensions: string;
  minFreeGb: number;

  defaultProfile: Profile;
  movieRelease: 'cinema' | 'digital' | 'physical';

  subtitleLangs: string[];
  subtitleHearingImpaired: boolean;
  opensubtitlesApiKey: string;
  opensubtitlesUsername: string;
  opensubtitlesPassword: string;
  subdlApiKey: string;
  subscene: boolean;         // use Sub-Scene (sub-scene.com) as the main subtitle source

  tmdbApiKey: string;

  plexUrl: string;
  plexToken: string;
  jellyfinUrl: string;
  jellyfinApiKey: string;

  sonarrUrl: string;
  sonarrApiKey: string;
  radarrUrl: string;
  radarrApiKey: string;
  arrMode: 'readonly' | 'handoff';

  checkIntervalMinutes: number;
}

const env = process.env;
const dataDir = (env.ULTIARR_DATA_DIR || '/data').replace(/\/+$/, '');

export const DEFAULTS: Settings = {
  llmProvider: 'anthropic',
  llmModel: '',
  llmBaseUrl: '',
  llmReasoning: 'low',
  llmKeys: {},

  indexerType: 'prowlarr',
  indexerUrl: '',
  indexerApiKey: '',

  qbitUrl: '',
  qbitUsername: 'admin',
  qbitPassword: '',

  moviesDir: `${dataDir}/media/movies`,
  tvDir: `${dataDir}/media/tv`,
  animeDir: `${dataDir}/media/anime`,
  downloadsDir: `${dataDir}/downloads`,
  namingPreset: 'jellyfin',
  animeNumbering: 'season',
  importMode: 'hardlink',

  removeAfterImport: true,
  extTo: true,
  aiManages: true,
  autoDownload: false,
  seedRatio: 0,
  seedMinutes: 0,
  stalledMinutes: 30,
  maxAttempts: 4,
  blockedExtensions:
    'exe,msi,bat,cmd,com,scr,pif,lnk,vbs,vbe,js,jse,wsf,ps1,jar,apk,dll,hta,cpl,reg,sh,app,dmg,deb,rpm,iso,img,zipx',
  minFreeGb: 5,

  defaultProfile: { resolutions: [1080], minSeeders: 2 },
  movieRelease: 'digital',

  subtitleLangs: [],
  subtitleHearingImpaired: false,
  opensubtitlesApiKey: '',
  opensubtitlesUsername: '',
  opensubtitlesPassword: '',
  subdlApiKey: '',
  subscene: true,

  tmdbApiKey: '',

  plexUrl: '',
  plexToken: '',
  jellyfinUrl: '',
  jellyfinApiKey: '',

  sonarrUrl: '',
  sonarrApiKey: '',
  radarrUrl: '',
  radarrApiKey: '',
  arrMode: 'readonly',

  checkIntervalMinutes: 30,
};

export const SECRETS: (keyof Settings)[] = [
  'indexerApiKey', 'qbitPassword', 'opensubtitlesApiKey', 'opensubtitlesPassword', 'subdlApiKey', 'tmdbApiKey',
  'plexToken', 'jellyfinApiKey', 'sonarrApiKey', 'radarrApiKey',
];

const ENUMS: Partial<Record<keyof Settings, string[]>> = {
  llmReasoning: ['off', 'minimal', 'low', 'medium', 'high'],
  indexerType: ['prowlarr', 'torznab'],
  namingPreset: ['plex', 'jellyfin', 'emby'],
  animeNumbering: ['season', 'absolute'],
  importMode: ['hardlink', 'copy', 'move'],
  movieRelease: ['cinema', 'digital', 'physical'],
  arrMode: ['readonly', 'handoff'],
};

let cached: Settings | null = null;

export function settings(): Settings {
  if (!cached) {
    const saved: Record<string, unknown> = {};
    for (const r of all<{ key: string; value: string }>('SELECT key, value FROM settings')) {
      try { saved[r.key] = JSON.parse(r.value); } catch { /* ignore a corrupt value */ }
    }
    cached = { ...DEFAULTS, ...pick(saved) } as Settings;
  }
  return cached;
}

function pick(values: Record<string, unknown>): Partial<Settings> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (!(k in DEFAULTS)) continue;
    const def = (DEFAULTS as any)[k];
    if (typeof def === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a number, 0 or more`);
      out[k] = n;
    } else if (typeof def === 'boolean') {
      out[k] = v === true || v === 'true';
    } else if (Array.isArray(def)) {
      if (!Array.isArray(v)) throw new Error(`${k} must be a list`);
      out[k] = v.map(String).map((s) => s.trim()).filter(Boolean);
    } else if (typeof def === 'object') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${k} must be an object`);
      out[k] = k === 'defaultProfile' ? cleanProfile(v as Profile) : v;
    } else {
      const s = v == null ? '' : String(v).trim();
      const allowed = ENUMS[k as keyof Settings];
      if (allowed && !allowed.includes(s)) throw new Error(`${k} must be one of: ${allowed.join(', ')}`);
      out[k] = /Url$/.test(k) ? s.replace(/\/+$/, '') : s;
    }
  }
  return out as Partial<Settings>;
}

/** Validate and save changed values. Throws a plain-language Error on bad input. */
export function saveSettings(values: Record<string, unknown>): Settings {
  const clean = pick(values);
  tx(() => {
    for (const [k, v] of Object.entries(clean)) {
      run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', k, JSON.stringify(v));
    }
  });
  cached = null;
  return settings();
}

/** Settings as they would be with unsaved form values applied (for Test buttons). */
export function previewSettings(values: Record<string, unknown>): Settings {
  return { ...settings(), ...pick(values) } as Settings;
}

export function resetSettingsCache(): void {
  cached = null;
}

const numOrUndef = (v: unknown) => {
  const n = Number(v);
  return v === undefined || v === null || v === '' || !Number.isFinite(n) || n <= 0 ? undefined : n;
};
const strList = (v: unknown) =>
  Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : typeof v === 'string' && v.trim() ? [v.trim()] : undefined;

export function parseResolution(v: unknown): number | undefined {
  const s = String(v).toLowerCase().trim();
  if (['4k', 'uhd', '2160', '2160p'].includes(s)) return 2160;
  const m = /^(\d{3,4})[pi]?$/.exec(s);
  return m ? Number(m[1]) : undefined;
}

/** Normalise a profile coming from the UI or the model: drop empties, coerce numbers. */
export function cleanProfile(p: Profile | undefined | null): Profile {
  if (!p || typeof p !== 'object') return {};
  const out: Profile = {};
  const res = (Array.isArray(p.resolutions) ? p.resolutions : p.resolutions != null ? [p.resolutions] : [])
    .map(parseResolution)
    .filter((n): n is number => !!n);
  // An explicitly empty list means "any resolution" and must survive, so it can override a default.
  if (res.length || Array.isArray(p.resolutions)) out.resolutions = [...new Set(res)];
  for (const k of ['targetGb', 'minGb', 'maxGb', 'minSeeders'] as const) {
    const n = numOrUndef(p[k]);
    if (n !== undefined) out[k] = n;
  }
  if (p.codec && ['hevc', 'avc', 'av1'].includes(p.codec)) out.codec = p.codec;
  for (const k of ['mustContain', 'mustNotContain', 'prefer'] as const) {
    const l = strList(p[k]);
    if (l?.length) out[k] = l;
  }
  if (typeof p.notes === 'string' && p.notes.trim()) out.notes = p.notes.trim().slice(0, 400);
  return out;
}

/** A request's profile on top of the default one. */
export function mergeProfile(base: Profile, over: Profile | undefined): Profile {
  return { ...base, ...cleanProfile(over) };
}
