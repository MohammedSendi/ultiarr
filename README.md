# ultiarr

Ask for movies, TV shows or anime in plain words. ultiarr finds them, checks what is inside before downloading, downloads, verifies the video, files it in your library with Jellyfin/Plex-friendly names, fetches and checks subtitles, and cleans up. An AI model makes the decisions a person would make by hand: which torrents to take, which file is which episode, whether the finished video is the real thing. It shows you its plan and waits for your OK unless you ask for automatic downloading.

## Start

```
docker compose up -d
```

Open http://localhost:8787. Search (Prowlarr) and the torrent client (qBittorrent) are included and connect themselves on first start, with a starter set of public search sites. The one thing to do by hand is choose an AI model under **Settings → AI model** (any provider, or a local Ollama / LM Studio). Until then everything except chat works: add titles from **Library → Add**.

Optional variables, in the shell or a `.env` file:

| Variable | Default | Meaning |
|---|---|---|
| `DATA_DIR` | `./data` | Downloads and the library. Holds `downloads/` and `media/{movies,tv,anime}`. Point Jellyfin/Plex at `DATA_DIR/media`. |
| `PUID` / `PGID` | `1000` | Owner of the files |
| `TZ` | `Etc/UTC` | Time zone |
| `ULTIARR_PORT` | `8787` | Port of the web UI |

Logins for the bundled apps are generated on first start and written to `stack/credentials.txt`.

## On a home server with Sonarr and Radarr

ultiarr works next to them or instead of them.

1. In `docker-compose.yml`, give the `ultiarr` service your media folders at the same path Sonarr and Radarr see them at (there are commented example lines). If Sonarr shows a series at `/tv/Severance`, ultiarr must be able to open `/tv/Severance` too.
2. Under **Settings → Sonarr and Radarr** enter their addresses and API keys, save, and press **Sync now**.

Every series and movie they manage then shows up in ultiarr's library with the files they already have, and stays in step (every 10 minutes). From there you can ask for subtitles, for missing episodes, or for a better copy of something; whatever ultiarr downloads goes into the title's existing folder and Sonarr/Radarr are told to rescan it. Nothing is ever changed or deleted in Sonarr/Radarr themselves, and ultiarr never downloads what they already have or are downloading.

Subtitles come from Sub-Scene first (no account needed), then from OpenSubtitles/SubDL if you add keys. They are saved next to the video (`Name.ar.srt`), which Jellyfin and Plex pick up.

## What you can say

- "Get Severance, the whole show, 1080p, under 3 GB an episode, with Arabic subtitles, and keep it up to date"
- "Dune 2021, Oppenheimer and Frieren, 4K if you can"
- "Only season 2 of Dark, x265, nothing from YIFY"
- "What's downloading?" · "Why is Dark stuck?" · "Replace that download"
- "What's missing from The Expanse?" · "Get the missing episodes of season 3"
- "Get Arabic subtitles for Sintel" · "The subtitles for episode 5 are out of sync, get different ones"
- "Episode 3 is broken, get another copy" · "Delete season 1" · "Sync with Sonarr"

## Layout

- `server/` Node 22 + TypeScript: metadata, search, release choice, file checks, qBittorrent, import, subtitles, chat agent, HTTP API
- `web/` React UI
- `docs/API.md` the contract between them
- `PLAN.md` the full feature plan and what is still to come

Development: `cd server && npm i && npm run dev`, and `cd web && npm i && npm run dev`. Tests: `cd server && npm test`.
