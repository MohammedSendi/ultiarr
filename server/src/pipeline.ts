/**
 * The engine. Carries every requested item through the same stages without supervision:
 * search -> pre-download file check -> download (watched for health) -> verify the real files ->
 * import into the library -> subtitles -> clean up. A failure at any stage is handled here:
 * the release is blocklisted and the next best one is tried.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { notifyArr, ownedByArr } from './arr.js';
import { arrConfigured, syncArr } from './arrsync.js';
import { activity, changed } from './bus.js';
import { mergeProfile, settings, type Profile } from './config.js';
import { all, get, run, tx } from './db.js';
import { checkFiles, SUB_EXT, type FileVerdict } from './filecheck.js';
import { freeSpace, importFile } from './importer.js';
import { releaseKey, searchReleases, type RawRelease } from './indexers.js';
import {
  ACTIVE_DOWNLOAD, countItems, downloadingItemIds, getItem, getItems, getMedia, isAired, isMovieMedia, mediaProfile,
  mediaSubLangs, refreshMedia, type ItemRow, type MediaRow,
} from './library.js';
import { refreshMediaServers } from './mediaserver.js';
import { fileExt } from './parse.js';
import { probe, verifyProbe, type Probe } from './probe.js';
import { qbit, type QTorrent } from './qbit.js';
import { decideStalled, inspectFiles, judgeVideos, managerReady, planDownload, type FinishedFile } from './manager.js';
import { choosePicks, type Planned } from './planner.js';
import { alternatives, applyRelax, buildQueries, coversText, evaluate, plan, type Candidate, type Relax, type Target } from './select.js';
import { pendingSubtitleCount, runSubtitleQueue } from './subtitles/index.js';
import { fetchTorrent, magnetHash, readTorrent, type TorrentFile } from './torrent.js';
import { errMsg, fmtGb, GB, langName, now, pad2, parseJson, norm } from './util.js';

export interface JobRow {
  id: number; media_id: number; origin: 'request' | 'tracking'; scope: string; profile: string;
  state: 'active' | 'needs_choice' | 'needs_approval' | 'done' | 'failed' | 'cancelled';
  stage: 'search' | 'download' | 'verify' | 'import' | 'subtitles' | 'done';
  message: string; options: string | null; proposal: string | null; auto: number; approved: number; searches: number; next_search: number; created_at: number; updated_at: number;
}
export interface DownloadRow {
  id: number; media_id: number; job_id: number | null; hash: string; name: string; size: number; indexer: string | null;
  resolution: number | null; state: string; message: string | null; covers: string; covers_text: string; file_map: string | null;
  progress: number; speed: number; eta: number | null; seeders: number | null; progress_at: number; added_at: number;
  completed_at: number | null; imported_at: number | null;
}
/** Torrents suggested for a job, waiting for a yes. `pool` keeps the other fitting ones so the plan can be changed. */
interface StoredProposal { picks: string[]; pool: (Candidate & { id: string })[]; reason: string | null; missing: number[]; warning?: string | null }
interface StoredOption {
  id: string; example: string; coversText: string; misses: string[]; relax: Relax[]; perItemGb: number; seeders: number;
}

const MIN = 60_000;
const REQUEST_BACKOFF = [5, 15, 60, 180, 360].map((m) => m * MIN);
const TRACKING_BACKOFF = [15, 30, 60, 120, 240, 360].map((m) => m * MIN);
const GIVE_UP_AFTER = 3 * 24 * 60 * MIN; // a one-off request nobody could find

const jobItemIds = (jobId: number) => all<{ item_id: number }>('SELECT item_id FROM job_items WHERE job_id = ?', jobId).map((r) => r.item_id);
export const getJob = (id: number) => get<JobRow>('SELECT * FROM jobs WHERE id = ?', id);
export const getDownload = (id: number) => get<DownloadRow>('SELECT * FROM downloads WHERE id = ?', id);
const label = (m: MediaRow, i: ItemRow) => (isMovieMedia(m) ? m.title : `${m.title} S${pad2(i.season)}E${pad2(i.episode)}`);
// A torrent that was dead, stuck or simply not what one search needed may be fine later, so those
// blocks lapse after three days. Fakes, wrong content and unwanted files stay blocked.
const TRANSIENT_BLOCK = /never arrived|no progress|removed from the torrent client|none of the wanted|declined|failed a check before|disk space/i;
const blockedKeys = () => new Set(
  all<{ key: string; reason: string; ts: number }>('SELECT key, reason, ts FROM blocklist')
    .filter((r) => !(TRANSIENT_BLOCK.test(r.reason ?? '') && now() - r.ts > 3 * 24 * 60 * 60_000))
    .map((r) => r.key),
);
const searchCache = new Map<number, { key: string; at: number; releases: RawRelease[]; notes: string[] }>();
const fileVerdicts = new Map<string, FileVerdict>();
const stallGrace = new Map<number, { until: number; times: number }>();
/** Does this blocklisted name belong to this title? Only used to tell the model what was tried before. */
function titleVariantsHit(media: MediaRow, name: string): boolean {
  const n = norm(name);
  return [media.title, ...parseJson<string[]>(media.aliases, [])].some((t) => { const k = norm(t); return k.length > 2 && n.includes(k); });
}

/** Which file is which episode: the AI model reads the list; the built-in rules are the fallback. */
async function readFiles(hash: string | null, files: TorrentFile[], media: MediaRow, items: ItemRow[], expected: number[], name: string): Promise<FileVerdict> {
  const key = `${hash}|${expected.join(',')}|${files.length}`;
  const hit = hash ? fileVerdicts.get(key) : undefined;
  if (hit) return hit;
  const verdict = (await inspectFiles(files, media, items, expected, name).catch((e) => { console.error('inspectFiles failed', e); return null; }))
    ?? checkFiles(files, media, items, expected);
  if (hash) {
    if (fileVerdicts.size > 200) fileVerdicts.clear();
    fileVerdicts.set(key, verdict);
  }
  return verdict;
}

const downloadDir = () => path.posix.join(settings().downloadsDir, 'ultiarr');

function setJob(id: number, fields: Partial<Pick<JobRow, 'state' | 'stage' | 'message' | 'options' | 'proposal' | 'approved' | 'next_search' | 'searches'>>): void {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  run(`UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...Object.values(fields), now(), id);
  changed('jobs');
}

function setDownload(id: number, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields);
  run(`UPDATE downloads SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(fields), id);
  changed('downloads');
}

// ---------------------------------------------------------------- jobs

export interface NewJob { media: MediaRow; itemIds: number[]; origin?: 'request' | 'tracking'; profile?: Profile; scope?: string; auto?: boolean }

