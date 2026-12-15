import type { ActivityKind, DownloadState, ItemState, Job, JobStage, Kind, MediaSummary, ServiceName } from '../api/types';

export type Tone = 'neutral' | 'ok' | 'warn' | 'err' | 'accent' | 'info';

export const KIND_LABEL: Record<Kind, string> = { movie: 'Movie', show: 'TV show', anime: 'Anime' };

export const STAGES: { id: JobStage; short: string; long: string }[] = [
  { id: 'search', short: 'Find', long: 'Looking for a release' },
  { id: 'download', short: 'Download', long: 'Downloading' },
  { id: 'verify', short: 'Check', long: 'Checking files' },
  { id: 'import', short: 'Move', long: 'Moving to your library' },
  { id: 'subtitles', short: 'Subtitles', long: 'Getting subtitles' },
  { id: 'done', short: 'Done', long: 'Done' },
];

export function jobStateLabel(job: Job): { text: string; tone: Tone } {
  switch (job.state) {
    case 'needs_choice':
      return { text: 'Needs your choice', tone: 'warn' };
    case 'needs_approval':
      return { text: 'Waiting for your OK', tone: 'warn' };
    case 'done':
      return { text: 'Done', tone: 'ok' };
    case 'failed':
      return { text: 'Could not finish', tone: 'err' };
    case 'cancelled':
      return { text: 'Cancelled', tone: 'neutral' };
    default:
      return { text: STAGES.find((s) => s.id === job.stage)?.long ?? 'Working', tone: 'accent' };
  }
}

export const ITEM_STATE: Record<ItemState, { text: string; tone: Tone }> = {
  available: { text: 'In library', tone: 'ok' },
  downloading: { text: 'Downloading', tone: 'accent' },
  wanted: { text: 'Looking', tone: 'info' },
  missing: { text: 'Missing', tone: 'warn' },
  unaired: { text: 'Not out yet', tone: 'neutral' },
};

export const DOWNLOAD_STATE: Record<DownloadState, { text: string; tone: Tone }> = {
  checking: { text: 'Checking', tone: 'info' },
  downloading: { text: 'Downloading', tone: 'accent' },
  stalled: { text: 'Stuck', tone: 'warn' },
  paused: { text: 'Paused', tone: 'neutral' },
  importing: { text: 'Moving to library', tone: 'info' },
  seeding: { text: 'Sharing', tone: 'neutral' },
  imported: { text: 'In library', tone: 'ok' },
  failed: { text: 'Failed', tone: 'err' },
};

export const ACTIVITY_KIND: Record<ActivityKind, { text: string; tone: Tone }> = {
  search: { text: 'Searched', tone: 'info' },
  grab: { text: 'Download started', tone: 'accent' },
  reject: { text: 'Skipped', tone: 'neutral' },
  import: { text: 'Added to library', tone: 'ok' },
  subtitle: { text: 'Subtitles', tone: 'info' },
  cleanup: { text: 'Tidied up', tone: 'neutral' },
  track: { text: 'Tracking', tone: 'accent' },
  error: { text: 'Problem', tone: 'err' },
  info: { text: 'Note', tone: 'neutral' },
};

export const MEDIA_STATUS: Record<NonNullable<MediaSummary['status']>, string> = {
  continuing: 'Still airing',
  ended: 'Ended',
  released: 'Released',
  upcoming: 'Coming soon',
};

export const SERVICE: Record<ServiceName, { name: string; section: string; optional: boolean }> = {
  llm: { name: 'AI model', section: 'ai-model', optional: false },
  indexers: { name: 'Search sites', section: 'indexers', optional: false },
  torrent: { name: 'Download client', section: 'torrent-client', optional: false },
  library: { name: 'Library folders', section: 'library', optional: false },
  metadata: { name: 'Title information', section: 'metadata', optional: false },
  subtitles: { name: 'Subtitles', section: 'subtitles', optional: false },
  plex: { name: 'Plex', section: 'media-servers', optional: true },
  jellyfin: { name: 'Jellyfin', section: 'media-servers', optional: true },
  sonarr: { name: 'Sonarr', section: 'sonarr-radarr', optional: true },
  radarr: { name: 'Radarr', section: 'sonarr-radarr', optional: true },
};
export const SERVICE_ORDER: ServiceName[] = ['llm', 'indexers', 'torrent', 'library', 'metadata', 'subtitles', 'plex', 'jellyfin', 'sonarr', 'radarr'];

/** The API gives setup steps as free text ids; map what we can recognise to a settings section. */
export function setupStepSection(step: string): { section: string; title: string } {
  const s = step.toLowerCase();
  if (s in SERVICE) {
    const svc = SERVICE[s as ServiceName];
    return { section: svc.section, title: svc.name };
  }
  if (/llm|model|\bai\b|chat/.test(s)) return { section: 'ai-model', title: 'AI model' };
  if (/index|search|prowlarr|torznab|jackett/.test(s)) return { section: 'indexers', title: 'Search sites' };
  if (/torrent|qbit|client|download/.test(s)) return { section: 'torrent-client', title: 'Download client' };
  if (/librar|folder|dir|path/.test(s)) return { section: 'library', title: 'Library folders' };
  if (/subtitle/.test(s)) return { section: 'subtitles', title: 'Subtitles' };
  if (/metadata|tmdb/.test(s)) return { section: 'metadata', title: 'Title information' };
  if (/plex|jellyfin/.test(s)) return { section: 'media-servers', title: 'Media servers' };
  if (/sonarr|radarr/.test(s)) return { section: 'sonarr-radarr', title: 'Sonarr / Radarr' };
  return { section: '', title: step };
}

export function countsLabel(kind: Kind, c: { total: number; available: number; downloading: number; unaired: number }): string {
  if (kind === 'movie') {
    if (c.available >= 1) return 'In library';
    if (c.downloading >= 1) return 'Downloading';
    if (c.unaired >= 1) return 'Not out yet';
    return 'Not in library';
  }
  return `${c.available}/${c.total}`;
}
