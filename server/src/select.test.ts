import { beforeEach, describe, expect, it } from 'vitest';
import { all, resetDb, run } from './db.js';
import { resetSettingsCache } from './config.js';
import { checkFiles } from './filecheck.js';
import type { RawRelease } from './indexers.js';
import { getItems, getMedia, libraryPath, mediaFolder, type ItemRow, type MediaRow } from './library.js';
import { alternatives, applyRelax, buildQueries, coversText, evaluate, plan, type Target } from './select.js';
import { GB } from './util.js';

function seed(kind: 'show' | 'anime' | 'movie', title: string, seasons: number[], opts: { aliases?: string[]; year?: number; ref?: string } = {}): MediaRow {
  const info = run(
    `INSERT INTO media (ref, kind, title, year, aliases, ids, added_at) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    opts.ref ?? (kind === 'movie' ? 'imdb:tt1' : 'tvmaze:1'), kind, title, opts.year ?? 2020, JSON.stringify(opts.aliases ?? []), JSON.stringify({ imdb: 'tt1', tmdb: 99 }),
  );
  const id = Number(info.lastInsertRowid);
  if (kind === 'movie') run(`INSERT INTO items (media_id, season, episode, title, air_date) VALUES (?, 0, 0, ?, '2020-01-01')`, id, title);
  let abs = 0;
  seasons.forEach((count, s) => {
    for (let e = 1; e <= count; e++) run(`INSERT INTO items (media_id, season, episode, absolute, title, air_date) VALUES (?, ?, ?, ?, ?, '2020-01-01')`, id, s + 1, e, ++abs, `Ep ${e}`);
  });
  return getMedia(id)!;
}
const rel = (title: string, gb: number, seeders = 50): RawRelease => ({ title, size: gb * GB, seeders, indexer: 'x', downloadUrl: null, magnet: null, hash: title.toLowerCase().replace(/\W/g, '').slice(0, 40), guid: title, published: null });
const target = (m: MediaRow, profile = {}, wantedFilter: (i: ItemRow) => boolean = () => true): Target => {
  const items = getItems(m.id);
  return { media: m, items, wanted: new Set(items.filter(wantedFilter).map((i) => i.id)), profile };
};

beforeEach(() => { resetDb(); resetSettingsCache(); });

describe('evaluate + plan', () => {
  it('covers a whole series with a complete pack when one fits', () => {
    const t = target(seed('show', 'The Wire', [13, 12, 12]), { resolutions: [1080], targetGb: 2 });
    const ev = evaluate([
      rel('The.Wire.S01-S03.COMPLETE.1080p.BluRay.x265-GRP', 74),
      rel('The.Wire.S01.1080p.BluRay.x265-GRP', 26, 300),
      rel('The.Wire.S02E03.1080p.WEB.x264-AAA', 2),
      rel('The.Wire.S01.720p.BluRay.x264-BBB', 12),
      rel('The.Wired.S01.1080p.WEB', 20),
      rel('The.Wire.S01.1080p.BluRay.REMUX-BIG', 400),
    ], t, new Set());
    expect(ev.accepted.map((c) => c.release.title)).not.toContain('The.Wired.S01.1080p.WEB');
    expect(ev.rejected['a different title']).toBe(1);
    expect(ev.near.length).toBe(2); // 720p, and the oversized remux
    const { picks, uncovered } = plan(ev.accepted, t.wanted);
    expect(picks.length).toBe(1);
    expect(picks[0]!.release.title).toContain('COMPLETE');
    expect(uncovered.size).toBe(0);
  });

  it('prefers one torrent for the whole series even when season packs are far better seeded', () => {
    const t = target(seed('show', 'The Wire', [13, 12, 12]), {});
    const ev = evaluate([
      rel('The.Wire.The.Complete.Series.1080p.BluRay.x265-GRP', 74, 6),
      rel('The.Wire.S01.1080p.BluRay.x265-GRP', 26, 900),
      rel('The.Wire.S02.1080p.BluRay.x265-GRP', 26, 900),
      rel('The.Wire.S03.1080p.BluRay.x265-GRP', 26, 900),
      rel('The.Wire.S01E01.1080p.WEB.x264-AAA', 2, 2000),
    ], t, new Set());
    const first = plan(ev.accepted, t.wanted);
    expect(first.picks.map((c) => c.release.title)).toEqual(['The.Wire.The.Complete.Series.1080p.BluRay.x265-GRP']);
    // If that one fails its check, season packs come next, not single episodes.
    const second = plan(ev.accepted.filter((c) => c !== first.picks[0]), t.wanted);
    expect(second.picks.length).toBe(3);
    expect(second.picks.every((c) => /S0\d\.1080p/.test(c.release.title))).toBe(true);
  });

  it('treats size limits as guides: a little over is fine, and season packs get more room', () => {
    const t = target(seed('show', 'The Wire', [13]), { maxGb: 0.9, minGb: 0.4 });
    const ev = evaluate([
      rel('The.Wire.S01E01.1080p.WEB.x264-AAA', 0.95),   // 950 MB against a 900 MB limit: fine
      rel('The.Wire.S01E02.1080p.WEB.x264-AAA', 1.6),    // far over: not fine
      rel('The.Wire.S01.1080p.WEB.x264-PACK', 13 * 0.3), // pack averaging 300 MB an episode: fine
      rel('The.Wire.S01.1080p.WEB.x264-TINY', 13 * 0.1), // far under: not fine
    ], t, new Set());
    expect(ev.accepted.map((c) => c.release.title).sort()).toEqual(['The.Wire.S01.1080p.WEB.x264-PACK', 'The.Wire.S01E01.1080p.WEB.x264-AAA']);
    expect(plan(ev.accepted, t.wanted).picks[0]!.release.title).toContain('PACK');
  });

  it('falls back to season packs then single episodes, and reports what is left', () => {
    const t = target(seed('show', 'Dark', [3, 3]), { resolutions: [1080] });
    const ev = evaluate([
      rel('Dark.S01.1080p.NF.WEB-DL.x264-A', 9),
      rel('Dark.S02E01.1080p.NF.WEB-DL.x264-A', 3),
      rel('Dark.S02E02.1080p.NF.WEB-DL.x264-A', 3),
      rel('Dark.S02E03.720p.NF.WEB-DL.x264-A', 1),
    ], t, new Set());
    const { picks, uncovered } = plan(ev.accepted, t.wanted);
    expect(picks.length).toBe(3);
    expect(uncovered.size).toBe(1);
    const alts = alternatives(ev.near, uncovered);
    expect(alts.length).toBe(1);
    expect(alts[0]!.misses[0]).toBe('720p instead of 1080p');
    // Accepting the alternative loosens the profile, so everything left is then picked automatically.
    const relaxed = applyRelax(t.profile, alts[0]!.relax);
    expect(relaxed.resolutions).toEqual([1080, 720]);
    const again = evaluate([rel('Dark.S02E03.720p.NF.WEB-DL.x264-A', 1)], { ...t, wanted: uncovered, profile: relaxed }, new Set());
    expect(again.accepted.length).toBe(1);
  });

  it('honours required and forbidden strings, blocklist and dead torrents', () => {
    const t = target(seed('show', 'Dark', [1]), { mustContain: ['x265'], mustNotContain: ['HDTV'] });
    const ev = evaluate([
      rel('Dark.S01E01.1080p.WEB.HEVC-A', 2),
      rel('Dark.S01E01.1080p.WEB.x264-B', 2),
      rel('Dark.S01E01.1080p.HDTV.x265-C', 2),
      rel('Dark.S01E01.1080p.WEB.x265-DEAD', 2, 0),
      rel('Dark.S01E01.1080p.WEB.x265-BLOCKED', 2),
    ], t, new Set(['dark.s01e01.1080p.web.x265-blocked']));
    expect(ev.accepted.map((c) => c.release.title)).toEqual(['Dark.S01E01.1080p.WEB.HEVC-A']);
    expect(ev.rejected['nobody is sharing it']).toBe(1);
    expect(ev.rejected['failed a check before']).toBe(1);
  });

  it('matches movies by year and rejects cams and series', () => {
    const t = target(seed('movie', 'Dune: Part Two', [], { year: 2024 }), { resolutions: [2160, 1080] });
    const ev = evaluate([
      rel('Dune.Part.Two.2024.2160p.WEB-DL.DV.HEVC-FLUX', 25),
      rel('Dune.Part.Two.2024.1080p.WEB-DL.H264-FLUX', 9, 500),
      rel('Dune.Part.Two.2024.HDCAM.x264', 2),
      rel('Dune.Part.Two.1984.1080p.BluRay', 10),
    ], t, new Set());
    expect(ev.accepted.length).toBe(2);
    expect(ev.rejected['cinema recording']).toBe(1);
    expect(ev.rejected['a different year']).toBe(1);
    expect(plan(ev.accepted, t.wanted).picks.length).toBe(1);
  });

  it('maps anime absolute numbers and short titles', () => {
    const m = seed('anime', "Frieren: Beyond Journey's End", [28, 10], { aliases: ['Sousou no Frieren'] });
    const t = target(m, { resolutions: [1080] }, (i) => i.season === 2 && i.episode <= 2);
    const ev = evaluate([
      rel('[SubsPlease] Sousou no Frieren - 29 (1080p) [AAAA1111].mkv', 1.4),
      rel('[SubsPlease] Sousou no Frieren - 30 (1080p) [BBBB2222].mkv', 1.4),
      rel('[Erai-raws] Frieren S2 - 02 [1080p]', 1.4, 10),
      rel('[SubsPlease] Sousou no Frieren - 05 (1080p) [CCCC3333].mkv', 1.4),
    ], t, new Set());
    expect(ev.accepted.length).toBe(3);
    expect(ev.rejected['episodes that are not needed']).toBe(1);
    const { picks, uncovered } = plan(ev.accepted, t.wanted);
    expect(uncovered.size).toBe(0);
    expect(picks.length).toBe(2);
    expect(buildQueries(t)).toContain('Sousou no Frieren 29');
  });

  it('describes coverage in plain words', () => {
    const m = seed('show', 'Dark', [3, 3]);
    const items = getItems(m.id);
    expect(coversText(m, items, items.map((i) => i.id))).toBe('Whole series');
    expect(coversText(m, items, items.filter((i) => i.season === 2).map((i) => i.id))).toBe('Season 2');
    expect(coversText(m, items, [items[4]!.id])).toBe('S02E02');
  });
});

describe('checkFiles', () => {
  const f = (path: string, mb: number) => ({ path, size: mb * 1024 ** 2 });
  it('rejects executables, archives and non-video torrents', () => {
    const m = seed('movie', 'Sintel', []);
    const items = getItems(m.id);
    const ids = items.map((i) => i.id);
    expect(checkFiles([f('Sintel/Sintel.mkv', 900), f('Sintel/setup.exe', 2)], m, items, ids).ok).toBe(false);
    expect(checkFiles([f('Sintel/Sintel.rar', 900)], m, items, ids).reason).toContain('archives');
    expect(checkFiles([f('Sintel/readme.txt', 1)], m, items, ids).ok).toBe(false);
    const ok = checkFiles([f('Sintel/Sintel.2010.mkv', 900), f('Sintel/sample.mkv', 20), f('Sintel/info.nfo', 0.01), f('Sintel/Sintel.2010.en.srt', 0.1)], m, items, ids);
    expect(ok.ok).toBe(true);
    expect(ok.keep).toEqual([0, 3]);
  });
  it('maps a season pack to episodes and skips what was not asked for', () => {
    const m = seed('show', 'Dark', [3, 3]);
    const items = getItems(m.id);
    const s2 = items.filter((i) => i.season === 2).map((i) => i.id);
    const v = checkFiles([
      f('Dark.S01-S02/Season 1/Dark.S01E01.mkv', 900), f('Dark.S01-S02/Season 2/Dark.S02E01.mkv', 900),
      f('Dark.S01-S02/Season 2/Dark.S02E02.mkv', 900), f('Dark.S01-S02/Season 2/03 - Finale.mkv', 900),
      f('Dark.S01-S02/Extras/Making Of.mkv', 300),
    ], m, items, s2);
    expect(v.ok).toBe(true);
    expect(v.keep).toEqual([1, 2, 3]);
    expect(v.delivered.sort()).toEqual(s2.sort());
  });
  it('rejects a pack that is missing most of what it claims', () => {
    const m = seed('show', 'Dark', [10]);
    const items = getItems(m.id);
    const v = checkFiles([f('Dark.S01/Dark.S01E01.mkv', 900), f('Dark.S01/Dark.S01E02.mkv', 900)], m, items, items.map((i) => i.id));
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('only 2 of the 10');
  });
});

describe('naming', () => {
  it('builds Jellyfin and Plex style paths', () => {
    const m = seed('show', 'Dark', [2]);
    const items = getItems(m.id);
    expect(libraryPath(m, [items[0]!], 'mkv')).toBe('/data/media/tv/Dark (2020) [tmdbid-99]/Season 01/Dark (2020) - S01E01 - Ep 1.mkv');
    expect(libraryPath(m, items, 'mkv')).toContain('S01E01-E02.mkv');
    run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('namingPreset', '"plex"')`);
    resetSettingsCache();
    expect(mediaFolder(m)).toBe('/data/media/tv/Dark (2020) {tmdb-99}');
    const movie = seed('movie', 'Dune: Part Two', [], { ref: 'imdb:tt2', year: 2024 });
    expect(libraryPath(movie, getItems(movie.id), 'mkv')).toBe('/data/media/movies/Dune - Part Two (2024) {tmdb-99}/Dune - Part Two (2024).mkv');
    expect(all('SELECT 1 FROM media').length).toBe(2);
  });
});
