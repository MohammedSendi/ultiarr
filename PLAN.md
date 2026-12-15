# ultiarr plan

A standalone, AI-managed replacement for Sonarr + Radarr (and Bazarr) that can also run beside them without conflicts.

Status: plan only. Nothing here is implemented by this document.

## 1. Principles

- **Standalone first.** One `docker compose up` gives a working app with its own library, indexer search, torrent client and settings UI. Sonarr/Radarr are optional peers, never dependencies.
- **AI decides intent, code enforces rules.** The LLM turns a request into structured criteria and explains choices. Filtering, episode verification, file checks, moves and deletes are deterministic code, so a bad model answer cannot grab or delete the wrong thing.
- **Hands-off by default.** The agent carries every request from search to a verified file in the library (and its subtitles) without being asked again. You hear from it when the job is done or when it truly cannot be done.
- **Choose, don't ask.** The agent picks the best release itself. It asks only when nothing satisfies what you specifically asked for; then it offers the closest alternatives and says what each one misses.
- **Three media types, all first-class:** movies, TV shows and anime.
- **Everything configurable in the UI**, each integration with a Test button. No hand-edited config files.

## 2. Metadata provider (research result)

Recommendation: **TMDB as the primary source, TVmaze as an episode cross-check, TheTVDB optional.**

| Provider | Covers | Cost | Why / why not |
|---|---|---|---|
| **TMDB** (primary) | Movies + TV | Free for non-commercial use with attribution | One API for both media types, well documented, returns IMDb/TVDB ids for each title (needed for Sonarr sync), has "episode groups" for alternate orders (DVD, absolute). It is what Radarr already uses. |
| **TVmaze** (cross-check) | TV only | Free | Used to confirm episode counts and air dates when TMDB looks incomplete or disagrees with what indexers offer. |
| **TheTVDB** (optional) | TV, some movies | Paid licence, or each user buys a subscription PIN (about $12/year per third-party listings, unconfirmed) | It is what Sonarr uses, so its numbering matches Sonarr exactly. Worth enabling only if you already have a PIN. |

Caveats from the research:
- I found no measured, side-by-side accuracy comparison. The recommendation rests on coverage, licensing and API features, not a benchmark.
- TMDB has no absolute episode number per episode. Absolute order exists only as an episode group, and some shows have none. Anime therefore needs a mapping layer: the community anime-lists project (AniDB ↔ TVDB ↔ TMDB) plus TheXEM for scene numbering.
- TMDB rate-limit figures online conflict. The client will be conservative, cached, and honour 429 responses.

Design consequence: metadata sits behind one interface (`search`, `show`, `episodes`, `external_ids`) with the provider selectable in settings. All results are cached locally so the library works when a provider is down.

## 3. Features

### 3.1 AI agent (chat)
- Natural-language requests: one title, a season, a whole show.
- **Lists:** paste or upload a list of any length mixing movies, TV shows and anime. Each line is identified against metadata (type detected automatically), becomes its own job, and inherits the criteria given for the list unless a line overrides them. One summary at the end: done, in progress, could not find.
- Per-request criteria: resolution, approximate size per episode or movie, required strings, forbidden strings, release group, codec, audio language, subtitle languages.
- Status questions: "what is downloading", "why is X stuck", "what is missing from season 3".
- Can act on downloads: pause, resume, re-search, replace a bad release, remove.
- Decides on its own among releases that meet the criteria. Only if none meets them (for example no 1080p under the size you gave, or the required string never appears) does it stop that one item and offer 2 to 5 closest alternatives, each labelled with what it misses. Other items in a list keep going meanwhile.
- An ambiguous title (two shows with the same name) is resolved by year, popularity and context first; it asks only if that still leaves a real tie.
- LLM providers and models are listed from `@earendil-works/pi-ai` (Node helper beside the Python backend). No hand-kept provider list.

### 3.1a Autonomous job pipeline
Every requested item runs through the same stages without supervision:

1. Identify (metadata match, media type, episode list)
2. Search indexers and score releases
3. Pre-download check of the torrent's file list
4. Add to the torrent client and monitor health
5. Post-download verification of the real files
6. Import into the right library folder, rename
7. Fetch and verify subtitles, if requested
8. Clean up the torrent and leftover download files, per the seeding rules
9. Record the result and report

