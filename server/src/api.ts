import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chat, chatHistory, clearChat } from './agent.js';
import { bus, changed } from './bus.js';
import { previewSettings, saveSettings, SECRETS, settings } from './config.js';
import { syncArr } from './arrsync.js';
import { all, run } from './db.js';
import { mediaSubLangs } from './library.js';
import { redoSubtitles, runSubtitleQueue } from './subtitles/index.js';
import { addIndexers, availableIndexers, prowlarrIndexers, removeIndexer } from './indexers.js';
import {
  getItems, getMedia, getMediaByRef, isAired, isMovieMedia, listMedia, mediaDetailJson, normLangs, refreshMedia, updateMedia, type MediaRow,
} from './library.js';
import { listModels, listProviders, LlmError } from './llm.js';
import * as metadata from './metadata/index.js';
import {
  approveJob, cancelJob, changePlan, chooseOption, createJob, downloadAction, getJob, jobJson, listDownloads, listJobs, retryJob, searchJob,
} from './pipeline.js';
import { removeMedia } from './remove.js';
import { requestMedia, type RequestItem } from './requests.js';
import { clearStatusCache, isService, status, testService } from './services.js';
import { errMsg, today } from './util.js';

class ApiError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}
const notFound = (what: string) => new ApiError(404, `${what} not found`);

function detail(m: MediaRow) {
  return mediaDetailJson(m, { jobs: listJobs('open', m.id), downloads: listDownloads(m.id) });
}

function settingsJson() {
  const s = settings() as unknown as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'llmKeys') continue;
    values[k] = (SECRETS as string[]).includes(k) ? '' : v;
  }
  return {
    values,
    secretsSet: Object.fromEntries(SECRETS.map((k) => [k, !!s[k]])),
    llmKeysSet: Object.entries(settings().llmKeys).filter(([, v]) => v).map(([k]) => k).sort(),
  };
}

/** Form values -> changes. A blank secret means "keep what's saved"; null clears it. */
function formChanges(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body ?? {})) {
    if (k === 'llmKey' || k === 'llmKeys') continue;
    if ((SECRETS as string[]).includes(k)) {
      if (v === '') continue;
      out[k] = v === null ? '' : v;
    } else out[k] = v;
  }
  if (typeof body?.llmKey === 'string' && body.llmKey.trim()) {
    const provider = String(body.llmProvider ?? settings().llmProvider);
    out.llmKeys = { ...settings().llmKeys, [provider]: body.llmKey.trim() };
  } else if (body?.llmKey === null) {
    const provider = String(body.llmProvider ?? settings().llmProvider);
    const keys = { ...settings().llmKeys };
    delete keys[provider];
    out.llmKeys = keys;
  }
  return out;
}

