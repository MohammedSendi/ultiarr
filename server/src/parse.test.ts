import { describe, expect, it } from 'vitest';
import { isPack, parseRelease as p } from './parse.js';

describe('parseRelease', () => {
  it('reads a scene episode', () => {
    const r = p('Severance.S02E05.1080p.ATVP.WEB-DL.DDP5.1.H.265-NTb');
    expect(r).toMatchObject({ title: 'severance', seasons: [2], episodes: [5], resolution: 1080, codec: 'hevc', source: 'web-dl', group: 'NTb' });
  });
  it('reads multi-episode and ranges', () => {
    expect(p('Show.S01E01E02.720p').episodes).toEqual([1, 2]);
    expect(p('Show.S01E01-E04.720p').episodes).toEqual([1, 2, 3, 4]);
    expect(p('Show 1x05 HDTV').episodes).toEqual([5]);
  });
  it('reads season packs and complete series', () => {
    const a = p('The.Wire.S01-S05.COMPLETE.1080p.BluRay.x265-GRP');
    expect(a.seasons).toEqual([1, 2, 3, 4, 5]);
    expect(isPack(a)).toBe(true);
    expect(p('Breaking Bad Season 2 1080p BluRay').seasons).toEqual([2]);
    expect(p('Breaking Bad Seasons 1 to 5 Complete').seasons).toEqual([1, 2, 3, 4, 5]);
    const c = p('Breaking.Bad.The.Complete.Series.1080p.BluRay');
    expect(c.complete).toBe(true);
    expect(c.title).toBe('breaking bad');
    expect(p('Dark.S03.2160p.NF.WEB-DL').seasons).toEqual([3]);
  });
  it('reads movies with a year', () => {
    const r = p('Sintel.2010.1080p.WEB.H264-CLASSiCALHD');
    expect(r).toMatchObject({ title: 'sintel', year: 2010, seasons: [], episodes: [], resolution: 1080, codec: 'avc' });
    expect(p('Blade Runner 2049 (2017) 2160p UHD BluRay').title).toBe('blade runner 2049');
    expect(p('Blade Runner 2049 (2017) 2160p UHD BluRay').year).toBe(2017);
    expect(p('1917.2019.1080p.BluRay').title).toBe('1917');
  });
  it('reads fansub anime names', () => {
    const r = p('[SubsPlease] Sousou no Frieren - 12 (1080p) [ABCD1234].mkv');
    expect(r).toMatchObject({ title: 'sousou no frieren', absolute: [12], resolution: 1080, group: 'SubsPlease' });
    expect(p('[Erai-raws] Frieren - 01 ~ 28 [1080p][Multiple Subtitle]').absolute.length).toBe(28);
    expect(p('[Judas] Vinland Saga (Season 2) [1080p][HEVC x265 10bit]').seasons).toEqual([2]);
    expect(p('[Group] One Piece - 1071v2 [720p]').absolute).toEqual([1071]);
    expect(p('[Group] One Piece - 1071v2 [720p]').proper).toBe(true);
    expect(p('[EMBER] Jujutsu Kaisen S2 - 05 [1080p]')).toMatchObject({ seasons: [2], episodes: [5] });
    const batch = p('[Group] Cowboy Bebop (BD 1080p) [Batch]');
    expect(batch.complete).toBe(true);
    expect(batch.title).toBe('cowboy bebop');
  });
  it('flags junk and repacks', () => {
    expect(p('Movie.2024.HDCAM.x264').junk).toBe('cam');
    expect(p('Movie.2024.1080p.TS.x264').junk).toBe('cam');
    expect(p('Show.S01E01.REPACK.1080p.WEB').proper).toBe(true);
    expect(p('Show.S01E01.1080p.WEB-GRP.sample').junk).toBe('sample');
    expect(p('The.Sample.2020.1080p.WEB').junk).toBe(null);
    expect(p('Show.S01E01.1080p.WEB.H264-GRP').junk).toBe(null);
  });
  it('reads file names inside packs', () => {
    expect(p('Show - S01E03 - The Title.mkv')).toMatchObject({ seasons: [1], episodes: [3] });
    expect(p('03. Episode Name.mkv').title).toBeDefined();
  });

  it('reads "S01 S15" (dash lost) as the range S01-S15', () => {
    expect(p('SpongeBob SquarePants 1999.S01 S15.720p.AMZN.H264.x264.AAC-Zero00').seasons).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(p('SpongeBob SquarePants 1999 S01 S15 720p AMZN H264').seasons.length).toBe(15);
    expect(p('Show.S02.1080p.WEB').seasons).toEqual([2]);
  });
});
