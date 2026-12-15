/**
 * The download manager: the AI model does what a careful person would do by hand.
 *
 *  - planDownload   reads the raw search results (names, sizes, seeders) and chooses what to download
 *  - inspectFiles   reads the file list inside a torrent and says which file is which episode
 *  - judgeVideos    looks at what the finished files really are and says whether to keep them
 *  - decideStalled  decides whether a stuck download deserves more time
 *
 * Code only carries out the decisions and keeps the safety net (dangerous file types, disk space, the
 * torrent client). Every function returns null when the model cannot be asked, and the caller then
 * falls back to the built-in rules.
 */
import type { Context } from '@earendil-works/pi-ai';
import { settings, type Profile } from './config.js';
import { ARCHIVE_EXT_RE, SUB_EXT, VIDEO_EXT, type FileVerdict } from './filecheck.js';
import { releaseKey, searchReleases, type RawRelease } from './indexers.js';
import { isMovieMedia, type ItemRow, type MediaRow } from './library.js';
import { complete, llmConfigured } from './llm.js';
import { fileExt, parseRelease } from './parse.js';
import type { Probe } from './probe.js';
import type { Candidate } from './select.js';
import type { TorrentFile } from './torrent.js';
import { fmtGb, GB, langName, norm, pad2, parseJson, withTimeout } from './util.js';

export const managerReady = () => settings().aiManages && !llmConfigured(settings());

type Args = Record<string, any>;
interface ToolDef { name: string; description: string; parameters: Record<string, unknown> }

/** One question to the model, answered through a tool call. */
export const askModel = (system: string, text: string, tools: ToolDef[], timeoutMs: number) => ask(system, text, tools, timeoutMs);
async function ask(system: string, text: string, tools: ToolDef[], timeoutMs: number, history: Context['messages'] = []): Promise<{ name: string; args: Args; id: string; message: any } | null> {
  const context: Context = {
    systemPrompt: system,
    messages: history.length ? history : [{ role: 'user', content: text, timestamp: Date.now() }],
    tools: tools as any,
  };
  const msg = await withTimeout(complete(settings(), context).catch(() => null), timeoutMs, null);
  const call = msg?.content.find((b) => b.type === 'toolCall') as { name: string; arguments?: Args; id: string } | undefined;
  if (call) return { name: call.name, args: call.arguments ?? {}, id: call.id, message: msg };
  // Some models write the answer out as JSON instead of calling the tool; accept that too.
  const said = (msg?.content ?? []).filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');
  const from = said.indexOf('{');
  const to = said.lastIndexOf('}');
  if (from < 0 || to <= from) {
    // ...or as plain words ("same_cut: 1, 3"). That is enough when the only tool takes one piece of text.
    const only = tools.length === 1 ? tools[0]! : null;
    const props = Object.entries(((only?.parameters as { properties?: Record<string, { type?: string }> })?.properties) ?? {});
    if (!only || props.length !== 1 || props[0]![1].type !== 'string' || !said.trim()) return null;
    const value = said.trim().replace(new RegExp(`^\\W*${only.name}\\W*`, 'i'), '').trim();
    return { name: only.name, args: { [props[0]![0]]: value }, id: 'text', message: msg };
  }
  try {
    const args = JSON.parse(said.slice(from, to + 1)) as Args;
    const fits = tools.find((t) => ((t.parameters as { required?: string[] }).required ?? []).every((k) => k in args));
    // Only a final answer can be taken this way; a follow-up question needs a real tool call.
    return fits && fits.name !== 'search' ? { name: fits.name, args, id: 'text', message: msg } : null;
  } catch {
    return null;
  }
}

const ep = (i: ItemRow) => `S${pad2(i.season)}E${pad2(i.episode)}`;
const EP_REF = /^S(\d{1,3})E(\d{1,4})$/i;

function ranges(nums: number[]): string {
  const out: string[] = [];
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    out.push(j > i ? `E${pad2(sorted[i]!)}-E${pad2(sorted[j]!)}` : `E${pad2(sorted[i]!)}`);
    i = j;
  }
  return out.join(', ');
}

