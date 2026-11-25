import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error node:sqlite has no types under the Workers-only tsconfig; vitest runs this file in Node
import { DatabaseSync } from 'node:sqlite';
import { normalizeForExactMatch as workerNormalize } from '../src/storage';
import {
  MARK_WINDOW_S, aggregate, buildApplySql, buildIndex, injectedLinesOf, normalizeForExactMatch, resolveText, scanTranscript,
  // @ts-expect-error — plain .mjs script, no types
} from './backfill-used.mjs';

const jsonl = (recs: object[]) => `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`;
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const attach = (lines: string[], extra: object = {}) => ({
  type: 'attachment', timestamp: '2026-10-21T20:00:01Z',
  attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [`Current time: x\n\nRelevant session context (use as ground truth for recent work and decisions):\n${lines.join('\n')}`] },
  ...extra,
});

describe('normalizeForExactMatch copy', () => {
  it('agrees with the worker implementation', () => {
    const samples = [
      'Chose D1 over PlanetScale 3d ago ● for zero egress.', 'C++ vs C# in Node 22.1', 'Café — naïve résumé!!',
      'moved 5 years ago', 'about 2h ago ◑ trailing', 'Path C:/Users/lohit/file.csv.', '  spaces   and\ttabs ',
    ];
    for (const s of samples) { expect(normalizeForExactMatch(s)).toBe(workerNormalize(s)); }
  });
});

describe('injectedLinesOf', () => {
  it('takes memory lines from UserPromptSubmit attachments only', () => {
    expect(injectedLinesOf(attach(['[1.40] (p →/episodic) 2d ago ● fact one', 'not a memory line']))).toEqual(['[1.40] (p →/episodic) 2d ago ● fact one']);
    expect(injectedLinesOf(attach(['[1.40] (p) ● x'], { isSidechain: true }))).toEqual([]);
    expect(injectedLinesOf({ type: 'api-request-blob', message: { content: '[1.40] (p) ● x' } })).toEqual([]);
  });
});

describe('scanTranscript', () => {
  it('pairs each prompt\'s injected memories with that turn\'s reply and scores them with usedBy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-backfill-'));
    const f = path.join(dir, 's.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'user', timestamp: '2026-10-21T20:00:00Z', message: { role: 'user', content: 'when is the Axon round?' } },
      attach([
        '[1.40] (career →/episodic) 2d ago ● Axon interview: second round with Priya Raman on Dec 3, 2 PM ET',
        '[1.10] (tools →/procedural) 9d ago ◑ Background shell tasks: use run_in_background for long npm test runs',
      ]),
      { type: 'assistant', timestamp: '2026-10-21T20:00:05Z', message: { content: [{ type: 'text', text: 'Your Axon second round is with Priya Raman on Dec 3 at 2 PM ET.' }] } },
      { type: 'user', timestamp: '2026-10-21T21:00:00Z', message: { role: 'user', content: 'thanks' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'No problem.' }] } },
    ]));
    const r = await scanTranscript(f);
    expect(r.prompts).toBe(2);
    expect(r.minTs).toBe(at('2026-10-21T20:00:00Z'));
    expect(r.turns).toEqual([{ ts: at('2026-10-21T20:00:00Z'), items: [
      { text: 'Axon interview: second round with Priya Raman on Dec 3, 2 PM ET', used: true },
      { text: 'Background shell tasks: use run_in_background for long npm test runs', used: false },
    ] }]);
  });
});

describe('aggregate', () => {
  const index = buildIndex([
    { id: 'a', text: 'fact A' }, { id: 'b', text: 'Fact B, with punctuation!' }, { id: 'd1', text: 'dup' }, { id: 'd2', text: 'dup' },
  ]);

  it('resolves by exact text, then normalized text', () => {
    expect(resolveText(index, 'fact A')).toEqual({ ids: ['a'], how: 'exact' });
    expect(resolveText(index, 'fact b with punctuation')).toEqual({ ids: ['b'], how: 'normalized' });
    expect(resolveText(index, 'gone')).toEqual({ ids: [], how: null });
  });

  it('counts uses of one id inside the 10-minute window once, credits duplicates, reports unmatched', () => {
    const t0 = 1_800_000_000;
    const { perId, stats } = aggregate([
      { ts: t0 + MARK_WINDOW_S + 60, items: [{ text: 'fact A', used: true }] },
      { ts: t0, items: [{ text: 'fact A', used: true }, { text: 'dup', used: true }, { text: 'gone', used: true }] },
      { ts: t0 + 300, items: [{ text: 'fact A', used: true }, { text: 'Fact B, with punctuation!', used: false }] },
    ], index);
    expect(perId.get('a')).toMatchObject({ used_count: 2, first_seen_ts: t0, last_used_ts: t0 + MARK_WINDOW_S + 60 });
    expect(perId.get('b')).toMatchObject({ used_count: 0, first_seen_ts: t0 + 300, last_used_ts: null });
    expect(perId.get('d1')?.used_count).toBe(1);
    expect(perId.get('d2')?.used_count).toBe(1);
    expect(stats).toMatchObject({ lines: 6, matchedLines: 5, usedLines: 5 });
    expect([...stats.unmatchedTexts]).toEqual(['gone']);
    expect(stats.ambiguousTexts.size).toBe(1);
  });
});

