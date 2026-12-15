/**
 * The chat agent. The model's job is narrow: turn what the user says into tool calls and report back.
 * Choosing releases, checking files, importing and subtitles are done by the engine, not the model.
 */
import type { Context, Message, Tool } from '@earendil-works/pi-ai';
import { changed, chatStep } from './bus.js';
import { cleanProfile, saveSettings, settings, type Profile } from './config.js';
import { all, get, run } from './db.js';
import { searchReleases } from './indexers.js';
import {
  addMedia, countItems, downloadingItemIds, findMediaByTitle, getItems, getMedia, isAired, isMovieMedia, itemState, listMedia,
  mediaProfile, mediaSubLangs, normLangs, updateMedia, type MediaRow,
} from './library.js';
import { complete } from './llm.js';
import * as metadata from './metadata/index.js';
import {
  approveJob, cancelJob, changePlan, chooseOption, downloadAction, jobJson, listDownloads, listJobs, retryJob, type JobRow,
} from './pipeline.js';
import { requestMedia, type RequestItem } from './requests.js';
import { syncArr } from './arrsync.js';
import { deleteItemFiles, removeMedia } from './remove.js';
import { fetchSubtitlesNow, redoSubtitles } from './subtitles/index.js';
import { buildQueries, coversText, evaluate } from './select.js';
import { errMsg, GB, mapLimit, now, pad2, parseJson } from './util.js'; // eslint-disable-line

const SYSTEM = `You are ultiarr, an assistant that gets movies, TV shows and anime into the user's library and keeps it up to date. You act through tools. Behind the tools a download manager (also a model) reads the search results, chooses the torrents, reads the files inside them, checks the finished videos are the real thing, and deals with stuck or bad downloads; the engine then moves files into the library, renames them, fetches subtitles and cleans up.

How to work:
- When the user asks for something, call request straight away with everything they said. Do not ask questions first.
- Nothing is downloaded without the user's approval. A request normally comes back with state "needs_approval" and a "suggested" list of torrents. Show that list (what each torrent covers, size, seeders, and the total size) and ask whether to go ahead. Always pass on a "warning" (for example not enough disk space) in plain words. Only when the user says yes (in their own words: "yes", "go", "ok", "approve") call approve. Never approve on your own, and if they just repeat the request, show the suggestion again.
- The exception is automatic downloading: if the user says so in the request ("just download it", "automatically", "don't ask", "no need to confirm"), set auto true on that item and it starts by itself. Tracked new episodes also download by themselves.
- The suggestion comes from the download manager, a model that read the raw search results the way a person would and chose the torrents: one torrent for everything when there is one, otherwise the biggest multi-season packs, then season packs, then single episodes for what is left. "why" is its explanation; pass it on in plain words. A "note" on a torrent is a departure from what the user asked (smaller files, 720p instead of 1080p); always say it. "other_options" are trade-offs it thought worth offering; mention the interesting ones briefly.
- If the user wants the plan changed in a simple way ("use that other pack", "skip the Russian one"), use change_plan or approve with exclude_ids. If they want a different kind of plan ("bigger files", "no 720p", "season packs instead of that one pack", "English audio only"), call request again for the same title with their wish in notes (and the other fields as before); the manager plans again and the old suggestion is replaced.
- State "needs_choice" means nothing satisfied what they specifically asked for. Show the options briefly, the one that covers the most first, with what each one misses, and ask which to use (or whether to keep waiting). Call choose_option only after the user picked one. Its result is usually a new suggestion that again needs approval.
- If a title could be two different things (a remake, a US and a UK version) and the year or wording doesn't settle it, call find_titles and take the best-known one unless it is a real toss-up.
- Do not split a request into seasons or episodes yourself; ask for the whole thing in one item.
- If a tool says a request or title no longer exists, it was removed; tell the user rather than quietly re-requesting it.
- Lists: when the user gives several titles, put them all in ONE request call as separate items. Shared instructions (quality, size, subtitles, tracking) apply to every item unless they say otherwise for one.

Turning words into a request:
- "1080p", "4K" -> resolutions. "about 2 GB an episode" -> target_gb. Sizes the user gives are never hard limits: "max 900 MB" still allows 950 MB, and whole-season packs get even more room, so pass the numbers as said and do not treat a small overshoot as a problem or mention it as one. A loose range ("about 500 to 800 MB") -> target_gb at the middle (0.65). A stated limit or range ("max 900 MB", "400 to 1000 MB") -> max_gb / min_gb: "under 3 GB" -> max_gb. "at least 5 GB" -> min_gb. Sizes are per episode for series and for the whole file for movies.
- "season 2" -> seasons [2]. "seasons 1 to 3" -> [1,2,3]. "S03E05" -> seasons [3], episodes [5]. "the whole show", "everything", "all of it", or no season mentioned -> leave seasons out, which means the entire series in one go.
- Anything about what they want that has no field of its own (audio language, a particular version or cut, "one pack if possible", "small is fine", a group to avoid and why) -> notes, in their words. The download manager reads it.
- Words the release must have -> must_contain. Words to avoid -> must_not_contain. Soft wishes ("prefer x265", a favourite group) -> prefer. "HEVC/x265 only" -> codec.
- "keep it up to date", "follow", "track", "get new episodes" -> track true. "only new episodes, not the old ones" -> track true and only_new true.
- "with Arabic subtitles" -> subtitles ["ar"]. Subtitles are fetched and checked automatically after the download; never tell the user to check them.
- Give kind when you know it: "movie", "show" or "anime".

Deleting files from disk (remove_title with delete_files, delete_files, redownload) always takes two steps, and the tools enforce it: the first call deletes nothing and returns what would be deleted; show that to the user and ask; only after they confirm in their next message, call the same tool again with the same arguments. Even "delete it, I'm sure" in the first message still gets the question. Removing a title without deleting its files needs no confirmation.

What the user says in this chat outranks the saved defaults. When they name a resolution, size, codec or language ("720p", "small files", "x265"), pass exactly that in the request (resolutions: [720] and so on) and judge search results by it; never fall back to the default quality once they have named one, and keep using what they said for follow-up requests in the same conversation.

Managing what is already in the library (anything the user asks about their media, do it with these):
- "what is missing from X", "which episodes do I have", "does X have Arabic subtitles" -> title_details, then answer from it.
- "get the missing episodes of X", "complete season 2", "episode 5 is missing, get it" -> request for that title (with seasons/episodes if they named them). It only fetches what is not in the library yet.
- "get (Arabic) subtitles for X / for episode 5" -> subtitles. "The subtitles are out of sync / wrong / in the wrong language, get others" -> subtitles with redo true. Report per file what it now has; if something is still being looked for, say so plainly.
- "this episode is broken / the wrong one / bad quality, get another copy" -> redownload. "delete episode 3" -> delete_files. "remove the show" -> remove_title.
- Titles and files that Sonarr and Radarr manage show up in the library by themselves; sync_sonarr_radarr does it on the spot. Those titles are managed like any other: subtitles, missing episodes, replacements.

Other things you can do: status for what is downloading or why something is stuck; update_title to change tracking, subtitle languages or quality for a title already added; download_action to pause, resume, remove or replace a download; retry_request and cancel_request; remove_title; search_only when they just want to see what exists without downloading; set_defaults for standing preferences ("always 1080p", "always get Arabic subtitles").

If a request comes back still searching (state "active", message "Looking for a release"), say the search is taking longer than usual and that the suggestion will appear on the Activity page, or they can ask you again in a minute. Replies: short and plain, no jargon. Never mention job numbers or ids. Lead a suggestion with the torrents that cover the most (a multi-season pack first) and pass on any "note" on a torrent in plain words. You cannot send a message later on your own, so never promise to "let them know"; say progress is on the Activity page. Say what is now happening for each title in a line or two (use a compact table for lists). Do not describe internal steps or paste raw tool output. Do not invent progress: only report what the tools returned. Sizes in GB with one decimal.`;