/** The show's shape, and what of it is wanted, the way a person would jot it down. */
function describeMedia(media: MediaRow, items: ItemRow[], wanted: Set<number>): string[] {
  const aliases = parseJson<string[]>(media.aliases, []).filter((a) => norm(a) !== norm(media.title)).slice(0, 6);
  const kind = isMovieMedia(media) ? 'movie' : media.kind === 'anime' ? 'anime series' : 'TV series';
  const lines = [`Title: ${media.title}${media.year ? ` (${media.year})` : ''}, a ${kind}.${aliases.length ? ` Also known as: ${aliases.join('; ')}.` : ''}`];
  if (isMovieMedia(media)) {
    if (media.runtime) lines.push(`Runs about ${media.runtime} minutes.`);
    return lines;
  }
  lines.push('Seasons (what exists | what is wanted now):');
  const seasons = [...new Set(items.map((i) => i.season))].sort((a, b) => a - b);
  for (const s of seasons) {
    const all = items.filter((i) => i.season === s);
    const want = all.filter((i) => wanted.has(i.id));
    const have = all.filter((i) => i.file_path).length;
    const abs = media.kind === 'anime' && all.every((i) => i.absolute) && s >= 1 ? ` (continuous numbers ${all[0]!.absolute}-${all[all.length - 1]!.absolute})` : '';
    const unaired = all.filter((i) => !i.air_date || i.air_date > new Date().toISOString().slice(0, 10)).length;
    lines.push(
      `  S${pad2(s)}${s === 0 ? ' (specials)' : ''}: ${all.length} episodes${abs}${unaired ? `, ${unaired} not aired yet` : ''} | ` +
      (want.length === all.length ? 'all wanted' : want.length ? `wanted: ${ranges(want.map((i) => i.episode))}` : have === all.length ? 'already in the library' : 'not wanted'),
    );
  }
  return lines;
}

function wishes(profile: Profile, subLangs: string[], media?: MediaRow): string[] {
  const out: string[] = [];
  // A resolution the person named for this title outranks everything; the app-wide default is only a habit.
  let own: Profile = {};
  try { own = media ? JSON.parse(media.profile) : {}; } catch { /* no wishes of its own */ }
  const asked = !media || !!own.resolutions?.length;
  if (profile.resolutions?.length) out.push(`resolution: ${profile.resolutions.map((r) => `${r}p`).join(' or ')} ${asked
    ? '(the person asked for exactly this for this title: choose torrents of this resolution whenever healthy ones exist, and do not pick a higher or lower one in their place)'
    : '(only the app default, nobody asked for it this time: a healthy pack of another resolution that covers far more is fine)'}`);
  const unit = 'per episode (per movie for a movie)';
  if (profile.minGb !== undefined || profile.maxGb !== undefined) out.push(`size: ${profile.minGb ?? 0}${profile.maxGb !== undefined ? ` to ${profile.maxGb}` : '+'} GB ${unit}`);
  else if (profile.targetGb !== undefined) out.push(`size: around ${profile.targetGb} GB ${unit}`);
  if (profile.codec) out.push(`video format: ${profile.codec === 'hevc' ? 'HEVC / x265' : profile.codec === 'avc' ? 'H.264 / x264' : 'AV1'}`);
  if (profile.mustContain?.length) out.push(`the name must contain: ${profile.mustContain.join(', ')}`);
  if (profile.mustNotContain?.length) out.push(`the name must not contain: ${profile.mustNotContain.join(', ')}`);
  if (profile.prefer?.length) out.push(`prefers: ${profile.prefer.join(', ')}`);
  if (profile.minSeeders) out.push(`at least ${profile.minSeeders} seeders`);
  if (subLangs.length) out.push(`subtitles wanted in: ${subLangs.map(langName).join(', ')} (fetched separately afterwards; a release that already carries them is a plus)`);
  if (profile.notes) out.push(`in their own words: "${profile.notes}"`);
  return out.length ? out : ['nothing specific; choose a sensible, good-quality release of reasonable size'];
}