export function buildServer(): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });

  app.setErrorHandler((err: any, _req, reply) => {
    const code = err.statusCode && err.statusCode >= 400 ? err.statusCode : err instanceof LlmError ? 502 : 500;
    if (code >= 500 && !(err instanceof LlmError) && !(err instanceof ApiError)) console.error(err);
    reply.status(code).send({ error: errMsg(err) });
  });

  app.get('/api/health', async () => ({ ok: true }));

  // ---- live updates
  app.get('/api/stream', (req, reply) => {
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    reply.raw.write('retry: 3000\n\n');
    const send = (event: string) => (data: unknown) => reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const handlers = { activity: send('activity'), changed: send('changed'), chat: send('chat') };
    for (const [ev, fn] of Object.entries(handlers)) bus.on(ev, fn);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25000);
    req.raw.on('close', () => {
      clearInterval(ping);
      for (const [ev, fn] of Object.entries(handlers)) bus.off(ev, fn);
    });
  });

  // ---- chat
  app.post('/api/chat', async (req) => {
    const b = req.body as { message?: string; sessionId?: string };
    if (!b?.message?.trim()) throw new ApiError(400, 'Type a message first');
    try {
      return await chat(b.sessionId, b.message.trim());
    } catch (e) {
      throw new ApiError(502, e instanceof LlmError ? `The AI model isn't working: ${e.message} Check Settings → AI model.` : errMsg(e));
    }
  });
  app.get('/api/chat/:sessionId', async (req) => ({ messages: chatHistory((req.params as any).sessionId) }));
  app.delete('/api/chat/:sessionId', async (req) => {
    clearChat((req.params as any).sessionId);
    return { ok: true };
  });

  // ---- requests without the chat
  app.get('/api/lookup', async (req) => {
    const q = req.query as { q?: string; kind?: string };
    const hits = await metadata.search(q.q ?? '', q.kind as metadata.Kind | undefined);
    return { results: hits.slice(0, 20).map((h) => ({ ...h, inLibrary: getMediaByRef(h.ref)?.id ?? null })) };
  });
  app.post('/api/request', async (req) => {
    const items = ((req.body as any)?.items ?? []) as RequestItem[];
    if (!Array.isArray(items) || !items.length) throw new ApiError(400, 'Nothing to request');
    const results = await Promise.all(items.map((it) => requestMedia({ ...it, subtitles: it.subtitles ? normLangs(it.subtitles) : undefined }, 20_000)));
    return { results };
  });

  // ---- library
  app.get('/api/library', async (req) => {
    const q = req.query as { kind?: string; q?: string };
    return { items: listMedia(q.kind, q.q) };
  });
  const media = (req: any): MediaRow => {
    const m = getMedia(Number(req.params.id));
    if (!m) throw notFound('That title');
    return m;
  };
  app.get('/api/library/:id', async (req) => detail(media(req)));
  app.patch('/api/library/:id', async (req) => {
    const m = media(req);
    const b = (req.body ?? {}) as Record<string, any>;
    updateMedia(m.id, {
      ...(b.tracked !== undefined ? { tracked: !!b.tracked } : {}),
      ...(b.trackScope ? { trackScope: b.trackScope } : {}),
      ...(b.subtitleLangs ? { subtitleLangs: normLangs(b.subtitleLangs) } : {}),
      ...(b.profile ? { profile: b.profile } : {}),
    });
    return detail(getMedia(m.id)!);
  });
  app.post('/api/arr/sync', async () => syncArr());
  app.post('/api/library/:id/subtitles', async (req) => {
    const m = media(req);
    const b = (req.body ?? {}) as { itemIds?: number[]; redo?: boolean };
    const scope = getItems(m.id).filter((i) => i.file_path && (!Array.isArray(b.itemIds) || b.itemIds.includes(i.id)));
    if (!scope.length) throw new ApiError(400, 'There is no file to get subtitles for yet');
    if (!mediaSubLangs(m).length) throw new ApiError(400, 'Choose a subtitle language for this title first');
    if (b.redo) await redoSubtitles(m, scope);
    else run(`UPDATE items SET subs_next = 0, subs_tries = 0 WHERE id IN (${scope.map(() => '?').join(',')})`, ...scope.map((i) => i.id));
    void runSubtitleQueue(Math.min(scope.length, 40));
    return { ok: true, files: scope.length };
  });
  app.delete('/api/library/:id', async (req) => {
    await removeMedia(media(req).id, (req.query as any).files === 'true');
    return { ok: true };
  });
  app.post('/api/library/:id/search', async (req) => {
    const m = media(req);
    const b = (req.body ?? {}) as { seasons?: number[]; itemIds?: number[] };
    let items = getItems(m.id).filter((i) => isAired(i) && !i.file_path && (isMovieMedia(m) || i.season >= 1));
    if (b.itemIds?.length) items = items.filter((i) => b.itemIds!.includes(i.id));
    else if (b.seasons?.length) items = items.filter((i) => b.seasons!.includes(i.season));
    if (!items.length) throw new ApiError(400, 'Nothing is missing there');
    const job = createJob({ media: m, itemIds: items.map((i) => i.id) });
    if (!job) throw new ApiError(400, 'Nothing is missing there');
    void searchJob(job.id);
    return { jobId: job.id };
  });
  app.post('/api/library/:id/refresh', async (req) => detail(await refreshMedia(media(req).id)));
  app.get('/api/calendar', async (req) => {
    const days = Math.min(120, Math.max(1, Number((req.query as any).days) || 30));
    const from = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    const to = new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
    const rows = all<any>(
      `SELECT items.*, media.title AS media_title, media.kind, media.poster FROM items JOIN media ON media.id = items.media_id
       WHERE media.tracked = 1 AND items.air_date >= ? AND items.air_date <= ? ORDER BY items.air_date, media.title, items.season, items.episode`,
      from, to,
    );
    return {
      items: rows.map((r) => ({
        date: r.air_date, mediaId: r.media_id, title: r.media_title, kind: r.kind, poster: r.poster, season: r.season, episode: r.episode,
        episodeTitle: r.title, state: r.file_path ? 'available' : r.wanted ? 'wanted' : r.air_date <= today() ? 'missing' : 'unaired',
      })),
    };
  });

  // ---- jobs and downloads
  app.get('/api/jobs', async (req) => ({ jobs: listJobs((req.query as any).state === 'all' ? 'all' : 'open') }));
  const job = (req: any) => {
    const j = getJob(Number(req.params.id));
    if (!j) throw notFound('That request');
    return j;
  };
  app.post('/api/jobs/:id/choose', async (req) => jobJson(await chooseOption(job(req).id, String((req.body as any)?.optionId))));
  app.post('/api/jobs/:id/approve', async (req) => {
    const b = (req.body ?? {}) as { exclude?: string[] };
    try {
      return jobJson(await approveJob(job(req).id, Array.isArray(b.exclude) ? b.exclude.map(String) : []));
    } catch (e) {
      throw new ApiError(409, errMsg(e));
    }
  });
  app.post('/api/jobs/:id/plan', async (req) => {
    try {
      return jobJson(changePlan(job(req).id, (((req.body ?? {}) as { ids?: string[] }).ids ?? []).map(String)));
    } catch (e) {
      throw new ApiError(409, errMsg(e));
    }
  });
  app.post('/api/jobs/:id/retry', async (req) => {
    const j = job(req);
    void retryJob(j.id);
    return jobJson(getJob(j.id)!);
  });
  app.delete('/api/jobs/:id', async (req) => {
    await cancelJob(job(req).id);
    return { ok: true };
  });
  app.get('/api/downloads', async () => ({ downloads: listDownloads() }));
  app.post('/api/downloads/:id/:action', async (req) => {
    const p = req.params as { id: string; action: string };
    if (!['pause', 'resume', 'remove', 'replace'].includes(p.action)) throw new ApiError(400, 'Unknown action');
    await downloadAction(Number(p.id), p.action);
    return { ok: true };
  });
  app.get('/api/activity', async (req) => {
    const q = req.query as { before?: string; limit?: string; mediaId?: string };
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.before) { where.push('id < ?'); args.push(Number(q.before)); }
    if (q.mediaId) { where.push('media_id = ?'); args.push(Number(q.mediaId)); }
    const rows = all<any>(`SELECT * FROM activity ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...args, limit);
    return { items: rows.map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, mediaId: r.media_id, text: r.text })) };
  });

  // ---- status and settings
  app.get('/api/status', async (req) => status((req.query as any).force === 'true'));
  app.get('/api/settings', async () => settingsJson());
  app.put('/api/settings', async (req) => {
    try {
      saveSettings(formChanges((req.body ?? {}) as Record<string, unknown>));
    } catch (e) {
      throw new ApiError(422, errMsg(e));
    }
    clearStatusCache();
    changed('status');
    return settingsJson();
  });
  app.post('/api/test/:service', async (req) => {
    const name = (req.params as any).service as string;
    if (!isService(name)) throw notFound('That service');
    let s;
    try {
      s = previewSettings(formChanges((req.body ?? {}) as Record<string, unknown>));
    } catch (e) {
      throw new ApiError(422, errMsg(e));
    }
    return testService(name, s);
  });
  app.get('/api/llm/providers', async () => ({ providers: listProviders() }));
  app.post('/api/llm/models', async (req) => {
    const s = previewSettings(formChanges((req.body ?? {}) as Record<string, unknown>));
    return listModels(s);
  });
  app.get('/api/indexers', async () => {
    const s = settings();
    if (s.indexerType !== 'prowlarr') return { indexers: [], available: [], error: 'Sites are managed in your own search tool when using a Torznab address.' };
    try {
      const [list, available] = await Promise.all([prowlarrIndexers(s, true), availableIndexers(s)]);
      return { indexers: list.map((i) => ({ id: i.id, name: i.name, enabled: !!i.enable })), available };
    } catch (e) {
      return { indexers: [], available: [], error: errMsg(e) };
    }
  });
  app.post('/api/indexers', async (req) => {
    const b = (req.body ?? {}) as { names?: string[]; site?: { name: string; values?: Record<string, unknown> } };
    // `site` adds one site that needs settings (a login, a cookie, a key); `names` adds sites that need none.
    const results = b.site?.name ? await addIndexers([String(b.site.name)], undefined, b.site.values ?? {}) : await addIndexers((b.names ?? []).map(String));
    clearStatusCache();
    changed('status');
    return { results };
  });
  app.delete('/api/indexers/:id', async (req) => {
    await removeIndexer(Number((req.params as any).id));
    clearStatusCache();
    changed('status');
    return { ok: true };
  });

  // ---- web UI
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDir = process.env.ULTIARR_WEB_DIR || path.resolve(here, '../../web/dist');
  if (fs.existsSync(path.join(webDir, 'index.html'))) {
    app.register(fastifyStatic, { root: webDir, wildcard: false, maxAge: '1h', setHeaders: (res, file) => { if (file.endsWith('index.html')) res.header('cache-control', 'no-cache'); } });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'Not found' });
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  } else {
    app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: req.url.startsWith('/api/') ? 'Not found' : 'The web UI has not been built (run npm run build in web/)' }));
  }
  return app;
}