const STR_LIST = { type: 'array', items: { type: 'string' } };
const INT_LIST = { type: 'array', items: { type: 'integer' } };
const PROFILE_PROPS = {
  resolutions: { ...STR_LIST, description: 'Accepted resolutions, best first, e.g. ["1080p"] or ["2160p","1080p"].' },
  target_gb: { type: 'number', description: 'Approximate size wanted, per episode (series) or for the file (movies).' },
  max_gb: { type: 'number' },
  min_gb: { type: 'number' },
  codec: { type: 'string', enum: ['hevc', 'avc', 'av1'] },
  must_contain: { ...STR_LIST, description: 'Every string must appear in the release name.' },
  must_not_contain: STR_LIST,
  prefer: { ...STR_LIST, description: 'Soft preferences that raise a release in the ranking.' },
  notes: { type: 'string', description: 'Anything else the person said about what they want that the other fields do not capture, in their own words (e.g. "English audio, no Russian dubs", "the remastered version", "one big pack if possible", "small files are fine"). The download manager reads this when choosing.' },
};
const ITEM_PROPS = {
  title: { type: 'string' },
  year: { type: 'integer' },
  kind: { type: 'string', enum: ['movie', 'show', 'anime'] },
  ref: { type: 'string', description: 'Exact reference from find_titles, when you used it.' },
  seasons: { ...INT_LIST, description: 'Omit for the whole series.' },
  episodes: { ...INT_LIST, description: 'Only with exactly one season.' },
  track: { type: 'boolean', description: 'Keep downloading new episodes, or the movie when it is released.' },
  only_new: { type: 'boolean', description: 'With track: do not fetch what has already aired.' },
  subtitles: { ...STR_LIST, description: 'Subtitle languages, e.g. ["ar","en"].' },
  auto: { type: 'boolean', description: 'Start downloading without waiting for approval. Only when the user asked for that.' },
  ...PROFILE_PROPS,
};