function age(published: string | null): string {
  if (!published) return '?';
  const days = (Date.now() - new Date(published).getTime()) / 86_400_000;
  if (!Number.isFinite(days) || days < 0) return '?';
  return days < 2 ? 'new' : days < 60 ? `${Math.round(days)}d` : days < 730 ? `${Math.round(days / 30)}mo` : `${Math.round(days / 365)}y`;
}

// ---------------------------------------------------------------------------------------------
// 1. Choosing what to download

const PLAN_SYSTEM = `You are a person's download manager. You do exactly what a careful, experienced person would do by hand on torrent sites: read the result names, work out what each torrent really is, and choose the smallest sensible set of torrents that gets what was asked. Nobody pre-filters the list for you: it is raw search output and contains other shows, spin-offs, films of the same name, foreign dubs, soundtracks, games, books, samples and fakes.

How to choose:
1. Be sure it is the right title. Check the year, and beware of spin-offs, sequels, remakes and same-named titles. Skip dubbed-only releases in a language the person did not ask for, cam/telesync copies, and anything whose size is implausible for what it claims (a "1080p season" of 300 MB is fake).
2. Cover the most with the fewest torrents. One torrent for everything wanted is best. Otherwise the biggest multi-season packs first ("S01-S15", "S01 S15", "Seasons 1-15", "Season 1 to 5", "Complete Series"), then single-season packs for the seasons left, then single episodes for whatever no healthy pack covers (typically the newest season). A season without a pack is not a reason to leave it out: cover it with its single-episode torrents when they exist and there is room.
2b. Before you submit, look for the single healthy torrent that covers the most of what is wanted (a whole-series or "S01-S15" pack). If your plan does not use it, it must be the first entry of "alternatives", with a note saying what it trades (for example "one 59 GB torrent for seasons 1-15, but 720p"), and "reason" must mention that it exists. The person may well prefer one small torrent to a set four times the size, so never leave that choice out.
3. Work out what a pack really contains from its name, size and age. A "Complete Series" uploaded years ago cannot contain seasons that aired later. Size divided by episode count tells you the quality.
4. The person's wishes are preferences, not walls. A size limit of 900 MB means 950 MB is fine. When a pack covers a great deal but departs from a wish (720p instead of 1080p, smaller files than asked), it can still be the right choice: choose it and say the departure plainly in that torrent's "note". But when the person put something firmly in their own words ("nothing under 300 MB", "never 720p", "only x265"), that is a wall: leave out what breaks it, say in "reason" what that cost, and offer it under "alternatives". When the departure is big and a set that honours the wishes also exists, choose the set that honours the wishes and offer the pack under "alternatives".
5. Health matters: between copies of the same thing take the one with more seeders. Avoid torrents with under 3 seeders when anything healthier covers the same episodes; a dead torrent downloads nothing.
6. The plan must fit in the free disk space given. If the best choice does not fit, choose what does and offer the big one under "alternatives" with a note.
7. Do not choose two torrents for the same episodes. A little overlap is fine when it saves many torrents.
8. Leave episodes uncovered rather than choose something wrong or dead. Episodes not aired yet have no torrent; never choose for them.
9. Say in "reason" why anything wanted is left uncovered (nothing healthy exists, no room on the disk, not out yet).
9b. When the request is automatic (nobody will review the plan), be stricter: choose only what the person would clearly accept.
10. Releases listed under "tried before" failed for the reason given; do not choose those names again, and avoid look-alike copies when the reason was about the content.

Use "search" only when the list lacks something you would expect to exist and the searches already done could not have found it (a different spelling or name, a season nobody searched for). It costs the person a minute of waiting, so when the list already allows a good plan, go straight to "submit_plan". Call submit_plan exactly once.

For each chosen torrent say what it is used for: "seasons" for whole seasons, "episodes" for single episodes in the form "S17E23" (a double episode is two entries). For a movie leave both out. Only claim what the torrent really contains.
"reason" is one or two plain sentences for the person: what you chose and why, with no ids. Mention anything they should know before approving.`;

