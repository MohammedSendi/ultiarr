/** Look inside a finished video file with ffprobe. Returns null when ffprobe is not installed. */
import { execFile } from 'node:child_process';

export interface Probe {
  duration: number;         // seconds
  width: number;
  height: number;
  videoCodec: string | null;
  audioLangs: string[];
  subtitleLangs: string[];  // embedded subtitle tracks (ISO 639-2 codes as tagged)
}

let available: boolean | null = null;

function run(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ffprobe', args, { timeout: 60000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

export async function ffprobeAvailable(): Promise<boolean> {
  if (available === null) available = await run(['-version']).then(() => true, () => false);
  return available;
}

export async function probe(file: string): Promise<Probe | null | 'unreadable'> {
  if (!(await ffprobeAvailable())) return null;
  let data: any;
  try {
    data = JSON.parse(await run(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]));
  } catch {
    return 'unreadable';
  }
  const streams: any[] = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (!video) return 'unreadable';
  const lang = (s: any) => String(s.tags?.language ?? '').toLowerCase();
  return {
    duration: Number(data.format?.duration ?? video.duration ?? 0),
    width: Number(video.width ?? 0),
    height: Number(video.height ?? 0),
    videoCodec: video.codec_name ?? null,
    audioLangs: streams.filter((s) => s.codec_type === 'audio').map(lang).filter(Boolean),
    subtitleLangs: streams.filter((s) => s.codec_type === 'subtitle').map(lang).filter(Boolean),
  };
}

/** Resolution class from real pixels (width decides, so cropped widescreen still counts as 1080p). */
export function resolutionClass(p: Pick<Probe, 'width' | 'height'>): number {
  if (p.width >= 3000 || p.height >= 1800) return 2160;
  if (p.width >= 1800 || p.height >= 1000) return 1080;
  if (p.width >= 1200 || p.height >= 700) return 720;
  if (p.height >= 560) return 576;
  return 480;
}

export const codecName = (c: string | null) => (c === 'hevc' || c === 'h265' ? 'hevc' : c === 'h264' ? 'avc' : c === 'av1' ? 'av1' : c);

/** Does the file match what the release claimed? Returns a plain-language problem, or null when fine. */
export function verifyProbe(p: Probe, claimedResolution: number | null, expectedMinutes: number | null, isMovie: boolean): string | null {
  if (p.duration < 60) return 'the video is under a minute long';
  if (expectedMinutes && p.duration < expectedMinutes * 60 * 0.4) {
    return `it runs ${Math.round(p.duration / 60)} minutes, far short of the expected ${expectedMinutes}`;
  }
  if (isMovie && !expectedMinutes && p.duration < 5 * 60) return 'the video is only a few minutes long';
  const actual = resolutionClass(p);
  if (claimedResolution && actual < claimedResolution && !(claimedResolution === 576 && actual === 480)) {
    return `it was labelled ${claimedResolution}p but is really ${actual}p (${p.width}x${p.height})`;
  }
  return null;
}
