// Mock ultiarr backend for UI development. Plain Node, no dependencies.
// Implements every endpoint in docs/API.md with in-memory data.
//   node mock/server.mjs            everything configured
//   MOCK_SETUP=1 node mock/server.mjs   first-run state (unfinished setup checklist)
//   GET /api/status?setup=1 | ?setup=0  switches first-run state at runtime
//   MOCK_QUIET=1                    no background ticking (stable screenshots)
import http from 'node:http';

const PORT = Number(process.env.PORT || 8787);
const ORIGIN = `http://localhost:${PORT}`;
let setupMode = process.env.MOCK_SETUP === '1';
const QUIET = process.env.MOCK_QUIET === '1';

const now = () => Date.now();
const DAY = 86400000;
const GB = 1024 ** 3;
const isoDay = (offsetDays) => {
  const d = new Date(now() + offsetDays * DAY);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- data

let nextId = 1000;
const id = () => nextId++;
const poster = (mid) => `${ORIGIN}/mock/poster/${mid}.svg`;

/** @type {any[]} */
const media = [];
let itemId = 1;

function episodeFile(m, s, e, res, sizeGb, codec = 'hevc') {
  const dir = m.kind === 'anime' ? '/media/anime' : '/media/tv';
  return {
    path: `${dir}/${m.title} (${m.year})/Season ${String(s).padStart(2, '0')}/${m.title} (${m.year}) - S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}.mkv`,
    size: Math.round(sizeGb * GB),
    resolution: res,
    codec,
  };
}

function addMedia(m, seasons) {
  const full = {
    poster: poster(m.id),
    tracked: false,
    subtitleLangs: [],
    addedAt: now() - (40 - media.length * 3) * DAY,
    overview: null,
    ids: {},
    profile: {},
    trackScope: 'all',
    path: null,
    ...m,
    seasons: [],
  };
  let abs = 0;
  for (const s of seasons) {
    const items = [];
    for (let e = 1; e <= s.count; e++) {
      abs++;
      const state = typeof s.state === 'function' ? s.state(e) : s.state;
      const air = s.firstAir + (e - 1) * (s.every ?? 7);
      const subs = state === 'available' ? (s.subs ? s.subs(e) : []) : [];
      items.push({
        id: itemId++,
        season: s.season,
        episode: e,
        absolute: full.kind === 'anime' ? abs : null,
        title: s.titles?.[e - 1] ?? (full.kind === 'movie' ? full.title : `Episode ${e}`),
        airDate: isoDay(air),
        state,
        file:
          state === 'available'
            ? full.kind === 'movie'
              ? { path: `/media/movies/${full.title} (${full.year})/${full.title} (${full.year}).mkv`, size: Math.round((s.sizeGb ?? 8) * GB), resolution: s.res ?? 1080, codec: s.codec ?? 'hevc' }
              : episodeFile(full, s.season, e, s.res ?? 1080, (s.sizeGb ?? 2) + ((e * 37) % 10) / 25, s.codec)
            : null,
        subtitles: subs,
      });
    }
    full.seasons.push({ season: s.season, items });
  }
  media.push(full);
  return full;
}

const okSub = (lang, source = 'downloaded') => ({ lang, source, state: 'ok' });

addMedia(
  { id: 1, kind: 'show', title: 'Severance', year: 2022, status: 'continuing', tracked: true, subtitleLangs: ['en', 'ar'],
    overview: 'Mark leads a team of office workers whose memories have been surgically divided between their work and personal lives. When a mysterious colleague appears outside of work, it begins a journey to discover the truth about their jobs.',
    ids: { tmdb: 95396, imdb: 'tt11280740', tvdb: 371980, tvmaze: 44933 }, profile: { resolutions: [1080], targetGb: 2, codec: 'hevc' }, path: '/media/tv/Severance (2022)' },
  [
    { season: 1, count: 9, firstAir: -1400, state: 'available', sizeGb: 2,
      titles: ['Good News About Hell', 'Half Loop', 'In Perpetuity', 'The You You Are', 'The Grim Barbarity of Optics and Design', 'Hide and Seek', 'Defiant Jazz', "What's for Dinner?", 'The We We Are'],
      subs: (e) => [okSub('en', 'embedded'), e <= 7 ? okSub('ar') : { lang: 'ar', source: 'downloaded', state: 'pending' }] },
    { season: 2, count: 10, firstAir: -700, sizeGb: 2.1,
      state: (e) => (e <= 4 ? 'available' : e <= 8 ? 'downloading' : 'wanted'),
      titles: ['Hello, Ms. Cobel', 'Goodbye, Mrs. Selvig', 'Who Is Alive?', "Woe's Hollow", 'Trojan’s Horse', 'Attila', 'Chikhai Bardo', 'Sweet Vitriol', 'The After Hours', 'Cold Harbor'],
      subs: () => [okSub('en', 'embedded'), okSub('ar')] },
    { season: 3, count: 4, firstAir: -9, state: (e) => (e <= 1 ? 'available' : e === 2 ? 'wanted' : 'unaired'), titles: ['Episode 1', 'Episode 2', 'Episode 3', 'Episode 4'], subs: () => [okSub('en', 'embedded'), { lang: 'ar', source: 'downloaded', state: 'pending' }] },
  ],
);
addMedia(
  { id: 2, kind: 'movie', title: 'Dune: Part Two', year: 2024, status: 'released', subtitleLangs: ['en'],
    overview: 'Paul Atreides unites with Chani and the Fremen while on a warpath of revenge against the conspirators who destroyed his family.',
    ids: { tmdb: 693134, imdb: 'tt15239678' }, profile: { resolutions: [2160, 1080], maxGb: 30 }, path: '/media/movies/Dune Part Two (2024)' },
  [{ season: 0, count: 1, firstAir: -650, state: 'available', res: 2160, sizeGb: 22.4, subs: () => [okSub('en', 'embedded')] }],
);
addMedia(
  { id: 3, kind: 'anime', title: "Frieren: Beyond Journey's End", year: 2023, status: 'continuing', tracked: true, subtitleLangs: ['ar'],
    overview: 'After the party of heroes defeated the Demon King, the elf mage Frieren outlives her companions and sets out to understand what those years together meant.',
    ids: { tmdb: 209867, tvdb: 424536 }, profile: { resolutions: [1080], targetGb: 1.4, prefer: ['SubsPlease'] }, path: "/media/anime/Frieren Beyond Journey's End (2023)" },
  [
    { season: 1, count: 28, firstAir: -800, sizeGb: 1.3, state: (e) => (e <= 18 ? 'available' : e <= 22 ? 'downloading' : e <= 26 ? 'wanted' : 'missing'),
      subs: (e) => [okSub('en', 'embedded'), e <= 16 ? okSub('ar') : { lang: 'ar', source: 'downloaded', state: 'pending' }] },
    { season: 2, count: 6, firstAir: -5, state: (e) => (e <= 1 ? 'wanted' : 'unaired') },
  ],
);
addMedia(
  { id: 4, kind: 'show', title: 'The Bear', year: 2022, status: 'continuing', tracked: true,
    overview: 'A young chef from the fine dining world returns to Chicago to run his family’s sandwich shop.',
    ids: { tmdb: 136315 }, profile: { resolutions: [1080], maxGb: 1.5 }, path: '/media/tv/The Bear (2022)' },
  [
    { season: 1, count: 8, firstAir: -1300, state: 'available', sizeGb: 1.2 },
    { season: 2, count: 10, firstAir: -900, state: 'available', sizeGb: 1.3 },
    { season: 3, count: 10, firstAir: -500, state: 'wanted' },
  ],
);
addMedia(
  { id: 5, kind: 'movie', title: 'Oppenheimer', year: 2023, status: 'released', subtitleLangs: ['en', 'ar'],
    overview: 'The story of J. Robert Oppenheimer’s role in the development of the atomic bomb during World War II.',
    ids: { tmdb: 872585, imdb: 'tt15398776' }, profile: { resolutions: [1080], maxGb: 14 } },
  [{ season: 0, count: 1, firstAir: -1200, state: 'downloading' }],
);
addMedia(
  { id: 6, kind: 'movie', title: 'Project Hail Mary', year: 2027, status: 'upcoming', tracked: true,
    overview: 'A lone astronaut wakes on a spacecraft with no memory of how he got there, and slowly works out that he is humanity’s last chance.',
    ids: { tmdb: 687163 }, profile: { resolutions: [2160, 1080] } },
  [{ season: 0, count: 1, firstAir: 12, state: 'unaired' }],
);
addMedia(
  { id: 7, kind: 'show', title: 'Shōgun', year: 2024, status: 'ended', subtitleLangs: ['en'],
    overview: 'In Japan in the year 1600, Lord Yoshii Toranaga fights for his life as his enemies on the Council of Regents unite against him.',
    ids: { tmdb: 126308 }, profile: { resolutions: [2160], maxGb: 8 }, path: '/media/tv/Shogun (2024)' },
  [{ season: 1, count: 10, firstAir: -640, state: 'available', res: 2160, sizeGb: 6.2, subs: () => [okSub('en', 'bundled')] }],
);
addMedia(
  { id: 8, kind: 'movie', title: 'Spirited Away', year: 2001, status: 'released', poster: null, subtitleLangs: ['en'],
    overview: 'A ten-year-old girl wanders into a world ruled by gods, witches and spirits, where humans are changed into beasts.',
    ids: { tmdb: 129 }, profile: {}, path: '/media/movies/Spirited Away (2001)' },
  [{ season: 0, count: 1, firstAir: -9000, state: 'available', res: 1080, sizeGb: 9.8, subs: () => [okSub('en', 'embedded')] }],
);
addMedia(
  { id: 9, kind: 'show', title: 'Andor', year: 2022, status: 'ended',
    overview: 'The tale of the burgeoning rebellion against the Empire and how people and planets became involved.',
    ids: { tmdb: 83867 }, profile: { resolutions: [1080], mustContain: ['DV'] }, path: '/media/tv/Andor (2022)' },
  [
    { season: 1, count: 12, firstAir: -1500, state: 'available', sizeGb: 3.1 },
    { season: 2, count: 12, firstAir: -600, state: (e) => (e <= 3 ? 'available' : 'missing'), sizeGb: 3.3 },
  ],
);
addMedia(
  { id: 10, kind: 'anime', title: 'Dandadan', year: 2024, status: 'continuing', tracked: true, subtitleLangs: ['en'], trackScope: 'future',
    overview: 'A girl who believes in ghosts and a boy who believes in aliens discover that both are real.',
    ids: { tmdb: 240411 }, profile: { resolutions: [1080] }, path: '/media/anime/Dandadan (2024)' },
  [
    { season: 1, count: 12, firstAir: -420, state: 'available', sizeGb: 1.1, subs: () => [okSub('en', 'embedded')] },
    { season: 2, count: 12, firstAir: -44, state: (e) => (e <= 6 ? 'available' : e === 7 ? 'wanted' : 'unaired'), sizeGb: 1.1, subs: () => [okSub('en', 'embedded')] },
  ],
);

const catalog = [
  { ref: 'tmdb:show:94605', kind: 'show', title: 'Arcane', year: 2021, overview: 'Amid the stark discord of twin cities Piltover and Zaun, two sisters fight on rival sides of a war between magic technologies and clashing convictions.', seasons: 2 },
  { ref: 'tmdb:show:1396', kind: 'show', title: 'Breaking Bad', year: 2008, overview: 'A chemistry teacher diagnosed with cancer turns to making methamphetamine to secure his family’s future.', seasons: 5 },
  { ref: 'tmdb:movie:157336', kind: 'movie', title: 'Interstellar', year: 2014, overview: 'A team of explorers travel through a wormhole in space in an attempt to ensure humanity’s survival.' },
  { ref: 'tmdb:movie:438631', kind: 'movie', title: 'Dune', year: 2021, overview: 'Paul Atreides must travel to the most dangerous planet in the universe to ensure the future of his family and his people.' },
  { ref: 'tmdb:anime:37854', kind: 'anime', title: 'One Piece', year: 1999, overview: 'Monkey D. Luffy sails with his crew in search of the ultimate treasure.', seasons: 22 },
  { ref: 'tmdb:anime:95479', kind: 'anime', title: 'Jujutsu Kaisen', year: 2020, overview: 'A boy swallows a cursed talisman and becomes host to a powerful curse.', seasons: 2 },
  { ref: 'tmdb:show:100088', kind: 'show', title: 'The Last of Us', year: 2023, overview: 'Twenty years after modern civilization has been destroyed, Joel is hired to smuggle Ellie out of an oppressive quarantine zone.', seasons: 2 },
  { ref: 'tmdb:movie:1022789', kind: 'movie', title: 'Inside Out 2', year: 2024, overview: 'Riley enters her teenage years and new emotions arrive at headquarters.' },
  { ref: 'tmdb:show:60625', kind: 'show', title: 'Rick and Morty', year: 2013, overview: null, seasons: 8 },
  { ref: 'tmdb:movie:76600', kind: 'movie', title: 'Avatar: The Way of Water', year: 2022, overview: 'Jake Sully lives with his newfound family formed on the moon of Pandora.' },
];
catalog.forEach((c, i) => (c.posterId = 500 + i));

const posterTitles = new Map();
const refreshPosterTitles = () => {
  media.forEach((m) => posterTitles.set(String(m.id), m.title));
  catalog.forEach((c) => posterTitles.set(String(c.posterId), c.title));
};
refreshPosterTitles();

function counts(items) {
  const c = { total: items.length, available: 0, downloading: 0, wanted: 0, missing: 0, unaired: 0 };
  for (const it of items) c[it.state]++;
  return c;
}
const allItems = (m) => m.seasons.flatMap((s) => s.items);
function summary(m) {
  return { id: m.id, kind: m.kind, title: m.title, year: m.year, poster: m.poster, status: m.status, tracked: m.tracked, subtitleLangs: m.subtitleLangs, counts: counts(allItems(m)), addedAt: m.addedAt };
}
function detail(m) {
  return {
    ...summary(m), overview: m.overview, ids: m.ids, profile: m.profile, trackScope: m.trackScope, path: m.path, seasons: m.seasons,
    jobs: jobs.filter((j) => j.mediaId === m.id && (j.state === 'active' || j.state === 'needs_choice')).map(jobOut),
    downloads: downloads.filter((d) => d.mediaId === m.id),
  };
}
const findMedia = (mid) => media.find((m) => m.id === Number(mid));

/** @type {any[]} */
const jobs = [];
function addJob(j) {
  const m = findMedia(j.mediaId);
  const job = { id: id(), title: m.title, kind: m.kind, poster: m.poster, state: 'active', stage: 'search', message: 'Looking for a release', createdAt: now(), updatedAt: now(), itemIds: null, ticks: 0, ...j };
  jobs.unshift(job);
  return job;
}
function jobItems(j) {
  const m = findMedia(j.mediaId);
  if (!m) return [];
  const items = allItems(m);
  return j.itemIds ? items.filter((i) => j.itemIds.includes(i.id)) : items;
}
function jobOut(j) {
  const { itemIds, ticks, frozenProgress, ...rest } = j;
  const out = { ...rest, progress: frozenProgress ?? counts(jobItems(j)) };
  if (out.state !== 'needs_choice') delete out.options;
  return out;
}
const seasonItemIds = (mid, season) => findMedia(mid).seasons.find((s) => s.season === season).items.map((i) => i.id);

const jSev = addJob({ mediaId: 1, scope: 'Season 2', stage: 'download', message: 'Downloading 4 episodes, 2 more queued', itemIds: seasonItemIds(1, 2), createdAt: now() - 3 * 3600e3 });
const jBear = addJob({
  mediaId: 4, scope: 'Season 3', state: 'needs_choice', stage: 'search', itemIds: seasonItemIds(4, 3), createdAt: now() - 50 * 60e3,
  message: 'Nothing in 1080p stays under 1.5 GB an episode. Pick the closest match.',
  options: [
    { id: 'opt-a', release: 'The.Bear.S03.1080p.DSNP.WEB-DL.DDP5.1.H.264-NTb', covers: 'Season 3, all 10 episodes', sizeGb: 24.6, seeders: 412, misses: ['2.5 GB an episode instead of 1.5 GB'] },
    { id: 'opt-b', release: 'The.Bear.S03.720p.WEB.x265-MiNX', covers: 'Season 3, all 10 episodes', sizeGb: 6.1, seeders: 96, misses: ['720p instead of 1080p'] },
    { id: 'opt-c', release: 'The.Bear.S03.1080p.WEB.x265.10bit-TinyEncodes', covers: 'Episodes 1 to 8 of 10', sizeGb: 11.2, seeders: 23, misses: ['Episodes 9 and 10 are not included', 'Few people sharing it (23)'] },
  ],
});
const jOpp = addJob({ mediaId: 5, scope: 'Movie', stage: 'download', message: 'The download stopped making progress. Trying another copy in 12 minutes.', createdAt: now() - 5 * 3600e3 });
const jFri = addJob({ mediaId: 3, scope: 'Episodes 19 to 26', stage: 'download', message: 'Downloading 4 episodes, getting Arabic subtitles for 2 finished ones', itemIds: seasonItemIds(3, 1).slice(18, 26), createdAt: now() - 90 * 60e3 });
addJob({ mediaId: 2, scope: 'Movie', state: 'done', stage: 'done', message: 'In your library with English subtitles', createdAt: now() - 4 * 3600e3, updatedAt: now() - 25 * 60e3 });
addJob({ mediaId: 9, scope: 'Season 2', state: 'failed', stage: 'verify', message: 'Tried 5 releases. None of them contained every episode with Dolby Vision.', itemIds: seasonItemIds(9, 2), createdAt: now() - 8 * 3600e3, updatedAt: now() - 40 * 60e3 });
const jDan = addJob({ mediaId: 10, scope: 'S02E07', stage: 'search', message: 'Looking for a release. It aired 2 hours ago, so it may take a little while to appear.', itemIds: [seasonItemIds(10, 2)[6]], createdAt: now() - 2 * 3600e3 });

/** @type {any[]} */
const downloads = [
  { id: id(), mediaId: 1, mediaTitle: 'Severance', jobId: jSev.id, name: 'Severance.S02.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.265-FLUX', covers: 'Season 2, episodes 5 to 8', state: 'downloading', progress: 0.62, size: Math.round(8.6 * GB), speed: 7.4 * 1024 * 1024, eta: 444, seeders: 184, message: null, addedAt: now() - 40 * 60e3 },
  { id: id(), mediaId: 5, mediaTitle: 'Oppenheimer', jobId: jOpp.id, name: 'Oppenheimer.2023.1080p.BluRay.DDP5.1.x265.10bit-GalaxyRG265', covers: 'Movie', state: 'stalled', progress: 0.31, size: Math.round(11.8 * GB), speed: 0, eta: null, seeders: 0, message: 'No progress for 38 minutes. Nobody is sharing this copy right now.', addedAt: now() - 5 * 3600e3 },
  { id: id(), mediaId: 3, mediaTitle: "Frieren: Beyond Journey's End", jobId: jFri.id, name: '[SubsPlease] Sousou no Frieren - 19-22 (1080p) [Batch]', covers: 'Episodes 19 to 22', state: 'downloading', progress: 0.18, size: Math.round(5.5 * GB), speed: 2.1 * 1024 * 1024, eta: 2190, seeders: 61, message: null, addedAt: now() - 12 * 60e3 },
  { id: id(), mediaId: 3, mediaTitle: "Frieren: Beyond Journey's End", jobId: jFri.id, name: '[Erai-raws] Sousou no Frieren - 23 [1080p][HEVC]', covers: 'Episode 23', state: 'paused', progress: 0.44, size: Math.round(1.4 * GB), speed: 0, eta: null, seeders: 12, message: null, addedAt: now() - 70 * 60e3 },
  { id: id(), mediaId: 7, mediaTitle: 'Shōgun', jobId: null, name: 'Shogun.2024.S01.2160p.DSNP.WEB-DL.DDP5.1.DV.HDR.H.265-FLUX', covers: 'Season 1', state: 'seeding', progress: 1, size: Math.round(62 * GB), speed: 0, eta: null, seeders: 230, message: 'Sharing until it reaches a ratio of 1.0', addedAt: now() - 2 * DAY },
];

/** @type {any[]} */
const activity = [];
let activityId = 1;
function addActivity(kind, mediaId, text, ts = now(), emitIt = true) {
  const a = { id: activityId++, ts, kind, mediaId, text };
  activity.unshift(a);
  if (emitIt) emit('activity', a);
  return a;
}
[
  [420, 'track', 10, 'Dandadan is now tracked. New episodes will download when they air.'],
  [400, 'search', 9, 'Looked for Andor season 2 on 6 sites, found 41 releases.'],
  [396, 'reject', 9, 'Skipped Andor.S02.1080p.WEB.h264-ETHEL: episodes 4 to 12 are missing from it.'],
  [390, 'error', 9, 'Gave up on Andor season 2 after 5 tries. No release had every episode with Dolby Vision.'],
  [300, 'search', 5, 'Looked for Oppenheimer (2023), found 88 releases.'],
  [298, 'grab', 5, 'Started downloading Oppenheimer (2023), 1080p, 11.8 GB.'],
  [240, 'import', 2, 'Dune: Part Two (2024) moved to your library, 2160p, 22.4 GB.'],
  [238, 'subtitle', 2, 'English subtitles for Dune: Part Two were already inside the file.'],
  [236, 'cleanup', 2, 'Removed the finished download for Dune: Part Two.'],
  [180, 'search', 1, 'Looked for Severance season 2 on 6 sites, found 57 releases.'],
  [178, 'reject', 1, 'Skipped Severance.S02.COMPLETE.720p: it is 720p and you asked for 1080p.'],
  [177, 'grab', 1, 'Started downloading Severance season 2, episodes 1 to 4, 8.2 GB.'],
  [120, 'import', 1, 'Severance S02E01 to S02E04 moved to your library.'],
  [118, 'subtitle', 1, 'Got Arabic subtitles for Severance S02E01 to S02E04.'],
  [90, 'grab', 3, 'Started downloading Frieren episodes 19 to 22, 5.5 GB.'],
  [52, 'info', 4, 'The Bear season 3: nothing matches 1080p under 1.5 GB an episode. Waiting for you to pick an alternative.'],
  [40, 'grab', 1, 'Started downloading Severance season 2, episodes 5 to 8, 8.6 GB.'],
  [38, 'error', 5, 'The Oppenheimer download has stopped. Nobody is sharing it.'],
  [20, 'subtitle', 3, 'Arabic subtitles for Frieren episode 17 are not out yet. Will try again in 6 hours.'],
  [6, 'search', 10, 'Looking for Dandadan S02E07. It aired 2 hours ago.'],
].forEach(([minsAgo, kind, mid, text]) => addActivity(kind, mid, text, now() - minsAgo * 60e3, false));
for (let i = 0; i < 140; i++) {
  activity.push({ id: 0, ts: now() - (500 + i * 37) * 60e3, kind: ['search', 'import', 'subtitle', 'cleanup', 'info'][i % 5], mediaId: [1, 3, 7, 9, 10][i % 5], text: [`Checked tracked titles for new episodes. Nothing new.`, `Shōgun S01E${String((i % 10) + 1).padStart(2, '0')} moved to your library.`, `Got English subtitles for Dandadan episode ${(i % 12) + 1}.`, 'Removed a finished download.', 'Checked free space: 412 GB available.'][i % 5] });
}
activity.sort((a, b) => b.ts - a.ts);
activity.forEach((a, i) => (a.id = activity.length - i));
activityId = activity.length + 1;

// ---------------------------------------------------------------- settings

const SECRETS = ['indexerApiKey', 'qbitPassword', 'opensubtitlesApiKey', 'opensubtitlesPassword', 'subdlApiKey', 'tmdbApiKey', 'plexToken', 'jellyfinApiKey', 'sonarrApiKey', 'radarrApiKey'];
const settings = {
  llmProvider: 'anthropic', llmModel: 'claude-sonnet-4-5', llmBaseUrl: '', llmReasoning: 'low',
  indexerType: 'prowlarr', indexerUrl: 'http://prowlarr:9696',
  qbitUrl: 'http://qbittorrent:8080', qbitUsername: 'admin',
  moviesDir: '/media/movies', tvDir: '/media/tv', animeDir: '/media/anime', downloadsDir: '/downloads',
  namingPreset: 'jellyfin', animeNumbering: 'season', importMode: 'hardlink',
  removeAfterImport: true, autoDownload: false, seedRatio: 0, seedMinutes: 0, stalledMinutes: 30, maxAttempts: 5, blockedExtensions: 'exe, msi, bat, cmd, scr, lnk, js, vbs, ps1', minFreeGb: 20,
  defaultProfile: { resolutions: [1080], targetGb: 2, maxGb: 6, codec: 'hevc', mustNotContain: ['CAM', 'TS'], prefer: ['FLUX', 'NTb'], minSeeders: 3 },
  movieRelease: 'digital',
  subtitleLangs: ['en'], subtitleHearingImpaired: false, opensubtitlesUsername: '',
  plexUrl: '', jellyfinUrl: 'http://jellyfin:8096',
  sonarrUrl: '', radarrUrl: '', arrMode: 'readonly',
  checkIntervalMinutes: 15,
};
const secrets = { indexerApiKey: 'x', qbitPassword: 'x', jellyfinApiKey: 'x' };
const llmKeys = { anthropic: 'sk-ant-mock' };
if (setupMode) applySetupMode(true);

function applySetupMode(on) {
  setupMode = on;
  if (on) {
    settings.llmProvider = ''; settings.llmModel = '';
    delete llmKeys.anthropic;
    settings.tvDir = ''; settings.animeDir = '';
  } else {
    settings.llmProvider = 'anthropic'; settings.llmModel = 'claude-sonnet-4-5';
    llmKeys.anthropic = 'sk-ant-mock';
    settings.tvDir = '/media/tv'; settings.animeDir = '/media/anime';
  }
}
function settingsOut() {
  const values = { ...settings };
  const secretsSet = {};
  for (const k of SECRETS) { values[k] = ''; secretsSet[k] = Boolean(secrets[k]); }
  return { values, secretsSet, llmKeysSet: Object.keys(llmKeys) };
}

const providers = [
  { id: 'anthropic', name: 'Anthropic (Claude)', local: false, needsKey: true, keyUrl: 'https://console.anthropic.com/settings/keys', popular: true },
  { id: 'openai', name: 'OpenAI', local: false, needsKey: true, keyUrl: 'https://platform.openai.com/api-keys', popular: true },
  { id: 'google', name: 'Google Gemini', local: false, needsKey: true, keyUrl: 'https://aistudio.google.com/apikey', popular: true },
  { id: 'openrouter', name: 'OpenRouter', local: false, needsKey: true, keyUrl: 'https://openrouter.ai/keys', popular: true },
  { id: 'groq', name: 'Groq', local: false, needsKey: true, keyUrl: 'https://console.groq.com/keys', popular: false },
  { id: 'mistral', name: 'Mistral', local: false, needsKey: true, keyUrl: 'https://console.mistral.ai/api-keys', popular: false },
  { id: 'xai', name: 'xAI (Grok)', local: false, needsKey: true, keyUrl: 'https://console.x.ai', popular: false },
  { id: 'deepseek', name: 'DeepSeek', local: false, needsKey: true, popular: false },
  { id: 'ollama', name: 'Ollama', local: true, needsKey: false, popular: false },
  { id: 'lmstudio', name: 'LM Studio', local: true, needsKey: false, popular: false },
  { id: 'custom', name: 'Other OpenAI-compatible server', local: true, needsKey: false, popular: false },
];
const modelsBy = {
  anthropic: [['claude-sonnet-4-5', 'Claude Sonnet 4.5', true], ['claude-haiku-4-5', 'Claude Haiku 4.5', true], ['claude-opus-4-5', 'Claude Opus 4.5', true]],
  openai: [['gpt-5', 'GPT-5', true], ['gpt-5-mini', 'GPT-5 mini', true], ['gpt-4.1', 'GPT-4.1', false]],
  google: [['gemini-2.5-pro', 'Gemini 2.5 Pro', true], ['gemini-2.5-flash', 'Gemini 2.5 Flash', true]],
  openrouter: [['anthropic/claude-sonnet-4.5', 'Claude Sonnet 4.5', true], ['openai/gpt-5', 'GPT-5', true], ['meta-llama/llama-3.3-70b-instruct', 'Llama 3.3 70B', false]],
  groq: [['llama-3.3-70b-versatile', 'Llama 3.3 70B', false]],
  mistral: [['mistral-large-latest', 'Mistral Large', false]],
  xai: [['grok-4', 'Grok 4', true]],
  deepseek: [['deepseek-chat', 'DeepSeek Chat', false], ['deepseek-reasoner', 'DeepSeek Reasoner', true]],
  ollama: [['qwen3:14b', 'qwen3:14b', true], ['llama3.3:latest', 'llama3.3:latest', false]],
  lmstudio: [['qwen/qwen3-14b', 'qwen3-14b', true]],
  custom: [['default', 'default', false]],
};

let indexers = [
  { id: 1, name: '1337x', enabled: true },
  { id: 2, name: 'Nyaa.si', enabled: true },
  { id: 3, name: 'The Pirate Bay', enabled: true },
  { id: 4, name: 'YTS', enabled: false },
];
let indexerSeq = 10;
const availableIndexers = [
  ['1337x', 'General: movies, TV and more', 'en'], ['Nyaa.si', 'Anime, mostly Japanese releases with subtitles', 'en'], ['The Pirate Bay', 'General', 'en'], ['YTS', 'Small-size movies', 'en'],
  ['EZTV', 'TV shows', 'en'], ['TorrentGalaxy', 'General: movies and TV', 'en'], ['LimeTorrents', 'General', 'en'], ['Tokyo Toshokan', 'Anime and Japanese media', 'en'],
  ['AnimeTosho', 'Anime, mirrors several sources', 'en'], ['SubsPlease', 'Anime simulcasts', 'en'], ['RuTracker', 'Large general site, needs a login', 'ru'], ['Knaben', 'Searches many public sites at once', null], ['BitSearch', null, 'en'],
];

// ---------------------------------------------------------------- status

function status() {
  const s = settings;
  const check = (ok, configured, message) => ({ ok, configured, message });
  const llmOk = Boolean(s.llmProvider && s.llmModel);
  const libOk = Boolean(s.moviesDir && s.tvDir && s.animeDir && s.downloadsDir);
  const idxOk = Boolean(s.indexerUrl) && indexers.some((i) => i.enabled);
  const services = {
    llm: llmOk ? check(true, true, `Connected to ${providers.find((p) => p.id === s.llmProvider)?.name ?? s.llmProvider}, using ${s.llmModel}`) : check(false, false, 'No AI model chosen yet'),
    indexers: idxOk ? check(true, true, `${indexers.filter((i) => i.enabled).length} search sites ready`) : check(false, Boolean(s.indexerUrl), 'No search sites added yet'),
    torrent: s.qbitUrl ? check(true, true, 'qBittorrent 5.0.2 connected') : check(false, false, 'No download client set'),
    metadata: check(true, true, 'Built-in sources are working'),
    subtitles: check(true, true, 'Built-in provider is working'),
    library: libOk ? check(true, true, '412 GB free in your library folders') : check(false, Boolean(s.moviesDir), 'Choose folders for TV and anime'),
    plex: s.plexUrl ? check(true, true, 'Connected') : check(false, false, 'Not set up'),
    jellyfin: s.jellyfinUrl ? check(true, true, 'Jellyfin 10.10 connected') : check(false, false, 'Not set up'),
    sonarr: s.sonarrUrl ? check(true, true, 'Connected') : check(false, false, 'Not set up'),
    radarr: s.radarrUrl ? check(true, true, 'Connected') : check(false, false, 'Not set up'),
  };
  return {
    services,
    ready: { search: idxOk, chat: llmOk, download: services.torrent.ok, library: libOk },
    setup: [
      { step: 'llm', done: llmOk, message: llmOk ? 'AI model connected' : 'Choose an AI model so you can ask for things in plain words' },
      { step: 'indexers', done: idxOk, message: idxOk ? 'Search sites added' : 'Add at least one site to search' },
      { step: 'torrent', done: services.torrent.ok, message: services.torrent.ok ? 'Download client connected' : 'Connect your download client' },
      { step: 'library', done: libOk, message: libOk ? 'Library folders set' : 'Choose where TV shows and anime should be saved' },
    ],
  };
}

// ---------------------------------------------------------------- SSE

const clients = new Set();
function emit(event, data) {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(chunk);
}
const changed = (...what) => emit('changed', { what });

// ---------------------------------------------------------------- background simulation

const liveLines = [
  ['search', 10, 'Looked for Dandadan S02E07 on 6 sites. Not out yet, trying again in 10 minutes.'],
  ['info', null, 'Checked tracked titles for new episodes.'],
  ['subtitle', 1, 'Got Arabic subtitles for Severance S01E08.'],
  ['reject', 3, 'Skipped a Frieren batch: it contains a .exe file.'],
  ['search', 3, 'Looked for Frieren episodes 23 to 26, found 14 releases.'],
  ['cleanup', 7, 'Shōgun season 1 is still being shared (ratio 0.8 of 1.0).'],
];
let tickN = 0;
function tick() {
  tickN++;
  let dl = false;
  let jb = false;
  let lib = false;
  for (const d of downloads) {
    if (d.state === 'downloading') {
      d.speed = Math.max(0.4, d.speed / 1048576 + (Math.random() - 0.5) * 1.2) * 1048576;
      d.progress = Math.min(1, d.progress + (d.speed * 2) / d.size);
      d.eta = d.progress >= 1 ? 0 : Math.round(((1 - d.progress) * d.size) / d.speed);
      dl = true;
      if (d.progress >= 1) {
        d.state = 'importing'; d.speed = 0; d.eta = null; d.message = 'Checking files and moving them to your library';
        const j = jobs.find((x) => x.id === d.jobId);
        if (j) { j.stage = 'verify'; j.message = 'Checking files'; j.updatedAt = now(); jb = true; }
      }
    } else if (d.state === 'importing') {
      d.importTicks = (d.importTicks ?? 0) + 1;
      if (d.importTicks >= 3) {
        d.state = 'imported'; d.message = null; dl = true;
        const j = jobs.find((x) => x.id === d.jobId);
        const m = findMedia(d.mediaId);
        if (m) {
          const targets = (j ? jobItems(j) : allItems(m)).filter((i) => i.state === 'downloading' || i.state === 'wanted');
          for (const it of targets) {
            it.state = 'available';
            it.file = m.kind === 'movie' ? { path: `/media/movies/${m.title} (${m.year})/${m.title} (${m.year}).mkv`, size: d.size, resolution: 1080, codec: 'hevc' } : episodeFile(m, it.season, it.episode, 1080, 2);
            it.subtitles = m.subtitleLangs.map((l) => ({ lang: l, source: 'downloaded', state: 'pending' }));
          }
          lib = true;
          addActivity('import', m.id, `${m.title} ${d.covers.toLowerCase()} moved to your library.`);
        }
        if (j) { j.state = 'done'; j.stage = 'done'; j.message = 'In your library'; j.updatedAt = now(); jb = true; }
      }
    }
  }
  for (const j of jobs) {
    if (j.state === 'active' && j.stage === 'search' && j.auto) {
      j.ticks++;
      if (j.ticks === 2) {
        const m = findMedia(j.mediaId);
        const items = jobItems(j).filter((i) => i.state === 'wanted');
        items.forEach((i) => (i.state = 'downloading'));
        const size = Math.round((m.kind === 'movie' ? 9.4 : 1.9 * Math.max(1, items.length)) * GB);
        downloads.unshift({ id: id(), mediaId: m.id, mediaTitle: m.title, jobId: j.id, name: `${m.title.replace(/[^\w]+/g, '.')}.${m.kind === 'movie' ? m.year : 'S01'}.1080p.WEB-DL.DDP5.1.H.265-FLUX`, covers: j.scope, state: 'downloading', progress: 0.01, size, speed: 9 * 1048576, eta: Math.round(size / (9 * 1048576)), seeders: 140, message: null, addedAt: now() });
        j.stage = 'download'; j.message = `Downloading, ${(size / GB).toFixed(1)} GB`; j.updatedAt = now();
        addActivity('grab', m.id, `Started downloading ${m.title} (${j.scope.toLowerCase()}), ${(size / GB).toFixed(1)} GB.`);
        jb = dl = lib = true;
      }
    }
  }
  if (tickN % 3 === 0) {
    const [kind, mid, text] = liveLines[(tickN / 3) % liveLines.length | 0];
    addActivity(kind, mid, text);
  }
  const what = [];
  if (dl) what.push('downloads');
  if (jb) what.push('jobs');
  if (lib) what.push('library');
  if (what.length) changed(...what);
}
if (!QUIET) setInterval(tick, 2000);
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000);