A failure at any stage is handled by the agent, not by you: a bad or dead release is blocklisted and the next best one is tried; a failed subtitle falls through to the next provider. It gives up on an item only after the configured number of attempts, and says why.

### 3.2 Search and selection
- Indexers through Prowlarr or Jackett (Torznab), searched in parallel with a per-indexer timeout so one slow indexer cannot stall a search.
- Release-name parser: resolution, source, codec, group, season/episode, pack detection, language tags.
- Deterministic scoring against the criteria; hard filters first (must-have strings, size window, resolution), then ranking (seeders, size closeness, preferred groups).
- Saved quality profiles so common criteria need not be retyped.

### 3.2a Whole-series download in one go
- "Get all of X" is a single request and a single job, whatever the number of seasons.
- Search order: a complete-series pack first, then season packs, then single episodes, only for what is still missing.
- The agent picks the combination that covers every episode in the metadata list within your criteria (size is judged per episode, so a 60 GB pack of 80 episodes is compared fairly).
- Every pack's file list is checked against the full episode list before grabbing, so a "Complete" pack missing a season or episodes is either rejected or topped up from other releases.
- Only the wanted files inside a pack are downloaded (extras, samples and duplicate episodes are deselected in the torrent client).
- Consistency preference: same resolution and, where possible, the same release group across seasons.
- Specials (season 0) are included only if asked for.
- For a show still airing: everything aired so far is fetched, and the show is then tracked for new episodes.
- One progress view per series: every season and episode with its state, and one report at the end.
- Works the same in lists ("all of these, complete").

### 3.3 Verification against the database
- Before grabbing: fetch the torrent's file list and check it against the metadata episode list. Catches missing episodes, wrong season, wrong show with a similar name, and samples.
- **Unwanted-file check, also before grabbing:** a release is rejected if it contains executables or scripts (`.exe`, `.msi`, `.bat`, `.cmd`, `.scr`, `.lnk`, `.js`, `.vbs`, `.ps1`), has no real video file, is archive-only or password-protected, or is a disc image when a plain video file was wanted. The blocked-extension list is editable in settings. Harmless extras (`.nfo`, `.txt`, images) are not a reason to reject; they are simply not downloaded and not imported.
- After download: re-check actual files, run `ffprobe` to confirm resolution, duration, audio and embedded subtitle languages match the claim.
- A season report shows each episode as present, downloading, missing or mismatched.

### 3.4 Torrent management
- qBittorrent first (already proven), with a client interface so Transmission and Deluge can follow.
- Health checks: stalled detection, zero seeders, slow beyond a threshold, tracker errors. Configurable action: wait, notify, or re-search and replace.
- After completion: import into the correct library folder automatically. Separate root folders for movies, TV and anime, with a naming template for each (`Show/Season 01/Show - S01E01.mkv`, `Movie (Year)/Movie (Year).mkv`).
- Then remove the torrent and its original download files, once the seeding rule (ratio or time, or none) is met. Default import is a hardlink, so seeding can continue with no extra disk space, and deleting the original afterwards costs nothing; across different disks it falls back to move.
- Category/tag `ultiarr` on everything it adds, so it only ever touches its own torrents.

### 3.5 Library and automation
- Own library database: shows, seasons, episodes, movies, files, history.
- **Tracking (download on release):** any show or movie you add can be tracked.
  - Tracked shows: the air schedule comes from metadata; each new episode is searched from its air time and retried on a schedule until a release meeting the profile appears, then goes through the normal pipeline (verify, import, subtitles, clean up).
  - Tracked movies: added before release and grabbed once a proper release exists. You choose what counts as released: in cinemas, digital, or physical. Digital is the default, which avoids cam copies.
  - Tracking scope per show: all episodes, future episodes only, specific seasons, or latest season.
  - Indexer RSS feeds are polled between scheduled searches so new releases are caught within minutes.
  - "Track this" works from chat and from lists ("add these and keep them up to date").
- Upgrade rule (optional): replace a file if a release closer to the profile appears.
- Scan of existing folders to adopt media already on disk.

### 3.5a Anime
- Own media type with its own root folder, naming template and quality profile.
- Absolute episode numbers (`Show - 137`) mapped to season/episode through the community anime-lists and TheXEM, so both numbering styles match the metadata.
- Parser understands fansub naming: `[Group] Title - 12 [1080p][HEVC]`, batch ranges, versions (`v2`), OVAs and specials.
- Criteria for dual audio, preferred group and embedded subtitle language.

