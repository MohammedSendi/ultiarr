import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.ULTIARR_DB = ':memory:';

const script: any[] = [];
const seen: any[] = [];
vi.mock('./llm.js', () => ({
  complete: vi.fn(async (_s: unknown, context: any) => {
    seen.push(JSON.parse(JSON.stringify(context.messages)));
    return script.shift();
  }),
}));
const requested: any[] = [];
vi.mock('./requests.js', () => ({
  requestMedia: vi.fn(async (item: any) => {
    requested.push(item);
    return { title: item.title, ok: true, message: 'Looking for a release', state: 'active' };
  }),
}));

const { chat, chatHistory, clearChat } = await import('./agent.js');
const { resetDb } = await import('./db.js');

const call = (name: string, args: unknown, id = 'c1') => ({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }], stopReason: 'toolUse', timestamp: 1 });
const say = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 1 });

beforeEach(() => { resetDb(); script.length = 0; seen.length = 0; requested.length = 0; });

describe('chat agent', () => {
  it('turns a list request into one request call with every detail, then reports', async () => {
    script.push(
      call('request', { items: [
        { title: 'Severance', kind: 'show', resolutions: ['1080p'], max_gb: 3, subtitles: ['Arabic'], track: true },
        { title: 'Dune', year: 2021, kind: 'movie', resolutions: ['1080p'], subtitles: ['Arabic'], must_not_contain: ['CAM'] },
      ] }),
      say('Both are on their way.'),
    );
    const r = await chat('s1', 'Get Severance and Dune 2021 in 1080p with Arabic subs, keep Severance up to date');
    expect(r.reply).toBe('Both are on their way.');
    expect(requested).toHaveLength(2);
    expect(requested[0]).toMatchObject({ title: 'Severance', kind: 'show', track: true, subtitles: ['Arabic'], profile: { resolutions: [1080], maxGb: 3 } });
    expect(requested[0].seasons).toBeUndefined(); // whole series
    expect(requested[1]).toMatchObject({ title: 'Dune', year: 2021, profile: { resolutions: [1080], mustNotContain: ['CAM'] } });
    // the model saw the tool result on its second turn
    const second = seen[1];
    expect(second.at(-1).role).toBe('toolResult');
    expect(JSON.parse(second.at(-1).content[0].text).results).toHaveLength(2);
    expect(chatHistory('s1').map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('remembers the conversation and reports tool failures to the model instead of crashing', async () => {
    script.push(say('Hello.'));
    await chat('s2', 'hi');
    script.push(call('remove_title', { title: 'Nothing Here' }), say("That isn't in your library."));
    const r = await chat('s2', 'remove Nothing Here');
    expect(r.reply).toBe("That isn't in your library.");
    expect(seen[1][0].content).toBe('hi'); // earlier turn was carried over
    const toolResult = seen[2].at(-1);
    expect(toolResult.isError).toBe(true);
    expect(toolResult.content[0].text).toContain('not in the library');
    clearChat('s2');
    expect(chatHistory('s2')).toEqual([]);
  });

  it('a failed model call leaves no half-saved message behind', async () => {
    script.push(Promise.reject(new Error('bad key')));
    await expect(chat('s3', 'hi')).rejects.toThrow('bad key');
    expect(chatHistory('s3')).toEqual([]);
  });

  it('deletes files only after the user confirms in a later message', async () => {
    const { run, get } = await import('./db.js');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultiarr-del-'));
    const file = path.join(dir, 'movie.mkv');
    fs.writeFileSync(file, 'x');
    const info = run(`INSERT INTO media (ref, kind, title, year, profile, subtitle_langs, added_at) VALUES ('imdb:tt1', 'movie', 'Test Film', 2020, '{}', '[]', 1)`);
    const id = Number(info.lastInsertRowid);
    run(`INSERT INTO items (media_id, season, episode, file_path) VALUES (?, 0, 0, ?)`, id, file);

    // Even if the model tries twice in the same turn, nothing is deleted.
    script.push(call('delete_files', { title: 'Test Film' }), call('delete_files', { title: 'Test Film' }, 'c2'), say('This would delete the movie file of Test Film. Shall I?'));
    await chat('d1', 'delete the file of Test Film, I am sure');
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.stringify(seen[1])).toContain('needs_confirmation');
    expect(JSON.stringify(seen[2]).match(/needs_confirmation/g)!.length).toBe(2);

    // After the user's yes, the same call goes through.
    script.push(call('delete_files', { title: 'Test Film' }), say('Deleted.'));
    await chat('d1', 'yes');
    expect(fs.existsSync(file)).toBe(false);
    expect(get<{ file_path: string | null }>('SELECT file_path FROM items WHERE media_id = ?', id)!.file_path).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