// ---------------------------------------------------------------- request helpers

function createMediaFromCatalog(c) {
  const mid = id();
  const seasons = c.kind === 'movie'
    ? [{ season: 0, count: 1, firstAir: -400, state: 'wanted' }]
    : Array.from({ length: Math.min(c.seasons ?? 1, 3) }, (_, i) => ({ season: i + 1, count: c.kind === 'anime' ? 12 : 9, firstAir: -900 + i * 365, state: 'wanted' }));
  const m = addMedia({ id: mid, kind: c.kind, title: c.title, year: c.year, status: c.kind === 'movie' ? 'released' : 'continuing', overview: c.overview ?? null, ids: {}, profile: { ...settings.defaultProfile }, addedAt: now() }, seasons);
  refreshPosterTitles();
  return m;
}

function doRequest(item) {
  let m = null;
  let c = null;
  if (item.ref) {
    if (item.ref.startsWith('lib:')) m = findMedia(item.ref.slice(4));
    else c = catalog.find((x) => x.ref === item.ref);
  } else if (item.title) {
    const t = item.title.trim().toLowerCase();
    m = media.find((x) => x.title.toLowerCase() === t || x.title.toLowerCase().startsWith(t));
    if (!m) c = catalog.find((x) => x.title.toLowerCase() === t) ?? catalog.find((x) => x.title.toLowerCase().includes(t));
    if (!m && !c && /zzz|asdf|qwer/.test(t)) return { title: item.title, ok: false, message: `Could not find anything called “${item.title}”.` };
    if (!m && !c) c = { kind: item.kind ?? 'movie', title: item.title.trim(), year: item.year ?? 2020, overview: null, seasons: 1 };
  }
  if (!m && c) m = media.find((x) => x.title === c.title && x.year === c.year) ?? createMediaFromCatalog(c);
  if (!m) return { title: item.title ?? item.ref ?? 'Unknown', ok: false, message: 'Could not work out which title you meant.' };
  if (item.track !== undefined) m.tracked = item.track;
  if (item.subtitles) m.subtitleLangs = item.subtitles;
  if (item.profile) m.profile = item.profile;
  let items = allItems(m);
  let scope = m.kind === 'movie' ? 'Movie' : 'Whole series';
  if (m.kind !== 'movie' && item.seasons?.length) {
    items = items.filter((i) => item.seasons.includes(i.season));
    scope = item.seasons.length === 1 ? `Season ${item.seasons[0]}` : `Seasons ${item.seasons.join(', ')}`;
    if (item.seasons.length === 1 && item.episodes?.length) {
      items = items.filter((i) => item.episodes.includes(i.episode));
      scope = item.episodes.length === 1 ? `S${String(item.seasons[0]).padStart(2, '0')}E${String(item.episodes[0]).padStart(2, '0')}` : `Season ${item.seasons[0]}, ${item.episodes.length} episodes`;
    }
  }
  const todo = items.filter((i) => i.state === 'missing' || i.state === 'wanted');
  todo.forEach((i) => (i.state = 'wanted'));
  if (!todo.length) {
    const un = items.some((i) => i.state === 'unaired');
    return { title: m.title, ok: true, mediaId: m.id, message: un && m.tracked ? 'Nothing is out yet. It will download on release.' : 'Everything is already in your library or on its way.' };
  }
  const j = addJob({ mediaId: m.id, scope, itemIds: todo.map((i) => i.id), auto: true });
  addActivity('search', m.id, `Looking for ${m.title} (${scope.toLowerCase()}).`);
  return { title: m.title, ok: true, jobId: j.id, mediaId: m.id, message: `Looking for ${todo.length === 1 ? 'a release' : `${todo.length} ${m.kind === 'movie' ? 'items' : 'episodes'}`}` };
}