const TORRENT = {
  type: 'object',
  properties: {
    id: { type: 'integer', description: 'The id from the list.' },
    seasons: { type: 'array', items: { type: 'integer' }, description: 'Whole seasons this torrent is used for.' },
    episodes: { type: 'array', items: { type: 'string' }, description: 'Single episodes this torrent is used for, like "S17E23".' },
    note: { type: 'string', description: 'Only when it departs from a wish or has a caveat: say it plainly, e.g. "720p, about 100 MB per episode, smaller than asked".' },
  },
  required: ['id'],
};

const PLAN_TOOLS: ToolDef[] = [
  {
    name: 'submit_plan',
    description: 'The torrents to download, biggest coverage first.',
    parameters: {
      type: 'object',
      properties: {
        torrents: { type: 'array', items: TORRENT },
        alternatives: { type: 'array', items: TORRENT, description: 'Up to 6 other torrents worth offering instead of part of the plan (a bigger better-quality pack, one that does not fit the disk, a different trade-off). Each needs a note.' },
        reason: { type: 'string' },
      },
      required: ['torrents', 'reason'],
    },
  },
  {
    name: 'search',
    description: 'Search the torrent sites again with your own words, the way you would type them into a site. Give every search you want at once (up to 4); you get one chance. Results are added to the list with new ids. Each search takes a while, so only use it when it could change the plan.',
    parameters: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } }, required: ['queries'] },
  },
];

export interface PlanInput {
  media: MediaRow; items: ItemRow[]; wanted: Set<number>; profile: Profile; subLangs: string[];
  releases: RawRelease[]; budgetBytes: number; auto: boolean; triedBefore: { title: string; reason: string }[]; queries?: string[];
}
export interface ManagedPlan { picks: Candidate[]; alternates: Candidate[]; uncovered: Set<number>; reason: string; searched: string[] }

/** Raw results, one line per distinct release (the best-seeded copy when several sites list it). */
function shortlist(releases: RawRelease[], cap = 700): RawRelease[] {
  const best = new Map<string, RawRelease>();
  for (const r of releases) {
    if (!r.title || r.size <= 0) continue;
    const k = `${norm(r.title)}|${Math.round(r.size / 5e7)}`;
    const prev = best.get(k);
    if (!prev || r.seeders > prev.seeders) best.set(k, r);
  }
  const all = [...best.values()].filter((r) => r.seeders > 0);
  if (all.length <= cap) return all.sort((a, b) => b.size - a.size);
  // Too many to read: keep the big ones (packs) and the healthiest of the rest.
  const bySize = all.slice().sort((a, b) => b.size - a.size);
  const keep = new Set(bySize.slice(0, Math.round(cap * 0.35)));
  for (const r of all.slice().sort((a, b) => b.seeders - a.seeders)) { if (keep.size >= cap) break; keep.add(r); }
  return bySize.filter((r) => keep.has(r));
}

const line = (r: RawRelease, n: number) => `${n} | ${r.title.slice(0, 130)} | ${fmtGb(r.size)} | ${r.seeders} | ${r.indexer ?? '?'} | ${age(r.published)}`;

