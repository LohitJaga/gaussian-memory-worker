import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupInjectedState, distinctiveTokens, isPromptRecord, lastTurnAssistantText, markUsedFromState, memoryTextOf, mergeResults, saveInjected,
  splitIdToken, stripIdTokens, usedBy,
  // @ts-expect-error — plain .mjs hook module, no types
} from './gaussian-lib.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gm-usage-'));
const jsonl = (recs: object[]) => `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`;

const AXON_REPLY = 'Your Axon second round is with Priya Raman on Dec 3 at 2 PM ET. It is system design, so I would '
  + 'prep the evidence ingestion pipeline: chunked uploads, retries, and how you would shard the metadata store.';
const AXON_MEMORY = 'Axon interview: second round with Priya Raman on Dec 3, 2 PM ET, system design on the evidence pipeline';
const SHELL_MEMORY = 'Background shell tasks: use run_in_background for long npm test runs and wait for the notification instead of polling';
const STYLE_MEMORY = 'Lohit prefers concise responses with no emojis and file:line references in code reviews';

describe('usedBy', () => {
  it('counts a memory the reply clearly drew on', () => {
    expect(usedBy(AXON_MEMORY, AXON_REPLY)).toBe(true);
  });

  it('does not count an unrelated injected memory (background shell tasks vs the Axon reply)', () => {
    expect(usedBy(SHELL_MEMORY, AXON_REPLY)).toBe(false);
    expect(usedBy(STYLE_MEMORY, AXON_REPLY)).toBe(false);
  });

  it('counts a copied 6-word phrase even with little other overlap', () => {
    const mem = 'Bayer UAV: use the PHTs merged CSV from DRUM, not the tif rasters, joined on Field-Location + Year + Plot';
    expect(usedBy(mem, 'Right, so we use the PHTs merged CSV from that share.')).toBe(true);
  });

  it('needs 3 shared distinctive tokens AND 30% of the memory', () => {
    const mem = 'Deploy order: wrangler deploy from gaussian-memory-worker after npm run check, then copy hooks into the Claude hooks folder and restart Claude Code';
    expect(usedBy(mem, 'The wrangler output and the check look fine.')).toBe(false);
    expect(usedBy(mem, 'Ran wrangler deploy, check passed, copied hooks; restart Claude Code to pick them up.')).toBe(true);
  });

  it('ignores corpus boilerplate: names, months and "memory" words do not make a match', () => {
    const mem = 'Sat Nov 7 2026: Lohit decided the memory session context matters';
    expect(usedBy(mem, 'On Nov 7 Lohit talked about memory and session context.')).toBe(false);
  });

  it('distinctive tokens are 4+ character non-stopwords: no numbers, number-like tokens or short names', () => {
    expect([...distinctiveTokens('Chose D1 over AWS RDS, saves $40 per month on 2 GB')]).toEqual(['saves']);
    expect([...distinctiveTokens('Study 1:30-5 PM on 2026-11-18 for 417, 420 and v1.2.0; 3rd try, 90-minute nap, 10am call')])
      .toEqual(['study', 'call']);
  });

  it('numbers, times, dates and versions never make a match', () => {
    const mem = 'STAT 417 HW4 due 2026-11-18 at 11:59, quiz 420 at 1:30, notes v1.2.0';
    expect(usedBy(mem, 'STAT 417 is due 2026-11-18 at 11:59; 420 is at 1:30 with v1.2.0 notes.')).toBe(false);
    expect(usedBy('Selected HW4, Exercise 4.1 with parameters 5, 1/2, and 1/4 for practice', 'For HW4 4.1, plug in 5, 1/2 and 1/4 for it.')).toBe(false);
  });

  it('strips stored relative ages before tokenizing', () => {
    expect([...distinctiveTokens('Reviewed the deploy 4 hours ago, about 2 days ago, ~3 weeks ago and 5h ago')]).toEqual(['reviewed', 'deploy']);
    const mem = 'Gym 4 hours ago; dinner about 3 weeks ago; cardio 2 minutes ago';
    expect(usedBy(mem, 'That took 4 hours and 3 weeks of minutes, gym and cardio aside.')).toBe(false);
  });

  it('ignores words the reply took from the user\'s prompt', () => {
    const mem = 'Chose to check in with Jaelin about scheduling the coding interview';
    const reply = 'Hi Jaelin, could we find a time for scheduling the coding interview?';
    expect(usedBy(mem, reply)).toBe(true);
    expect(usedBy(mem, reply, 'draft a note to Jaelin about scheduling the coding interview')).toBe(false);
  });

  it('a short memory needs 3 shared 4+ character tokens; short names like AR, D1, MA never count', () => {
    expect(usedBy('AR(2) and MA(1) in R for HW4 via D1', 'AR, MA, R, HW4 and D1 all done.')).toBe(false);
    // Extractor boilerplate ("Planned") is not evidence either.
    expect(usedBy('Planned to do 3-5 Axon problems on 2026-11-18 before buying drinks and weed and playing',
      'Planned: weed tonight, 3-5 Axon reps on 2026-11-18.')).toBe(false);
  });

  it('a copied 6-word phrase does not count when the prompt contains it', () => {
    const mem = 'Bayer UAV: use the PHTs merged CSV from DRUM, not the tif rasters';
    const reply = 'Right, so we use the PHTs merged CSV from that share.';
    expect(usedBy(mem, reply, 'should we use the PHTs merged CSV from DRUM')).toBe(false);
    expect(usedBy(mem, reply, 'which file?')).toBe(true);
  });

  it('is false for empty input', () => {
    expect(usedBy('', AXON_REPLY)).toBe(false);
    expect(usedBy(AXON_MEMORY, '')).toBe(false);
  });
});

