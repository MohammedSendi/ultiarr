/**
 * Which torrents to combine for a request. The model looks at the packs that fit and chooses the
 * combination (one torrent for everything; else S01-S15 + S16 + S17; else S01-S05 + S06-S10...).
 * Code then checks the choice, works out which episodes each torrent is used for, and fills what is
 * left with the plain coverage rule. Without a model, the coverage rule does all of it.
 */
import type { Context } from '@earendil-works/pi-ai';
import { settings } from './config.js';
import { releaseKey } from './indexers.js';
import type { ItemRow, MediaRow } from './library.js';
import { complete, llmConfigured } from './llm.js';
import { coversText, plan, type Candidate } from './select.js';
import { fmtGb, withTimeout } from './util.js';

const SYSTEM = `You choose which torrents to download so that a set of wanted episodes is covered with as few torrents as possible.

Rules, in order:
1. If one torrent covers everything wanted, choose only that one.
2. Otherwise prefer the largest multi-season packs, e.g. "S01-S15" plus single seasons S16 and S17, or "S01-S05" + "S06-S10" + "S11-S13". Then single-season packs for seasons no bigger pack covers.
3. Do not choose torrents that mostly overlap with one already chosen. A little overlap is fine when it saves many torrents.
4. Between torrents covering the same episodes, prefer more seeders, then matching quality and release group across the set. Avoid torrents with very few seeders when a healthy one covers the same episodes.
5. Do not choose single-episode torrents; the rest is filled in automatically from them.
6. Never choose a torrent whose name suggests a different show, a different language dub only, or a sample.

Call choose once with the ids in download order (biggest coverage first), the ids of any listed torrents that must not be used at all (wrong language, fake-looking) in avoid, and a one-sentence reason a person would understand.`;

export interface Planned { picks: Candidate[]; uncovered: Set<number>; reason: string | null; byModel: boolean }

/** Give each pick the wanted episodes it is used for, in order; picks that add nothing are dropped. */
function assign(picks: Candidate[], wanted: Set<number>): { picks: Candidate[]; left: Set<number> } {
  const left = new Set(wanted);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const c of picks) {
    const key = releaseKey(c.release);
    if (seen.has(key)) continue;
    const gain = c.useful.filter((id) => left.has(id));
    if (!gain.length) continue;
    seen.add(key);
    c.assign = gain;
    for (const id of gain) left.delete(id);
    out.push(c);
  }
  return { picks: out, left };
}

async function askModel(media: MediaRow, items: ItemRow[], wanted: Set<number>, accepted: Candidate[]): Promise<{ picks: Candidate[]; avoid: Candidate[]; reason: string } | null> {
  const s = settings();
  if (llmConfigured(s)) return null; // returns what is missing; empty means ready
  const gain = (c: Candidate) => c.useful.filter((id) => wanted.has(id));
  const packs = accepted.filter((c) => gain(c).length > 1).sort((a, b) => gain(b).length - gain(a).length || b.score - a.score).slice(0, 60);
  if (packs.length < 2) return null;
  const singles = new Set(accepted.filter((c) => gain(c).length === 1).flatMap(gain));
  const lines = packs.map((c, n) => `${n + 1} | ${c.release.title} | covers ${coversText(media, items, gain(c))} (${gain(c).length} episodes) | ${fmtGb(c.release.size)} | ${c.release.seeders} seeders`);
  const text = [
    `Show: ${media.title}${media.year ? ` (${media.year})` : ''}`,
    `Wanted: ${coversText(media, items, [...wanted])} (${wanted.size} episodes)`,
    '',
    'Torrents that fit the request (id | name | what it covers of the wanted episodes | size | seeders):',
    ...lines,
    '',
    singles.size ? `Single-episode torrents also exist for: ${coversText(media, items, [...singles])}` : 'No single-episode torrents fit.',
  ].join('\n');
  const context: Context = {
    systemPrompt: SYSTEM,
    messages: [{ role: 'user', content: text, timestamp: Date.now() }],
    tools: [{
      name: 'choose',
      description: 'The torrents to download, by id, in order.',
      parameters: { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } }, avoid: { type: 'array', items: { type: 'integer' } }, reason: { type: 'string' } }, required: ['ids', 'reason'] } as any,
    }],
  };
  const msg = await withTimeout(complete(s, context).catch(() => null), 90_000, null);
  const call = msg?.content.find((b) => b.type === 'toolCall') as { arguments?: { ids?: unknown; avoid?: unknown; reason?: unknown } } | undefined;
  const avoid = Array.isArray(call?.arguments?.avoid) ? (call!.arguments!.avoid as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= packs.length) : [];
  const ids = Array.isArray(call?.arguments?.ids) ? (call!.arguments!.ids as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= packs.length) : [];
  if (!ids.length) return null;
  return { picks: ids.map((n) => packs[n - 1]!), avoid: avoid.filter((n) => !ids.includes(n)).map((n) => packs[n - 1]!), reason: String(call?.arguments?.reason ?? '').slice(0, 300) };
}

export async function choosePicks(media: MediaRow, items: ItemRow[], wanted: Set<number>, accepted: Candidate[], useModel: boolean): Promise<Planned> {
  for (const c of accepted) c.assign = [];
  const model = useModel ? await askModel(media, items, wanted, accepted).catch(() => null) : null;
  if (!model) {
    const p = plan(accepted, wanted);
    return { picks: p.picks, uncovered: p.uncovered, reason: null, byModel: false };
  }
  const first = assign(model.picks, wanted);
  const rest = plan(accepted.filter((c) => !first.picks.includes(c) && !model.avoid.includes(c)), first.left);
  return { picks: [...first.picks, ...rest.picks], uncovered: rest.uncovered, reason: model.reason || null, byModel: true };
}
