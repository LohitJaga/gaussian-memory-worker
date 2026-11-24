import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error — plain .mjs hook module, no types
import { buildQueries, detectProject, mergeResults, parseTranscript, sessionStore, tailTurns } from './gaussian-lib.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gm-hook-'));
const jsonl = (recs: object[]) => `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`;

const injectedBlock = [
  'UserPromptSubmit hook additional context: Current time: Sunday, November 22, 2026',
  '',
  'Relevant session context (use as ground truth for recent work and decisions):',
  '[1.59] (job-schedule →/episodic) 4m ago ○ Schedule now lives in one file SCHEDULE.md',
  '[1.21] (default →/session) 2d ago ● Session: decided X | chose Y | fixed Z',
].join('\n');

describe('parseTranscript (Claude Code)', () => {
  it('keeps only real user/assistant text', () => {
    const dir = tmp();
    const f = path.join(dir, 't.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'user', message: { role: 'user', content: 'Please switch the retriever to cosine similarity for the eval set' } },
      { type: 'assistant', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: 'Switched the retriever to cosine similarity and reran the eval set.' },
      ] } },
      { type: 'api-request-blob', message: { role: 'system', content: [{ type: 'text', text: injectedBlock }] } },
      { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: 'Copy of a user message sent to the API, not typed' }] } },
      { type: 'attachment', attachment: { type: 'hook_additional_context', content: [injectedBlock] } },
      { type: 'system', subtype: 'local_command', content: 'some system record long enough to count' },
      { type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>The command below was run directly</local-command-caveat>' } },
      { type: 'user', message: { role: 'user', content: [
        { type: 'text', text: '<system-reminder>\nToday is 2026-11-22 and other harness notes.\n</system-reminder>' },
        { type: 'text', text: 'Now also log the recall@10 numbers to the results table' },
      ] } },
      { type: 'user', message: { role: 'user', content: 'Keep this line\n[1.40] (default →/episodic) 3d ago ● a pasted memory line' } },
    ]));
    const out: string = parseTranscript(f, 0);
    const turns = out.split(' | ');
    expect(turns).toEqual([
      '[User]: Please switch the retriever to cosine similarity for the eval set',
      '[Assistant]: Switched the retriever to cosine similarity and reran the eval set.',
      '[User]: Now also log the recall@10 numbers to the results table',
    ]);
    expect(out).not.toMatch(/Relevant session context|system-reminder|\[1\.\d+\] \(|Copy of a user message/);
  });

  it('removes only the injected span and keeps the rest of the message', () => {
    const dir = tmp();
    const f = path.join(dir, 't.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'user', message: { role: 'user', content: `<system-reminder>harness note</system-reminder>
${injectedBlock}
Please bump the retrieval topK to 8 for the eval run` } },
      { type: 'user', message: { role: 'user', content: 'Why does the hook print a Relevant session context header and a Current time: line every turn?' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The Relevant session context block is the UserPromptSubmit hook additional context output.' }] } },
    ]));
    expect(parseTranscript(f, 0).split(' | ')).toEqual([
      '[User]: Please bump the retrieval topK to 8 for the eval run',
      '[User]: Why does the hook print a Relevant session context header and a Current time: line every turn?',
      '[Assistant]: The Relevant session context block is the UserPromptSubmit hook additional context output.',
    ]);
  });

  it('never labels an unknown role as Assistant (Cursor-style top-level role)', () => {
    const dir = tmp();
    const f = path.join(dir, 't.jsonl');
    fs.writeFileSync(f, jsonl([
      { role: 'user', message: { content: [{ type: 'text', text: 'Cursor user message with enough text' }] } },
      { role: 'system', message: { content: [{ type: 'text', text: 'Cursor system message with enough text' }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'Cursor assistant reply with enough text' }] } },
    ]));
    expect(parseTranscript(f, 0)).toBe(
      '[User]: Cursor user message with enough text | [Assistant]: Cursor assistant reply with enough text',
    );
  });

  it('still parses Codex response_item messages', () => {
    const dir = tmp();
    const f = path.join(dir, 't.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'session_meta', payload: { id: 'x' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex user prompt with enough text' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex assistant answer with enough text' }] } },
    ]));
    expect(parseTranscript(f, 0)).toBe(
      '[User]: Codex user prompt with enough text | [Assistant]: Codex assistant answer with enough text',
    );
  });
});

describe('sessionStore gate', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('gates on parsed user/assistant chars, not raw transcript bytes', async () => {
    const dir = tmp();
    const f = path.join(dir, 't.jsonl');
    const reply = (i: number) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Reply ${i}: ${'w'.repeat(340)}` }] } });
    const toolOutput = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(20000) }] } };
    fs.writeFileSync(f, jsonl([toolOutput, ...Array.from({ length: 8 }, (_, i) => reply(i))]));

    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ result: { content: [{ text: 'ok' }] } }) }));
    vi.stubGlobal('fetch', fetchMock);
    const stateDir = path.join(dir, 'state');
    const run = () => sessionStore({
      input: JSON.stringify({ session_id: 's1', transcript_path: f, cwd: dir }),
      stateDir, worker: 'http://worker.invalid', token: 't', sessionKeys: ['session_id'], syncClaudeMd: false,
    });

    expect(parseTranscript(f, 0).length).toBeLessThan(4000);
    await run();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(stateDir, 'offset_s1'))).toBe(false);

    fs.appendFileSync(f, jsonl(Array.from({ length: 4 }, (_, i) => reply(i + 8))));
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(stateDir, 'offset_s1'), 'utf8')).toBe(String(fs.statSync(f).size));
  });
});

