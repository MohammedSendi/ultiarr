import type { ServiceName } from '../api/types';

export type FieldDef =
  | { type: 'text'; key: string; label: string; help?: string; placeholder?: string }
  | { type: 'secret'; key: string; label: string; help?: string }
  | { type: 'number'; key: string; label: string; help?: string; min?: number; step?: number; suffix?: string }
  | { type: 'select'; key: string; label: string; help?: string; options: { value: string; label: string }[] }
  | { type: 'bool'; key: string; label: string; help?: string }
  | { type: 'langs'; key: string; label: string; help?: string };

export interface GroupDef {
  title?: string;
  note?: string;
  fields: FieldDef[];
  test?: { service: ServiceName; label: string };
  action?: 'arrSync';
}

export interface SectionDef {
  id: string;
  title: string; // matches the "Group" column in docs/API.md
  intro: string;
  custom?: 'ai' | 'indexers' | 'quality';
  groups: GroupDef[];
  services?: ServiceName[];
}

// Grouped exactly like the "Setting keys" table in docs/API.md.
export const SECTIONS: SectionDef[] = [
  {
    id: 'ai-model',
    title: 'AI model',
    intro: 'The model that understands what you ask for in chat. Any of these works; pick the one you have a key for.',
    custom: 'ai',
    services: ['llm'],
    groups: [],
  },
  {
    id: 'indexers',
    title: 'Indexers',
    intro: 'Where ultiarr searches for releases. It talks to an indexer manager (Prowlarr or Jackett), which knows the individual sites.',
    custom: 'indexers',
    services: ['indexers'],
    groups: [
      {
        fields: [
          {
            type: 'select',
            key: 'indexerType',
            label: 'Indexer manager',
            options: [
              { value: 'prowlarr', label: 'Prowlarr' },
              { value: 'torznab', label: 'Jackett or another Torznab address' },
            ],
          },
          { type: 'text', key: 'indexerUrl', label: 'Address', placeholder: 'http://prowlarr:9696' },
          { type: 'secret', key: 'indexerApiKey', label: 'API key', help: 'In Prowlarr: Settings → General → API Key.' },
        ],
        test: { service: 'indexers', label: 'Test connection' },
      },
      {
        title: 'Extra sites',
        fields: [
          { type: 'bool', key: 'extTo', label: 'Also search EXT Torrents (ext.to)', help: 'A large public site that Prowlarr and Jackett do not support. ultiarr reads it directly. It adds 10 to 30 seconds to a search and may stop working if the site changes.' },
        ],
      },
    ],
  },
  {
    id: 'torrent-client',
    title: 'Torrent client',
    intro: 'The program that does the downloading. ultiarr only ever touches the downloads it added itself.',
    services: ['torrent'],
    groups: [
      {
        fields: [
          { type: 'text', key: 'qbitUrl', label: 'qBittorrent address', placeholder: 'http://qbittorrent:8080' },
          { type: 'text', key: 'qbitUsername', label: 'Username' },
          { type: 'secret', key: 'qbitPassword', label: 'Password' },
        ],
        test: { service: 'torrent', label: 'Test connection' },
      },
    ],
  },
  {
    id: 'library',
    title: 'Library',
    intro: 'Where finished files go and how they are named, so Plex or Jellyfin recognise them straight away.',
    services: ['library'],
    groups: [
      {
        title: 'Folders',
        note: 'These are paths inside the ultiarr container, not on your computer.',
        fields: [
          { type: 'text', key: 'moviesDir', label: 'Movies folder', placeholder: '/media/movies' },
          { type: 'text', key: 'tvDir', label: 'TV shows folder', placeholder: '/media/tv' },
          { type: 'text', key: 'animeDir', label: 'Anime folder', placeholder: '/media/anime' },
          { type: 'text', key: 'downloadsDir', label: 'Downloads folder', placeholder: '/downloads', help: 'Where the torrent client saves files.' },
        ],
        test: { service: 'library', label: 'Check folders' },
      },
      {
        title: 'Naming',
        fields: [
          {
            type: 'select',
            key: 'namingPreset',
            label: 'Name files for',
            options: [
              { value: 'plex', label: 'Plex' },
              { value: 'jellyfin', label: 'Jellyfin' },
              { value: 'emby', label: 'Emby' },
            ],
          },
          {
            type: 'select',
            key: 'animeNumbering',
            label: 'Anime episode numbers',
            options: [
              { value: 'season', label: 'By season, like S02E05 (recommended)' },
              { value: 'absolute', label: 'Counted from the start, like 137' },
            ],
          },
          {
            type: 'select',
            key: 'importMode',
            label: 'When a download finishes',
            help: 'Linking uses no extra disk space and lets the download keep sharing.',
            options: [
              { value: 'hardlink', label: 'Link it into the library (recommended)' },
              { value: 'copy', label: 'Copy it into the library' },
              { value: 'move', label: 'Move it into the library' },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'downloads',
    title: 'Downloads',
    intro: 'How downloads are looked after once they start, and when to give up on a bad one.',
    groups: [
      {
        title: 'Before a download starts',
        fields: [
          { type: 'bool', key: 'aiManages', label: 'Let the AI model manage downloads', help: 'The model reads the search results, chooses the torrents, reads the files inside them and checks the finished videos, the way you would by hand. Off: built-in rules do it instead (also used when no model is set up).' },
          { type: 'bool', key: 'autoDownload', label: 'Download without asking', help: 'Off: ultiarr shows the torrents it suggests and waits for your OK. On: it starts them by itself. Tracked new episodes always download by themselves.' },
        ],
      },
      {
        title: 'After a download is in your library',
        fields: [
          { type: 'bool', key: 'removeAfterImport', label: 'Remove the download afterwards', help: 'Deletes the torrent and its original files once the sharing rule below is met. Your library copy stays.' },
          { type: 'number', key: 'seedRatio', label: 'Keep sharing until this ratio', min: 0, step: 0.1, help: '0 means do not wait for a ratio.' },
          { type: 'number', key: 'seedMinutes', label: 'Keep sharing for at least', min: 0, suffix: 'minutes', help: '0 means do not wait.' },
        ],
      },
      {
        title: 'When a download goes wrong',
        fields: [
          { type: 'number', key: 'stalledMinutes', label: 'Replace a stuck download after', min: 1, suffix: 'minutes' },
          { type: 'number', key: 'maxAttempts', label: 'Copies to try before giving up', min: 1, help: 'Per movie or episode.' },
        ],
      },
      {
        title: 'Safety',
        fields: [
          { type: 'text', key: 'blockedExtensions', label: 'Never accept files ending in', help: 'Separated by commas. A release that contains any of these is skipped.' },
          { type: 'number', key: 'minFreeGb', label: 'Keep this much disk space free', min: 0, suffix: 'GB', help: 'Nothing new starts below this.' },
        ],
      },
    ],
  },
  {
    id: 'quality',
    title: 'Quality',
    intro: 'What a good release looks like when you do not say otherwise. You can still override it per request in chat.',
    custom: 'quality',
    groups: [
      {
        title: 'Movies you track',
        fields: [
          {
            type: 'select',
            key: 'movieRelease',
            label: 'A movie counts as released when it is',
            help: 'Digital avoids poor cinema recordings.',
            options: [
              { value: 'cinema', label: 'In cinemas' },
              { value: 'digital', label: 'Out on streaming or to buy (recommended)' },
              { value: 'physical', label: 'Out on disc' },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'subtitles',
    title: 'Subtitles',
    intro: 'Subtitles are fetched and checked automatically. It works without any account; adding one finds more.',
    services: ['subtitles'],
    groups: [
      {
        fields: [
          { type: 'langs', key: 'subtitleLangs', label: 'Languages for new requests', help: 'Used when you do not name a language yourself.' },
          { type: 'bool', key: 'subscene', label: 'Get subtitles from Sub-Scene', help: 'The main subtitle source (sub-scene.com). Needs no account. The AI model picks the subtitle made for your video\'s release.' },
          { type: 'bool', key: 'subtitleHearingImpaired', label: 'Prefer subtitles that describe sounds', help: 'Subtitles for the deaf and hard of hearing.' },
        ],
      },
      {
        title: 'Optional accounts',
        note: 'A built-in provider works without these.',
        fields: [
          { type: 'text', key: 'opensubtitlesUsername', label: 'OpenSubtitles username' },
          { type: 'secret', key: 'opensubtitlesPassword', label: 'OpenSubtitles password' },
          { type: 'secret', key: 'opensubtitlesApiKey', label: 'OpenSubtitles API key' },
          { type: 'secret', key: 'subdlApiKey', label: 'SubDL API key' },
        ],
        test: { service: 'subtitles', label: 'Test subtitles' },
      },
    ],
  },
  {
    id: 'metadata',
    title: 'Metadata',
    intro: 'Titles, posters and episode lists. Built-in sources work without a key.',
    services: ['metadata'],
    groups: [
      {
        fields: [{ type: 'secret', key: 'tmdbApiKey', label: 'TMDB API key', help: 'Optional. Your own key avoids shared limits.' }],
        test: { service: 'metadata', label: 'Test' },
      },
    ],
  },
  {
    id: 'media-servers',
    title: 'Media servers',
    intro: 'Optional. Tell Plex or Jellyfin about new files so they show up within seconds.',
    services: ['plex', 'jellyfin'],
    groups: [
      {
        title: 'Plex',
        fields: [
          { type: 'text', key: 'plexUrl', label: 'Plex address', placeholder: 'http://plex:32400' },
          { type: 'secret', key: 'plexToken', label: 'Plex token' },
        ],
        test: { service: 'plex', label: 'Test Plex' },
      },
      {
        title: 'Jellyfin',
        fields: [
          { type: 'text', key: 'jellyfinUrl', label: 'Jellyfin address', placeholder: 'http://jellyfin:8096' },
          { type: 'secret', key: 'jellyfinApiKey', label: 'Jellyfin API key' },
        ],
        test: { service: 'jellyfin', label: 'Test Jellyfin' },
      },
    ],
  },
  {
    id: 'sonarr-radarr',
    title: 'Sonarr/Radarr',
    intro: 'Optional. If you still run Sonarr or Radarr, ultiarr can work beside them without downloading the same thing twice.',
    services: ['sonarr', 'radarr'],
    groups: [
      {
        title: 'Sonarr',
        fields: [
          { type: 'text', key: 'sonarrUrl', label: 'Sonarr address', placeholder: 'http://sonarr:8989' },
          { type: 'secret', key: 'sonarrApiKey', label: 'Sonarr API key' },
        ],
        test: { service: 'sonarr', label: 'Test Sonarr' },
      },
      {
        title: 'Radarr',
        fields: [
          { type: 'text', key: 'radarrUrl', label: 'Radarr address', placeholder: 'http://radarr:7878' },
          { type: 'secret', key: 'radarrApiKey', label: 'Radarr API key' },
        ],
        test: { service: 'radarr', label: 'Test Radarr' },
      },
      {
        title: 'How to work together',
        note: 'Every series and movie in Sonarr and Radarr shows up in your library here, with the files they already have, so ultiarr can add subtitles and fill in what is missing. This happens by itself every 10 minutes. ultiarr must see the media folders at the same path as Sonarr and Radarr do.',
        action: 'arrSync',
        fields: [
          {
            type: 'select',
            key: 'arrMode',
            label: 'Mode',
            options: [
              { value: 'readonly', label: 'Side by side: skip what they already have or are getting' },
              { value: 'handoff', label: 'Hand over: always tell them to rescan after ultiarr adds a file' },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'general',
    title: 'General',
    intro: 'How often ultiarr looks for new episodes and releases of the titles you track.',
    groups: [{ fields: [{ type: 'number', key: 'checkIntervalMinutes', label: 'Check tracked titles every', min: 1, suffix: 'minutes' }] }],
  },
];
