import type {
  Activity,
  CalendarItem,
  ChatMessage,
  ChatReply,
  Download,
  IndexerAddResult,
  IndexersReply,
  Job,
  Kind,
  LibraryPatch,
  LlmModelsReply,
  LlmProvider,
  LookupResult,
  MediaDetail,
  MediaSummary,
  RequestItem,
  RequestResult,
  ServiceCheck,
  ServiceName,
  Settings,
  Status,
} from './types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('Cannot reach ultiarr. Check that it is running, then try again.', 0);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : res.status >= 500
          ? 'ultiarr is not responding properly right now. Try again in a moment.'
          : `Something went wrong (${res.status}).`;
    throw new ApiError(msg, res.status);
  }
  return data as T;
}

const get = <T,>(path: string) => request<T>('GET', path);
const post = <T,>(path: string, body?: unknown) => request<T>('POST', path, body ?? {});

export const api = {
  // Chat
  chatSend: (message: string, sessionId?: string) =>
    post<ChatReply>('/api/chat', sessionId ? { message, sessionId } : { message }),
  chatHistory: (sessionId: string) =>
    get<{ messages: ChatMessage[] }>(`/api/chat/${encodeURIComponent(sessionId)}`),
  chatDelete: (sessionId: string) =>
    request<{ ok: true }>('DELETE', `/api/chat/${encodeURIComponent(sessionId)}`),

  // Requests without the chat
  lookup: (q: string, kind?: Kind) =>
    get<{ results: LookupResult[] }>(`/api/lookup${qs({ q, kind })}`),
  request: (items: RequestItem[]) => post<{ results: RequestResult[] }>('/api/request', { items }),

  // Library
  library: (kind?: Kind | '', q?: string) =>
    get<{ items: MediaSummary[] }>(`/api/library${qs({ kind, q })}`),
  media: (id: number) => get<MediaDetail>(`/api/library/${id}`),
  mediaPatch: (id: number, patch: LibraryPatch) =>
    request<MediaDetail>('PATCH', `/api/library/${id}`, patch),
  mediaDelete: (id: number, files: boolean) =>
    request<{ ok: true }>('DELETE', `/api/library/${id}?files=${files ? 'true' : 'false'}`),
  mediaSearch: (id: number, body: { seasons?: number[]; itemIds?: number[] } = {}) =>
    post<{ jobId: number }>(`/api/library/${id}/search`, body),
  mediaRefresh: (id: number) => post<MediaDetail>(`/api/library/${id}/refresh`),
  calendar: (days = 30) => get<{ items: CalendarItem[] }>(`/api/calendar${qs({ days })}`),

  // Jobs and downloads
  jobs: (state: 'open' | 'all' = 'open') => get<{ jobs: Job[] }>(`/api/jobs${qs({ state })}`),
  jobChoose: (id: number, optionId: string) => post<Job>(`/api/jobs/${id}/choose`, { optionId }),
  jobApprove: (id: number, exclude: string[] = []) => post<Job>(`/api/jobs/${id}/approve`, { exclude }),
  jobPlan: (id: number, ids: string[]) => post<Job>(`/api/jobs/${id}/plan`, { ids }),
  jobRetry: (id: number) => post<Job>(`/api/jobs/${id}/retry`),
  jobCancel: (id: number) => request<{ ok: true }>('DELETE', `/api/jobs/${id}`),
  downloads: () => get<{ downloads: Download[]; error?: string }>('/api/downloads'),
  downloadAction: (id: number, action: 'pause' | 'resume' | 'remove' | 'replace') =>
    post<{ ok: true }>(`/api/downloads/${id}/${action}`),
  activity: (opts: { before?: number; limit?: number; mediaId?: number } = {}) =>
    get<{ items: Activity[] }>(`/api/activity${qs(opts)}`),

  // Status and settings
  status: (force = false) => get<Status>(`/api/status${qs({ force: force ? 'true' : undefined })}`),
  settings: () => get<Settings>('/api/settings'),
  settingsSave: (changed: Record<string, unknown>) => request<Settings>('PUT', '/api/settings', changed),
  arrSync: () => post<{ message: string }>('/api/arr/sync', {}),
  subtitlesFetch: (id: number, redo: boolean) => post<{ ok: boolean; files: number }>(`/api/library/${id}/subtitles`, { redo }),
  test: (service: ServiceName, values: Record<string, unknown>) =>
    post<ServiceCheck>(`/api/test/${service}`, values),
  llmProviders: () => get<{ providers: LlmProvider[] }>('/api/llm/providers'),
  llmModels: (body: { llmProvider: string; llmBaseUrl?: string; llmKey?: string }) =>
    post<LlmModelsReply>('/api/llm/models', body),
  indexers: () => get<IndexersReply>('/api/indexers'),
  indexersAdd: (names: string[]) => post<{ results: IndexerAddResult[] }>('/api/indexers', { names }),
  indexerAddSite: (name: string, values: Record<string, unknown>) => post<{ results: IndexerAddResult[] }>('/api/indexers', { site: { name, values } }),
  indexerRemove: (id: number) => request<{ ok: true }>('DELETE', `/api/indexers/${id}`),
};

export const STREAM_URL = '/api/stream';
