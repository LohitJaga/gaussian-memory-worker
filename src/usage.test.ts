// @ts-expect-error node:fs has no types under the Workers-only tsconfig; vitest runs this file in Node
import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error node:sqlite has no types under the Workers-only tsconfig; vitest runs this file in Node
import { DatabaseSync } from 'node:sqlite';

vi.mock('./embed', async (orig) => {
  const actual = await orig<typeof import('./embed')>();
  const unit = () => { const v = new Float32Array(8); v[0] = 1; return v; };
  return { ...actual, embed: vi.fn(async () => unit()), batchEmbed: vi.fn(async (t: string[]) => t.map(unit)) };
});

import { handleToolCall } from './tools';
import { markUsed, ensureUsageColumns, resetUsageColumnsForTest, MARK_USED_WINDOW_S } from './usage';
import { deserializeSigma, meanSigma, serializeSigma } from './gaussian';

// memory_mark_used against a real SQLite database (node:sqlite has no FTS5, so only the memories
// table is taken from schema.sql) behind a minimal D1 shim. Batches run inside one transaction,
// like D1's.

function d1(db: DatabaseSync) {
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    first: async () => (db.prepare(sql).get(...(params as any[])) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as any[])) as any[] }),
    run: async () => {
      const r = db.prepare(sql).run(...(params as any[]));
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (s: any[]) => {
      const out: any[] = [];
      db.exec('BEGIN');
      try { for (const x of s) { out.push(await x.run()); } db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      return out;
    },
  };
}

const SCHEMA = fs.readFileSync(new URL('../schema.sql', (import.meta as any).url), 'utf8');
const MEMORIES_DDL = (SCHEMA.match(/CREATE TABLE IF NOT EXISTS memories \([\s\S]*?\n\);/) ?? [''])[0];
const sig = (x: number) => serializeSigma(new Float32Array(8).fill(x));
const NOW = 1_800_000_000;

let db: DatabaseSync;
let kv: Map<string, string>;
const env = () => ({
  DB: d1(db),
  KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
}) as any;
const mem = (id: string, type = 'episodic', project = 'default', lastUsed: number | null = null) =>
  db.prepare(`INSERT INTO memories (id, text, sigma_diagonal, timestamp, memory_type, domain, project, access_count, last_used)
              VALUES (?, ?, ?, ?, ?, 'infra', ?, 2, ?)`).run(id, `memory ${id}`, sig(0.6), NOW - 86400, type, project, lastUsed);
const row = (id: string) => db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as any;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(MEMORIES_DDL);
  db.exec('CREATE TABLE memory_sigma_history (id TEXT PRIMARY KEY, memory_id TEXT, sigma REAL, event_type TEXT, recorded_at INTEGER)');
  kv = new Map();
  resetUsageColumnsForTest();
});

describe('usage columns', () => {
  it('schema.sql declares used_count (default 0), last_used and usage_known_since', () => {
    mem('a');
    const r = row('a');
    expect(r.used_count).toBe(0);
    expect(r.last_used).toBeNull();
    expect(r.usage_known_since).toBeNull();
  });

  it('ensureUsageColumns adds them to a pre-existing table and is safe to repeat', async () => {
    db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, text TEXT)');
    db.exec("INSERT INTO memories (id, text) VALUES ('old', 'x')");
    await ensureUsageColumns(env());
    resetUsageColumnsForTest();
    await ensureUsageColumns(env());
    expect(row('old')).toMatchObject({ used_count: 0, last_used: null, usage_known_since: null });
  });

  it('the migration file applies cleanly to the pre-change table', () => {
    db = new DatabaseSync(':memory:');
    db.exec(MEMORIES_DDL.replace(/,\s*--[\s\S]*?usage_known_since INTEGER/, ''));
    expect(db.prepare('PRAGMA table_info(memories)').all().some((c: any) => c.name === 'used_count')).toBe(false);
    db.exec(fs.readFileSync(new URL('../sql/manual/0001_usage_columns.sql', (import.meta as any).url), 'utf8'));
    const cols = db.prepare('PRAGMA table_info(memories)').all().map((c: any) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['used_count', 'last_used', 'usage_known_since']));
  });

  it('is not in wrangler\'s default migrations/ folder, so `d1 migrations apply` cannot re-add the columns', () => {
    const dir = new URL('../migrations/', (import.meta as any).url);
    const files: string[] = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    const adds = files.filter(f => /used_count/.test(fs.readFileSync(new URL(f, dir), 'utf8')));
    expect(adds).toEqual([]);
  });
});

