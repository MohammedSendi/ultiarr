import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, ts INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,            -- metadata reference, e.g. tvmaze:123, tmdb:movie:45, imdb:tt123
  kind TEXT NOT NULL,                  -- movie | show | anime
  title TEXT NOT NULL,
  year INTEGER,
  poster TEXT,
  overview TEXT,
  status TEXT,
  runtime INTEGER,                     -- minutes
  ids TEXT NOT NULL DEFAULT '{}',
  aliases TEXT NOT NULL DEFAULT '[]',
  profile TEXT NOT NULL DEFAULT '{}',
  tracked INTEGER NOT NULL DEFAULT 0,
  track_scope TEXT NOT NULL DEFAULT 'future',
  subtitle_langs TEXT NOT NULL DEFAULT '[]',
  path TEXT,
  added_at INTEGER NOT NULL,
  refreshed_at INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL DEFAULT 0,
  tracked_since INTEGER
);

CREATE TABLE IF NOT EXISTS items (      -- an episode, or the one item of a movie (season 0, episode 0)
  id INTEGER PRIMARY KEY,
  media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  absolute INTEGER,
  title TEXT,
  air_date TEXT,
  wanted INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  file_path TEXT,
  file_size INTEGER,
  resolution INTEGER,
  codec TEXT,
  release TEXT,                        -- release name the file came from
  duration REAL,
  subtitles TEXT NOT NULL DEFAULT '[]',
  subs_next INTEGER NOT NULL DEFAULT 0,
  subs_tries INTEGER NOT NULL DEFAULT 0,
  imported_at INTEGER,
  UNIQUE (media_id, season, episode)
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  origin TEXT NOT NULL DEFAULT 'request', -- request | tracking
  scope TEXT NOT NULL,
  profile TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'active',
  stage TEXT NOT NULL DEFAULT 'search',
  message TEXT NOT NULL DEFAULT '',
  options TEXT,
  proposal TEXT,                          -- torrents suggested and waiting for approval
  auto INTEGER NOT NULL DEFAULT 0,        -- download without asking
  approved INTEGER NOT NULL DEFAULT 0,    -- the user approved a proposal for this job
  searches INTEGER NOT NULL DEFAULT 0,
  next_search INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS job_items (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (job_id, item_id)
);

CREATE TABLE IF NOT EXISTS downloads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  job_id INTEGER,
  hash TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  indexer TEXT,
  resolution INTEGER,
  state TEXT NOT NULL,                 -- checking | downloading | stalled | paused | importing | seeding | imported | failed
  message TEXT,
  covers TEXT NOT NULL DEFAULT '[]',   -- item ids this download is expected to deliver
  covers_text TEXT NOT NULL DEFAULT '',
  file_map TEXT,                       -- { "<file index>": itemId }
  progress REAL NOT NULL DEFAULT 0,
  speed INTEGER NOT NULL DEFAULT 0,
  eta INTEGER,
  seeders INTEGER,
  progress_at INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  completed_at INTEGER,
  imported_at INTEGER
);
CREATE INDEX IF NOT EXISTS downloads_hash ON downloads(hash);

CREATE TABLE IF NOT EXISTS blocklist (key TEXT PRIMARY KEY, title TEXT, reason TEXT, ts INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, media_id INTEGER, text TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
  ts INTEGER NOT NULL, job_ids TEXT
);
CREATE TABLE IF NOT EXISTS chat_context (session_id TEXT PRIMARY KEY, messages TEXT NOT NULL, updated_at INTEGER NOT NULL);
`;

export const configDir = () => process.env.ULTIARR_CONFIG_DIR || path.resolve('config');

let _db: DatabaseSync | null = null;

export function db(): DatabaseSync {
  if (!_db) {
    const file = process.env.ULTIARR_DB || path.join(configDir(), 'ultiarr.db');
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    _db = new DatabaseSync(file);
    _db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    _db.exec(SCHEMA);
    // Columns added after the first release.
    const cols = new Set((_db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('proposal')) _db.exec('ALTER TABLE jobs ADD COLUMN proposal TEXT');
    if (!cols.has('auto')) _db.exec('ALTER TABLE jobs ADD COLUMN auto INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('approved')) _db.exec('ALTER TABLE jobs ADD COLUMN approved INTEGER NOT NULL DEFAULT 0');
    const itemCols = new Set((_db.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map((c) => c.name));
    if (!itemCols.has('subs_skip')) _db.exec("ALTER TABLE items ADD COLUMN subs_skip TEXT NOT NULL DEFAULT '[]'");
  }
  return _db;
}

/** For tests: start over with an empty in-memory database. */
export function resetDb(): void {
  _db?.close();
  _db = null;
  process.env.ULTIARR_DB = ':memory:';
}

type Arg = null | number | bigint | string | Uint8Array;
const bind = (args: unknown[]): Arg[] => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : (a as Arg)));

export const all = <T = any>(sql: string, ...args: unknown[]): T[] => db().prepare(sql).all(...bind(args)) as T[];
export const get = <T = any>(sql: string, ...args: unknown[]): T | undefined => db().prepare(sql).get(...bind(args)) as T | undefined;
export const run = (sql: string, ...args: unknown[]) => db().prepare(sql).run(...bind(args));

let depth = 0;
/** Run several writes as one unit. Nested calls join the outer transaction. */
export function tx<T>(fn: () => T): T {
  if (depth > 0) return fn();
  db().exec('BEGIN');
  depth++;
  try {
    const out = fn();
    db().exec('COMMIT');
    return out;
  } catch (e) {
    db().exec('ROLLBACK');
    throw e;
  } finally {
    depth--;
  }
}

export function cacheGet<T>(key: string, maxAgeMs: number): T | undefined {
  const row = get<{ value: string; ts: number }>('SELECT value, ts FROM cache WHERE key = ?', key);
  if (!row || Date.now() - row.ts > maxAgeMs) return undefined;
  return JSON.parse(row.value) as T;
}
export function cacheSet(key: string, value: unknown): void {
  run('INSERT OR REPLACE INTO cache (key, value, ts) VALUES (?, ?, ?)', key, JSON.stringify(value), Date.now());
}