describe('id tokens', () => {
  const line = '[1.42] (career →/episodic) 2d ago ● Axon interview Dec 3 ⟨id:1a2b3c4d-0000-4000-8000-000000000001⟩';

  it('splits the id off a result line and recovers the memory text', () => {
    expect(splitIdToken(line)).toEqual({ line: '[1.42] (career →/episodic) 2d ago ● Axon interview Dec 3', id: '1a2b3c4d-0000-4000-8000-000000000001' });
    expect(memoryTextOf(line)).toBe('Axon interview Dec 3');
    expect(memoryTextOf('[1.10] (x →/episodic) 1d ago ○ [SUPERSEDED] old plan ⟨id:abc⟩')).toBe('old plan');
  });

  it('only the trailing token is the id: a token inside the memory text stays in the text', () => {
    const inner = '[1.30] (gm →/episodic) 1d ago ● Format is "⟨id:<uuid>⟩", e.g. ⟨id:deadbeef⟩ at line end ⟨id:real-id-1⟩';
    expect(splitIdToken(inner)).toEqual({ line: '[1.30] (gm →/episodic) 1d ago ● Format is "⟨id:<uuid>⟩", e.g. ⟨id:deadbeef⟩ at line end', id: 'real-id-1' });
    expect(memoryTextOf(inner)).toBe('Format is "⟨id:<uuid>⟩", e.g. ⟨id:deadbeef⟩ at line end');
    expect(splitIdToken('[1.0] (x) ● mentions ⟨id:fake⟩ in the middle')).toEqual({ line: '[1.0] (x) ● mentions ⟨id:fake⟩ in the middle', id: '' });
    expect(stripIdTokens(`${inner}\n${inner}`)).toBe(`${splitIdToken(inner).line}\n${splitIdToken(inner).line}`);
  });

  it('stripIdTokens leaves no token anywhere in a block', () => {
    expect(stripIdTokens(`${line}\n${line}`)).not.toContain('⟨id:');
  });

  it('mergeResults still collapses two copies of one memory text that carry different ids', () => {
    const a = '[1.20] (p →/episodic) 1d ago ● same short text ⟨id:aaa⟩';
    const b = '[1.10] (p →/episodic) 3d ago ● same short text ⟨id:bbb⟩';
    expect(mergeResults([a, b].join('\n'), [])).toEqual([a]);
  });
});

describe('lastTurnAssistantText', () => {
  it('returns all assistant text since the last typed prompt, skipping tool results and sub-agents', () => {
    const dir = tmp();
    const f = path.join(dir, 't.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'user', message: { role: 'user', content: 'old prompt' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'OLD REPLY' }] } },
      { type: 'user', message: { role: 'user', content: 'when is the Axon interview?' } },
      { type: 'attachment', attachment: { type: 'hook_additional_context', content: ['[1.4] (x) ● injected'] } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'tool_use', name: 'Read' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'TOOL OUTPUT' }] } },
      { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'SUBAGENT' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Part one.' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Part two.' }] } },
    ]));
    expect(lastTurnAssistantText(f)).toBe('Part one.\nPart two.');
  });

  it('a background <task-notification> record does not start a new turn', () => {
    const dir = tmp();
    const f = path.join(dir, 'n.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'user', message: { role: 'user', content: 'when is the Axon interview?' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Dec 3 at 2 PM.' }] } },
      { type: 'user', message: { role: 'user', content: '<task-notification>\n<task-id>abc</task-id>\n<status>completed</status>' } },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<task-notification>\n<task-id>def</task-id>' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'The background run finished.' }] } },
    ]));
    expect(lastTurnAssistantText(f)).toBe('Dec 3 at 2 PM.\nThe background run finished.');
    expect(isPromptRecord({ type: 'user', message: { role: 'user', content: '<task-notification>x' } })).toBe(false);
    expect(isPromptRecord({ type: 'user', message: { role: 'user', content: 'a real prompt' } })).toBe(true);
  });

  it('reads Codex rollout lines', () => {
    const dir = tmp();
    const f = path.join(dir, 'r.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'codex answer' }] } },
    ]));
    expect(lastTurnAssistantText(f)).toBe('codex answer');
  });
});

