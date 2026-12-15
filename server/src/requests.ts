/** One entry point for "get me this", used by both the chat agent and the web UI. */
import { cleanProfile, mergeProfile, settings, type Profile } from './config.js';
import { addMedia, getItems, getMedia, isAired, isMovieMedia, normLangs, updateMedia } from './library.js';
import * as metadata from './metadata/index.js';
import type { Kind } from './metadata/index.js';
import { all } from './db.js';
import { cancelJob, createJob, getJob, searchJob } from './pipeline.js';
import { coversText } from './select.js';
import { errMsg, withTimeout } from './util.js';

export interface RequestItem {
  ref?: string;
  title?: string;
  year?: number;
  kind?: Kind;
  seasons?: number[];
  episodes?: number[];
  track?: boolean;
  onlyNew?: boolean;         // track without fetching what already aired
  subtitles?: string[];
  profile?: Profile;
  auto?: boolean;            // download without waiting for approval
}

export interface RequestResult { title: string; ok: boolean; jobId?: number; mediaId?: number; message: string; state?: string }

export async function requestMedia(req: RequestItem, waitMs = 75_000): Promise<RequestResult> {
  const asked = req.title ?? req.ref ?? 'that title';
  try {
    let ref = req.ref;
    if (!ref) {
      if (!req.title?.trim()) return { title: asked, ok: false, message: 'No title given' };
      const hit = await metadata.resolve(req.title, req.year, req.kind);
      if (!hit) return { title: asked, ok: false, message: `I couldn't find a title called "${req.title}". Check the spelling or add the year.` };
      ref = hit.ref;
    }
    const profile = req.profile && Object.keys(cleanProfile(req.profile)).length ? cleanProfile(req.profile) : undefined;
    let media = await addMedia(ref, {
      kind: req.kind,
      ...(profile ? { profile } : {}),
      ...(req.subtitles ? { subtitleLangs: normLangs(req.subtitles) } : {}),
    });
    const movie = isMovieMedia(media);
    const items = getItems(media.id);
    let scope = items.filter((i) => (movie ? true : i.season >= 1));
    if (!movie && req.seasons?.length) {
      const set = new Set(req.seasons);
      scope = scope.filter((i) => set.has(i.season));
      if (req.episodes?.length && req.seasons.length === 1) {
        const eps = new Set(req.episodes);
        scope = scope.filter((i) => eps.has(i.episode));
      }
      if (!scope.length) return { title: media.title, ok: false, mediaId: media.id, message: `${media.title} has no such season or episode.` };
    }
    const wholeSeries = !movie && !req.seasons?.length;
    const aired = scope.filter(isAired);
    const unaired = scope.length - aired.length;
    // Something not out yet can only be fetched by waiting for it, so track it without being asked.
    const track = req.track ?? (wholeSeries || movie ? aired.length === 0 && unaired > 0 : false);
    if (track || req.track === false) {
      updateMedia(media.id, { tracked: track, ...(track ? { trackScope: req.onlyNew ? 'future' : wholeSeries ? 'all' : 'future' } : {}) });
      media = getMedia(media.id)!;
    }
    const tracking = track ? (movie ? ' It will download when it is released.' : ' New episodes will download as they air.') : '';
    if (req.onlyNew) return { title: media.title, ok: true, mediaId: media.id, message: `Tracking ${media.title}.${tracking}`.trim() };

    const missing = aired.filter((i) => !i.file_path);
    if (!aired.length) {
      const when = scope.map((i) => i.air_date).filter(Boolean).sort()[0];
      return { title: media.title, ok: true, mediaId: media.id, message: `${media.title} is not out yet${when ? ` (expected ${when})` : ''}.${tracking}` };
    }
    if (!missing.length) return { title: media.title, ok: true, mediaId: media.id, message: `Already in your library.${tracking}` };

    // A new request for the same title replaces suggestions that were still waiting for an answer.
    for (const old of all<{ id: number }>(`SELECT id FROM jobs WHERE media_id = ? AND state IN ('needs_approval', 'needs_choice')`, media.id)) await cancelJob(old.id);
    const job = createJob({
      media, itemIds: missing.map((i) => i.id),
      profile: mergeProfile(settings().defaultProfile, profile ?? cleanProfile(JSON.parse(media.profile))),
      scope: coversText(media, items, missing.map((i) => i.id)),
      ...(req.auto !== undefined ? { auto: !!req.auto } : {}),
    });
    if (!job) return { title: media.title, ok: true, mediaId: media.id, message: `Already in your library.${tracking}` };
    // Wait for the first search so the answer can say what actually happened.
    await withTimeout(searchJob(job.id), waitMs, undefined);
    const after = getJob(job.id)!;
    return { title: media.title, ok: after.state !== 'failed', jobId: job.id, mediaId: media.id, state: after.state, message: `${after.message}${tracking}` };
  } catch (e) {
    return { title: asked, ok: false, message: errMsg(e) };
  }
}