// ---------------------------------------------------------------- chat

const sessions = new Map();
const fmtGb = (b) => `${(b / GB).toFixed(1)} GB`;

async function chatReply(sessionId, message) {
  const step = async (text, ms = 800) => { emit('chat', { sessionId, step: text }); await sleep(ms); };
  const lower = message.toLowerCase();
  const lines = message.split('\n').map((l) => l.replace(/^[-*\d.\s]+/, '').trim()).filter(Boolean);

  if (/what.?s downloading|what is downloading|status|progress/.test(lower)) {
    await step('Checking your downloads');
    const active = downloads.filter((d) => !['imported', 'seeding'].includes(d.state));
    const rows = active.map((d) => `| ${d.mediaTitle} | ${d.covers} | ${Math.round(d.progress * 100)}% | ${d.state === 'stalled' ? '**Stuck**' : d.state === 'paused' ? 'Paused' : d.eta ? `about ${Math.max(1, Math.round(d.eta / 60))} min left` : 'Working'} |`);
    return {
      reply: `Here is what is on its way right now:\n\n| Title | What | Done | Status |\n|---|---|---|---|\n${rows.join('\n')}\n\n**Oppenheimer** is stuck because nobody is sharing that copy. I will swap it for another one automatically in a few minutes.\n\nOne thing needs you: **The Bear season 3** has no 1080p release under 1.5 GB an episode. Open *Activity* to pick an alternative.`,
      jobIds: [],
    };
  }
  if (/why|stuck/.test(lower)) {
    await step('Looking at the download');
    return { reply: 'The **Oppenheimer** download stopped 38 minutes ago: `0` people are sharing that copy.\n\nWhat I am doing about it:\n\n1. Waiting until it has been stuck for 30 more minutes, in case someone comes back\n2. Then marking that copy as bad so it is never tried again\n3. Picking the next best 1080p copy under 14 GB\n\nYou do not need to do anything.', jobIds: [] };
  }

  let titles = [];
  if (lines.length > 1) titles = lines.slice(/[:：]\s*$/.test(lines[0]) || /download|get|add|these/i.test(lines[0]) ? 1 : 0);
  else {
    const m = message.match(/(?:get|download|add|track|grab|find)\s+(?:all of\s+|the whole\s+|me\s+)?(.+?)(?:\s+(?:in|at|and|with|,|about)\b.*)?$/i);
    titles = [m ? m[1] : message];
  }
  titles = titles.map((t) => t.replace(/[.!?]+$/, '').trim()).filter(Boolean).slice(0, 30);
  await step(titles.length > 1 ? `Identifying ${titles.length} titles` : `Identifying “${titles[0]}”`);
  const track = /track|keep/.test(lower);
  const subs = [];
  if (/arabic/.test(lower)) subs.push('ar');
  if (/english sub/.test(lower)) subs.push('en');
  const results = titles.map((t) => doRequest({ title: t, track: track || undefined, subtitles: subs.length ? subs : undefined }));
  await step('Searching for releases', 1000);
  await step('Picking the best match', 700);
  changed('jobs', 'library');
  const jobIds = results.filter((r) => r.jobId).map((r) => r.jobId);
  if (results.length === 1) {
    const r = results[0];
    if (!r.ok) return { reply: `${r.message} Could you check the spelling, or tell me the year?`, jobIds: [] };
    const extra = [track ? 'I will keep it **tracked**, so new episodes download when they air.' : '', subs.length ? `I will also get **${subs.map((s) => (s === 'ar' ? 'Arabic' : 'English')).join(' and ')}** subtitles once the files are in.` : ''].filter(Boolean).join(' ');
    return { reply: r.jobId ? `On it. I found **${r.title}** and started looking for the best release that matches what you asked for. ${extra}\n\nYou can follow it below. I will only come back to you if nothing matches.` : `**${r.title}**: ${r.message} ${extra}`, jobIds };
  }
  const ok = results.filter((r) => r.jobId);
  const have = results.filter((r) => r.ok && !r.jobId);
  const bad = results.filter((r) => !r.ok);
  let reply = `I went through your list of ${results.length} titles.\n\n`;
  if (ok.length) reply += `**Started (${ok.length})**\n\n${ok.map((r) => `- ${r.title}`).join('\n')}\n\n`;
  if (have.length) reply += `**Already have or waiting for release (${have.length})**\n\n${have.map((r) => `- ${r.title}`).join('\n')}\n\n`;
  if (bad.length) reply += `**Could not find (${bad.length})**\n\n${bad.map((r) => `- ${r.title}`).join('\n')}\n\n`;
  return { reply: reply.trim(), jobIds };
}