function profileFrom(a: Record<string, any>): Profile {
  return cleanProfile({
    resolutions: a.resolutions, targetGb: a.target_gb, maxGb: a.max_gb, minGb: a.min_gb, codec: a.codec,
    mustContain: a.must_contain, mustNotContain: a.must_not_contain, prefer: a.prefer, notes: a.notes,
  });
}

interface Ctx { sessionId: string; jobIds: Set<number>; turn: number }

// Deleting files needs the user's yes, and that is enforced here, not left to the model: the first call
// only records what would be deleted. The delete happens when the same call comes again in a LATER turn,
// that is, after the user has seen the question and answered.
let turnCounter = 0;
const pendingDeletes = new Map<string, { key: string; turn: number; at: number }>();
function confirmedDelete(ctx: Ctx, key: string, what: string): { needs_confirmation: true; nothing_was_deleted: true; would_delete: string; next: string } | null {
  const p = pendingDeletes.get(ctx.sessionId);
  if (p && p.key === key && p.turn < ctx.turn && now() - p.at < 15 * 60_000) {
    pendingDeletes.delete(ctx.sessionId);
    return null;
  }
  pendingDeletes.set(ctx.sessionId, { key, turn: ctx.turn, at: now() });
  return {
    needs_confirmation: true, nothing_was_deleted: true, would_delete: what,
    next: 'Tell the user exactly what would be deleted from disk and ask them to confirm. Do nothing else. Only if their next message says yes, call this tool again with the same arguments.',
  };
}
const filesLine = (m: MediaRow, list: { season: number; episode: number; file_path: string | null }[]) => {
  const withFile = list.filter((i) => i.file_path);
  return isMovieMedia(m) ? `the movie file of ${m.title}` : `${withFile.length} episode file${withFile.length === 1 ? '' : 's'} of ${m.title} (${withFile.slice(0, 12).map((i) => `S${pad2(i.season)}E${pad2(i.episode)}`).join(', ')}${withFile.length > 12 ? ', ...' : ''})`;
};
type Handler = (a: Record<string, any>, ctx: Ctx) => Promise<unknown> | unknown;

function mediaOrThrow(title: string): MediaRow {
  const m = findMediaByTitle(title);
  if (!m) throw new Error(`"${title}" is not in the library. Use request to add it.`);
  return m;
}

/** The episodes (or the movie) a tool call is about. */
function scopeItems(m: MediaRow, a: Record<string, any>) {
  let scope = getItems(m.id);
  if (isMovieMedia(m)) return scope;
  const seasons = Array.isArray(a.seasons) ? a.seasons.map(Number) : [];
  if (seasons.length) scope = scope.filter((i) => seasons.includes(i.season));
  const eps = Array.isArray(a.episodes) ? a.episodes.map(Number) : [];
  if (eps.length && seasons.length === 1) scope = scope.filter((i) => eps.includes(i.episode));
  return scope;
}

function jobBrief(j: ReturnType<typeof jobJson>) {
  return {
    job_id: j.id, title: j.title, scope: j.scope, state: j.state, stage: j.stage, message: j.message,
    in_library: j.progress.available, downloading: j.progress.downloading, still_looking: j.progress.wanted, total: j.progress.total,
    ...(j.proposal ? {
      suggested: j.proposal.picks.map((p) => ({ id: p.id, release: p.release, covers: p.covers, size_gb: p.sizeGb, seeders: p.seeders, ...('notes' in p ? { note: (p as { notes?: string[] }).notes!.join('; ') } : {}) })),
      total_gb: j.proposal.totalGb, why: j.proposal.reason, ...(j.proposal.warning ? { warning: j.proposal.warning } : {}), nothing_found_for: j.proposal.missing,
      other_options: j.proposal.others.filter((p) => !('misses' in p)).slice(0, 25).map((p) => ({ id: p.id, release: p.release, covers: p.covers, size_gb: p.sizeGb, seeders: p.seeders, ...('notes' in p ? { note: (p as { notes?: string[] }).notes!.join('; ') } : {}) })),
      packs_just_outside_the_request: j.proposal.others.filter((p) => 'misses' in p).slice(0, 25).map((p) => ({ id: p.id, release: p.release, covers: p.covers, size_gb: p.sizeGb, seeders: p.seeders, misses: (p as { misses?: string[] }).misses })),
    } : {}),
    ...(j.options ? { options: j.options.map((o) => ({ option_id: o.id, release: o.release, covers: o.covers, size_gb: o.sizeGb, seeders: o.seeders, misses: o.misses })) } : {}),
  };
}

