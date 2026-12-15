// Human-readable numbers, dates and names. Everything follows the browser locale.

const locale = typeof navigator !== 'undefined' ? navigator.language : 'en';

const num = (n: number, digits: number) =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(n);

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${num(gb, gb >= 10 ? 0 : 1)} GB`;
  const mb = bytes / 1024 ** 2;
  return `${num(Math.max(mb, 1), 0)} MB`;
}

export function formatGb(gb: number): string {
  if (gb < 1) return `${num(gb * 1024, 0)} MB`;
  return `${num(gb, gb >= 10 ? 0 : 1)} GB`;
}

export function formatSpeed(bytesPerSec: number): string {
  const mb = bytesPerSec / 1024 ** 2;
  return `${num(mb, mb >= 10 ? 0 : 1)} MB/s`;
}

export function formatEta(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return 'less than a minute left';
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `about ${mins} min left`;
  const hours = seconds / 3600;
  if (hours < 24) {
    const h = Math.floor(hours);
    const m = Math.round((hours - h) * 60);
    return m ? `about ${h} h ${m} min left` : `about ${h} h left`;
  }
  return `about ${Math.round(hours / 24)} days left`;
}

const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });

export function timeAgo(ts: number, now = Date.now()): string {
  const diff = ts - now;
  const abs = Math.abs(diff);
  if (abs < 45000) return 'just now';
  if (abs < 3600e3) return rtf.format(Math.round(diff / 60e3), 'minute');
  if (abs < 86400e3) return rtf.format(Math.round(diff / 3600e3), 'hour');
  if (abs < 30 * 86400e3) return rtf.format(Math.round(diff / 86400e3), 'day');
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(ts);
}

export function formatTime(ts: number): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(ts);
}

export function formatDateTime(ts: number): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(ts);
}

/** Parse YYYY-MM-DD as a local date (not UTC). */
export function parseDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function dayDiff(day: string): number {
  const a = parseDay(day).getTime();
  const b = parseDay(todayKey()).getTime();
  return Math.round((a - b) / 86400e3);
}

export function formatDay(day: string | null, opts: { weekday?: boolean } = {}): string {
  if (!day) return 'No date yet';
  const d = parseDay(day);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(locale, {
    weekday: opts.weekday ? 'long' : undefined,
    day: 'numeric',
    month: opts.weekday ? 'long' : 'short',
    year: sameYear ? undefined : 'numeric',
  }).format(d);
}

export function relativeDay(day: string): string | null {
  const diff = dayDiff(day);
  if (Math.abs(diff) > 1) return null;
  const s = rtf.format(diff, 'day');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

let langNames: Intl.DisplayNames | null = null;
export function langName(code: string): string {
  try {
    langNames ??= new Intl.DisplayNames([locale], { type: 'language' });
    const name = langNames.of(code);
    if (name && name !== code) return name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    /* fall through */
  }
  return code.toUpperCase();
}

export const COMMON_LANGS = [
  'en', 'ar', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'ja', 'ko', 'zh', 'hi', 'tr', 'fa', 'ur', 'he', 'nl', 'sv', 'no', 'da',
  'fi', 'pl', 'cs', 'hu', 'ro', 'el', 'bg', 'uk', 'sr', 'hr', 'id', 'ms', 'th', 'vi', 'bn', 'ta',
];

export function resolutionLabel(res: number | null): string | null {
  if (!res) return null;
  if (res >= 2160) return '4K';
  return `${res}p`;
}

export function pct(n: number): string {
  return `${Math.round(Math.max(0, Math.min(1, n)) * 100)}%`;
}

export function episodeCode(season: number, episode: number): string {
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}