// ---------------------------------------------------------------- http

function send(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(text);
}
const fail = (res, code, message) => send(res, code, { error: message });
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });
}

function posterSvg(key) {
  const title = posterTitles.get(key) ?? 'Untitled';
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.codePointAt(0)) % 360;
  const words = title.split(/\s+/);
  const linesOut = [];
  let cur = '';
  for (const w of words) { if ((cur + ' ' + w).trim().length > 11 && cur) { linesOut.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); }
  if (cur) linesOut.push(cur);
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const text = linesOut.slice(0, 4).map((l, i) => `<text x="30" y="${330 + i * 40 - (Math.min(linesOut.length, 4) - 1) * 40}" font-family="Georgia, serif" font-size="34" font-weight="700" fill="rgba(255,255,255,.94)">${esc(l)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 450" width="300" height="450"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h} 45% 38%)"/><stop offset="1" stop-color="hsl(${(h + 50) % 360} 55% 14%)"/></linearGradient><radialGradient id="r" cx=".75" cy=".2" r=".7"><stop offset="0" stop-color="hsl(${(h + 20) % 360} 80% 70%)" stop-opacity=".55"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient></defs><rect width="300" height="450" fill="url(#g)"/><rect width="300" height="450" fill="url(#r)"/><circle cx="222" cy="104" r="58" fill="rgba(255,255,255,.10)"/><path d="M0 450 L0 300 Q150 220 300 310 L300 450 Z" fill="rgba(0,0,0,.28)"/>${text}</svg>`;
}

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
  res.write('retry: 2000\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

route('POST', '/api/chat', async (req, res, { body }) => {
  if (typeof body.message !== 'string' || !body.message.trim()) return fail(res, 400, 'Type a message first.');
  if (!status().ready.chat) return fail(res, 502, 'No AI model is set up yet. Choose one in Settings.');
  const sessionId = body.sessionId || `s${id()}`;
  const s = sessions.get(sessionId) ?? [];
  sessions.set(sessionId, s);
  s.push({ role: 'user', text: body.message, ts: now() });
  await sleep(400);
  if (/fail|error test/i.test(body.message)) return fail(res, 502, 'The AI model did not answer (the provider returned “overloaded”). Try again in a moment.');
  const { reply, jobIds } = await chatReply(sessionId, body.message);
  const msg = { role: 'assistant', text: reply, ts: now() };
  if (jobIds.length) msg.jobIds = jobIds;
  s.push(msg);
  send(res, 200, { sessionId, reply, jobIds });
});
route('GET', '/api/chat/:sessionId', (req, res, { params }) => {
  const s = sessions.get(params.sessionId);
  if (!s) return fail(res, 404, 'That conversation no longer exists.');
  send(res, 200, { messages: s });
});
route('DELETE', '/api/chat/:sessionId', (req, res, { params }) => { sessions.delete(params.sessionId); send(res, 200, { ok: true }); });

route('GET', '/api/lookup', async (req, res, { query }) => {
  const q = (query.get('q') ?? '').trim().toLowerCase();
  const kind = query.get('kind');
  await sleep(350);
  if (!q) return send(res, 200, { results: [] });
  const fromLib = media.filter((m) => m.title.toLowerCase().includes(q)).map((m) => ({ ref: `lib:${m.id}`, kind: m.kind, title: m.title, year: m.year, poster: m.poster, overview: m.overview, inLibrary: m.id }));
  const fromCat = catalog.filter((c) => c.title.toLowerCase().includes(q) && !media.some((m) => m.title === c.title && m.year === c.year)).map((c) => ({ ref: c.ref, kind: c.kind, title: c.title, year: c.year, poster: poster(c.posterId), overview: c.overview, inLibrary: null }));
  send(res, 200, { results: [...fromLib, ...fromCat].filter((r) => !kind || r.kind === kind) });
});
route('POST', '/api/request', async (req, res, { body }) => {
  if (!Array.isArray(body.items) || !body.items.length) return fail(res, 400, 'Nothing was requested.');
  await sleep(500);
  const results = body.items.map(doRequest);
  changed('jobs', 'library');
  send(res, 200, { results });
});

route('GET', '/api/library', (req, res, { query }) => {
  const kind = query.get('kind');
  const q = (query.get('q') ?? '').toLowerCase();
  if (query.get('q') === '__error') return fail(res, 500, 'The library database is busy. Try again.');
  send(res, 200, { items: media.filter((m) => (!kind || m.kind === kind) && (!q || m.title.toLowerCase().includes(q))).map(summary).sort((a, b) => b.addedAt - a.addedAt) });
});
route('GET', '/api/library/:id', (req, res, { params }) => {
  const m = findMedia(params.id);
  if (!m) return fail(res, 404, 'That title is not in your library.');
  send(res, 200, detail(m));
});
route('PATCH', '/api/library/:id', (req, res, { params, body }) => {
  const m = findMedia(params.id);
  if (!m) return fail(res, 404, 'That title is not in your library.');
  for (const k of ['tracked', 'trackScope', 'subtitleLangs', 'profile']) if (body[k] !== undefined) m[k] = body[k];
  changed('library');
  send(res, 200, detail(m));
});
route('DELETE', '/api/library/:id', (req, res, { params }) => {
  const i = media.findIndex((m) => m.id === Number(params.id));
  if (i < 0) return fail(res, 404, 'That title is not in your library.');
  const [m] = media.splice(i, 1);
  for (let k = jobs.length - 1; k >= 0; k--) if (jobs[k].mediaId === m.id) jobs.splice(k, 1);
  for (let k = downloads.length - 1; k >= 0; k--) if (downloads[k].mediaId === m.id) downloads.splice(k, 1);
  addActivity('cleanup', null, `Removed ${m.title} from your library.`);
  changed('library', 'jobs', 'downloads');
  send(res, 200, { ok: true });
});
route('POST', '/api/library/:id/search', (req, res, { params, body }) => {
  const m = findMedia(params.id);
  if (!m) return fail(res, 404, 'That title is not in your library.');
  let items = allItems(m);
  let scope = m.kind === 'movie' ? 'Movie' : 'Everything missing';
  if (body.seasons?.length) { items = items.filter((i) => body.seasons.includes(i.season)); scope = body.seasons.length === 1 ? `Season ${body.seasons[0]}` : `Seasons ${body.seasons.join(', ')}`; }
  if (body.itemIds?.length) { items = items.filter((i) => body.itemIds.includes(i.id)); if (items.length === 1 && m.kind !== 'movie') scope = `S${String(items[0].season).padStart(2, '0')}E${String(items[0].episode).padStart(2, '0')}`; }
  const todo = items.filter((i) => i.state === 'missing' || i.state === 'wanted');
  if (!todo.length) return fail(res, 409, 'Nothing is missing there.');
  todo.forEach((i) => (i.state = 'wanted'));
  const j = addJob({ mediaId: m.id, scope, itemIds: todo.map((i) => i.id), auto: true });
  addActivity('search', m.id, `Looking for ${m.title} (${scope.toLowerCase()}).`);
  changed('jobs', 'library');
  send(res, 200, { jobId: j.id });
});
route('POST', '/api/library/:id/refresh', async (req, res, { params }) => {
  const m = findMedia(params.id);
  if (!m) return fail(res, 404, 'That title is not in your library.');
  await sleep(700);
  send(res, 200, detail(m));
});
route('GET', '/api/calendar', (req, res, { query }) => {
  const days = Number(query.get('days') ?? 30);
  const from = isoDay(-7);
  const to = isoDay(days);
  const items = [];
  for (const m of media) {
    if (!m.tracked) continue;
    for (const it of allItems(m)) {
      if (it.airDate && it.airDate >= from && it.airDate <= to) items.push({ date: it.airDate, mediaId: m.id, title: m.title, kind: m.kind, poster: m.poster, season: it.season, episode: it.episode, episodeTitle: m.kind === 'movie' ? null : it.title, state: it.state });
    }
  }
  items.sort((a, b) => a.date.localeCompare(b.date));
  send(res, 200, { items });
});

route('GET', '/api/jobs', (req, res, { query }) => {
  const all = query.get('state') === 'all';
  const list = jobs.filter((j) => all || j.state === 'active' || j.state === 'needs_choice' || now() - j.updatedAt < 3600e3);
  send(res, 200, { jobs: list.map(jobOut) });
});
route('POST', '/api/jobs/:id/choose', async (req, res, { params, body }) => {
  const j = jobs.find((x) => x.id === Number(params.id));
  if (!j) return fail(res, 404, 'That request no longer exists.');
  const opt = j.options?.find((o) => o.id === body.optionId);
  if (j.state !== 'needs_choice' || !opt) return fail(res, 400, 'That option is no longer available.');
  await sleep(400);
  const items = jobItems(j).filter((i) => i.state === 'wanted');
  items.forEach((i) => (i.state = 'downloading'));
  const size = Math.round(opt.sizeGb * GB);
  downloads.unshift({ id: id(), mediaId: j.mediaId, mediaTitle: j.title, jobId: j.id, name: opt.release, covers: opt.covers, state: 'downloading', progress: 0.01, size, speed: 6 * 1048576, eta: Math.round(size / (6 * 1048576)), seeders: opt.seeders, message: null, addedAt: now() });
  j.state = 'active'; j.stage = 'download'; j.message = `Downloading the copy you picked, ${opt.sizeGb} GB`; j.updatedAt = now();
  addActivity('grab', j.mediaId, `Started downloading ${j.title} (${j.scope.toLowerCase()}) using the copy you picked.`);
  changed('jobs', 'downloads', 'library');
  send(res, 200, jobOut(j));
});
route('POST', '/api/jobs/:id/retry', (req, res, { params }) => {
  const j = jobs.find((x) => x.id === Number(params.id));
  if (!j) return fail(res, 404, 'That request no longer exists.');
  jobItems(j).filter((i) => i.state === 'missing').forEach((i) => (i.state = 'wanted'));
  j.state = 'active'; j.stage = 'search'; j.message = 'Looking for a release'; j.updatedAt = now(); j.ticks = 0; j.auto = true;
  changed('jobs', 'library');
  send(res, 200, jobOut(j));
});
route('DELETE', '/api/jobs/:id', (req, res, { params }) => {
  const j = jobs.find((x) => x.id === Number(params.id));
  if (!j) return fail(res, 404, 'That request no longer exists.');
  j.state = 'cancelled'; j.message = 'You cancelled this'; j.updatedAt = now();
  jobItems(j).filter((i) => i.state === 'wanted' || i.state === 'downloading').forEach((i) => (i.state = 'missing'));
  for (let k = downloads.length - 1; k >= 0; k--) if (downloads[k].jobId === j.id && downloads[k].progress < 1) downloads.splice(k, 1);
  changed('jobs', 'downloads', 'library');
  send(res, 200, { ok: true });
});
route('GET', '/api/downloads', (req, res) => {
  if (!settings.qbitUrl) return send(res, 200, { downloads: [], error: 'Cannot reach the download client. Check its address in Settings.' });
  send(res, 200, { downloads: downloads.map(({ jobId, importTicks, ...d }) => d) });
});
route('POST', '/api/downloads/:id/:action', (req, res, { params }) => {
  const i = downloads.findIndex((d) => d.id === Number(params.id));
  if (i < 0) return fail(res, 404, 'That download is gone.');
  const d = downloads[i];
  switch (params.action) {
    case 'pause': d.state = 'paused'; d.speed = 0; d.eta = null; break;
    case 'resume': d.state = 'downloading'; d.speed = 3 * 1048576; break;
    case 'remove': downloads.splice(i, 1); break;
    case 'replace':
      downloads.splice(i, 1);
      addActivity('reject', d.mediaId, `Will not use ${d.name} again. Looking for another copy.`);
      { const j = jobs.find((x) => x.id === d.jobId); if (j) { jobItems(j).filter((x) => x.state === 'downloading').forEach((x) => (x.state = 'wanted')); j.stage = 'search'; j.state = 'active'; j.message = 'Looking for another copy'; j.ticks = 0; j.auto = true; j.updatedAt = now(); } }
      break;
    default: return fail(res, 400, 'Unknown action.');
  }
  changed('downloads', 'jobs', 'library');
  send(res, 200, { ok: true });
});
route('GET', '/api/activity', (req, res, { query }) => {
  const before = Number(query.get('before') ?? 0);
  const limit = Math.min(500, Number(query.get('limit') ?? 100));
  const mid = query.get('mediaId');
  let list = activity;
  if (mid) list = list.filter((a) => a.mediaId === Number(mid));
  if (before) list = list.filter((a) => a.id < before);
  send(res, 200, { items: list.slice(0, limit) });
});

route('GET', '/api/status', (req, res, { query }) => {
  if (query.has('setup')) { applySetupMode(query.get('setup') === '1'); changed('status'); }
  send(res, 200, status());
});
route('GET', '/api/settings', (req, res) => send(res, 200, settingsOut()));
route('PUT', '/api/settings', async (req, res, { body }) => {
  await sleep(300);
  for (const [k, v] of Object.entries(body)) {
    if (k === 'llmKey') { const p = body.llmProvider ?? settings.llmProvider; if (typeof v === 'string' && v) llmKeys[p] = v; else if (v === null) delete llmKeys[p]; continue; }
    if (SECRETS.includes(k)) { if (v === null) delete secrets[k]; else if (v !== '') secrets[k] = v; continue; }
    settings[k] = v;
  }
  changed('status');
  send(res, 200, settingsOut());
});
route('POST', '/api/test/:service', async (req, res, { params, body }) => {
  await sleep(900);
  const v = { ...settings, ...body };
  const has = (k) => Boolean(body[k]) || Boolean(secrets[k]);
  const bad = (url) => /bad|wrong|:1$/.test(String(url));
  const r = (ok, configured, message) => send(res, 200, { ok, configured, message });
  switch (params.service) {
    case 'llm':
      if (!v.llmProvider) return r(false, false, 'Choose a provider first.');
      if (providers.find((p) => p.id === v.llmProvider)?.needsKey && !body.llmKey && !llmKeys[v.llmProvider]) return r(false, false, 'Enter an API key first.');
      if (!v.llmModel) return r(false, false, 'Choose a model first.');
      return r(true, true, `${v.llmModel} answered in 0.8 seconds.`);
    case 'indexers':
      if (!v.indexerUrl) return r(false, false, 'Enter the address first.');
      if (bad(v.indexerUrl)) return r(false, true, `Could not connect to ${v.indexerUrl}. Is the address right?`);
      if (!has('indexerApiKey')) return r(false, true, 'Connected, but the API key was refused.');
      return r(true, true, `Connected. ${indexers.filter((i) => i.enabled).length} search sites are ready.`);
    case 'torrent':
      if (!v.qbitUrl) return r(false, false, 'Enter the address first.');
      if (bad(v.qbitUrl)) return r(false, true, `Could not connect to ${v.qbitUrl}. Is qBittorrent running?`);
      return r(true, true, 'Connected to qBittorrent 5.0.2. 412 GB free.');
    case 'library':
      for (const [k, label] of [['moviesDir', 'movies'], ['tvDir', 'TV'], ['animeDir', 'anime'], ['downloadsDir', 'downloads']]) if (!v[k]) return r(false, false, `Choose a folder for ${label}.`);
      return r(true, true, 'All four folders exist and can be written to. Hardlinks work between them.');
    case 'metadata': return r(true, true, has('tmdbApiKey') ? 'TMDB key works.' : 'Built-in sources are working. No key needed.');
    case 'subtitles': return r(true, true, has('opensubtitlesApiKey') ? 'OpenSubtitles login works. 18 of 20 downloads left today.' : 'Built-in provider is working. No key needed.');
    case 'plex': case 'jellyfin': case 'sonarr': case 'radarr': {
      const url = v[`${params.service}Url`];
      const name = { plex: 'Plex', jellyfin: 'Jellyfin', sonarr: 'Sonarr', radarr: 'Radarr' }[params.service];
      if (!url) return r(false, false, `Enter the ${name} address first.`);
      if (bad(url)) return r(false, true, `Could not connect to ${url}.`);
      return r(true, true, `Connected to ${name}.`);
    }
    default: return fail(res, 404, 'Unknown service.');
  }
});
route('GET', '/api/llm/providers', (req, res) => send(res, 200, { providers }));
route('POST', '/api/llm/models', async (req, res, { body }) => {
  await sleep(500);
  const p = providers.find((x) => x.id === body.llmProvider);
  if (!p) return send(res, 200, { ok: false, message: 'Choose a provider first.', models: [] });
  if (p.needsKey && !body.llmKey && !llmKeys[p.id]) return send(res, 200, { ok: false, message: 'Enter an API key to see the models.', models: [] });
  if (body.llmKey && /bad|wrong/.test(body.llmKey)) return send(res, 200, { ok: false, message: 'That API key was refused.', models: [] });
  const models = (modelsBy[p.id] ?? []).map(([mid, name, reasoning]) => ({ id: mid, name, reasoning }));
  send(res, 200, { ok: true, message: `${models.length} models available`, models });
});
route('GET', '/api/indexers', (req, res) => {
  if (!settings.indexerUrl) return send(res, 200, { indexers: [], available: [], error: 'Cannot reach the indexer manager. Check its address above.' });
  send(res, 200, { indexers, available: availableIndexers.map(([name, description, language]) => ({ name, description, language, added: indexers.some((i) => i.name === name) })) });
});
route('POST', '/api/indexers', async (req, res, { body }) => {
  const names = Array.isArray(body.names) ? body.names : [];
  const results = [];
  for (const name of names) {
    await sleep(1100);
    if (name === 'RuTracker') results.push({ name, ok: false, message: 'This site needs a login, which is not set up.' });
    else if (indexers.some((i) => i.name === name)) results.push({ name, ok: true, message: 'Already added' });
    else { indexers.push({ id: indexerSeq++, name, enabled: true }); results.push({ name, ok: true, message: 'Added and working' }); }
  }
  changed('status');
  send(res, 200, { results });
});
route('DELETE', '/api/indexers/:id', (req, res, { params }) => {
  indexers = indexers.filter((i) => i.id !== Number(params.id));
  changed('status');
  send(res, 200, { ok: true });
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, ORIGIN);
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': '*', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
  const pm = url.pathname.match(/^\/mock\/poster\/(\w+)\.svg$/);
  if (pm) { res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=3600', 'Access-Control-Allow-Origin': '*' }); return res.end(posterSvg(pm[1])); }
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.re);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
    try { return await r.handler(req, res, { params, body, query: url.searchParams }); }
    catch (e) { console.error(e); return fail(res, 500, 'The mock server hit an unexpected problem.'); }
  }
  fail(res, 404, 'Not found.');
});
server.listen(PORT, () => console.log(`ultiarr mock API on ${ORIGIN}${setupMode ? ' (first-run setup mode)' : ''}`));