describe('buildApplySql', () => {
  const known = 1_792_611_722;
  const until = known + 100_000;
  const perId = new Map([
    ['used', { used_count: 3, first_seen_ts: known + 10, last_used_ts: known + 500 }],
    ['seen', { used_count: 0, first_seen_ts: known + 20, last_used_ts: null }],
    ['live', { used_count: 2, first_seen_ts: known + 30, last_used_ts: known + 600 }],
    ["o'dd", { used_count: 1, first_seen_ts: known, last_used_ts: known + 5 }],
    ['sess', { used_count: 4, first_seen_ts: known, last_used_ts: known + 50 }],
  ]);
  const run = () => {
    const sql = buildApplySql(perId, known, until, 'test');
    const db = new DatabaseSync(':memory:');
    db.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, used_count INTEGER NOT NULL DEFAULT 0, last_used INTEGER, usage_known_since INTEGER, memory_type TEXT NOT NULL DEFAULT 'episodic')");
    db.exec("INSERT INTO memories (id) VALUES ('used'), ('seen'), ('untouched'), ('o''dd')");
    db.exec("INSERT INTO memories (id, memory_type) VALUES ('sess', 'session')");
    // Marked live by the Stop hook after the hooks were installed.
    db.exec(`INSERT INTO memories (id, used_count, last_used, usage_known_since) VALUES ('live', 1, ${known + 9000}, ${known + 9000})`);
    db.exec(sql);
    db.exec(sql);
    return { sql, rows: Object.fromEntries((db.prepare('SELECT * FROM memories').all() as Record<string, unknown>[]).map(r => [r.id, r])) };
  };

  it('sets usage history only on rows the backfill counted as used, and is safe to run twice', () => {
    const { rows } = run();
    expect(rows.used).toMatchObject({ used_count: 3, last_used: known + 500, usage_known_since: known });
    expect(rows["o'dd"]).toMatchObject({ used_count: 1, usage_known_since: known });
    expect(rows.seen).toMatchObject({ used_count: 0, last_used: null, usage_known_since: null });
    expect(rows.untouched).toMatchObject({ used_count: 0, usage_known_since: null });
    expect(rows.sess).toMatchObject({ used_count: 0, usage_known_since: null });
  });

  it('never touches a row the live hook already marked, so no turn is counted twice', () => {
    const { sql, rows } = run();
    expect(rows.live).toMatchObject({ used_count: 1, last_used: known + 9000, usage_known_since: known + 9000 });
    expect(sql).not.toMatch(/usage_known_since >/);
    expect(sql).toContain(`--until ${until}`);
  });
});

describe('--until cutoff', () => {
  it('aggregate drops turns after until', () => {
    const index = buildIndex([{ id: 'a', text: 'fact A' }]);
    const t0 = 1_800_000_000;
    const { perId, stats } = aggregate([
      { ts: t0, items: [{ text: 'fact A', used: true }] },
      { ts: t0 + 3600, items: [{ text: 'fact A', used: true }] },
    ], index, t0 + 60);
    expect(perId.get('a')).toMatchObject({ used_count: 1, last_used_ts: t0 });
    expect(stats).toMatchObject({ turns: 1, droppedAfterUntil: 1 });
  });
});

describe('scanTranscript scores with the prompt', () => {
  it('does not count a memory whose overlap with the reply came from the user\'s prompt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-backfill-'));
    const f = path.join(dir, 'p.jsonl');
    fs.writeFileSync(f, jsonl([
      { type: 'user', timestamp: '2026-10-21T20:00:00Z', message: { role: 'user', content: 'draft a note to Jaelin about scheduling the coding interview' } },
      attach(['[1.40] (career →/episodic) 2d ago ● Chose to check in with Jaelin about scheduling the coding interview']),
      { type: 'assistant', timestamp: '2026-10-21T20:00:05Z', message: { content: [{ type: 'text', text: 'Hi Jaelin, could we find a time for scheduling the coding interview?' }] } },
    ]));
    const r = await scanTranscript(f);
    expect(r.turns[0].items).toEqual([{ text: 'Chose to check in with Jaelin about scheduling the coding interview', used: false }]);
  });
});