### 3.6 Subtitles
- Per-profile language list (for example Arabic, English), with options for hearing-impaired and forced tracks.
- Order of preference: embedded track already in the file → hash-matched subtitle → release-name match → best-rated.
- Providers: OpenSubtitles.com REST API first (supports file-hash matching), SubDL second, behind a provider interface. Free OpenSubtitles quotas are small and have been changing, so downloads are cached and rationed, and the quota is visible in the UI.
- Optional timing fix with `ffsubsync` when a subtitle is not hash-matched.
- Saved next to the media file with the right language suffix so Plex/Jellyfin pick it up.
- **Verified without you checking:** the file must parse as a valid subtitle, its text must actually be in the requested language (language detection, so an "Arabic" upload that is really English is rejected), it must not be near-empty or an advert stub, and its timings must span the video's runtime. A failure tries the next candidate, then the next provider.
- If no acceptable subtitle exists yet (common for new releases), the item is kept on a retry schedule and filled in later, and shows as "subtitle pending" rather than done.

### 3.7 Sonarr / Radarr sync (optional)
- Read their libraries, queues and history so ultiarr never grabs something they have or are fetching.
- Three modes per instance: **read-only** (avoid conflicts), **hand-off** (ultiarr downloads, then tells Sonarr/Radarr to import and rescan), **mirror** (titles added in one appear in the other).
- Id mapping through TMDB external ids (TVDB for Sonarr, TMDB for Radarr).
- Separate download category, so their completed-download handling ignores ultiarr's torrents unless hand-off is on.

### 3.8 Settings and UI
- Web UI: chat, library, activity/queue, season reports, settings.
- Settings pages with Test buttons: LLM, indexers, torrent client, metadata, subtitles, Sonarr/Radarr, paths and naming, torrent rules, notifications.
- Notifications (webhook, Discord, Telegram) for grabbed, imported, failed, needs-a-choice.

### 3.8a Renaming and Jellyfin/Plex compatibility (core, not optional)
- **Naming presets** for Plex, Jellyfin and Emby, plus a custom template. Defaults follow what both servers match reliably:
  - `Movies/Title (Year)/Title (Year).mkv`
  - `TV/Show (Year)/Season 01/Show (Year) - S01E01 - Episode Title.mkv`
  - specials in `Season 00`, multi-episode files as `S01E01-E02`
- **Provider id in the folder name** (`{tmdb-12345}` for Plex, `[tmdbid-12345]` for Jellyfin) so the server matches the right title with no guessing. This prevents most wrong-match problems.
- **Anime** named by season/episode by default (what the servers expect), with absolute numbering as an option.
- **Subtitles named for the servers:** `Title.ar.srt`, with `.forced` and `.sdh` markers where they apply.
- **Editions and versions:** `{edition-Director's Cut}` for Plex, version suffixes for Jellyfin.
- **Illegal characters and long paths** cleaned up consistently on every file system.
- **Rename existing library** to the template, with a preview of every change before anything moves.
- **Targeted library refresh:** after each import, Plex/Jellyfin/Emby is told to scan just that folder, so new media appears within seconds.
- **File ownership and permissions** (user, group, umask) set in the UI, so the media server can always read what ultiarr writes. This is the most common breakage in Docker setups.
- **Playability preference (optional):** a profile switch to avoid formats your devices would have to transcode.

### 3.9 Sonarr/Radarr features to carry over

Must have (planned):
- **Calendar** of upcoming episodes and movie releases.
- **Wanted view:** missing items, and items below the profile's target quality.
- **Quality profiles with custom formats:** scored preferences (codec, HDR, audio, group, source) and a cutoff where upgrading stops.
- **Proper/repack handling:** replace a release when its fixed version appears.
- **Blocklist and failed-download handling:** never retry a release that failed; pick the next.
- **Delay rule:** optionally wait a set time after release for a better copy before grabbing.
- **Season packs vs single episodes:** prefer a pack for finished seasons, singles for airing ones.
- **Series types:** standard, daily (date-named shows), anime.
- **Specials and multi-episode files** handled in parsing and import.
- **History and activity log** for every grab, import, replacement and deletion.
- **Manual import** of a file or folder you already have.
- **Free-space check** before grabbing; recycle bin for replaced files.
- **Indexer priorities,** per-indexer minimum seeders, remote path mappings.
- **Login, API key and backups** of the database and settings.
- **System health page:** unreachable indexer, client or provider, low disk, expired key.

