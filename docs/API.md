# ultiarr HTTP API

The contract between the server (`server/`) and the web UI (`web/`). JSON everywhere, camelCase keys,
timestamps are Unix milliseconds, sizes are bytes unless the name ends in `Gb`. Errors are
`{ "error": "plain-language message" }` with a 4xx/5xx status.

## Shared types

```ts
type Kind = 'movie' | 'show' | 'anime';

interface Profile {                 // what a good release looks like; every field optional
  resolutions?: number[];          // accepted, e.g. [1080] or [2160, 1080]; empty = any
  targetGb?: number;               // approximate size per episode (or per movie)
  minGb?: number;
  maxGb?: number;
  codec?: 'hevc' | 'avc' | 'av1';
  mustContain?: string[];          // every string must be in the release name
  mustNotContain?: string[];
  prefer?: string[];               // soft preferences
  minSeeders?: number;
}

interface Counts { total: number; available: number; downloading: number; wanted: number; missing: number; unaired: number; }

interface MediaSummary {
  id: number; kind: Kind; title: string; year: number | null;
  poster: string | null;           // absolute image URL
  status: 'continuing' | 'ended' | 'released' | 'upcoming' | null;
  tracked: boolean;                // download new episodes / the movie on release
  subtitleLangs: string[];         // ISO 639-1 codes, e.g. ["ar","en"]
  counts: Counts;                  // movies: total is 1
  addedAt: number;
}

type ItemState = 'unaired' | 'missing' | 'wanted' | 'downloading' | 'available';
// missing = aired, not in library, nobody asked for it. wanted = asked for, being looked for.

interface Subtitle { lang: string; source: 'embedded' | 'bundled' | 'downloaded'; state: 'ok' | 'pending'; }

interface Item {                    // an episode, or the single item of a movie
  id: number; season: number; episode: number; absolute: number | null;
  title: string | null; airDate: string | null;   // YYYY-MM-DD
  state: ItemState;
  file: { path: string; size: number; resolution: number | null; codec: string | null } | null;
  subtitles: Subtitle[];
}

interface MediaDetail extends MediaSummary {
  overview: string | null;
  ids: { tmdb?: number; imdb?: string; tvdb?: number; tvmaze?: number };
  profile: Profile;
  trackScope: 'all' | 'future';
  path: string | null;              // library folder
  seasons: { season: number; items: Item[] }[];   // movies: one season 0 with one item
  jobs: Job[];
  downloads: Download[];
}

interface Job {                     // one requested thing, carried from search to library
  id: number; mediaId: number; title: string; kind: Kind; poster: string | null;
  scope: string;                    // human text: "Whole series", "Season 2", "S02E05", "Movie"
  state: 'active' | 'needs_choice' | 'done' | 'failed' | 'cancelled';
  stage: 'search' | 'download' | 'verify' | 'import' | 'subtitles' | 'done';
  message: string;                  // one line saying what is happening or why it stopped
  progress: Counts;
  options?: JobOption[];            // only when state is needs_choice
  createdAt: number; updatedAt: number;
}

interface JobOption {               // one way to loosen the request when nothing matched it
  id: string;
  misses: string[];                 // what would be given up, e.g. ["720p instead of 1080p"]. This is the headline.
  covers: string;                   // how much of what is missing this would get, e.g. "Season 1", "S02E03"
  release: string;                  // an example release name
  sizeGb: number;                   // size per episode (or of the movie) for that example
  seeders: number;
}
// Choosing an option applies to everything still missing in that job, not to a single release.

// Sonarr/Radarr sync. POST /api/arr/sync -> { sonarr, radarr, message } brings every series/movie they
// manage into the library with their existing files (also runs every 10 minutes when they are set up).
// POST /api/library/:id/subtitles { itemIds?, redo? } fetches subtitles now for a title's files; with
// `redo` the ones fetched before are deleted and different ones are chosen. The `subscene` setting makes
// Sub-Scene the first subtitle source.
// Who decides. With an AI model set up and the `aiManages` setting on (default), the model manages the
// download the way a person would by hand: it reads the raw search results and chooses the torrents
// (`proposal.reason` is its explanation, `notes` on a torrent is a departure from the request), reads the
// file list inside each torrent, checks the finished videos against what they really are, and decides
// whether a stuck download gets more time. Built-in rules are the fallback when no model answers.
// `Profile.notes` (free text) carries anything else the person said; the model reads it.
// The `extTo` setting adds EXT Torrents (ext.to) as an extra search source.
// Approval. Unless a request is automatic (RequestItem.auto, or the autoDownload setting; tracked titles
// are always automatic), a search ends in state 'needs_approval' with `proposal`, and nothing downloads
// until POST /api/jobs/:id/approve. Job also carries `auto: boolean`.
interface ProposedTorrent { id: string; release: string; covers: string; sizeGb: number; seeders: number; resolution: number | null; indexer: string | null }
interface JobProposal {
  picks: ProposedTorrent[];         // the suggested combination, in download order
  totalGb: number;
  reason: string | null;            // why this combination (from the AI model), if any
  warning: string | null;           // e.g. not enough disk space
  missing: string | null;           // what nothing fitting was found for
  others: ProposedTorrent[];        // other fitting torrents the plan could use instead
}
// POST /api/jobs/:id/approve { exclude?: string[] } -> Job     start the picks (minus excluded ids)
// POST /api/jobs/:id/plan    { ids: string[] }      -> Job     replace the picks with these (from picks/others)

interface Download {
  id: number; mediaId: number; mediaTitle: string; name: string; covers: string;
  state: 'checking' | 'downloading' | 'stalled' | 'paused' | 'importing' | 'seeding' | 'imported' | 'failed';
  progress: number;                 // 0..1
  size: number; speed: number;      // bytes, bytes/s
  eta: number | null;               // seconds
  seeders: number | null;
  message: string | null;
  addedAt: number;
}

interface Activity { id: number; ts: number; kind: 'search' | 'grab' | 'reject' | 'import' | 'subtitle' | 'cleanup' | 'track' | 'error' | 'info'; mediaId: number | null; text: string; }

interface ServiceCheck { ok: boolean; configured: boolean; message: string; }
```