/** Ask for some items of a title. Items already in the library are left out. Returns null when there is nothing to do. */
export function createJob(n: NewJob): JobRow | null {
  const items = getItems(n.media.id);
  const ids = n.itemIds.filter((id) => items.some((i) => i.id === id && !i.file_path));
  if (!ids.length) return null;
  const profile = n.profile ?? mergeProfile(settings().defaultProfile, mediaProfile(n.media));
  const ts = now();
  const jobId = tx(() => {
    const info = run(
      `INSERT INTO jobs (media_id, origin, scope, profile, message, auto, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      n.media.id, n.origin ?? 'request', n.scope ?? coversText(n.media, items, ids), JSON.stringify(profile), 'Looking for a release',
      // Tracked titles are automatic by nature: turning tracking on is the approval.
      (n.auto ?? (n.origin === 'tracking' || settings().autoDownload)) ? 1 : 0, ts, ts,
    );
    const id = Number(info.lastInsertRowid);
    for (const itemId of ids) {
      run('INSERT OR IGNORE INTO job_items (job_id, item_id) VALUES (?, ?)', id, itemId);
      run('UPDATE items SET wanted = 1, attempts = 0 WHERE id = ?', itemId);
    }
    return id;
  });
  changed('jobs', 'library');
  return getJob(jobId)!;
}

const searching = new Map<number, Promise<void>>();

/** Search for whatever a job still needs and start the downloads. Safe to call at any time. */
export function searchJob(jobId: number): Promise<void> {
  const running = searching.get(jobId);
  if (running) return running;
  const p = doSearch(jobId)
    .catch((e) => {
      const job = getJob(jobId);
      if (job && ['active', 'needs_choice', 'needs_approval'].includes(job.state)) {
        const wait = backoff(job);
        setJob(jobId, { message: `Search did not work: ${errMsg(e)}. Trying again in ${human(wait)}.`, next_search: now() + wait, searches: job.searches + 1 });
      }
    })
    .finally(() => searching.delete(jobId));
  searching.set(jobId, p);
  return p;
}

const backoff = (job: JobRow) => {
  const table = job.origin === 'tracking' ? TRACKING_BACKOFF : REQUEST_BACKOFF;
  return table[Math.min(job.searches, table.length - 1)]!;
};
const human = (ms: number) => (ms >= 60 * MIN ? `${Math.round(ms / (60 * MIN))} h` : `${Math.round(ms / MIN)} min`);

function neededItems(job: JobRow): { media: MediaRow; items: ItemRow[]; need: ItemRow[] } | null {
  const media = getMedia(job.media_id);
  if (!media) return null;
  const items = getItems(media.id);
  const mine = new Set(jobItemIds(job.id));
  const busy = downloadingItemIds(media.id);
  const max = settings().maxAttempts;
  const need = items.filter((i) => mine.has(i.id) && !i.file_path && !busy.has(i.id) && i.attempts < max && isAired(i));
  return { media, items, need };
}

async function doSearch(jobId: number): Promise<void> {
  const job = getJob(jobId);
  if (!job || !['active', 'needs_choice', 'needs_approval'].includes(job.state)) return;
  const ctx = neededItems(job);
  if (!ctx) return;
  const { media, items } = ctx;
  let need = ctx.need;
  // Leave alone whatever Sonarr/Radarr already has or is fetching.
  const theirs = need.length ? await ownedByArr(media, need) : new Set<number>();
  if (theirs.size) {
    const skip = need.filter((i) => theirs.has(i.id));
    for (const i of skip) {
      run('DELETE FROM job_items WHERE job_id = ? AND item_id = ?', jobId, i.id);
      run('UPDATE items SET wanted = 0 WHERE id = ?', i.id);
    }
    activity('info', `${media.title}: left ${coversText(media, items, skip.map((i) => i.id))} to ${isMovieMedia(media) ? 'Radarr' : 'Sonarr'}, which already has it`, media.id);
    need = need.filter((i) => !theirs.has(i.id));
    if (!jobItemIds(jobId).length) { setJob(jobId, { state: 'cancelled', message: `${isMovieMedia(media) ? 'Radarr' : 'Sonarr'} already has this` }); return; }
  }
  if (!need.length) { updateJob(jobId); return; }

  const profile = parseJson<Profile>(job.profile, {});
  const target: Target = { media, items, wanted: new Set(need.map((i) => i.id)), profile };
  setJob(jobId, { stage: 'search', message: 'Looking for a release' });
  // Going again after a failed pick does not need the sites asked all over again.
  const needKey = need.map((i) => i.id).join(',');
  const kept = searchCache.get(jobId);
  const reuse = kept && kept.key === needKey && now() - kept.at < 15 * MIN ? kept : null;
  const { releases, notes } = reuse ?? await searchReleases(buildQueries(target));
  if (!reuse) searchCache.set(jobId, { key: needKey, at: now(), releases, notes });
  const blockedNow = blockedKeys();
  const ev = evaluate(releases, target, blockedNow);
  const brain = managerReady();
  if (!reuse) {
    activity('search', `${media.title} (${coversText(media, items, need.map((i) => i.id))}): ${releases.length} results` + (brain ? '' : `, ${ev.accepted.length} fit`) + (notes.length ? ` · ${notes.join(' · ')}` : ''), media.id);
  }

  // Pick, try, and when a pick fails its check re-plan the gap with what is left, so the next
  // biggest pack gets its turn before falling back to smaller pieces.
  let grabbed = 0;
  let stop: GrabResult | null = null;
  let tooBig: Candidate | null = null;
  // Leave out what cannot fit on the disk, so a plan is never built around it.
  const freeNow = await freeSpace(settings().downloadsDir);
  const budget = freeNow === null ? Infinity : freeNow - pendingBytes() - settings().minFreeGb * GB;
  let oversized = ev.accepted.filter((c) => c.release.size > budget);
  let pool = ev.accepted.filter((c) => c.release.size <= budget);
  const left = new Set(target.wanted);
  let planned: Planned | null = null;
  let managed = false;
  if (brain) {
    // The AI model reads the raw results and decides, the way a person would on the sites.
    setJob(jobId, { message: releases.length ? `Reading ${releases.length} search results` : 'Looking for a release' });
    const usable = releases.filter((r) => !blockedNow.has(releaseKey(r)) && !blockedNow.has(r.title.toLowerCase()) && !(r.hash && blockedNow.has(r.hash.toLowerCase())));
    const tried = all<{ title: string; reason: string }>('SELECT DISTINCT title, reason FROM blocklist WHERE ts > ? ORDER BY ts DESC LIMIT 200', now() - 30 * 24 * 60 * MIN)
      .filter((b) => b.title && titleVariantsHit(media, b.title));
    const m = await planDownload({
      media, items, wanted: left, profile, subLangs: mediaSubLangs(media), releases: usable, budgetBytes: budget,
      auto: !!job.auto || job.origin !== 'request', triedBefore: tried, queries: buildQueries(target),
    }).catch((e) => { console.error('planDownload failed', e); return null; });
    if (!getJob(jobId) || !getMedia(media.id)) return;
    if (m) {
      managed = true;
      planned = { picks: m.picks, uncovered: m.uncovered, reason: m.reason || null, byModel: true };
      pool = [...m.picks, ...m.alternates];
      oversized = [];
      ev.near = [];
      if (m.searched.length) activity('search', `${media.title}: also searched for ${m.searched.map((q) => `"${q}"`).join(', ')}`, media.id);
      if (!m.picks.length) activity('info', `${media.title}: nothing chosen. ${m.reason}`, media.id);
    } else {
      activity('error', `${media.title}: the AI model did not answer, so the built-in rules chose instead`, media.id);
    }
  }
  if (!planned) planned = await choosePicks(media, items, left, pool, job.origin === 'request');
  if (!getJob(jobId) || !getMedia(media.id)) return;
  const failed = new Set<number>();
  let uncovered = new Set<number>();
  const holdForPack = false as boolean; // superseded: the suggested plan is always shown for approval
  const pieces = 0, piecesCover = 0;
  // Nothing downloads without a yes, unless this request is automatic. Once a plan was approved, a small
  // replacement for something that failed goes ahead; anything bigger is put to the user again.
  const propose = !holdForPack && planned.picks.length > 0 && job.origin === 'request' && !job.auto && (!job.approved || planned.picks.length > 2);
  if (propose) {
    const withIds = managed ? pool.slice() : pool.slice().sort((a, b) => b.useful.length - a.useful.length || b.score - a.score).slice(0, 120);
    for (const c of planned.picks) if (!withIds.includes(c)) withIds.push(c);
    // Packs that only just miss the request (720p instead of 1080p, a bit small...) are kept at hand, so
    // a season made of many episode torrents can be swapped for one pack if the user is fine with the miss.
    const nearPacks = ev.near
      .filter((c) => c.useful.filter((id) => left.has(id)).length > 3 && c.release.size <= budget && c.release.seeders >= 2)
      .sort((a, b) => a.misses.length - b.misses.length || b.useful.length - a.useful.length || b.release.seeders - a.release.seeders)
      .slice(0, 40);
    withIds.push(...nearPacks);
    const stored: StoredProposal = {
      pool: withIds.map((c, n) => ({ ...c, id: `r${n + 1}` })),
      picks: planned.picks.map((c) => `r${withIds.indexOf(c) + 1}`),
      reason: planned.reason, missing: [...planned.uncovered],
    };
    const total = planned.picks.reduce((n, c) => n + c.release.size, 0);
    const notes: string[] = [];
    if (total > budget) notes.push(`These need ${fmtGb(total)} but only ${fmtGb(Math.max(0, budget))} is free. Untick some, or free up space first.`);
    if (oversized.length) {
      const big = oversized.reduce((a, b) => (b.useful.length > a.useful.length ? b : a));
      notes.push(`Left out ${oversized.length === 1 ? 'a pack' : `${oversized.length} packs`} too big for the free space, e.g. "${big.release.title}" (${fmtGb(big.release.size)}, covers ${coversText(media, items, big.useful)}). Free space: ${fmtGb(Math.max(0, budget))}.`);
    }
    stored.warning = notes.join(' ') || null;
    const covered = left.size - planned.uncovered.size;
    const what = isMovieMedia(media) ? media.title : covered === left.size ? coversText(media, items, [...left]) : `${covered} of ${left.size} episodes`;
    setJob(jobId, {
      state: 'needs_approval', options: null, proposal: JSON.stringify(stored), searches: job.searches + 1, next_search: 0,
      message: `Found ${planned.picks.length === 1 ? 'a torrent' : `${planned.picks.length} torrents`} for ${what} (${fmtGb(total)}). Waiting for your OK to download.`,
    });
    activity('info', `${media.title}: suggested ${planned.picks.length === 1 ? `"${planned.picks[0]!.release.title}"` : `${planned.picks.length} torrents`} (${fmtGb(total)}); waiting for approval`, media.id);
    return;
  }
  for (let round = 0, tries = 0; !holdForPack && round < 12 && left.size && !stop; round++) {
    if (round > 0 && managed) break; // a failed pick goes back to the model, with the reason
    const p = round === 0 ? planned : plan(pool, left);
    if (!p.picks.length) break;
    let anyFailed = false;
    for (const pick of p.picks) {
      if (++tries > 60) { stop = 'wait'; break; }
      const res = await grab(pick, media, items, job);
      if (res === 'ok') { grabbed++; for (const id of pick.assign) { left.delete(id); failed.delete(id); } continue; }
      pool.splice(pool.indexOf(pick), 1);
      if (res === 'gone') return;
      if (res === 'wait') { stop = res; break; }
      if (res === 'nospace') {
        // Too big for the disk: try smaller ones for the same episodes before giving up.
        if (!tooBig || (pick.release.size > 0 && pick.release.size < tooBig.release.size)) tooBig = pick;
        anyFailed = true;
        continue;
      }
      for (const id of pick.assign) failed.add(id);
      anyFailed = true;
    }
    if (!anyFailed) break;
  }
  if (!getMedia(media.id)) return;
  uncovered = new Set([...left].filter((id) => !failed.has(id)));
  if (holdForPack) for (const c of pool) c.assign = [];
  const coverable = new Set(ev.accepted.flatMap((c) => c.useful));
  const noSpace = tooBig ? [...left].filter((id) => coverable.has(id)) : [];
  if (stop === 'wait') { updateJob(jobId); return; }
  if (noSpace.length && left.size === noSpace.length) {
    // Everything still missing has a release that fits the request, but not the disk.
    const free = await freeSpace(settings().downloadsDir);
    const msg = `Not enough disk space for ${coversText(media, items, noSpace)} (${free === null ? '' : `${fmtGb(Math.max(0, free - pendingBytes()))} free after current downloads, `}the next download needs ${fmtGb(tooBig!.release.size)}). Free up space and I'll carry on.`;
    if (job.message !== msg) activity('error', `${media.title}: ${msg}`, media.id);
    setJob(jobId, { state: 'active', options: null, next_search: now() + 30 * MIN, message: msg });
    changed('jobs');
    return;
  }
  for (const id of noSpace) uncovered.delete(id);
  const fresh = getJob(jobId);
  if (!fresh || fresh.state === 'cancelled') return;
  const still = new Set([...uncovered, ...failed]);
  const searches = job.searches + 1;

  if (!still.size && noSpace.length) {
    setJob(jobId, { state: 'active', options: null, searches, next_search: now() + 30 * MIN });
  } else if (!still.size) {
    setJob(jobId, { state: 'active', options: null, searches, next_search: 0 });
  } else if (failed.size && (!uncovered.size || managed)) {
    // Something acceptable existed but failed its check; go again right away for the next best.
    setJob(jobId, { state: 'active', options: null, searches: job.searches, next_search: now() + 5000 });
  } else {
    const alts = job.origin === 'request' ? alternatives(ev.near, uncovered) : [];
    const what = coversText(media, items, [...uncovered]);
    if (alts.length) {
      const options: StoredOption[] = alts.map((a, n) => ({
        id: `o${searches}_${n}`, example: a.example.title, coversText: coversText(media, items, a.covers), misses: a.misses,
        relax: a.relax, perItemGb: a.perItemGb, seeders: a.seeders,
      }));
      if (holdForPack) {
        options.push({
          id: `o${searches}_fit`, example: `${pieces} separate downloads`, coversText: `${piecesCover} of ${need.length} episodes`,
          misses: [`pieced together from ${pieces} separate downloads, ${need.length - piecesCover} episodes still missing`], relax: [], perItemGb: 0, seeders: 0,
        });
      }
      const partial = !holdForPack && (grabbed || need.length > uncovered.size);
      setJob(jobId, {
        state: 'needs_choice', options: JSON.stringify(options), searches, next_search: now() + 6 * 60 * MIN,
        message: holdForPack ? `Only ${piecesCover} of ${need.length} episodes exist the way you asked, as ${pieces} separate downloads. A single pack covers more if you loosen something. Which do you prefer?`
          : partial ? `Nothing matches what you asked for ${what}. Pick the closest one, or I'll keep looking.` : "Nothing matches exactly what you asked. Pick the closest one, or I'll keep looking.",
      });
      if (job.state !== 'needs_choice') activity('info', `${media.title}: no exact match${partial ? ` for ${what}` : ''}; waiting for you to pick an alternative`, media.id);
    } else {
      const wait = backoff({ ...job, searches });
      const none = !releases.length || !Object.keys(ev.rejected).length && !ev.accepted.length;
      const why = managed && planned.reason && !planned.picks.length ? planned.reason.replace(/\.$/, '') : none ? 'Nothing found yet' : topReason(ev.rejected) ? `Nothing usable yet (most results were ${topReason(ev.rejected)})` : 'Nothing usable yet';
      setJob(jobId, { state: 'active', options: null, searches, next_search: now() + wait, message: grabbed ? `Still looking for ${what}` : `${why}. Checking again in ${human(wait)}.` });
    }
  }
  updateJob(jobId);
}

function topReason(rejected: Record<string, number>): string | null {
  const top = Object.entries(rejected).filter(([k]) => k !== 'a different title' && k !== 'episodes that are not needed').sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : null;
}

/**
 * The user picked one of the offered alternatives: loosen this request's profile that way and carry on.
 * Everything still missing is then chosen automatically under the new rule, not just one release.
 */
export async function chooseOption(jobId: number, optionId: string): Promise<JobRow> {
  const job = getJob(jobId);
  if (!job) throw new Error('That request no longer exists');
  const option = parseJson<StoredOption[]>(job.options, []).find((o) => o.id === optionId);
  if (!option) throw new Error('That option is no longer available');
  const profile = applyRelax(parseJson<Profile>(job.profile, {}), option.relax);
  run('UPDATE jobs SET profile = ?, state = ?, options = NULL, message = ?, next_search = 0, updated_at = ? WHERE id = ?', JSON.stringify(profile), 'active', 'Going with your choice', now(), jobId);
  const media = getMedia(job.media_id);
  if (media) activity('info', `${media.title}: going with ${option.misses.join(', ')}`, media.id);
  changed('jobs');
  await searchJob(jobId);
  return jobOrThrow(jobId);
}

function proposalOf(job: JobRow): StoredProposal {
  const p = parseJson<StoredProposal | null>(job.proposal, null);
  if (job.state !== 'needs_approval' || !p) throw new Error('That request is not waiting for approval');
  return p;
}

/** Replace the suggested torrents with others from the ones that fit (ids from the proposal's pool). */
export function changePlan(jobId: number, ids: string[]): JobRow {
  const job = jobOrThrow(jobId);
  const p = proposalOf(job);
  const media = getMedia(job.media_id)!;
  const items = getItems(media.id);
  const left = new Set(neededItems(job)?.need.map((i) => i.id) ?? []);
  const all0 = new Set(left);
  const picks: string[] = [];
  for (const id of ids) {
    const c = p.pool.find((x) => x.id === id);
    if (!c) throw new Error(`There is no torrent ${id} in this suggestion`);
    const gain = c.useful.filter((x) => left.has(x));
    if (!gain.length || picks.includes(id)) continue;
    c.assign = gain;
    for (const x of gain) left.delete(x);
    picks.push(id);
  }
  if (!picks.length) throw new Error('None of those torrents would add anything');
  p.picks = picks;
  p.missing = [...left];
  p.reason = null;
  const chosen = picks.map((id) => p.pool.find((x) => x.id === id)!);
  const total = chosen.reduce((n, c) => n + c.release.size, 0);
  const covered = all0.size - left.size;
  setJob(jobId, {
    proposal: JSON.stringify(p),
    message: `${picks.length === 1 ? 'One torrent' : `${picks.length} torrents`} for ${covered === all0.size ? coversText(media, items, [...all0]) : `${covered} of ${all0.size} episodes`} (${fmtGb(total)}). Waiting for your OK to download.`,
  });
  return jobOrThrow(jobId);
}

/** The user said yes: start the suggested torrents. `exclude` drops some of them (and they are not suggested again). */
export async function approveJob(jobId: number, exclude: string[] = []): Promise<JobRow> {
  const job = jobOrThrow(jobId);
  const p = proposalOf(job);
  const media = getMedia(job.media_id);
  if (!media) throw new Error('That title is no longer in the library');
  const items = getItems(media.id);
  setJob(jobId, { state: 'active', approved: 1, proposal: null, stage: 'download', message: 'Starting the downloads', next_search: 0 });
  const live = jobOrThrow(jobId);
  let again = p.missing.length > 0;
  const still = new Set(neededItems(live)?.need.map((i) => i.id) ?? []);
  for (const id of p.picks) {
    const c = p.pool.find((x) => x.id === id);
    if (!c) continue;
    if (exclude.includes(id)) {
      for (const key of [releaseKey(c.release), c.release.title]) run('INSERT OR REPLACE INTO blocklist (key, title, reason, ts) VALUES (?, ?, ?, ?)', key.toLowerCase(), c.release.title, 'you declined it', now());
      again = true;
      continue;
    }
    c.assign = c.assign.filter((x) => still.has(x));
    if (!c.assign.length) continue;
    const res = await grab(c, media, items, live);
    if (res === 'gone') throw new Error('That title was removed from the library');
    if (res === 'nospace') {
      const free = await freeSpace(settings().downloadsDir);
      activity('error', `${media.title}: not enough disk space for "${c.release.title}" (${fmtGb(c.release.size)} needed${free === null ? '' : `, ${fmtGb(Math.max(0, free - pendingBytes()))} free after current downloads`})`, media.id);
    }
    if (res !== 'ok') again = true;
  }
  // Anything that failed its check, was declined or had no torrent is searched for again.
  if (again) { setJob(jobId, { stage: 'search' }); await searchJob(jobId); } else updateJob(jobId);
  return jobOrThrow(jobId);
}

export async function retryJob(jobId: number): Promise<JobRow> {
  const job = getJob(jobId);
  if (!job) throw new Error('That request no longer exists');
  for (const id of jobItemIds(jobId)) run('UPDATE items SET attempts = 0, wanted = 1 WHERE id = ? AND file_path IS NULL', id);
  run('UPDATE jobs SET state = ?, options = NULL, searches = 0, next_search = 0, created_at = ?, updated_at = ? WHERE id = ?', 'active', now(), now(), jobId);
  await searchJob(jobId);
  return jobOrThrow(jobId);
}

export async function cancelJob(jobId: number): Promise<void> {
  const job = getJob(jobId);
  if (!job) return;
  setJob(jobId, { state: 'cancelled', options: null, message: 'Cancelled' });
  for (const d of all<DownloadRow>(`SELECT * FROM downloads WHERE job_id = ? AND state IN (${ACTIVE_DOWNLOAD.map(() => '?').join(',')})`, jobId, ...ACTIVE_DOWNLOAD)) {
    await qbit().remove(d.hash, true).catch(() => {});
    setDownload(d.id, { state: 'failed', message: 'Cancelled' });
  }
  releaseUnwanted(jobItemIds(jobId));
  changed('library');
}

/** Items no open request asks for any more stop being "wanted". */
function releaseUnwanted(itemIds: number[]): void {
  for (const id of itemIds) {
    const open = get(`SELECT 1 FROM job_items JOIN jobs ON jobs.id = job_items.job_id WHERE item_id = ? AND jobs.state IN ('active', 'needs_choice', 'needs_approval')`, id);
    if (!open) run('UPDATE items SET wanted = 0 WHERE id = ?', id);
  }
}

/** Bring a job's stage, state and message in line with what its items and downloads are doing. */
export function updateJob(jobId: number): void {
  const job = getJob(jobId);
  if (!job || job.state === 'cancelled' || job.state === 'done') return;
  const media = getMedia(job.media_id);
  if (!media) return;
  const mine = new Set(jobItemIds(jobId));
  const items = getItems(media.id).filter((i) => mine.has(i.id));
  const busy = downloadingItemIds(media.id);
  const available = items.filter((i) => i.file_path);
  const downloading = items.filter((i) => !i.file_path && busy.has(i.id));
  const max = settings().maxAttempts;
  const exhausted = items.filter((i) => !i.file_path && !busy.has(i.id) && i.attempts >= max);
  const searchable = items.filter((i) => !i.file_path && !busy.has(i.id) && i.attempts < max);

  if (available.length === items.length) {
    const pending = pendingSubtitleCount(items.map((i) => i.id));
    const langs = mediaSubLangs(media).map(langName).join(' and ');
    const lastImport = Math.max(0, ...items.map((i) => i.imported_at ?? 0));
    if (pending && now() - lastImport < 24 * 60 * MIN) {
      setJob(jobId, { state: 'active', stage: 'subtitles', options: null, message: `In your library. Getting ${langs} subtitles (${pending} to go)` });
    } else {
      setJob(jobId, { state: 'done', stage: 'done', options: null, message: pending ? `In your library. ${langs} subtitles are not available yet for ${pending}; still checking.` : langs ? `In your library with ${langs} subtitles` : 'In your library' });
      activity('info', `${media.title} (${job.scope}) is ready`, media.id);
    }
    return;
  }
  if (job.state === 'needs_choice' || job.state === 'needs_approval') return;
  if (downloading.length) {
    const dls = all<DownloadRow>(`SELECT * FROM downloads WHERE media_id = ? AND state IN (${ACTIVE_DOWNLOAD.map(() => '?').join(',')})`, media.id, ...ACTIVE_DOWNLOAD);
    const importing = dls.some((d) => d.state === 'importing');
    const checking = dls.length > 0 && dls.every((d) => d.state === 'checking');
    const done = available.length ? `${available.length} of ${items.length} in your library · ` : '';
    setJob(jobId, {
      state: 'active',
      stage: importing ? 'import' : 'download',
      message: importing ? `${done}Checking the files and moving them to your library` : checking ? 'Checking what is inside before downloading' : `${done}Downloading${searchable.length ? `, still looking for ${searchable.length} more` : ''}`,
    });
    return;
  }
  if (!searchable.length && exhausted.length) {
    const what = coversText(media, getItems(media.id), exhausted.map((i) => i.id));
    setJob(jobId, { state: 'failed', message: `Tried ${max} releases for ${what} and none of them passed the checks. Say "try again" to keep going.` });
    releaseUnwanted(exhausted.map((i) => i.id));
    activity('error', `${media.title}: gave up on ${what} after ${max} bad releases`, media.id);
    return;
  }
  if (job.origin === 'request' && !available.length && job.searches >= 3 && now() - job.created_at > GIVE_UP_AFTER) {
    setJob(jobId, { state: 'failed', message: "Couldn't find it anywhere after three days of looking." });
    releaseUnwanted(items.map((i) => i.id));
    return;
  }
  if (job.stage !== 'search') setJob(jobId, { stage: 'search', next_search: Math.min(job.next_search || now(), now() + 5000) });
}

// ---------------------------------------------------------------- grabbing

/** Hand one chosen release to the torrent client. It does not start downloading until its files are checked. */
function jobOrThrow(jobId: number): JobRow {
  const job = getJob(jobId);
  if (!job) throw new Error('That title was removed from the library while this was running');
  return job;
}

type GrabResult = 'ok' | 'rejected' | 'nospace' | 'wait' | 'gone';

/** Bytes that downloads already in the client still have to write. */
function pendingBytes(): number {
  const rows = all<{ size: number; progress: number }>(`SELECT size, progress FROM downloads WHERE state IN (${ACTIVE_DOWNLOAD.map(() => '?').join(',')})`, ...ACTIVE_DOWNLOAD);
  return rows.reduce((n, r) => n + Math.max(0, (r.size ?? 0) * (1 - (r.progress ?? 0))), 0);
}

async function grab(c: Candidate, media: MediaRow, items: ItemRow[], job: JobRow): Promise<GrabResult> {
  const s = settings();
  const r = c.release;
  const what = coversText(media, items, c.assign);
  const block = (key: string, reason: string) => run('INSERT OR REPLACE INTO blocklist (key, title, reason, ts) VALUES (?, ?, ?, ?)', key.toLowerCase(), r.title, reason, now());
  const rejectRelease = (reason: string, hash?: string | null) => {
    block(releaseKey(r), reason);
    block(r.title, reason);
    if (hash) block(hash, reason);
    for (const id of c.assign) run('UPDATE items SET attempts = attempts + 1 WHERE id = ?', id);
    activity('reject', `${media.title}: skipped "${r.title}" because ${reason}`, media.id);
  };
  try {
    if (!getMedia(media.id) || !getJob(job.id)) return 'gone';
    const free = await freeSpace(s.downloadsDir);
    if (free !== null && free - pendingBytes() - r.size < s.minFreeGb * GB) return 'nospace';
    let src: { magnet: string } | { data: Buffer; name: string };
    let hash: string | null;
    if (r.magnet) {
      src = { magnet: r.magnet };
      hash = magnetHash(r.magnet) ?? r.hash;
    } else if (r.downloadUrl) {
      const got = await fetchTorrent(r.downloadUrl);
      if ('magnet' in got) {
        src = got;
        hash = magnetHash(got.magnet) ?? r.hash;
      } else {
        const info = readTorrent(got.data);
        hash = info.hash;
        // The file list is already known: check before the client ever sees it.
        const verdict = await readFiles(hash, info.files, media, items, c.assign, r.title);
        if (!verdict.ok) { rejectRelease(verdict.reason, hash); return 'rejected'; }
        src = { data: got.data, name: r.title.slice(0, 120) };
      }
    } else {
      rejectRelease('it has no download link');
      return 'rejected';
    }
    if (!hash) { rejectRelease('its link is broken'); return 'rejected'; }
    hash = hash.toLowerCase();
    if (blockedKeys().has(hash)) { rejectRelease('it failed a check before'); return 'rejected'; }
    const existing = get<DownloadRow>(`SELECT * FROM downloads WHERE hash = ? AND state IN (${ACTIVE_DOWNLOAD.map(() => '?').join(',')})`, hash, ...ACTIVE_DOWNLOAD);
    if (existing) {
      const merged = [...new Set([...parseJson<number[]>(existing.covers, []), ...c.assign])];
      setDownload(existing.id, { covers: JSON.stringify(merged), covers_text: coversText(media, items, merged), file_map: null, state: existing.state === 'checking' ? 'checking' : existing.state });
      return 'ok';
    }
    await qbit().add(src, downloadDir());
    if (!getMedia(media.id) || !getJob(job.id)) { await qbit().remove(hash, true).catch(() => {}); return 'gone'; }
    run(
      `INSERT INTO downloads (media_id, job_id, hash, name, size, indexer, resolution, state, message, covers, covers_text, seeders, progress_at, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'checking', ?, ?, ?, ?, ?, ?)`,
      media.id, job.id, hash, r.title, r.size, r.indexer, c.parsed.resolution ?? null, 'Checking what is inside', JSON.stringify(c.assign), what, r.seeders, now(), now(),
    );
    activity('grab', `${media.title}: picked "${r.title}" for ${what} (${fmtGb(r.size)}, ${r.seeders} seeders)` + (c.misses.length ? ` · your choice: ${c.misses.join(', ')}` : ''), media.id);
    changed('downloads', 'library');
    return 'ok';
  } catch (e) {
    const msg = errMsg(e);
    // The torrent client being down is not the release's fault; anything else is.
    if (/qbittorrent|torrent client/i.test(msg) && !/refused the torrent/i.test(msg)) {
      setJob(job.id, { message: `${msg}. Will try again shortly.`, next_search: now() + 2 * MIN });
      return 'wait';
    }
    if (!getMedia(media.id) || !getJob(job.id)) return 'gone';
    // A fault of ours (database, bug) says nothing about the release: do not hold it against it.
    if (/constraint|sqlite|database|cannot read prop|is not a function/i.test(msg)) {
      console.error(e);
      setJob(job.id, { message: 'Something went wrong on my side; trying again shortly.', next_search: now() + 2 * MIN });
      return 'wait';
    }
    rejectRelease(msg.charAt(0).toLowerCase() + msg.slice(1));
    return 'rejected';
  }
}

/** A download went wrong: remove it, never use that release again, and send its items back to be searched. */
async function failDownload(d: DownloadRow, reason: string, o: { blocklist?: boolean; removeTorrent?: boolean } = {}): Promise<void> {
  const media = getMedia(d.media_id);
  if (o.removeTorrent !== false) await qbit().remove(d.hash, true).catch(() => {});
  if (o.blocklist !== false) {
    for (const key of [d.hash, d.name.toLowerCase()]) run('INSERT OR REPLACE INTO blocklist (key, title, reason, ts) VALUES (?, ?, ?, ?)', key, d.name, reason, now());
  }
  setDownload(d.id, { state: 'failed', message: reason.charAt(0).toUpperCase() + reason.slice(1), speed: 0, eta: null });
  for (const id of parseJson<number[]>(d.covers, [])) run('UPDATE items SET attempts = attempts + 1 WHERE id = ? AND file_path IS NULL', id);
  if (media) activity('reject', `${media.title}: dropped "${d.name}" because ${reason}; looking for another`, media.id);
  if (d.job_id) {
    const job = getJob(d.job_id);
    if (job && job.state === 'active') setJob(job.id, { next_search: now() });
    updateJob(d.job_id);
  }
  changed('library');
}

// ---------------------------------------------------------------- watching downloads

const DONE_STATES = new Set(['uploading', 'stalledUP', 'pausedUP', 'stoppedUP', 'queuedUP', 'forcedUP', 'checkingUP']);
const ERROR_STATES = new Set(['error', 'missingFiles']);

async function processChecking(d: DownloadRow, t: QTorrent): Promise<void> {
  const files = await qbit().files(d.hash);
  if (!files.length) {
    if (now() - d.added_at > 10 * MIN) await failDownload(d, 'its file list never arrived (nobody is sharing it)');
    else if (/^(paused|stopped)/i.test(t.state) && now() - d.added_at > 20_000) await qbit().start(d.hash).catch(() => {});
    return;
  }
  const media = getMedia(d.media_id);
  if (!media) { await failDownload(d, 'the title was removed', { blocklist: false }); return; }
  const items = getItems(media.id);
  const expected = parseJson<number[]>(d.covers, []).filter((id) => items.some((i) => i.id === id && !i.file_path));
  if (!expected.length) { await failDownload(d, 'it is no longer needed', { blocklist: false }); return; }
  if (d.message !== 'Reading the file list') setDownload(d.id, { message: 'Reading the file list' });
  const verdict = await readFiles(d.hash, files.map((f) => ({ path: f.name, size: f.size })), media, items, expected, d.name);
  if (!getDownload(d.id)) return;
  if (!verdict.ok) { await failDownload(d, verdict.reason); return; }
  const keep = new Set(verdict.keep);
  await qbit().setFilePriority(d.hash, files.filter((f, i) => !keep.has(i)).map((f) => f.index), 0);
  await qbit().setFilePriority(d.hash, files.filter((f, i) => keep.has(i)).map((f) => f.index), 1);
  await qbit().start(d.hash);
  setDownload(d.id, {
    state: 'downloading', message: null, file_map: JSON.stringify(verdict.map), covers: JSON.stringify(verdict.delivered),
    covers_text: coversText(media, items, verdict.delivered), progress_at: now(),
    size: files.filter((f, i) => keep.has(i)).reduce((n, f) => n + f.size, 0),
  });
  const skipped = files.length - verdict.keep.length;
  activity('grab', `${media.title}: files look right (${Object.keys(verdict.map).length} video${Object.keys(verdict.map).length === 1 ? '' : 's'}${skipped ? `, ${skipped} extra file${skipped === 1 ? '' : 's'} skipped` : ''}); downloading`, media.id);
  // Episodes the pack turned out not to contain go back to being searched for.
  if (d.job_id && verdict.delivered.length < expected.length) setJob(d.job_id, { next_search: now() });
  if (d.job_id) updateJob(d.job_id);
  changed('library');
}

async function processCompleted(d: DownloadRow, t: QTorrent): Promise<void> {
  const media = getMedia(d.media_id);
  if (!media) return;
  const s = settings();
  setDownload(d.id, { state: 'importing', progress: 1, speed: 0, eta: null, completed_at: now(), message: 'Checking the files' });
  if (d.job_id) updateJob(d.job_id);
  const files = await qbit().files(d.hash);
  const map = parseJson<Record<string, number[]>>(d.file_map, {});
  const allItems = getItems(media.id);
  const root = t.save_path.replace(/\/+$/, '');
  const abs = (name: string) => path.posix.join(root, name);
  const movie = isMovieMedia(media);

  // 1. Verify every video before any of them touches the library.
  const ready: { src: string; items: ItemRow[]; probe: Probe | null; size: number; subs: string[] }[] = [];
  const measured: FinishedFile[] = [];
  const brain = managerReady();
  const mapped = Object.entries(map);
  for (const [index, ids] of mapped) {
    const f = files[Number(index)];
    const items = allItems.filter((i) => ids.includes(i.id));
    if (!f || !items.length) continue;
    const src = abs(f.name);
    try {
      await fs.access(src);
    } catch {
      await failDownload(d, `the finished file can't be found at ${src} (the downloads folder must be the same path for ultiarr and the torrent client)`, { blocklist: false, removeTorrent: false });
      return;
    }
    const pr = await probe(src);
    if (pr === 'unreadable') { await failDownload(d, `"${path.basename(f.name)}" is damaged or not a real video`); return; }
    if (pr && !brain) {
      const problem = verifyProbe(pr, d.resolution, items.length === 1 ? media.runtime : null, movie);
      if (problem) { await failDownload(d, problem); return; }
    }
    if (pr) measured.push({ n: Number(index), name: f.name, meant: movie ? 'the movie' : items.map((i) => label(media, i).slice(media.title.length + 1)).join('+'), size: f.size, probe: pr, expectedMinutes: items.length === 1 ? media.runtime : null });
    const stem = f.name.replace(/\.[^.\/]+$/, '').toLowerCase();
    const subs = files
      .filter((x) => SUB_EXT.has(fileExt(x.name)) && x.progress >= 1 && (x.name.toLowerCase().startsWith(stem) || mapped.length === 1))
      .map((x) => abs(x.name));
    ready.push({ src, items, probe: pr, size: f.size, subs });
  }
  if (!ready.length) { await failDownload(d, 'it finished but none of the expected videos were in it'); return; }
  if (brain && measured.length) {
    // The AI model looks at what the files really are and decides what is worth keeping.
    setDownload(d.id, { message: 'Checking the videos are the real thing' });
    const job = d.job_id ? getJob(d.job_id) : null;
    const bad = await judgeVideos(media, d.name, job ? parseJson<Profile>(job.profile, {}) : mediaProfile(media), measured).catch(() => null);
    if (!bad) {
      for (const m of measured) {
        const problem = verifyProbe(m.probe, d.resolution, m.expectedMinutes, movie);
        if (problem) { await failDownload(d, problem); return; }
      }
    } else if (bad.size) {
      const first = [...bad.values()][0]!;
      if (bad.size >= measured.length) { await failDownload(d, first); return; }
      // Part of a pack is bad: keep the good files, and look elsewhere for the rest.
      for (const [n, why] of bad) {
        const m = measured.find((x) => x.n === n)!;
        activity('reject', `${media.title}: threw away "${path.basename(m.name)}" from "${d.name}" because ${why}`, media.id);
      }
      const names = new Set([...bad.keys()].map((n) => abs(files[n]!.name)));
      for (let i = ready.length - 1; i >= 0; i--) if (names.has(ready[i]!.src)) ready.splice(i, 1);
      if (d.job_id) setJob(d.job_id, { next_search: now() + 5000 });
    }
  }

  // 2. Import.
  setDownload(d.id, { message: 'Moving to your library' });
  let folder = '';
  for (const r of ready) {
    const dest = await importFile({ media: getMedia(media.id)!, items: r.items, src: r.src, release: d.name, probe: r.probe, bundledSubs: r.subs, size: r.size });
    folder = path.dirname(dest);
    const res = r.probe ? ` · ${r.probe.width}x${r.probe.height}, ${Math.round(r.probe.duration / 60)} min` : '';
    activity('import', `${r.items.map((i) => label(media, i)).join(', ')} is in your library${res}`, media.id);
  }
  changed('library');
  void refreshMediaServers(getMedia(media.id)!.path ?? folder, media.id);
  void notifyArr(media);

  // 3. Clean up, or keep sharing until the seeding rule is met.
  if (s.importMode === 'move' || (s.removeAfterImport && s.seedRatio <= 0 && s.seedMinutes <= 0)) {
    await qbit().remove(d.hash, true).catch(() => {});
    setDownload(d.id, { state: 'imported', imported_at: now(), message: null });
    activity('cleanup', `${media.title}: removed the finished download and its original files`, media.id);
  } else {
    setDownload(d.id, { state: s.removeAfterImport ? 'seeding' : 'imported', imported_at: now(), message: s.removeAfterImport ? 'Sharing until the seeding rule is met' : null });
  }
  if (d.job_id) updateJob(d.job_id);
  void runSubtitleQueue(8).then(() => { if (d.job_id) updateJob(d.job_id); });
}

async function syncDownloads(): Promise<void> {
  const open = all<DownloadRow>(`SELECT * FROM downloads WHERE state IN (${[...ACTIVE_DOWNLOAD, 'seeding'].map(() => '?').join(',')})`, ...ACTIVE_DOWNLOAD, 'seeding');
  const s = settings();
  const torrents = new Map((await qbit().list()).map((t) => [t.hash.toLowerCase(), t]));
  // Torrents in our category that no download of ours refers to are leftovers (a title removed mid-way,
  // an interrupted add). Remove them so they cannot sit in the client forever.
  const mine = new Set(open.map((d) => d.hash));
  for (const [hash, t] of torrents) {
    if (mine.has(hash) || Date.now() / 1000 - t.added_on < 600) continue;
    await qbit().remove(hash, true).catch(() => {});
    torrents.delete(hash);
    activity('cleanup', `Removed a leftover torrent from the client: ${t.name}`, null);
  }
  if (!open.length) return;
  for (const d of open) {
    try {
      const t = torrents.get(d.hash);
      if (!t) {
        if (d.state === 'seeding') setDownload(d.id, { state: 'imported', message: null });
        else if (now() - d.added_at > 90_000) await failDownload(d, 'it was removed from the torrent client', { removeTorrent: false });
        continue;
      }
      if (d.state === 'importing') {
        // Interrupted mid-import (restart): run it again.
        if (now() - (d.completed_at ?? 0) > 2 * MIN) await processCompleted(d, t);
        continue;
      }
      if (d.state === 'seeding') {
        if (t.ratio >= s.seedRatio && t.seeding_time >= s.seedMinutes * 60) {
          await qbit().remove(d.hash, true);
          setDownload(d.id, { state: 'imported', message: null });
          const media = getMedia(d.media_id);
          if (media) activity('cleanup', `${media.title}: seeding rule met, removed the download and its original files`, media.id);
        }
        continue;
      }
      if (d.state === 'checking') { await processChecking(d, t); continue; }
      if (ERROR_STATES.has(t.state)) { await failDownload(d, 'the torrent client reported an error with it'); continue; }
      if (t.amount_left === 0 && (t.progress >= 1 || DONE_STATES.has(t.state)) && t.total_size > 0) { await processCompleted(d, t); continue; }

      const moved = t.progress > d.progress + 0.0005;
      const paused = /^(paused|stopped)DL$/.test(t.state);
      const idle = now() - (moved ? now() : d.progress_at);
      const limit = s.stalledMinutes * MIN;
      const fields: Record<string, unknown> = {
        progress: t.progress, speed: t.dlspeed, eta: t.eta > 0 && t.eta < 8640000 ? t.eta : null, seeders: t.num_seeds,
      };
      if (moved) fields.progress_at = now();
      if (paused) {
        fields.state = 'paused';
        fields.progress_at = now();
      } else if (idle > limit && (stallGrace.get(d.id)?.until ?? 0) > now()) {
        fields.state = 'stalled';
      } else if (idle > limit) {
        // Stuck: the AI model decides whether it deserves more time, as the person waiting would.
        const media = getMedia(d.media_id);
        const grace = stallGrace.get(d.id);
        const call = media && (grace?.times ?? 0) < 3 ? await decideStalled({
          title: media.title, name: d.name, covers: d.covers_text ?? '', sizeBytes: d.size, progress: t.progress, idleMinutes: idle / MIN,
          ageMinutes: (now() - d.added_at) / MIN, seedersConnected: t.num_seeds, seedersKnown: t.num_complete, extensions: grace?.times ?? 0,
        }).catch(() => null) : null;
        if (call && call.wait > 0) {
          stallGrace.set(d.id, { until: now() + call.wait * MIN, times: (grace?.times ?? 0) + 1 });
          fields.state = 'stalled';
          fields.message = `No progress for ${Math.round(idle / MIN)} min; giving it ${call.wait} more minutes. ${call.reason}`;
          activity('info', `${media!.title}: "${d.name}" is stuck; giving it ${call.wait} more minutes. ${call.reason}`, media!.id);
        } else {
          stallGrace.delete(d.id);
          await failDownload(d, `it made no progress for ${Math.round(idle / MIN)} minutes`);
          continue;
        }
      } else {
        fields.state = idle > Math.max(3 * MIN, limit / 3) ? 'stalled' : 'downloading';
        fields.message = fields.state === 'stalled' ? `No progress for ${Math.round(idle / MIN)} min; will be replaced at ${s.stalledMinutes} min` : null;
      }
      if (fields.state !== d.state || Math.abs(t.progress - d.progress) > 0.001 || t.dlspeed !== d.speed) setDownload(d.id, fields);
    } catch (e) {
      activity('error', `Problem handling "${d.name}": ${errMsg(e)}`, d.media_id);
    }
  }
}

export async function downloadAction(id: number, action: string): Promise<void> {
  const d = getDownload(id);
  if (!d) throw new Error('That download no longer exists');
  if (action === 'pause') {
    await qbit().stop(d.hash);
    setDownload(id, { state: 'paused', message: 'Paused by you' });
  } else if (action === 'resume') {
    await qbit().start(d.hash);
    setDownload(id, { state: 'downloading', message: null, progress_at: now() });
  } else if (action === 'replace') {
    await failDownload(d, 'you asked for a different release');
    if (d.job_id) void searchJob(d.job_id);
  } else if (action === 'remove') {
    await qbit().remove(d.hash, true).catch(() => {});
    setDownload(id, { state: 'failed', message: 'Removed by you' });
    const ids = parseJson<number[]>(d.covers, []);
    if (d.job_id) {
      for (const itemId of ids) run('DELETE FROM job_items WHERE job_id = ? AND item_id = ?', d.job_id, itemId);
      if (!jobItemIds(d.job_id).length) setJob(d.job_id, { state: 'cancelled', message: 'Cancelled' });
      else updateJob(d.job_id);
    }
    releaseUnwanted(ids);
    changed('library');
  } else {
    throw new Error('Unknown action');
  }
}

// ---------------------------------------------------------------- tracking (download on release)

async function trackTitles(): Promise<void> {
  const s = settings();
  const due = all<MediaRow>('SELECT * FROM media WHERE tracked = 1 AND checked_at <= ? ORDER BY checked_at LIMIT 5', now() - s.checkIntervalMinutes * MIN);
  for (let m of due) {
    run('UPDATE media SET checked_at = ? WHERE id = ?', now(), m.id);
    try {
      if (now() - m.refreshed_at > 6 * 60 * MIN) m = await refreshMedia(m.id);
      const since = m.track_scope === 'all' ? '0000' : new Date(m.tracked_since ?? m.added_at).toISOString().slice(0, 10);
      const busy = downloadingItemIds(m.id);
      const fresh = getItems(m.id).filter((i) => i.season >= (isMovieMedia(m) ? 0 : 1) && !i.file_path && !i.wanted && !busy.has(i.id) && isAired(i) && i.air_date! >= since);
      if (!fresh.length) continue;
      const job = createJob({ media: m, itemIds: fresh.map((i) => i.id), origin: 'tracking' });
      if (!job) continue;
      activity('track', isMovieMedia(m) ? `${m.title} is out; looking for it` : `${m.title}: ${job.scope} ${fresh.length === 1 ? 'has' : 'have'} aired; looking for ${fresh.length === 1 ? 'it' : 'them'}`, m.id);
      await searchJob(job.id);
    } catch (e) {
      activity('error', `Could not check ${m.title} for new releases: ${errMsg(e)}`, m.id);
    }
  }
}

// ---------------------------------------------------------------- the loop

let ticking = false;
let timer: NodeJS.Timeout | null = null;
let lastSlow = 0;
let lastArrSync = 0;

export async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await syncDownloads().catch((e) => { if (!/reach|set up/i.test(errMsg(e))) activity('error', `Torrent client: ${errMsg(e)}`); });
    const due = all<JobRow>(`SELECT * FROM jobs WHERE state IN ('active', 'needs_choice') AND stage = 'search' AND next_search <= ? ORDER BY next_search LIMIT 3`, now());
    for (const job of due) await searchJob(job.id);
    if (now() - lastSlow > 60_000) {
      lastSlow = now();
      if (arrConfigured() && now() - lastArrSync > 10 * MIN) {
        lastArrSync = now();
        void syncArr().catch(() => {});
      }
      await trackTitles();
      await runSubtitleQueue(24);
      for (const job of all<JobRow>(`SELECT * FROM jobs WHERE state = 'active'`)) updateJob(job.id);
    }
  } catch (e) {
    console.error('tick failed', e);
  } finally {
    ticking = false;
  }
}