export async function planDownload(input: PlanInput): Promise<ManagedPlan | null> {
  if (!managerReady()) return null;
  const { media, items, wanted } = input;
  const list = shortlist(input.releases);
  if (!list.length) return { picks: [], alternates: [], uncovered: new Set(wanted), reason: 'The search found nothing at all.', searched: [] };
  const text = [
    ...describeMedia(media, items, wanted),
    '',
    `What the person asked for: ${wishes(input.profile, input.subLangs, input.media).join('; ')}.`,
    `Free disk space for this: ${Number.isFinite(input.budgetBytes) ? fmtGb(Math.max(0, input.budgetBytes)) : 'plenty'}.`,
    `Automatic (nobody reviews the plan): ${input.auto ? 'yes' : 'no, the person approves it first'}.`,
    ...(input.triedBefore.length ? ['', 'Tried before:', ...input.triedBefore.slice(0, 40).map((t) => `  "${t.title.slice(0, 110)}" failed: ${t.reason}`)] : []),
    '',
    ...(input.queries?.length ? [`Searches already done on every site: ${input.queries.map((q) => `"${q}"`).join(', ')}.`] : []),
    `Search results (${list.length}), biggest first (id | name | size | seeders | site | age):`,
    ...list.map((r, n) => line(r, n + 1)),
  ].join('\n');

  const history: Context['messages'] = [{ role: 'user', content: text, timestamp: Date.now() }];
  const searched: string[] = [];
  let submit: Args | null = null;
  for (let step = 0; step < 2 && !submit; step++) {
    const t0 = Date.now();
    const call = await ask(PLAN_SYSTEM, text, step < 1 ? PLAN_TOOLS : PLAN_TOOLS.slice(0, 1), 300_000, history);
    console.log(`[manager] plan step ${step + 1} for "${media.title}": ${list.length} results read in ${Math.round((Date.now() - t0) / 1000)} s -> ${call?.name ?? 'no answer'}`);
    if (!call) return null;
    if (call.name === 'submit_plan') { submit = call.args; break; }
    history.push(call.message);
    const queries = (Array.isArray(call.args.queries) ? call.args.queries : [call.args.query]).map((q: unknown) => String(q ?? '').trim().slice(0, 120)).filter(Boolean).slice(0, 4);
    let reply = 'Nothing new was found.';
    if (queries.length) {
      searched.push(...queries);
      const more = await withTimeout(searchReleases(queries).catch(() => null), 70_000, null);
      const seen = new Set(list.map(releaseKey));
      const fresh = shortlist((more?.releases ?? []).filter((r) => !seen.has(releaseKey(r))), 150);
      if (fresh.length) {
        const from = list.length;
        list.push(...fresh);
        reply = [`${fresh.length} more results:`, ...fresh.map((r, n) => line(r, from + n + 1))].join('\n');
      }
    }
    history.push({ role: 'toolResult', toolCallId: call.id, toolName: 'search', content: [{ type: 'text', text: reply }], isError: false, timestamp: Date.now() } as any);
  }
  if (!submit) return null;

  const bySE = new Map(items.map((i) => [`${i.season}:${i.episode}`, i.id]));
  const left = new Set(wanted);
  const used = new Set<RawRelease>();
  const build = (t: Args, claim: boolean): Candidate | null => {
    const r = list[Number(t?.id) - 1];
    if (!r || used.has(r)) return null;
    let covers: number[];
    if (isMovieMedia(media)) covers = items.slice(0, 1).map((i) => i.id);
    else {
      const seasons = new Set((Array.isArray(t.seasons) ? t.seasons : []).map(Number));
      covers = items.filter((i) => seasons.has(i.season)).map((i) => i.id);
      for (const e of Array.isArray(t.episodes) ? t.episodes : []) {
        const m = EP_REF.exec(String(e).trim());
        const id = m ? bySE.get(`${Number(m[1])}:${Number(m[2])}`) : undefined;
        if (id !== undefined && !covers.includes(id)) covers.push(id);
      }
    }
    const useful = covers.filter((id) => wanted.has(id));
    if (!useful.length) return null;
    const assign = claim ? useful.filter((id) => left.has(id)) : [];
    if (claim && !assign.length) return null;
    used.add(r);
    for (const id of assign) left.delete(id);
    const note = String(t.note ?? '').trim().slice(0, 200);
    return {
      release: r, parsed: parseRelease(r.title), covers, useful, assign, misses: [], notes: note ? [note] : [], relax: [],
      score: r.seeders, perItemGb: r.size / GB / Math.max(1, useful.length),
    };
  };
  const picks = (Array.isArray(submit.torrents) ? submit.torrents : []).map((t: Args) => build(t, true)).filter((c: Candidate | null): c is Candidate => !!c);
  const alternates = (Array.isArray(submit.alternatives) ? submit.alternatives : []).slice(0, 8).map((t: Args) => build(t, false)).filter((c: Candidate | null): c is Candidate => !!c);
  return { picks, alternates, uncovered: left, reason: String(submit.reason ?? '').trim().slice(0, 900), searched };
}

// ---------------------------------------------------------------------------------------------
// 2. Reading what is inside a torrent