Worth adding (later stages):
- **Import lists:** follow a Trakt list, IMDb list, TMDB list or Plex watchlist and add new entries automatically.
- **Movie collections:** track a whole franchise and pick up new entries.
- **Request apps:** accept requests from Overseerr/Jellyseerr.
- **Metadata files:** `.nfo` and artwork for Kodi/Jellyfin.
- **Tags** to give groups of titles their own rules.
- **Usenet:** SABnzbd/NZBGet as download clients, Newznab indexers.
- **Multiple versions** of one title (1080p and 4K side by side).

Deliberately replaced rather than copied:
- Sonarr's and Radarr's profile, release-rule and custom-format screens are large. In ultiarr the same rules exist, but you can set them by telling the agent ("prefer x265, never cam, skip this group") as well as through the settings pages.

## 4. Architecture

- **Backend:** Python (FastAPI), SQLite, background workers for watcher, health monitor, importer and subtitle fetcher.
- **LLM helper:** Node process using `@earendil-works/pi-ai`, called by the backend.
- **Frontend:** single web app served by the backend, live updates over server-sent events.
- **Docker Compose:** ultiarr, plus optional bundled Prowlarr and qBittorrent auto-wired on first start. Pointing at existing services is a settings change.
- **Interfaces** for metadata, indexers, torrent clients and subtitle providers, so each can be swapped or added without touching the rest.

## 5. Build order

1. **Core:** new codebase (chat, search, criteria, file-list check, qBittorrent, Sonarr/Radarr read sync, watcher), settings UI with Test buttons.
2. **Metadata layer:** TMDB provider, TVmaze cross-check, local cache, season reports, anime mapping. Whole-series download (complete pack, season packs, singles to fill gaps).
3. **Library and import:** library database, folder scan, Plex/Jellyfin naming presets with provider ids, permissions, targeted server refresh, hardlink/move, post-download `ffprobe` verification. Tracking of shows and movies with download on release.
4. **Torrent management:** health monitor, replace-on-failure, seeding rules, delete after import.
5. **Lists and fallback choices:** bulk list jobs, the nothing-matched alternatives flow, saved quality profiles. Anime parsing and numbering.
6. **Subtitles:** providers, language profiles, hash matching, optional sync.
7. **Sync modes:** hand-off and mirror for Sonarr/Radarr.
8. **Parity features:** calendar, wanted view, custom formats, delay rule, rename-existing with preview, backups, health page.
9. **Extras:** import lists, collections, request apps, notifications, usenet, more torrent clients, TheTVDB provider.

Each stage ends with a live run against real services on this machine, not only tests against fakes.

## 6. Defaults I will use unless told otherwise

- **Fresh start:** written from scratch from this plan. Nothing from the earlier build is reused.
- **Library folders:** ultiarr gets its own movies, TV and anime root folders, set in the UI. Sharing Sonarr/Radarr folders stays possible through hand-off mode.
- **Subtitles:** no default language; fetched only for the languages you name in a request or a profile.
- **TheTVDB:** off. TMDB plus TVmaze only.
- **Seeding rule before cleanup:** none by default (import, then remove), changeable in settings.

## Sources

- TheTVDB API licensing: https://thetvdb.com/api-information , https://support.thetvdb.com/kb/faq.php?id=62 , https://apis.io/plans/tvdb/tvdb-plans-pricing/
- TMDB terms and FAQ: https://themoviedb.org/api-terms-of-use , https://developer.themoviedb.org/docs/faq
- TMDB absolute order / episode groups: https://www.filebot.net/forums/viewtopic.php?p=64982 , https://forums.plex.tv/t/themoviedb-episode-groups-api/398708
- Sonarr metadata (Skyhook/TVDB) and XEM: https://wiki.servarr.com/sonarr/faq , https://wiki.servarr.com/sonarr/xem-guide
- Anime id mapping: https://github.com/fuzeman/anime-lists , https://github.com/Kometa-Team/Anime-IDs
- OpenSubtitles API: https://opensubtitles.tawk.help/article/about-the-api , https://apidog.com/blog/opensubtitles-api
- SubDL provider: https://github.com/LavX/bazarr-provider-catalog
- General API comparison: https://zuplo.com/learning-center/best-movie-api-imdb-vs-omdb-vs-tmdb
