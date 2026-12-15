/** Model access through @earendil-works/pi-ai: provider list, model catalogs, and one model turn. */
import { createProvider, type AssistantMessage, type Context, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { Settings } from './config.js';
import { getJson } from './util.js';

const models = builtinModels();

const POPULAR = ['anthropic', 'openai', 'google', 'openrouter', 'deepseek', 'xai', 'groq', 'mistral', 'moonshotai', 'kimi-coding', 'zai'];
const KEY_URLS: Record<string, string> = {
  anthropic: 'https://platform.claude.com/settings/keys',
  openai: 'https://platform.openai.com/api-keys',
  google: 'https://aistudio.google.com/apikey',
  openrouter: 'https://openrouter.ai/keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
  xai: 'https://console.x.ai',
  groq: 'https://console.groq.com/keys',
  mistral: 'https://console.mistral.ai/api-keys',
  moonshotai: 'https://platform.moonshot.ai/console/api-keys',
  'kimi-coding': 'https://www.kimi.com/coding',
  zai: 'https://z.ai/manage-apikey/apikey-list',
};
const LOCAL = [
  { id: 'ollama', name: 'Ollama (on this machine)', port: 11434 },
  { id: 'lmstudio', name: 'LM Studio (on this machine)', port: 1234 },
  { id: 'custom', name: 'Other OpenAI-compatible server', port: null },
];
const LOCAL_HOSTS = ['host.docker.internal', '172.17.0.1', 'localhost'];
export const isLocalProvider = (id: string) => LOCAL.some((l) => l.id === id);

export function listProviders() {
  const builtin = models
    .getProviders()
    .filter((p: any) => p.auth?.apiKey && models.getModels(p.id).length > 0)
    .map((p: any) => ({ id: String(p.id), name: String(p.name ?? p.id), local: false, needsKey: true, keyUrl: KEY_URLS[p.id], popular: POPULAR.includes(p.id) }))
    .sort((a, b) => {
      const ra = POPULAR.indexOf(a.id), rb = POPULAR.indexOf(b.id);
      return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb) || a.name.localeCompare(b.name);
    });
  return [...builtin, ...LOCAL.map((l) => ({ id: l.id, name: l.name, local: true, needsKey: false, popular: false }))];
}

/** Find a local model server (Ollama, LM Studio) from inside or outside a container. */
export async function detectLocal(provider: string): Promise<string | null> {
  const port = LOCAL.find((l) => l.id === provider)?.port;
  if (!port) return null;
  const tries = LOCAL_HOSTS.map(async (h) => {
    const url = `http://${h}:${port}/v1`;
    const res = await getJson<any>(`${url}/models`, { timeoutMs: 2000 });
    if (!Array.isArray(res?.data)) throw new Error('no');
    return url;
  });
  return Promise.any(tries).catch(() => null);
}

const NOT_CHAT = /embed|whisper|tts|rerank|bge-|minilm|moderation/i;

export async function listModels(s: Pick<Settings, 'llmProvider' | 'llmBaseUrl' | 'llmKeys'>) {
  if (!isLocalProvider(s.llmProvider)) {
    const list = models.getModels(s.llmProvider).map((m) => ({ id: m.id, name: m.name || m.id, reasoning: !!m.reasoning }));
    return { ok: list.length > 0, message: list.length ? `${list.length} models` : 'This provider has no chat models', models: list };
  }
  const base = s.llmBaseUrl || (await detectLocal(s.llmProvider));
  if (!base) return { ok: false, message: 'No model server found. Enter its address.', models: [] };
  try {
    const key = s.llmKeys[s.llmProvider];
    const res = await getJson<any>(`${base}/models`, { timeoutMs: 8000, headers: key ? { authorization: `Bearer ${key}` } : {} });
    const ids: string[] = (res?.data ?? []).map((m: any) => String(m.id)).filter((id: string) => !NOT_CHAT.test(id)).sort();
    if (!ids.length) return { ok: false, message: 'The server is running but has no models installed yet.', models: [] };
    return { ok: true, message: `${ids.length} models`, models: ids.map((id) => ({ id, name: id, reasoning: false })), baseUrl: base };
  } catch {
    return { ok: false, message: "Can't reach the model server at that address.", models: [] };
  }
}

const localModels = new Map<string, Model<any>>();
function localModel(provider: string, baseUrl: string, id: string): Model<any> {
  const key = `${provider}|${baseUrl}|${id}`;
  let m = localModels.get(key);
  if (!m) {
    const providerId = `local-${localModels.size}`;
    m = {
      id, name: id, api: 'openai-completions', provider: providerId, baseUrl, reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16000,
      compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
    } as Model<any>;
    models.setProvider(createProvider({
      id: providerId, name: provider, baseUrl,
      auth: { apiKey: { name: provider, resolve: async () => ({ auth: {} }) } },
      models: [m], api: openAICompletionsApi(),
    }));
    localModels.set(key, m);
  }
  return m;
}

export class LlmError extends Error {}

/** Provider errors arrive as raw API payloads; say the common ones in plain words. */
function friendly(message: string | undefined): string {
  const low = (message ?? '').toLowerCase();
  if (/401|authentication|invalid x-api-key|invalid api key|incorrect api key|unauthorized/.test(low)) return 'The provider rejected the API key.';
  if (/no api key|api key is required|missing api key|not configured/.test(low)) return 'No API key is saved for this provider.';
  if (/insufficient|quota|billing|credit balance/.test(low)) return 'The provider says the account is out of credit or over its limit.';
  if (/429|rate limit|overloaded/.test(low)) return 'The provider is busy or rate-limiting; try again in a moment.';
  if (/econnrefused|fetch failed|connection error|enotfound|timed out/.test(low)) return "Can't reach the model server.";
  return (message ?? '').slice(0, 300) || 'The model request failed.';
}

export function llmConfigured(s: Settings): string | null {
  if (!s.llmModel) return 'No AI model has been chosen yet.';
  if (isLocalProvider(s.llmProvider)) return s.llmBaseUrl ? null : 'No model server address is set.';
  if (!s.llmKeys[s.llmProvider]) return 'No API key is saved for this provider.';
  return null;
}

export async function complete(s: Settings, context: Context): Promise<AssistantMessage> {
  let model: Model<any> | undefined;
  if (isLocalProvider(s.llmProvider)) {
    if (!s.llmBaseUrl) throw new LlmError('No model server address is set.');
    model = localModel(s.llmProvider, s.llmBaseUrl, s.llmModel);
  } else {
    model = models.getModel(s.llmProvider, s.llmModel);
    if (!model) throw new LlmError(s.llmModel ? `The model "${s.llmModel}" is not offered by this provider any more. Pick another in Settings.` : 'No AI model has been chosen yet.');
  }
  const options: Record<string, unknown> = {};
  const key = s.llmKeys[s.llmProvider];
  if (key) options.apiKey = key;
  if (s.llmReasoning !== 'off' && model.reasoning) options.reasoning = s.llmReasoning;
  const msg = await models.completeSimple(model, context, options);
  if (msg.stopReason === 'error' || msg.stopReason === 'aborted') throw new LlmError(friendly(msg.errorMessage));
  return msg;
}

/** One tiny real request, for the Test button. */
export async function testLlm(s: Settings): Promise<string> {
  await complete(s, { systemPrompt: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'Say OK.', timestamp: Date.now() }] });
  return `${s.llmModel} answered. Chat is ready.`;
}