const FILES_SYSTEM = `You are checking the files inside a torrent before it is downloaded, the way a careful person would look at the file list. You are told what the torrent was chosen for. Say which video file holds which episode (or the movie).

- Go by the file and folder names: "S01E05", "1x05", "Season 2/07 - Title.mkv", "Show - 112 [1080p].mkv" (continuous numbering), episode titles, and so on. Use the folder for the season when the file name has only an episode number.
- A file holding two episodes maps to both.
- Leave out samples, trailers, extras, featurettes, creditless openings, and anything that is another show or film.
- When two files are the same episode, map only the better one (usually the bigger).
- Map every file you can identify, even episodes that were not asked for; the caller keeps what it needs.
- Set ok to false only when the torrent is not what it was chosen for at all: a different title, none of the wanted episodes, or files that look fake. Give the reason as a short phrase that completes "skipped because ...".

Answer with files_checked. "map" has one line per identified file: the file number, "=", then the episode(s) joined with "+", for example:
12=S01E05
13=S01E06+S01E07
For a movie write the file number, "=", and the word movie.`;

const FILES_TOOL: ToolDef = {
  name: 'files_checked',
  description: 'The result of reading the file list.',
  parameters: {
    type: 'object',
    properties: { ok: { type: 'boolean' }, reason: { type: 'string', description: 'When not ok: why, as a short phrase.' }, map: { type: 'string', description: 'Lines of number=S01E05 (or number=movie).' } },
    required: ['ok', 'map'],
  },
};

const failFiles = (reason: string): FileVerdict => ({ ok: false, reason, map: {}, keep: [], delivered: [] });
const MB = 1024 ** 2;