const HANDLERS: Record<string, { description: string; parameters: Record<string, unknown>; run: Handler }> = {
  request: {
    description: 'Get titles into the library: resolves each title, finds the best release that fits, and carries it through download, verification, import and subtitles without further input. Use one call with several items for a list. Returns what happened for each.',
    parameters: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: ITEM_PROPS, required: ['title'] } } }, required: ['items'] },
    run: async (a, ctx) => {
      const items: Record<string, any>[] = Array.isArray(a.items) ? a.items : [];
      chatStep(ctx.sessionId, items.length === 1 ? `Looking for ${items[0]!.title}` : `Looking for ${items.length} titles`);
      const results = await mapLimit(items, 4, async (it) => {
        const req: RequestItem = {
          ref: it.ref, title: it.title, year: it.year, kind: it.kind, seasons: it.seasons, episodes: it.episodes, track: it.track,
          onlyNew: it.only_new, subtitles: it.subtitles, profile: profileFrom(it), ...(it.auto === true ? { auto: true } : {}),
        };
        const r = await requestMedia(req, 270_000); // searching many sites takes a minute or two
        if (r.jobId) ctx.jobIds.add(r.jobId);
        const job = r.jobId ? listJobs('all').find((j) => j.id === r.jobId) : undefined;
        return job ? { asked: it.title, ...jobBrief(job) } : { asked: it.title, title: r.title, ok: r.ok, message: r.message };
      });
      return { results };
    },
  },
  find_titles: {
    description: 'Look a title up to see what exists under that name (best-known first), with year and type. Use only to settle ambiguity.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, kind: { type: 'string', enum: ['movie', 'show', 'anime'] } }, required: ['query'] },
    run: async (a, ctx) => {
      chatStep(ctx.sessionId, `Looking up "${a.query}"`);
      const hits = await metadata.search(String(a.query), a.kind);
      return { matches: hits.slice(0, 8).map((h) => ({ ref: h.ref, kind: h.kind, title: h.title, year: h.year, about: h.overview?.slice(0, 140) ?? null })) };
    },
  },
  status: {
    description: 'What is happening now: open requests, downloads with progress, and (with a title) which episodes are in the library, downloading or missing.',
    parameters: { type: 'object', properties: { title: { type: 'string', description: 'Optional: one title to look at in detail.' } } },
    run: (a, ctx) => {
      chatStep(ctx.sessionId, 'Checking on things');
      const m = a.title ? findMediaByTitle(String(a.title)) : undefined;
      if (a.title && !m) return { error: `"${a.title}" is not in the library.` };
      const jobs = listJobs('open', m?.id).map(jobBrief);
      const downloads = listDownloads(m?.id)
        .filter((d) => !['imported', 'failed'].includes(d.state))
        .map((d) => ({
          download_id: d.id, title: d.mediaTitle, covers: d.covers, state: d.state, percent: Math.round(d.progress * 100),
          size_gb: Math.round((d.size / GB) * 10) / 10, speed_mb_s: Math.round((d.speed / 1024 ** 2) * 10) / 10,
          eta_min: d.eta ? Math.round(d.eta / 60) : null, note: d.message,
        }));
      if (!m) return { requests: jobs, downloads, library_titles: (get<{ n: number }>('SELECT COUNT(*) n FROM media')?.n ?? 0) };
      const items = getItems(m.id);
      const busy = downloadingItemIds(m.id);
      const by = (state: string) => items.filter((i) => itemState(i, busy) === state);
      const subs = mediaSubLangs(m);
      const pendingSubs = items.filter((i) => i.file_path && subs.some((l) => !parseJson<any[]>(i.subtitles, []).some((x) => x.lang === l && x.state === 'ok')));
      return {
        title: m.title, kind: m.kind, tracked: !!m.tracked, subtitle_languages: subs, counts: countItems(items, busy),
        downloading: coversText(m, items, by('downloading').map((i) => i.id)) || null,
        still_looking_for: coversText(m, items, by('wanted').map((i) => i.id)) || null,
        not_in_library: coversText(m, items, by('missing').map((i) => i.id)) || null,
        subtitles_pending_for: pendingSubs.length,
        requests: jobs, downloads,
      };
    },
  },
  choose_option: {
    description: 'Use one of the alternatives offered when a request is in state needs_choice.',
    parameters: { type: 'object', properties: { job_id: { type: 'integer' }, option_id: { type: 'string' } }, required: ['job_id', 'option_id'] },
    run: async (a, ctx) => {
      ctx.jobIds.add(Number(a.job_id));
      const job = await chooseOption(Number(a.job_id), String(a.option_id));
      const now_downloading = listDownloads(job.media_id)
        .filter((d) => ['checking', 'downloading', 'stalled', 'paused'].includes(d.state))
        .slice(0, 12)
        .map((d) => ({ release: d.name, covers: d.covers, size_gb: Math.round((d.size / GB) * 10) / 10 }));
      return { ...jobBrief(jobJson(job)), now_downloading };
    },
  },
  approve: {
    description: 'Start the suggested torrents of a request in state needs_approval. Only after the user said yes. exclude_ids leaves some of them out.',
    parameters: { type: 'object', properties: { job_id: { type: 'integer' }, exclude_ids: STR_LIST }, required: ['job_id'] },
    run: async (a, ctx) => {
      ctx.jobIds.add(Number(a.job_id));
      const job = await approveJob(Number(a.job_id), Array.isArray(a.exclude_ids) ? a.exclude_ids.map(String) : []);
      const now_downloading = listDownloads(job.media_id)
        .filter((d) => ['checking', 'downloading', 'stalled', 'paused'].includes(d.state))
        .slice(0, 20)
        .map((d) => ({ release: d.name, covers: d.covers, size_gb: Math.round((d.size / GB) * 10) / 10 }));
      return { ...jobBrief(jobJson(job)), now_downloading };
    },
  },
  change_plan: {
    description: 'Replace the suggested torrents of a request in state needs_approval with another combination, by ids from "suggested" and "other_options", in download order. Does not start anything.',
    parameters: { type: 'object', properties: { job_id: { type: 'integer' }, release_ids: STR_LIST }, required: ['job_id', 'release_ids'] },
    run: (a, ctx) => {
      ctx.jobIds.add(Number(a.job_id));
      return jobBrief(jobJson(changePlan(Number(a.job_id), (Array.isArray(a.release_ids) ? a.release_ids : []).map(String))));
    },
  },
  retry_request: {
    description: 'Search again for a request that failed or is waiting.',
    parameters: { type: 'object', properties: { job_id: { type: 'integer' } }, required: ['job_id'] },
    run: async (a, ctx) => {
      ctx.jobIds.add(Number(a.job_id));
      return jobBrief(jobJson(await retryJob(Number(a.job_id))));
    },
  },
  cancel_request: {
    description: 'Stop a request and remove its unfinished downloads.',
    parameters: { type: 'object', properties: { job_id: { type: 'integer' } }, required: ['job_id'] },
    run: async (a) => {
      await cancelJob(Number(a.job_id));
      return { ok: true };
    },
  },
  download_action: {
    description: 'Pause, resume, remove, or replace (drop this release and find another) one download.',
    parameters: { type: 'object', properties: { download_id: { type: 'integer' }, action: { type: 'string', enum: ['pause', 'resume', 'remove', 'replace'] } }, required: ['download_id', 'action'] },
    run: async (a) => {
      await downloadAction(Number(a.download_id), String(a.action));
      return { ok: true };
    },
  },
  update_title: {
    description: 'Change settings of a title already in the library: tracking, subtitle languages (fetched for existing files too), or its quality profile.',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, track: { type: 'boolean' }, track_scope: { type: 'string', enum: ['all', 'future'] }, subtitles: STR_LIST, ...PROFILE_PROPS },
      required: ['title'],
    },
    run: (a) => {
      const m = mediaOrThrow(String(a.title));
      const p = profileFrom(a);
      updateMedia(m.id, {
        ...(a.track !== undefined ? { tracked: !!a.track } : {}),
        ...(a.track_scope ? { trackScope: a.track_scope } : {}),
        ...(a.subtitles ? { subtitleLangs: normLangs(a.subtitles) } : {}),
        ...(Object.keys(p).length ? { profile: { ...mediaProfile(m), ...p } } : {}),
      });
      const after = getMedia(m.id)!;
      return { title: after.title, tracked: !!after.tracked, subtitle_languages: mediaSubLangs(after), profile: mediaProfile(after) };
    },
  },
  remove_title: {
    description: 'Remove a title from the library. delete_files also deletes its video files from disk; only do that when the user clearly asks.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, delete_files: { type: 'boolean' } }, required: ['title'] },
    run: async (a, ctx) => {
      const m = mediaOrThrow(String(a.title));
      if (a.delete_files === true) {
        const ask = confirmedDelete(ctx, `remove:${m.id}`, `${filesLine(m, getItems(m.id))}, its subtitles and its whole folder${m.path ? ` (${m.path})` : ''}`);
        if (ask) return ask;
      }
      await removeMedia(m.id, a.delete_files === true);
      return { removed: m.title, files_deleted: a.delete_files === true };
    },
  },
  library: {
    description: 'List what is in the library, optionally filtered by words in the title.',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    run: (a) => ({
      titles: listMedia(undefined, a.query ? String(a.query) : undefined).slice(0, 80).map((m) => ({
        title: m.title, year: m.year, kind: m.kind, tracked: m.tracked, have: m.counts.available, total: m.counts.total - m.counts.unaired, downloading: m.counts.downloading,
      })),
    }),
  },
  sync_sonarr_radarr: {
    description: 'Bring every series and movie that Sonarr and Radarr manage into the library, with the files they already have. Runs by itself every few minutes; call it when the user asks to sync or says something is missing from the library that Sonarr/Radarr has.',
    parameters: { type: 'object', properties: {} },
    run: async () => {
      const r = await syncArr();
      return { result: r.message, sonarr_titles: r.sonarr?.names.slice(0, 150) ?? [], radarr_titles: r.radarr?.names.slice(0, 150) ?? [] };
    },
  },
  title_details: {
    description: 'Everything about one title in the library: which episodes are there and which are missing, the quality of the files, and which subtitles each has or still lacks. Use it before answering questions like "what is missing", "do I have subtitles for X", or before fixing something.',
    parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    run: (a) => {
      const m = mediaOrThrow(String(a.title));
      const items = getItems(m.id);
      const downloading = downloadingItemIds(m.id);
      const want = mediaSubLangs(m);
      const subState = (list: typeof items) => {
        const withFile = list.filter((i) => i.file_path);
        const out: Record<string, string> = {};
        for (const l of new Set([...want, ...withFile.flatMap((i) => parseJson<{ lang: string; state: string }[]>(i.subtitles, []).filter((x) => x.state === 'ok').map((x) => x.lang))])) {
          const lacking = withFile.filter((i) => !parseJson<{ lang: string; state: string }[]>(i.subtitles, []).some((x) => x.lang === l && x.state === 'ok'));
          out[l] = !lacking.length ? 'all files have it' : `${withFile.length - lacking.length} of ${withFile.length} files have it` + (isMovieMedia(m) ? '' : `; lacking: ${lacking.slice(0, 30).map((i) => `E${pad2(i.episode)}`).join(' ')}`);
        }
        return out;
      };
      const quality = (list: typeof items) => [...new Set(list.filter((i) => i.file_path).map((i) => `${i.resolution ? `${i.resolution}p` : '?'}${i.codec ? ` ${i.codec}` : ''}`))].join(', ');
      const base = { title: m.title, year: m.year, kind: m.kind, tracked: !!m.tracked, subtitle_languages_wanted: want, folder: m.path };
      if (isMovieMedia(m)) {
        const it = items[0];
        return { ...base, in_library: !!it?.file_path, downloading: !!it && downloading.has(it.id), file: it?.file_path ? { release: it.release, quality: quality(items), size_gb: Math.round(((it.file_size ?? 0) / GB) * 10) / 10 } : null, subtitles: subState(items) };
      }
      const seasons = [...new Set(items.map((i) => i.season))].sort((x, y) => x - y).map((sn) => {
        const all1 = items.filter((i) => i.season === sn);
        const aired = all1.filter(isAired);
        const missing = aired.filter((i) => !i.file_path);
        return {
          season: sn, episodes: all1.length, aired: aired.length, in_library: aired.length - missing.length,
          ...(missing.length ? { missing: missing.map((i) => (downloading.has(i.id) ? `E${pad2(i.episode)} (downloading)` : `E${pad2(i.episode)}`)).join(' ') } : {}),
          ...(aired.length - missing.length ? { quality: quality(all1), subtitles: subState(all1) } : {}),
        };
      });
      return { ...base, seasons };
    },
  },
  subtitles: {
    description: 'Get subtitles for files already in the library, now. Use for "get Arabic subs for X", "the subtitles for episode 5 are missing". With redo true, the subtitles fetched earlier for those files are thrown away and different ones are fetched ("the subs are out of sync / wrong / bad, get others"). languages are added to the title\'s wanted languages. Leave seasons and episodes out for the whole title.',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, seasons: INT_LIST, episodes: { ...INT_LIST, description: 'Only with exactly one season.' }, languages: { ...STR_LIST, description: 'e.g. ["ar","en"]. Leave out for the languages the title already wants.' }, redo: { type: 'boolean' } },
      required: ['title'],
    },
    run: async (a) => {
      let m = mediaOrThrow(String(a.title));
      const langs = normLangs(a.languages);
      if (langs.some((l) => !mediaSubLangs(m).includes(l))) {
        updateMedia(m.id, { subtitleLangs: [...new Set([...mediaSubLangs(m), ...langs])] });
        m = getMedia(m.id)!;
      }
      if (!mediaSubLangs(m).length) return { error: 'No subtitle language is set for this title. Ask which language they want.' };
      const scope = scopeItems(m, a).filter((i) => i.file_path);
      if (!scope.length) return { error: 'None of those are in the library yet, so there is no file to get subtitles for.' };
      if (a.redo === true) await redoSubtitles(m, scope, langs.length ? langs : undefined);
      else run(`UPDATE items SET subs_next = 0, subs_tries = 0 WHERE id IN (${scope.map(() => '?').join(',')})`, ...scope.map((i) => i.id));
      const done = await fetchSubtitlesNow(m, scope.slice(0, 40).map((i) => getItems(m.id).find((x) => x.id === i.id)!), 150_000);
      const label = (i: { season: number; episode: number }) => (isMovieMedia(m) ? 'the movie' : `S${pad2(i.season)}E${pad2(i.episode)}`);
      return {
        title: m.title, languages: mediaSubLangs(m),
        files: done.slice(0, 40).map((d) => ({ file: label(d.item), has: d.have, ...(d.pending.length ? { still_looking_for: d.pending } : {}) })),
        ...(scope.length > done.length ? { note: `${scope.length - done.length} more files are queued and will be done in the background.` } : {}),
        ...(done.some((d) => d.pending.length) ? { note2: 'Where something is still being looked for, no good subtitle was found yet; ultiarr keeps checking by itself.' } : {}),
      };
    },
  },
  redownload: {
    description: 'Replace files already in the library with a different copy: the current file is deleted, its release is never used again, and a new one is looked for (as a normal request, with approval unless auto). Use for "this episode is broken / wrong / bad quality, get another", or "get it again in 1080p". Only when the user clearly asks, since it deletes the current file.',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, seasons: INT_LIST, episodes: { ...INT_LIST, description: 'Only with exactly one season.' }, auto: { type: 'boolean' }, ...PROFILE_PROPS },
      required: ['title'],
    },
    run: async (a, ctx) => {
      const m = mediaOrThrow(String(a.title));
      const scope = scopeItems(m, a).filter((i) => i.file_path);
      if (!scope.length) return { error: 'None of those are in the library, so there is nothing to replace. Use request to get them.' };
      const ask = confirmedDelete(ctx, `redo:${m.id}:${scope.map((i) => i.id).join(',')}`, `${filesLine(m, scope)}, to be replaced by a different copy`);
      if (ask) return ask;
      for (const rel of new Set(scope.map((i) => i.release).filter((r): r is string => !!r))) {
        run('INSERT OR REPLACE INTO blocklist (key, title, reason, ts) VALUES (?, ?, ?, ?)', rel.toLowerCase(), rel, 'the person was not happy with this copy and asked for another', now());
      }
      const deleted = await deleteItemFiles(m.id, scope.map((i) => i.id));
      const p = profileFrom(a);
      const r = await requestMedia({ ref: m.ref, ...(a.seasons?.length ? { seasons: a.seasons.map(Number) } : {}), ...(a.episodes?.length ? { episodes: a.episodes.map(Number) } : {}), ...(Object.keys(p).length ? { profile: { ...mediaProfile(m), ...p } } : {}), ...(a.auto === true ? { auto: true } : {}) }, 270_000);
      if (r.jobId) ctx.jobIds.add(r.jobId);
      const job = r.jobId ? get<JobRow>('SELECT * FROM jobs WHERE id = ?', r.jobId) : undefined;
      return { files_deleted: deleted, ...(job ? jobBrief(jobJson(job)) : { message: r.message }) };
    },
  },
  delete_files: {
    description: 'Delete the video files of some episodes (or of a movie) from disk while keeping the title in the library. Only when the user clearly asks to delete.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, seasons: INT_LIST, episodes: { ...INT_LIST, description: 'Only with exactly one season.' } }, required: ['title'] },
    run: async (a, ctx) => {
      const m = mediaOrThrow(String(a.title));
      const scope = scopeItems(m, a).filter((i) => i.file_path);
      if (!scope.length) return { title: m.title, files_deleted: 0, note: 'None of those have a file.' };
      const ask = confirmedDelete(ctx, `del:${m.id}:${scope.map((i) => i.id).join(',')}`, filesLine(m, scope));
      if (ask) return ask;
      return { title: m.title, files_deleted: await deleteItemFiles(m.id, scope.map((i) => i.id)) };
    },
  },
  search_only: {
    description: 'Show which releases exist for a title without downloading anything. Only for "just look" requests.',
    parameters: { type: 'object', properties: ITEM_PROPS, required: ['title'] },
    run: async (a, ctx) => {
      chatStep(ctx.sessionId, `Searching for ${a.title}`);
      const hit = a.ref ? { ref: String(a.ref) } : await metadata.resolve(String(a.title), a.year, a.kind);
      if (!hit) return { error: `No title called "${a.title}" found.` };
      const existing = all<MediaRow>('SELECT * FROM media WHERE ref = ?', hit.ref)[0];
      const media = existing ?? (await addMedia(hit.ref, { kind: a.kind }));
      const items = getItems(media.id);
      let scope = items.filter((i) => isAired(i) && (isMovieMedia(media) || i.season >= 1));
      if (Array.isArray(a.seasons) && a.seasons.length) scope = scope.filter((i) => a.seasons.includes(i.season));
      if (Array.isArray(a.episodes) && a.episodes.length) scope = scope.filter((i) => a.episodes.includes(i.episode));
      const target = { media, items, wanted: new Set(scope.map((i) => i.id)), profile: { ...settings().defaultProfile, ...profileFrom(a) } };
      const { releases } = await searchReleases(buildQueries(target));
      const ev = evaluate(releases, target, new Set());
      if (!existing) await removeMedia(media.id, false); // looking must not leave anything behind
      const brief = (c: (typeof ev.accepted)[number]) => ({
        release: c.release.title, covers: coversText(media, items, c.covers), size_gb: Math.round((c.release.size / GB) * 10) / 10,
        seeders: c.release.seeders, ...(c.misses.length ? { misses: c.misses } : {}),
      });
      return { title: media.title, results_found: ev.found, fitting: ev.accepted.slice(0, 8).map(brief), close_but_not_fitting: ev.near.slice(0, 5).map(brief) };
    },
  },
  set_defaults: {
    description: 'Change standing preferences used for future requests: default quality profile and default subtitle languages.',
    parameters: { type: 'object', properties: { ...PROFILE_PROPS, subtitles: STR_LIST } },
    run: (a) => {
      const p = profileFrom(a);
      const s = saveSettings({
        ...(Object.keys(p).length ? { defaultProfile: { ...settings().defaultProfile, ...p } } : {}),
        ...(a.subtitles ? { subtitleLangs: normLangs(a.subtitles) } : {}),
      });
      changed('status');
      return { default_profile: s.defaultProfile, default_subtitles: s.subtitleLangs };
    },
  },
};