export function startEngine(intervalMs = 8000): void {
  if (timer) return;
  timer = setInterval(() => void tick(), intervalMs);
  void tick();
}
export function stopEngine(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

// ---------------------------------------------------------------- API shapes

export function jobJson(job: JobRow) {
  const media = getMedia(job.media_id);
  const mine = new Set(jobItemIds(job.id));
  const items = media ? getItems(media.id).filter((i) => mine.has(i.id)) : [];
  const options = job.state === 'needs_choice'
    ? parseJson<StoredOption[]>(job.options, []).map((o) => ({
        id: o.id, release: o.example, covers: o.coversText, sizeGb: Math.round(o.perItemGb * 10) / 10, seeders: o.seeders, misses: o.misses,
      }))
    : undefined;
  const stored = job.state === 'needs_approval' ? parseJson<StoredProposal | null>(job.proposal, null) : null;
  const all1 = media ? getItems(media.id) : [];
  const brief = (c: StoredProposal['pool'][number]) => ({
    id: c.id, release: c.release.title, covers: media ? coversText(media, all1, c.assign.length ? c.assign : c.useful) : '',
    sizeGb: Math.round((c.release.size / GB) * 10) / 10, seeders: c.release.seeders, resolution: c.parsed.resolution ?? null, indexer: c.release.indexer ?? null,
    ...(c.misses?.length ? { misses: c.misses } : {}),
    ...(c.notes?.length ? { notes: c.notes } : {}),
  });
  const chosen = stored ? stored.picks.map((id) => stored.pool.find((c) => c.id === id)).filter((c): c is StoredProposal['pool'][number] => !!c) : [];
  const proposal = stored
    ? {
        picks: chosen.map(brief),
        totalGb: Math.round((chosen.reduce((n, c) => n + c.release.size, 0) / GB) * 10) / 10,
        reason: stored.reason,
        warning: stored.warning ?? null,
        missing: stored.missing.length && media ? coversText(media, all1, stored.missing) : null,
        others: (() => {
          const rest = stored.pool.filter((c) => !stored.picks.includes(c.id));
          const withCovers = (c: StoredProposal['pool'][number]) => ({ ...brief(c), covers: media ? coversText(media, all1, c.useful) : '', episodes: c.useful.length });
          // The same release listed by several sites is one choice, not six: keep the best-seeded copy.
          const seenKey = new Set(chosen.map((c) => `${norm(c.release.title)}|${Math.round(c.release.size / 1e8)}`));
          const uniq = rest.slice().sort((a, b) => b.release.seeders - a.release.seeders).filter((c) => {
            const k = `${norm(c.release.title)}|${Math.round(c.release.size / 1e8)}`;
            return !seenKey.has(k) && !!seenKey.add(k);
          }).sort((a, b) => b.useful.length - a.useful.length || b.release.seeders - a.release.seeders);
          return [...uniq.filter((c) => c.misses?.length).slice(0, 30), ...uniq.filter((c) => !c.misses?.length).slice(0, 30)].map(withCovers);
        })(),
      }
    : undefined;
  return {
    id: job.id, mediaId: job.media_id, title: media?.title ?? '', kind: media?.kind ?? 'show', poster: media?.poster ?? null,
    scope: job.scope, state: job.state, stage: job.stage, message: job.message,
    progress: countItems(items, media ? downloadingItemIds(media.id) : new Set()),
    ...(options ? { options } : {}),
    ...(proposal ? { proposal } : {}),
    auto: !!job.auto,
    createdAt: job.created_at, updatedAt: job.updated_at,
  };
}

export function downloadJson(d: DownloadRow) {
  const media = getMedia(d.media_id);
  return {
    id: d.id, mediaId: d.media_id, mediaTitle: media?.title ?? '', name: d.name, covers: d.covers_text, state: d.state,
    progress: d.progress, size: d.size, speed: d.speed, eta: d.eta, seeders: d.seeders, message: d.message, addedAt: d.added_at,
  };
}

export function listJobs(scope: 'open' | 'all', mediaId?: number) {
  let rows = all<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 500');
  if (mediaId) rows = rows.filter((j) => j.media_id === mediaId);
  if (scope === 'open') rows = rows.filter((j) => ['active', 'needs_choice', 'needs_approval'].includes(j.state) || now() - j.updated_at < 60 * MIN);
  return rows.map(jobJson);
}

export function listDownloads(mediaId?: number) {
  const rows = all<DownloadRow>(
    `SELECT * FROM downloads WHERE (state IN (${[...ACTIVE_DOWNLOAD, 'seeding'].map(() => '?').join(',')}) OR added_at > ?) AND NOT (state = 'failed' AND message = 'Cancelled')` + (mediaId ? ' AND media_id = ?' : '') + ' ORDER BY added_at DESC LIMIT 300',
    ...ACTIVE_DOWNLOAD, 'seeding', now() - 24 * 60 * MIN, ...(mediaId ? [mediaId] : []),
  );
  return rows.map(downloadJson);
}

export { getItem };