describe('markUsed', () => {
  it('counts a use, gently sharpens sigma and starts the usage history', async () => {
    mem('fact');
    const r = await markUsed(env(), ['fact'], undefined, NOW);
    expect(r.marked).toEqual(['fact']);
    const after = row('fact');
    expect(after.used_count).toBe(1);
    expect(after.last_used).toBe(NOW);
    expect(after.usage_known_since).toBe(NOW);
    expect(meanSigma(deserializeSigma(after.sigma_diagonal))).toBeCloseTo(0.6 * 0.95, 5);
  });

  it('does not refresh ranking signals: last_accessed, access_count and the hot tier stay as they were', async () => {
    mem('stale');
    db.prepare('UPDATE memories SET last_accessed = ? WHERE id = ?').run(NOW - 90 * 86400, 'stale');
    kv.set('hot:recent_ids', JSON.stringify(['other']));
    await markUsed(env(), ['stale'], undefined, NOW);
    const after = row('stale');
    expect(after.used_count).toBe(1);
    expect(after.access_count).toBe(2);
    expect(after.last_accessed).toBe(NOW - 90 * 86400);
    expect(JSON.parse(kv.get('hot:recent_ids') ?? '[]')).toEqual(['other']);
  });

  it('never marks session summaries and reports unknown ids', async () => {
    mem('sess', 'session');
    const r = await markUsed(env(), ['sess', 'ghost'], undefined, NOW);
    expect(r).toMatchObject({ marked: [], session: ['sess'], notFound: ['ghost'] });
    expect(row('sess')).toMatchObject({ used_count: 0, access_count: 2, sigma_diagonal: sig(0.6) });
  });

  it('counts an id once within 10 minutes, including duplicates in one call', async () => {
    mem('fact');
    await markUsed(env(), ['fact', 'fact'], undefined, NOW);
    const again = await markUsed(env(), ['fact'], undefined, NOW + MARK_USED_WINDOW_S - 1);
    expect(again.recent).toEqual(['fact']);
    expect(row('fact').used_count).toBe(1);
    await markUsed(env(), ['fact'], undefined, NOW + MARK_USED_WINDOW_S);
    expect(row('fact').used_count).toBe(2);
  });

  it('keeps the original usage_known_since on later marks', async () => {
    mem('fact');
    db.prepare('UPDATE memories SET usage_known_since = ? WHERE id = ?').run(NOW - 30 * 86400, 'fact');
    await markUsed(env(), ['fact'], undefined, NOW);
    expect(row('fact').usage_known_since).toBe(NOW - 30 * 86400);
  });

  it('a raced pre-check: the guarded UPDATE and history INSERT write nothing and the id is not reported marked', async () => {
    mem('fact');
    db.prepare('UPDATE memories SET sigma_diagonal = ? WHERE id = ?').run(sig(1.5), 'fact');
    const e = env();
    const batch = e.DB.batch;
    // A concurrent call counts the id between this call's SELECT and its batch.
    e.DB.batch = async (s: any[]) => {
      db.prepare('UPDATE memories SET used_count = 1, last_used = ? WHERE id = ?').run(NOW - 10, 'fact');
      return batch(s);
    };
    const r = await markUsed(e, ['fact'], undefined, NOW);
    expect(r.marked).toEqual([]);
    expect(r.recent).toEqual(['fact']);
    expect(row('fact')).toMatchObject({ used_count: 1, last_used: NOW - 10, sigma_diagonal: sig(1.5) });
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_sigma_history').get()).toEqual({ n: 0 });
  });

  it('writes a sigma history row for a counted use that moves sigma by 0.05+', async () => {
    mem('fact');
    db.prepare('UPDATE memories SET sigma_diagonal = ? WHERE id = ?').run(sig(1.5), 'fact');
    expect((await markUsed(env(), ['fact'], undefined, NOW)).marked).toEqual(['fact']);
    expect(db.prepare('SELECT memory_id, event_type, recorded_at FROM memory_sigma_history').all())
      .toEqual([{ memory_id: 'fact', event_type: 'sharpen', recorded_at: NOW }]);
  });

  it('with project set, marks only that project or default', async () => {
    mem('mine', 'episodic', 'gm');
    mem('shared', 'episodic', 'default');
    mem('theirs', 'episodic', 'bayer');
    const r = await markUsed(env(), ['mine', 'shared', 'theirs'], 'gm', NOW);
    expect(r.marked.sort()).toEqual(['mine', 'shared']);
    expect(r.otherProject).toEqual(['theirs']);
    expect(row('theirs').used_count).toBe(0);
  });
});

describe('memory_mark_used tool', () => {
  it('is listed with a max of 50 ids and reports what it did', async () => {
    const { TOOLS } = await import('./tools');
    const tool = TOOLS.find(t => t.name === 'memory_mark_used') as any;
    expect(tool.inputSchema.required).toEqual(['ids']);
    expect(tool.inputSchema.properties.ids.maxItems).toBe(50);
    mem('a');
    mem('s', 'session');
    expect(await handleToolCall('memory_mark_used', { ids: ['a', 's', 'nope'] }, env())).toBe('MARKED 1 (skipped: 1 session, 1 not found)');
    expect(await handleToolCall('memory_mark_used', { ids: ['a'] }, env())).toBe('MARKED 0 (skipped: 1 already marked in the last 10 min)');
  });

  it('rejects more than 50 ids and non-array ids without writing', async () => {
    mem('a');
    const many = Array.from({ length: 51 }, () => 'a');
    expect(await handleToolCall('memory_mark_used', { ids: many }, env())).toMatch(/^ERROR: .*at most 50/);
    expect(await handleToolCall('memory_mark_used', { ids: 'a' }, env())).toMatch(/^ERROR/);
    expect(row('a').used_count).toBe(0);
  });
});