describe('markUsedFromState', () => {
  afterEach(() => vi.unstubAllGlobals());

  const setup = (reply: string) => {
    const dir = tmp();
    const transcript = path.join(dir, 't.jsonl');
    fs.writeFileSync(transcript, jsonl([
      { type: 'user', message: { role: 'user', content: 'when is my Axon round?' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } },
    ]));
    const stateDir = path.join(dir, 'state');
    saveInjected(stateDir, 'sess-1', 'career', [
      { id: 'id-axon', text: AXON_MEMORY },
      { id: 'id-shell', text: SHELL_MEMORY },
      { id: 'id-axon', text: AXON_MEMORY },
    ]);
    const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, json: async () => ({ result: { content: [{ text: 'MARKED 1' }] } }) }));
    vi.stubGlobal('fetch', fetchMock);
    const input = JSON.stringify({ session_id: 'sess-1', transcript_path: transcript });
    return { stateDir, fetchMock, input };
  };

  it('sends only the used ids, once, then removes the state so a second Stop sends nothing', async () => {
    const { stateDir, fetchMock, input } = setup(AXON_REPLY);
    const ids = await markUsedFromState({ input, stateDir, worker: 'http://w', token: 't' });
    expect(ids).toEqual(['id-axon']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.params).toEqual({ name: 'memory_mark_used', arguments: { ids: ['id-axon'], project: 'career' } });
    expect(fs.readdirSync(stateDir)).toEqual([]);
    expect(await markUsedFromState({ input, stateDir, worker: 'http://w', token: 't' })).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('waits for a reply that lands in the transcript just after Stop fires', async () => {
    const { stateDir, fetchMock } = setup(AXON_REPLY);
    const dir = tmp();
    const transcript = path.join(dir, 'late.jsonl');
    fs.writeFileSync(transcript, jsonl([{ type: 'user', message: { role: 'user', content: 'when is my Axon round?' } }]));
    setTimeout(() => {
      fs.appendFileSync(transcript, jsonl([{ type: 'assistant', message: { content: [{ type: 'text', text: AXON_REPLY }] } }]));
    }, 500);
    const entries: Record<string, unknown>[] = [];
    const ids = await markUsedFromState({
      input: JSON.stringify({ session_id: 'sess-1', transcript_path: transcript }),
      stateDir, worker: 'http://w', token: 't', log: (e: Record<string, unknown>) => entries.push(e),
    });
    expect(ids).toEqual(['id-axon']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(entries[0].result).toBe('marked');
    expect(entries[0].retries).toBeGreaterThan(0);
  });

  it('adds the final message when the transcript only has the turn\'s earlier text', async () => {
    const { stateDir, fetchMock } = setup(AXON_REPLY);
    const dir = tmp();
    const transcript = path.join(dir, 'partial.jsonl');
    fs.writeFileSync(transcript, jsonl([
      { type: 'user', message: { role: 'user', content: 'when is my Axon round?' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Checking your calendar.' }] } },
    ]));
    const entries: Record<string, unknown>[] = [];
    const ids = await markUsedFromState({
      input: JSON.stringify({ session_id: 'sess-1', transcript_path: transcript, last_assistant_message: AXON_REPLY }),
      stateDir, worker: 'http://w', token: 't', log: (e: Record<string, unknown>) => entries.push(e),
    });
    expect(ids).toEqual(['id-axon']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(entries[0].result).toBe('marked');
  });

  it('does not use last_assistant_message when this turn wrote no text at all', async () => {
    const { stateDir, fetchMock } = setup(AXON_REPLY);
    const dir = tmp();
    const transcript = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(transcript, jsonl([{ type: 'user', message: { role: 'user', content: 'when is my Axon round?' } }]));
    const ids = await markUsedFromState({
      input: JSON.stringify({ session_id: 'sess-1', transcript_path: transcript, last_assistant_message: AXON_REPLY }),
      stateDir, worker: 'http://w', token: 't',
    });
    expect(ids).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  }, 10000);

  it('scores with the prompt saved in the state file', async () => {
    const { stateDir, fetchMock, input } = setup(AXON_REPLY);
    const file = path.join(stateDir, 'injected_sess-1.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...state, prompt: `Recap: ${AXON_REPLY}` }));
    expect(await markUsedFromState({ input, stateDir, worker: 'http://w', token: 't' })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips scoring when the transcript turn has no reply text, instead of using last_assistant_message', async () => {
    const { stateDir, fetchMock } = setup(AXON_REPLY);
    const dir = tmp();
    const transcript = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(transcript, jsonl([
      { type: 'user', message: { role: 'user', content: 'when is my Axon round?' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
    ]));
    const input = JSON.stringify({ session_id: 'sess-1', transcript_path: transcript, last_assistant_message: AXON_REPLY });
    expect(await markUsedFromState({ input, stateDir, worker: 'http://w', token: 't' })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('makes no call when nothing injected was used, and never throws on a failing worker', async () => {
    const { stateDir, fetchMock, input } = setup('Sure, here is a haiku about autumn leaves.');
    expect(await markUsedFromState({ input, stateDir, worker: 'http://w', token: 't' })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    const again = setup(AXON_REPLY);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    await expect(markUsedFromState({ input: again.input, stateDir: again.stateDir, worker: 'http://w', token: 't' })).resolves.toEqual(['id-axon']);
    expect(await markUsedFromState({ input: 'not json', stateDir: again.stateDir, worker: 'http://w', token: 't' })).toEqual([]);
  });
});

describe('cleanupInjectedState', () => {
  it('removes injected_*.json files older than 24 h and leaves fresh and unrelated files', () => {
    const dir = tmp();
    const now = Date.now();
    for (const f of ['injected_old.json', 'injected_new.json', 'offsets_old.json']) { fs.writeFileSync(path.join(dir, f), '{}'); }
    const old = new Date(now - 25 * 3600 * 1000);
    fs.utimesSync(path.join(dir, 'injected_old.json'), old, old);
    fs.utimesSync(path.join(dir, 'offsets_old.json'), old, old);
    expect(cleanupInjectedState(dir, 24 * 3600 * 1000, now)).toBe(1);
    expect(fs.readdirSync(dir).sort()).toEqual(['injected_new.json', 'offsets_old.json']);
    expect(cleanupInjectedState(path.join(dir, 'missing'))).toBe(0);
  });
});

describe('gaussian-retrieve.mjs end to end', () => {
  it('asks for ids, injects no id tokens, and saves the injected set for the session', async () => {
    const calls: any[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const msg = JSON.parse(body);
        calls.push(msg.params);
        const text = msg.params.name === 'memory_retrieve'
          ? [
            `[1.40] (career →/episodic) 2d ago ● ${AXON_MEMORY} ⟨id:11111111-aaaa-4000-8000-000000000001⟩`,
            `[1.20] (tools →/procedural) 9d ago ◑ ${SHELL_MEMORY} ⟨id:22222222-bbbb-4000-8000-000000000002⟩`,
          ].join('\n')
          : '';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;
    const home = tmp();
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# existing profile, long enough to skip the bootstrap fetch');
    const stale = path.join(home, '.claude', 'gaussian-state', 'injected_dead-session.json');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, '{}');
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(stale, old, old);
    try {
      const hook = path.join(__dirname, 'gaussian-retrieve.mjs');
      const child = await new Promise<{ stdout: string }>((resolve) => {
        // Async spawn: a blocking spawnSync would starve the stub server running in this process.
        const p = spawn(process.execPath, [hook], {
          cwd: home,
          env: { ...process.env, HOME: home, USERPROFILE: home, GAUSSIAN_WORKER_URL: `http://127.0.0.1:${port}`, GAUSSIAN_AUTH_TOKEN: 't' },
        });
        let stdout = '';
        p.stdout.on('data', (c: Buffer) => { stdout += c; });
        p.on('close', () => resolve({ stdout }));
        p.stdin.end(JSON.stringify({ prompt: 'when is my Axon second round interview again?', session_id: 'sess-9', transcript_path: '' }));
      });
      const ctx = JSON.parse(child.stdout).hookSpecificOutput.additionalContext;
      expect(ctx).toContain(AXON_MEMORY);
      expect(ctx).not.toContain('⟨id:');
      expect(ctx).not.toContain('11111111');
      expect(calls.find(c => c.name === 'memory_retrieve').arguments.include_ids).toBe(true);
      const state = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'gaussian-state', 'injected_sess-9.json'), 'utf8'));
      expect(state.session_id).toBe('sess-9');
      expect(state.prompt).toBe('when is my Axon second round interview again?');
      expect(fs.existsSync(stale)).toBe(false);
      expect(state.items).toEqual([
        { id: '11111111-aaaa-4000-8000-000000000001', text: AXON_MEMORY },
        { id: '22222222-bbbb-4000-8000-000000000002', text: SHELL_MEMORY },
      ]);
    } finally {
      server.close();
    }
  });
});