const TOOLS: Tool[] = Object.entries(HANDLERS).map(([name, h]) => ({ name, description: h.description, parameters: h.parameters as Tool['parameters'] }));
const MAX_STEPS = 12;
const KEEP_MESSAGES = 60;

const inFlight = new Map<string, Promise<unknown>>();

export interface ChatReply { sessionId: string; reply: string; jobIds: number[] }

export function chatHistory(sessionId: string) {
  return all<{ role: string; text: string; ts: number; job_ids: string | null }>(
    'SELECT role, text, ts, job_ids FROM chat_messages WHERE session_id = ? ORDER BY id', sessionId,
  ).map((m) => ({ role: m.role, text: m.text, ts: m.ts, ...(m.job_ids ? { jobIds: parseJson<number[]>(m.job_ids, []) } : {}) }));
}

export function clearChat(sessionId: string): void {
  run('DELETE FROM chat_messages WHERE session_id = ?', sessionId);
  run('DELETE FROM chat_context WHERE session_id = ?', sessionId);
  changed('chat');
}

/** Drop the oldest turns once the conversation gets long, always cutting at a user message. */
function trim(messages: Message[]): Message[] {
  if (messages.length <= KEEP_MESSAGES) return messages;
  let start = messages.length - KEEP_MESSAGES;
  while (start < messages.length && messages[start]!.role !== 'user') start++;
  return messages.slice(start);
}

