import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ULTIARR_DB = ':memory:';

const asked: any[] = [];
let saved = 0;
const srt = (minutes: number) => Array.from({ length: minutes * 4 }, (_, i) => {
  const t = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`;
  return `${i + 1}\n${t(i * 15)} --> ${t(i * 15 + 3)}\nThis is an ordinary English sentence spoken by somebody, number ${i}.\n`;
}).join('\n');

vi.mock('./providers.js', () => ({
  movieHash: async () => null,
  findSubtitles: vi.fn(async (q: any) => {
    asked.push(q);
    return {
      problems: [],
      candidates: [
        { provider: 'test', name: 'Show.S01E01.one.story.only', hashMatch: false, hearingImpaired: false, downloads: 0, order: 0, fetch: async () => ({ data: Buffer.from(srt(11)), ext: 'srt' }) },
        { provider: 'test', name: 'Show.S01E01-E02.both.stories', hashMatch: false, hearingImpaired: false, downloads: 0, order: 1, good: () => { saved++; }, fetch: async () => ({ data: Buffer.from(srt(22)), ext: 'srt' }) },
      ],
    };
  }),
}));

const { ensureSubtitles, dueSubtitleItems } = await import('./index.js');
const { run, get, all } = await import('../db.js');

describe('subtitles for a file that holds several episodes', () => {
  it('fetches one subtitle for the file, made for the whole file, and both episodes show it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultiarr-sub-'));
    const file = path.join(dir, 'Show.S01E01-E02.mkv');
    fs.writeFileSync(file, 'x');
    const id = Number(run(`INSERT INTO media (ref, kind, title, year, profile, subtitle_langs, ids, added_at) VALUES ('tvmaze:9', 'tv', 'Show', 2020, '{}', '["en"]', '{"imdb":"tt9"}', 1)`).lastInsertRowid);
    for (const [e, title] of [[1, 'First Story'], [2, 'Second Story']] as const) {
      run(`INSERT INTO items (media_id, season, episode, title, file_path, duration) VALUES (?, 1, ?, ?, ?, ?)`, id, e, title, file, 23 * 60);
    }
    run(`INSERT INTO items (media_id, season, episode, title) VALUES (?, 1, 3, 'Third Story')`, id);
    const media = get<any>('SELECT * FROM media WHERE id = ?', id);
    const items = all<any>('SELECT * FROM items WHERE media_id = ? ORDER BY episode', id);

    expect(dueSubtitleItems(10).length).toBe(1); // two episodes, one file, one job

    // Asked through the SECOND episode: the file is still handled once, as a whole.
    expect(await ensureSubtitles(media, items[1])).toBe(true);
    expect(asked.length).toBe(1);
    expect(asked[0].episode).toBe(1);
    expect(asked[0].episodes).toEqual([1, 2]);
    expect(asked[0].titles).toEqual(['First Story', 'Second Story']);
    expect(asked[0].guide.join('\n')).toContain('one video file together with E02');

    // The 11-minute subtitle (one story) was turned down for the 23-minute file; the full one was saved.
    const written = fs.readdirSync(dir).filter((f) => f.endsWith('.srt'));
    expect(written).toEqual(['Show.S01E01-E02.en.srt']);
    expect(fs.readFileSync(path.join(dir, written[0]!), 'utf8')).toContain('00:21:45');
    expect(saved).toBe(1);
    for (const row of all<any>('SELECT subtitles FROM items WHERE media_id = ? AND file_path IS NOT NULL', id)) {
      const subs = JSON.parse(row.subtitles);
      expect(subs).toHaveLength(1);
      expect(subs[0]).toMatchObject({ lang: 'en', state: 'ok', from: 'test|Show.S01E01-E02.both.stories' });
    }
    // Asking for the other episode afterwards does not fetch again.
    await ensureSubtitles(media, all<any>('SELECT * FROM items WHERE media_id = ? ORDER BY episode', id)[0]);
    expect(asked.length).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