describe('tailTurns', () => {
  it('starts the 30k tail at a turn label, never mid-turn', () => {
    const turns = Array.from({ length: 200 }, (_, i) => `[${i % 2 ? 'Assistant' : 'User'}]: turn ${i} ${'x'.repeat(200)}`);
    const log = turns.join(' | ');
    const out: string = tailTurns(log, 30000);
    expect(out.length).toBeLessThanOrEqual(30000);
    expect(out).toMatch(/^\[(User|Assistant)\]: turn \d+ /);
    expect(log.endsWith(out)).toBe(true);
    expect(tailTurns('[User]: short', 30000)).toBe('[User]: short');
  });
});

describe('buildQueries', () => {
  const filler = /recent|decisions|outcomes|preferences|conventions|procedural/;

  it('skips ambient queries for the default project', () => {
    const q = buildQueries('how should I tune the reranker threshold for recall', 'default');
    expect(q.q1).toBe('how should I tune the reranker threshold for recall');
    expect(q.q2).toBeNull();
    expect(q.q3).toBeNull();
  });

  it('skips ambient queries when the prompt has no content words', () => {
    const q = buildQueries('yeah do that', 'gm-worker');
    expect(q.q2).toBeNull();
    expect(q.q3).toBeNull();
    expect(q.q1).not.toMatch(filler);
  });

  it('builds filler-free project-anchored ambient queries', () => {
    const q = buildQueries('fix the stop hook gate', 'gm-worker', 'I changed parseTranscript filters.');
    expect(q.q1).toBe('gm-worker stop hook gate');
    expect(q.q2).toBe('gm-worker stop hook gate');
    expect(q.q3).toBe('gm-worker changed parsetranscript filters');
    for (const s of [q.q1, q.q2, q.q3]) { expect(s).not.toMatch(filler); }
  });
});

describe('mergeResults', () => {
  const line = (s: number, t: string) => `[${s.toFixed(2)}] (proj →/episodic) 1d ago ● ${t}`;

  it('injects an ambient pick only at >= 0.9x the top Q1 score', () => {
    const r1 = [line(1.2, 'q1 top'), line(0.9, 'q1 second')].join('\n');
    const strong = line(1.1, 'ambient strong');
    const weak = line(1.0, 'ambient weak');
    expect(mergeResults(r1, [strong, weak])).toEqual([line(1.2, 'q1 top'), line(0.9, 'q1 second'), strong]);
  });

  it('injects no ambient lines when Q1 found nothing', () => {
    expect(mergeResults('', [line(1.5, 'ambient')])).toEqual([]);
  });
});

describe('detectProject outside git', () => {
  it('returns default for unmapped folders and uses the opt-in map file', () => {
    const home = tmp();
    const proj = path.join(home, 'Downloads', 'My_Axon Prep');
    const mapped = path.join(home, 'work', 'bayer', 'uav');
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(mapped, { recursive: true });

    expect(detectProject(home, home)).toBe('default');
    expect(detectProject(proj, home)).toBe('default');
    expect(detectProject(mapped, home)).toBe('default');

    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'gaussian-projects.json'), JSON.stringify({
      'bayer/uav': 'bayer-traitprediction',
      [proj]: 'axon',
    }));
    expect(detectProject(mapped, home)).toBe('bayer-traitprediction');
    expect(detectProject(proj, home)).toBe('axon');
    expect(detectProject(home, home)).toBe('default');
  });
});

describe('codex --sweep slot gate', () => {
  it('uses the same MIN_NEW_CHARS floor as sessionStore, so sub-floor sessions do not take the 5 slots', async () => {
    const { spawn } = await import('node:child_process');
    const http = await import('node:http');
    const home = tmp();
    const sessions = path.join(home, '.codex', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const rollout = (id: string, turns: number, mtimeSec: number) => {
      const p = path.join(sessions, `${id}.jsonl`);
      const meta = { type: 'session_meta', payload: { id, thread_source: 'user', cwd: home, base_instructions: 'i'.repeat(10000) } };
      const msg = (i: number) => ({ type: 'response_item', payload: { type: 'message', role: i % 2 ? 'assistant' : 'user', content: [{ type: i % 2 ? 'output_text' : 'input_text', text: `Turn ${i} ${'w'.repeat(420)}` }] } });
      fs.writeFileSync(p, jsonl([meta, ...Array.from({ length: turns }, (_, i) => msg(i))]));
      fs.utimesSync(p, mtimeSec, mtimeSec);
      return p;
    };
    const now = Date.now() / 1000;
    // Five newer sessions between the old 2000-char floor and the real 4000-char one; one older above it.
    for (let i = 0; i < 5; i++) { expect(parseTranscript(rollout(`small${i}`, 7, now - 60 - i), 0).length).toBeGreaterThan(2000); }
    expect(parseTranscript(path.join(sessions, 'small0.jsonl'), 0).length).toBeLessThan(4000);
    rollout('big', 14, now - 3600);

    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => { bodies.push(b); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result: { content: [{ text: 'ok' }] } })); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const script = path.join(__dirname, 'codex-gaussian-store.mjs');
      const child = spawn(process.execPath, [script, '--sweep'], {
        env: { ...process.env, HOME: home, USERPROFILE: home, GAUSSIAN_WORKER_URL: `http://127.0.0.1:${port}`, GAUSSIAN_AUTH_TOKEN: 't' },
      });
      child.stdin.end('{}');
      await new Promise((r) => child.on('exit', r));
    } finally {
      server.close();
    }
    expect(bodies).toHaveLength(1);
    expect(fs.readFileSync(path.join(home, '.codex', 'gaussian-state', 'offset_big'), 'utf8')).toBe(String(fs.statSync(path.join(sessions, 'big.jsonl')).size));
  }, 20000);
});