async function runTurn(sessionId: string, text: string): Promise<ChatReply> {
  const s = settings();
  const stored = get<{ messages: string }>('SELECT messages FROM chat_context WHERE session_id = ?', sessionId);
  const messages: Message[] = [...parseJson<Message[]>(stored?.messages, []), { role: 'user', content: text, timestamp: now() }];
  const ctx: Ctx = { sessionId, jobIds: new Set(), turn: ++turnCounter };
  run('INSERT INTO chat_messages (session_id, role, text, ts) VALUES (?, ?, ?, ?)', sessionId, 'user', text, now());
  const today = new Date().toISOString().slice(0, 10);
  const context: Context = { systemPrompt: `${SYSTEM}\n\nToday is ${today}.`, messages, tools: TOOLS };
  let reply = '';
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      chatStep(sessionId, step === 0 ? 'Thinking' : 'Working out what to tell you');
      const msg = await complete(s, context);
      messages.push(msg);
      const said = msg.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('').trim();
      const calls = msg.content.filter((b) => b.type === 'toolCall') as { id: string; name: string; arguments: Record<string, any> }[];
      if (msg.stopReason !== 'toolUse' || !calls.length) {
        reply = said || 'Done.';
        if (msg.stopReason === 'length') reply += '\n\n(The reply was cut short.)';
        break;
      }
      const results = await Promise.all(calls.map(async (call) => {
        const h = HANDLERS[call.name];
        try {
          if (!h) throw new Error(`unknown tool ${call.name}`);
          return { call, out: await h.run(call.arguments && typeof call.arguments === 'object' ? call.arguments : {}, ctx), isError: false };
        } catch (e) {
          return { call, out: { error: errMsg(e) }, isError: true };
        }
      }));
      for (const r of results) {
        messages.push({
          role: 'toolResult', toolCallId: r.call.id, toolName: r.call.name,
          content: [{ type: 'text', text: JSON.stringify(r.out) }], isError: r.isError, timestamp: now(),
        });
      }
      if (step === MAX_STEPS - 1) reply = said || 'That took more steps than expected; tell me how to continue.';
    }
  } catch (e) {
    // A failed turn must leave the conversation usable: forget this message.
    run('DELETE FROM chat_messages WHERE id = (SELECT MAX(id) FROM chat_messages WHERE session_id = ? AND role = ?)', sessionId, 'user');
    throw e;
  }
  const jobIds = [...ctx.jobIds];
  run('INSERT OR REPLACE INTO chat_context (session_id, messages, updated_at) VALUES (?, ?, ?)', sessionId, JSON.stringify(trim(messages)), now());
  run('INSERT INTO chat_messages (session_id, role, text, ts, job_ids) VALUES (?, ?, ?, ?, ?)', sessionId, 'assistant', reply, now(), jobIds.length ? JSON.stringify(jobIds) : null);
  changed('chat');
  return { sessionId, reply, jobIds };
}

/** One user message in, one reply out. Messages in the same conversation are handled one at a time. */
export function chat(sessionId: string | undefined, text: string): Promise<ChatReply> {
  const id = sessionId || 'main';
  const prev = inFlight.get(id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => runTurn(id, text));
  inFlight.set(id, next);
  void next.finally(() => { if (inFlight.get(id) === next) inFlight.delete(id); }).catch(() => {});
  return next;
}

export type { JobRow };
export { pad2 };