## Live updates

`GET /api/stream` is a Server-Sent Events stream.

- `event: activity`, data: `Activity`. A new line for the activity feed.
- `event: changed`, data: `{ "what": ["jobs","downloads","library","status","chat"] }`. Refetch those lists.
- `event: chat`, data: `{ "sessionId": string, "step": string }`. What the agent is doing right now, shown under the pending message while `/api/chat` is in flight.

## Chat

- `POST /api/chat` `{ message: string, sessionId?: string }` → `{ sessionId, reply: string, jobIds: number[] }`.
  `reply` is Markdown (paragraphs, bold, lists, tables). Can take a minute. 502 with `error` if the model is not set up or fails.
- `GET /api/chat/:sessionId` → `{ messages: { role: 'user' | 'assistant'; text: string; ts: number; jobIds?: number[] }[] }`
- `DELETE /api/chat/:sessionId` → `{ ok: true }` (new conversation)

## Requests without the chat

- `GET /api/lookup?q=severance&kind=show` (`kind` optional) → `{ results: { ref: string; kind: Kind; title: string; year: number | null; poster: string | null; overview: string | null; inLibrary: number | null }[] }`
- `POST /api/request` `{ items: RequestItem[] }` → `{ results: { title: string; ok: boolean; jobId?: number; mediaId?: number; message: string }[] }`

```ts
interface RequestItem {
  ref?: string;                     // from /api/lookup; or give title (+ year, kind)
  title?: string; year?: number; kind?: Kind;
  seasons?: number[];               // shows: omit for the whole series
  episodes?: number[];              // with exactly one season
  track?: boolean;                  // keep downloading new episodes / wait for the movie's release
  subtitles?: string[];             // language codes
  profile?: Profile;                // omit to use the default profile from settings
}
```

## Library

- `GET /api/library?kind=&q=` → `{ items: MediaSummary[] }`
- `GET /api/library/:id` → `MediaDetail`
- `PATCH /api/library/:id` `{ tracked?, trackScope?, subtitleLangs?, profile? }` → `MediaDetail`
- `DELETE /api/library/:id?files=true|false` → `{ ok: true }`
- `POST /api/library/:id/search` `{ seasons?: number[], itemIds?: number[] }` → `{ jobId }` (get what is missing)
- `POST /api/library/:id/refresh` → `MediaDetail` (re-read metadata and files on disk)
- `GET /api/calendar?days=30` → `{ items: { date: string; mediaId: number; title: string; kind: Kind; poster: string | null; season: number; episode: number; episodeTitle: string | null; state: ItemState }[] }` covering 7 days back to `days` ahead, tracked titles only.

## Jobs and downloads