export async function inspectFiles(files: TorrentFile[], media: MediaRow, items: ItemRow[], expected: number[], releaseName: string): Promise<FileVerdict | null> {
  if (!managerReady()) return null;
  if (!files.length) return failFiles('it has no files');
  // The safety net stays in code: nothing that can run on a computer is ever downloaded.
  const blocked = new Set(settings().blockedExtensions.split(',').map((e) => e.trim().toLowerCase().replace(/^\./, '')).filter(Boolean));
  const bad = files.find((f) => blocked.has(fileExt(f.path)));
  if (bad) return failFiles(`it contains a file that should not be in a video release (${bad.path.slice(bad.path.lastIndexOf('/') + 1)})`);
  const videos = files.map((f, index) => ({ ...f, index })).filter((f) => VIDEO_EXT.has(fileExt(f.path)));
  if (!videos.length) return failFiles(files.some((f) => ARCHIVE_EXT_RE.test(f.path)) ? 'it is packed in archives instead of plain video files' : 'it has no video files');

  const movie = isMovieMedia(media);
  const want = new Set(expected);
  const wantedItems = items.filter((i) => want.has(i.id));
  const others = files.length - videos.length;
  const head = [
    ...describeMedia(media, items, want),
    '',
    `Torrent: "${releaseName}"`,
    `Chosen for: ${movie ? 'the movie' : wantedItems.length <= 60 ? wantedItems.map((i) => `${ep(i)}${i.title ? ` "${i.title}"` : ''}`).join(', ') : `${wantedItems.length} episodes across season${new Set(wantedItems.map((i) => i.season)).size === 1 ? '' : 's'} ${[...new Set(wantedItems.map((i) => i.season))].join(', ')}`}`,
    `It has ${videos.length} video file${videos.length === 1 ? '' : 's'}${others ? ` and ${others} other file${others === 1 ? '' : 's'} (subtitles, images, text)` : ''}.`,
  ];
  const chunks: (typeof videos)[] = [];
  for (let i = 0; i < videos.length; i += 220) chunks.push(videos.slice(i, i + 220));
  const answers = await Promise.all(chunks.map((chunk, n) => ask(
    FILES_SYSTEM,
    [...head, chunks.length > 1 ? `This is part ${n + 1} of ${chunks.length} of the file list.` : '', '', 'Video files (number | path | size):',
      ...chunk.map((f) => `${f.index} | ${f.path} | ${f.size >= GB ? fmtGb(f.size) : `${Math.round(f.size / MB)} MB`}`)].join('\n'),
    [FILES_TOOL], 240_000,
  )));
  if (answers.some((a) => !a)) return null;

  const bySE = new Map(items.map((i) => [`${i.season}:${i.episode}`, i]));
  const map: Record<number, number[]> = {};
  const owner = new Map<number, { index: number; size: number }>();
  let anyOk = false;
  let reason = '';
  for (const a of answers) {
    if (a!.args.ok === false) { reason ||= String(a!.args.reason ?? '').trim(); continue; }
    anyOk = true;
    for (const row of String(a!.args.map ?? '').split(/\r?\n/)) {
      const m = /^\s*(\d+)\s*=\s*(.+?)\s*$/.exec(row);
      const file = m ? videos.find((v) => v.index === Number(m[1])) : undefined;
      if (!m || !file) continue;
      const found = movie
        ? (/movie/i.test(m[2]!) ? items.slice(0, 1) : [])
        : m[2]!.split('+').map((x) => EP_REF.exec(x.trim())).map((x) => (x ? bySE.get(`${Number(x[1])}:${Number(x[2])}`) : undefined)).filter((i): i is ItemRow => !!i);
      const mine = found.filter((i) => want.has(i.id));
      if (!mine.length) continue;
      const prev = mine.map((i) => owner.get(i.id)).find(Boolean);
      if (prev && prev.size >= file.size) continue;
      if (prev) delete map[prev.index];
      map[file.index] = mine.map((i) => i.id);
      for (const i of mine) owner.set(i.id, file);
    }
  }
  const delivered = [...owner.keys()];
  if (!anyOk) return failFiles((reason || 'it is not what its name says').replace(/^skipped because\s+/i, '').replace(/\.$/, ''));
  if (!delivered.length) return failFiles(movie ? 'the movie is not in it' : 'none of the wanted episodes are in it');
  const keep = Object.keys(map).map(Number);
  // Subtitles that sit next to a kept video come along.
  const stems = keep.map((i) => files[i]!.path.replace(/\.[^.\/]+$/, '').toLowerCase());
  files.forEach((f, index) => {
    if (!SUB_EXT.has(fileExt(f.path))) return;
    const low = f.path.toLowerCase();
    if (stems.some((stem) => low.startsWith(stem)) || (keep.length === 1 && /(^|\/)subs?\//i.test(f.path))) keep.push(index);
  });
  return { ok: true, reason: '', map, keep: keep.sort((a, b) => a - b), delivered };
}

// ---------------------------------------------------------------------------------------------
// 3. Judging the finished files

const VERIFY_SYSTEM = `A download has finished. You are shown what each video file really is (measured from the file itself, not from its name) next to what it was supposed to be. Decide, as the person who asked for it would, whether each file is good enough to keep.

Reject a file when it is clearly not the real thing or clearly not what was promised:
- far too short for the episode or film (a fake, a sample, a trailer), or under a minute;
- a much lower real resolution than the release name claimed (labelled 1080p but really 480p);
- no audio at all, or only audio in a language the person plainly cannot have wanted when the name promised otherwise.
Do not reject for small differences: a runtime a few minutes off, 1920x800 or 1440x1080 for "1080p" (cropped or 4:3 pictures are normal), a different codec than the name said, missing subtitle tracks (subtitles are fetched separately).
Old shows are often 4:3, and cartoons often run 11 or 22 minutes whatever the database says, so be generous with runtimes unless the file is obviously a fake.

Answer with verdict. List in "bad" only the file numbers to throw away, each with a short reason that completes "rejected because ...". An empty list means keep everything.`;

const VERIFY_TOOL: ToolDef = {
  name: 'verdict',
  description: 'Which files to throw away.',
  parameters: {
    type: 'object',
    properties: { bad: { type: 'array', items: { type: 'object', properties: { file: { type: 'integer' }, reason: { type: 'string' } }, required: ['file', 'reason'] } } },
    required: ['bad'],
  },
};

export interface FinishedFile { n: number; name: string; meant: string; size: number; probe: Probe; expectedMinutes: number | null }

/** Returns file number -> reason for the files to throw away, or null when the model cannot be asked. */
export async function judgeVideos(media: MediaRow, releaseName: string, profile: Profile, done: FinishedFile[]): Promise<Map<number, string> | null> {
  if (!managerReady() || !done.length) return null;
  const out = new Map<number, string>();
  for (let i = 0; i < done.length; i += 250) {
    const part = done.slice(i, i + 250);
    const call = await ask(VERIFY_SYSTEM, [
      `Title: ${media.title}${media.year ? ` (${media.year})` : ''}, a ${isMovieMedia(media) ? 'movie' : media.kind === 'anime' ? 'anime series' : 'TV series'}.`,
      `Downloaded release: "${releaseName}"`,
      `What the person asked for: ${wishes(profile, [], media).join('; ')}.`,
      '',
      'Files (number | file | meant to be | real picture size | real length | expected length | video | audio languages | subtitle tracks | size):',
      ...part.map((f) => [
        f.n, f.name.slice(f.name.lastIndexOf('/') + 1).slice(0, 90), f.meant, `${f.probe.width}x${f.probe.height}`, `${(f.probe.duration / 60).toFixed(1)} min`,
        f.expectedMinutes ? `${f.expectedMinutes} min` : 'unknown', f.probe.videoCodec ?? '?', f.probe.audioLangs.join(',') || 'untagged', f.probe.subtitleLangs.join(',') || 'none',
        f.size >= GB ? fmtGb(f.size) : `${Math.round(f.size / MB)} MB`,
      ].join(' | ')),
    ].join('\n'), [VERIFY_TOOL], 180_000);
    if (!call) return null;
    for (const b of Array.isArray(call.args.bad) ? call.args.bad : []) {
      const n = Number(b?.file);
      if (part.some((f) => f.n === n)) out.set(n, String(b.reason ?? 'it is not right').trim().replace(/^rejected because\s+/i, '').replace(/\.$/, '').slice(0, 200));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// 4. A download that stopped moving

const STALL_SYSTEM = `A torrent download has stopped making progress. Decide, as the person waiting for it would, whether to give it more time or to drop it and look for another copy.

Give it more time when it is nearly finished, when seeders are still connected, or when it is a large rare pack that would be hard to replace. Drop it when nobody is sharing it, when it never really started, or when it has already been given extra time and still does not move.
Answer with decide.`;

const STALL_TOOL: ToolDef = {
  name: 'decide',
  description: 'What to do with the stuck download.',
  parameters: {
    type: 'object',
    properties: { action: { type: 'string', enum: ['wait', 'replace'] }, minutes: { type: 'integer', description: 'For wait: how many more minutes to give it (10 to 720).' }, reason: { type: 'string', description: 'One short plain sentence.' } },
    required: ['action', 'reason'],
  },
};

export interface StallFacts { title: string; name: string; covers: string; sizeBytes: number; progress: number; idleMinutes: number; ageMinutes: number; seedersConnected: number; seedersKnown: number; extensions: number }

export async function decideStalled(f: StallFacts): Promise<{ wait: number; reason: string } | null> {
  if (!managerReady()) return null;
  const call = await ask(STALL_SYSTEM, [
    `For: ${f.title} (${f.covers})`,
    `Torrent: "${f.name}", ${fmtGb(f.sizeBytes)}`,
    `Progress: ${(f.progress * 100).toFixed(1)}%`,
    `No progress for: ${Math.round(f.idleMinutes)} minutes. Added ${Math.round(f.ageMinutes)} minutes ago.`,
    `Seeders connected right now: ${f.seedersConnected}. Seeders the tracker knows of: ${f.seedersKnown}.`,
    `Extra time already given: ${f.extensions} time${f.extensions === 1 ? '' : 's'}.`,
  ].join('\n'), [STALL_TOOL], 60_000);
  if (!call) return null;
  const reason = String(call.args.reason ?? '').trim().slice(0, 200);
  if (call.args.action !== 'wait') return { wait: 0, reason };
  return { wait: Math.min(720, Math.max(10, Number(call.args.minutes) || 30)), reason };
}
