export const GB = 1024 ** 3;
export const now = () => Date.now();
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const today = () => new Date().toISOString().slice(0, 10);

export class HttpError extends Error {
  constructor(message: string, public status = 0, public body = '') {
    super(message);
  }
}

export interface FetchOpts {
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined | null> | [string, string | number][];
  json?: unknown;
  body?: BodyInit;
  timeoutMs?: number;
  redirect?: RequestRedirect;
}

export function withQuery(url: string, query?: FetchOpts['query']): string {
  if (!query) return url;
  const u = new URL(url);
  const entries = Array.isArray(query) ? query : Object.entries(query);
  for (const [k, v] of entries) if (v !== undefined && v !== null && v !== '') u.searchParams.append(k, String(v));
  return u.toString();
}

/** fetch with a timeout and readable errors. Throws HttpError on network failure or status >= 400. */
export async function request(url: string, o: FetchOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { 'user-agent': 'ultiarr/1.0', ...o.headers };
  let body = o.body;
  if (o.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.json);
  }
  let res: Response;
  try {
    res = await fetch(withQuery(url, o.query), {
      method: o.method ?? (body ? 'POST' : 'GET'),
      headers,
      body,
      redirect: o.redirect ?? 'follow',
      signal: AbortSignal.timeout(o.timeoutMs ?? 20000),
    });
  } catch (e: any) {
    const host = (() => { try { return new URL(url).host; } catch { return url; } })();
    if (e?.name === 'TimeoutError') throw new HttpError(`${host} did not answer in time`, 0);
    throw new HttpError(`can't reach ${host}`, 0);
  }
  if (res.status >= 400) {
    const text = await res.text().catch(() => '');
    throw new HttpError(`${new URL(url).host} answered ${res.status}`, res.status, text.slice(0, 500));
  }
  return res;
}

export async function getJson<T = any>(url: string, o: FetchOpts = {}): Promise<T> {
  const res = await request(url, o);
  const text = await res.text();
  try {
    return (text ? JSON.parse(text) : null) as T;
  } catch {
    throw new HttpError(`${new URL(url).host} sent an unreadable answer`, res.status, text.slice(0, 200));
  }
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Run tasks with limited concurrency, keeping order. Failures become the fallback value. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, sleep(ms).then(() => fallback)]);
}

export const pad2 = (n: number) => String(n).padStart(2, '0');

/** Lowercase, drop accents and punctuation, collapse spaces. Used to compare titles. */
export function norm(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function fmtGb(bytes: number): string {
  return `${(bytes / GB).toFixed(bytes / GB >= 10 ? 0 : 1)} GB`;
}

const LANG_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });
export function langName(code: string): string {
  try {
    return LANG_NAMES.of(code) ?? code;
  } catch {
    return code;
  }
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