- `GET /api/jobs?state=open|all` (default `open`: active + needs_choice, plus anything finished in the last hour) → `{ jobs: Job[] }`
- `POST /api/jobs/:id/choose` `{ optionId: string }` → `Job`
- `POST /api/jobs/:id/retry` → `Job`
- `DELETE /api/jobs/:id` → `{ ok: true }` (cancel; removes its unfinished downloads)
- `GET /api/downloads` → `{ downloads: Download[]; error?: string }` (`error` when the torrent client is unreachable)
- `POST /api/downloads/:id/:action` with action `pause | resume | remove | replace` → `{ ok: true }`. `replace` blocklists the release and looks for another.
- `GET /api/activity?before=<id>&limit=100&mediaId=` → `{ items: Activity[] }` newest first.

## Status and settings

- `GET /api/status?force=true` → `{ services: Record<ServiceName, ServiceCheck>; ready: { search: boolean; chat: boolean; download: boolean; library: boolean }; setup: { step: string; done: boolean; message: string }[] }`
  `ServiceName` = `llm | indexers | torrent | metadata | subtitles | library | plex | jellyfin | sonarr | radarr`.
  `setup` is the first-run checklist, in order.
- `GET /api/settings` → `{ values: Record<string, unknown>; secretsSet: Record<string, boolean>; llmKeysSet: string[] }`. Secret fields come back as `""`; `secretsSet` says whether one is saved.
- `PUT /api/settings` `{ ...changedValues }` → same shape as GET. A secret sent as `""` is left unchanged, `null` clears it. `llmKey` (string) sets the key for the `llmProvider` in the same request.
- `POST /api/test/:service` `{ ...unsavedValues }` → `ServiceCheck`. Tests with the form's current values.
- `GET /api/llm/providers` → `{ providers: { id: string; name: string; local: boolean; needsKey: boolean; keyUrl?: string; popular: boolean }[] }` (from pi-ai, plus local servers).
- `POST /api/llm/models` `{ llmProvider, llmBaseUrl?, llmKey? }` → `{ ok: boolean; message: string; models: { id: string; name: string; reasoning: boolean }[] }`
- `GET /api/indexers` → `{ indexers: { id: number; name: string; enabled: boolean }[]; available: { name: string; description: string | null; language: string | null; added: boolean }[]; error?: string }`
- `POST /api/indexers` `{ names: string[] }` → `{ results: { name: string; ok: boolean; message: string }[] }` (slow: each site is tested)
- `DELETE /api/indexers/:id` → `{ ok: true }`

### Setting keys

| Group | Key | Type | Notes |
|---|---|---|---|
| AI model | `llmProvider` | string | provider id from `/api/llm/providers` |
| | `llmModel` | string | |
| | `llmBaseUrl` | string | local/custom servers only |
| | `llmReasoning` | `off\|minimal\|low\|medium\|high` | |
| Indexers | `indexerType` | `prowlarr\|torznab` | |
| | `indexerUrl` | string | |
| | `indexerApiKey` | secret | |
| Torrent client | `qbitUrl`, `qbitUsername` | string | |
| | `qbitPassword` | secret | |
| Library | `moviesDir`, `tvDir`, `animeDir`, `downloadsDir` | string | paths inside the container |
| | `namingPreset` | `plex\|jellyfin\|emby` | |
| | `animeNumbering` | `season\|absolute` | |
| | `importMode` | `hardlink\|copy\|move` | |
| Downloads | `removeAfterImport` | boolean | delete torrent + original files once imported and seeding rule met |
| | `seedRatio` | number | 0 = none |
| | `seedMinutes` | number | 0 = none |
| | `stalledMinutes` | number | replace a download with no progress for this long |
| | `maxAttempts` | number | releases tried per item before giving up |
| | `blockedExtensions` | string | comma separated |
| | `minFreeGb` | number | do not grab below this free space |
| Quality | `defaultProfile` | Profile | used when a request gives none |
| | `movieRelease` | `cinema\|digital\|physical` | when a tracked movie counts as released |
| Subtitles | `subtitleLangs` | string[] | default languages for new requests |
| | `subtitleHearingImpaired` | boolean | |
| | `opensubtitlesApiKey`, `opensubtitlesPassword`, `subdlApiKey` | secret | optional; a built-in provider works without keys |
| | `opensubtitlesUsername` | string | |
| Metadata | `tmdbApiKey` | secret | optional; built-in sources work without it |
| Media servers | `plexUrl`, `jellyfinUrl` | string | |
| | `plexToken`, `jellyfinApiKey` | secret | |
| Sonarr/Radarr | `sonarrUrl`, `radarrUrl` | string | |
| | `sonarrApiKey`, `radarrApiKey` | secret | |
| | `arrMode` | `readonly\|handoff` | |
| General | `checkIntervalMinutes` | number | how often tracked titles are checked |
