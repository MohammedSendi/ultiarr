// Copied from docs/API.md. Keep in sync with that file; do not add fields here.

export type Kind = 'movie' | 'show' | 'anime';

export interface Profile {
  resolutions?: number[];
  targetGb?: number;
  minGb?: number;
  maxGb?: number;
  codec?: 'hevc' | 'avc' | 'av1';
  mustContain?: string[];
  mustNotContain?: string[];
  prefer?: string[];
  minSeeders?: number;
}

export interface Counts {
  total: number;
  available: number;
  downloading: number;
  wanted: number;
  missing: number;
  unaired: number;
}

export interface MediaSummary {
  id: number;
  kind: Kind;
  title: string;
  year: number | null;
  poster: string | null;
  status: 'continuing' | 'ended' | 'released' | 'upcoming' | null;
  tracked: boolean;
  subtitleLangs: string[];
  counts: Counts;
  addedAt: number;
}

export type ItemState = 'unaired' | 'missing' | 'wanted' | 'downloading' | 'available';

export interface Subtitle {
  lang: string;
  source: 'embedded' | 'bundled' | 'downloaded';
  state: 'ok' | 'pending';
}

export interface Item {
  id: number;
  season: number;
  episode: number;
  absolute: number | null;
  title: string | null;
  airDate: string | null;
  state: ItemState;
  file: { path: string; size: number; resolution: number | null; codec: string | null } | null;
  subtitles: Subtitle[];
}

export interface MediaDetail extends MediaSummary {
  overview: string | null;
  ids: { tmdb?: number; imdb?: string; tvdb?: number; tvmaze?: number };
  profile: Profile;
  trackScope: 'all' | 'future';
  path: string | null;
  seasons: { season: number; items: Item[] }[];
  jobs: Job[];
  downloads: Download[];
}

export type JobState = 'active' | 'needs_choice' | 'needs_approval' | 'done' | 'failed' | 'cancelled';
export type JobStage = 'search' | 'download' | 'verify' | 'import' | 'subtitles' | 'done';

export interface Job {
  id: number;
  mediaId: number;
  title: string;
  kind: Kind;
  poster: string | null;
  scope: string;
  state: JobState;
  stage: JobStage;
  message: string;
  progress: Counts;
  options?: JobOption[];
  proposal?: JobProposal;
  auto?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Torrents suggested for a request, waiting for the user's OK. */
export interface ProposedTorrent {
  id: string;
  release: string;
  covers: string;
  sizeGb: number;
  seeders: number;
  resolution: number | null;
  indexer: string | null;
  misses?: string[];
  notes?: string[];
  episodes?: number;
}
export interface JobProposal {
  picks: ProposedTorrent[];
  totalGb: number;
  reason: string | null;
  warning?: string | null;
  missing: string | null;
  others: ProposedTorrent[];
}
export interface JobOption {
  id: string;
  release: string;
  covers: string;
  sizeGb: number;
  seeders: number;
  misses: string[];
}

export type DownloadState =
  | 'checking'
  | 'downloading'
  | 'stalled'
  | 'paused'
  | 'importing'
  | 'seeding'
  | 'imported'
  | 'failed';

export interface Download {
  id: number;
  mediaId: number;
  mediaTitle: string;
  name: string;
  covers: string;
  state: DownloadState;
  progress: number;
  size: number;
  speed: number;
  eta: number | null;
  seeders: number | null;
  message: string | null;
  addedAt: number;
}

export type ActivityKind =
  | 'search'
  | 'grab'
  | 'reject'
  | 'import'
  | 'subtitle'
  | 'cleanup'
  | 'track'
  | 'error'
  | 'info';

export interface Activity {
  id: number;
  ts: number;
  kind: ActivityKind;
  mediaId: number | null;
  text: string;
}

export interface ServiceCheck {
  ok: boolean;
  configured: boolean;
  message: string;
}

// Live updates
export type ChangedWhat = 'jobs' | 'downloads' | 'library' | 'status' | 'chat';
export interface ChangedEvent {
  what: ChangedWhat[];
}
export interface ChatStepEvent {
  sessionId: string;
  step: string;
}

// Chat
export interface ChatReply {
  sessionId: string;
  reply: string;
  jobIds: number[];
}
export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  ts: number;
  jobIds?: number[];
}

// Requests without the chat
export interface LookupResult {
  ref: string;
  kind: Kind;
  title: string;
  year: number | null;
  poster: string | null;
  overview: string | null;
  inLibrary: number | null;
}

export interface RequestItem {
  ref?: string;
  title?: string;
  year?: number;
  kind?: Kind;
  seasons?: number[];
  episodes?: number[];
  track?: boolean;
  subtitles?: string[];
  profile?: Profile;
  auto?: boolean;
}

export interface RequestResult {
  title: string;
  ok: boolean;
  jobId?: number;
  mediaId?: number;
  message: string;
}

export interface LibraryPatch {
  tracked?: boolean;
  trackScope?: 'all' | 'future';
  subtitleLangs?: string[];
  profile?: Profile;
}

export interface CalendarItem {
  date: string;
  mediaId: number;
  title: string;
  kind: Kind;
  poster: string | null;
  season: number;
  episode: number;
  episodeTitle: string | null;
  state: ItemState;
}

// Status and settings
export type ServiceName =
  | 'llm'
  | 'indexers'
  | 'torrent'
  | 'metadata'
  | 'subtitles'
  | 'library'
  | 'plex'
  | 'jellyfin'
  | 'sonarr'
  | 'radarr';

export interface SetupStep {
  step: string;
  done: boolean;
  message: string;
}

export interface Status {
  services: Record<ServiceName, ServiceCheck>;
  ready: { search: boolean; chat: boolean; download: boolean; library: boolean };
  setup: SetupStep[];
}

export interface Settings {
  values: Record<string, unknown>;
  secretsSet: Record<string, boolean>;
  llmKeysSet: string[];
}

export interface LlmProvider {
  id: string;
  name: string;
  local: boolean;
  needsKey: boolean;
  keyUrl?: string;
  popular: boolean;
}

export interface LlmModel {
  id: string;
  name: string;
  reasoning: boolean;
}

export interface LlmModelsReply {
  ok: boolean;
  message: string;
  models: LlmModel[];
}

export interface Indexer {
  id: number;
  name: string;
  enabled: boolean;
}

export interface SiteField {
  name: string;
  label: string;
  type: 'text' | 'password' | 'checkbox' | 'select';
  help: string | null;
  value: unknown;
  options?: { value: unknown; name: string }[];
}
export interface AvailableIndexer {
  name: string;
  description: string | null;
  language: string | null;
  privacy: 'public' | 'semiPrivate' | 'private';
  video: boolean;
  captcha: boolean;
  fields: SiteField[];
  added: boolean;
}

export interface IndexersReply {
  indexers: Indexer[];
  available: AvailableIndexer[];
  error?: string;
}

export interface IndexerAddResult {
  name: string;
  ok: boolean;
  message: string;
}
