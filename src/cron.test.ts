import { beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error node:sqlite has no types under the Workers-only tsconfig; vitest runs this file in Node
import { DatabaseSync } from 'node:sqlite';

const mocks = vi.hoisted(() => ({ classified: [] as string[] }));
vi.mock('./embed', async (orig) => ({
  ...(await orig<typeof import('./embed')>()),
  batchEmbed: vi.fn(async (texts: string[]) => texts.map(t => new Float32Array(t.includes('unrelated') ? [0, 1] : [1, 0]))),
}));
vi.mock('./domain', async (orig) => ({
  ...(await orig<typeof import('./domain')>()),
  ensureDomainColumns: vi.fn(async () => {}),
  classifyBatchDomains: vi.fn(async (texts: string[]) => { mocks.classified.push(...texts); return texts.map(() => 'general'); }),
}));
vi.mock('./rebuild', () => ({ applyBatchAssignments: vi.fn(async () => 0) }));

import { updateDecay, pruneJunkMemories, cronRebuildBatch, consolidateColdMemories, cleanupSingletons, SIGMA_CAP, REBUILD_CURSOR_KEY } from './cron';
import { REBUILD_DIRTY_KEY } from './domain';
import { deserializeSigma, serializeSigma, meanSigma } from './gaussian';

const writes: { sql: string; params: unknown[] }[] = [];
function d1(db: DatabaseSync) {
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    first: async () => (db.prepare(sql).get(...(params as any[])) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as any[])) as any[] }),
    run: async () => { writes.push({ sql, params }); db.prepare(sql).run(...(params as any[])); return { success: true }; },
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (s: any[]) => Promise.all(s.map(x => x.run())) };
}

let db: DatabaseSync;
let kv: Map<string, string>;
const deleted: string[] = [];
const env = () => ({
  DB: d1(db),
  KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); }, delete: async (k: string) => { kv.delete(k); } },
  VECTORIZE: { deleteByIds: async (ids: string[]) => { deleted.push(...ids); }, upsert: async () => {}, getByIds: async () => [] },
}) as any;

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const sigma = (v: number) => serializeSigma(new Float32Array(8).fill(v));
// Rows default to a known usage history (usage_known_since 60 days ago) so decay can see them;
// pass known = null for a row whose history is unknown.
const mem = (id: string, text: string, ageDays: number, s = sigma(0.5), type = 'episodic', domain = 'tech', known: number | null = now() - 60 * DAY) =>
  db.prepare('INSERT INTO memories (id, text, timestamp, memory_type, domain, sigma_diagonal, access_count, usage_known_since) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
    .run(id, text, now() - ageDays * DAY, type, domain, s, known);
const exists = (id: string) => Boolean(db.prepare('SELECT 1 FROM memories WHERE id = ?').get(id));
const sigmaOf = (id: string) => meanSigma(deserializeSigma((db.prepare('SELECT sigma_diagonal FROM memories WHERE id = ?').get(id) as any).sigma_diagonal));

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE memories (id TEXT PRIMARY KEY, text TEXT, timestamp INTEGER, memory_type TEXT, domain TEXT, project TEXT,
             sigma_diagonal TEXT, access_count INTEGER DEFAULT 0,
             used_count INTEGER NOT NULL DEFAULT 0, last_used INTEGER, usage_known_since INTEGER);
           CREATE TABLE memories_fts (id TEXT, text TEXT);
           CREATE TABLE memory_relations (from_id TEXT, to_id TEXT);
           CREATE TABLE memory_entities (memory_id TEXT);
           CREATE TABLE memory_sigma_history (memory_id TEXT);
           CREATE TABLE domain_anchors (name TEXT PRIMARY KEY, embedding TEXT, memory_count INTEGER, last_summarized_count INTEGER);
           INSERT INTO domain_anchors VALUES ('tech', '[1,0]', 3, 0);`);
  writes.length = 0;
  kv = new Map();
  deleted.length = 0;
  mocks.classified.length = 0;
});

describe('updateDecay', () => {
  it('never deletes a never-accessed memory, and caps sigma at the old prune threshold', async () => {
    mem('fuzzy', 'Received a 56 on the STAT 513 midterm', 40, sigma(1.99));
    mem('fresh', 'Chose D1 over PlanetScale for zero egress fees', 1, sigma(0.5));

    await updateDecay(env());
    await updateDecay(env());

    expect(exists('fuzzy')).toBe(true);
    expect(deleted).toEqual([]);
    expect(sigmaOf('fuzzy')).toBeLessThanOrEqual(SIGMA_CAP);
    expect(sigmaOf('fuzzy')).toBeCloseTo(SIGMA_CAP, 5);
  });

  it('applies the same decay to an old never-accessed memory as to a new one (no cold 3x penalty)', async () => {
    mem('old', 'Received a 56 on the STAT 513 midterm', 40, sigma(0.5));
    mem('new', 'Chose D1 over PlanetScale for zero egress fees', 1, sigma(0.5));

    await updateDecay(env());

    expect(sigmaOf('old')).toBeCloseTo(sigmaOf('new'), 6);
  });
});

describe('updateDecay paging', () => {
  it('pages through the table across runs and never rewrites capped rows', async () => {
    db.exec('BEGIN');
    for (let i = 0; i < 1000; i++) { mem(`r${i}`, `memory ${i}`, 1, i === 700 ? sigma(SIGMA_CAP) : sigma(0.5)); }
    db.exec('COMMIT');
    const touched = () => new Set(writes.filter(w => w.sql.startsWith('UPDATE memories SET sigma_diagonal')).map(w => w.params[1] as string));

    await updateDecay(env());
    const first = touched();
    writes.length = 0;
    await updateDecay(env());
    const second = touched();

    expect(first.size).toBe(500);
    expect(second.size).toBe(499);
    expect([...second].some(id => first.has(id))).toBe(false);
    expect(first.has('r700') || second.has('r700')).toBe(false);
  });
});

describe('pruneJunkMemories', () => {
  it('keeps a 40-day-old real episodic memory with access_count 0 and prunes an old meta row', async () => {
    mem('real', 'Received a 56 on the STAT 513 midterm', 40);
    mem('meta', 'Established context for recent work and decisions', 40);
    mem('meta-new', 'Established context for recent work and decisions', 5);

    const n = await pruneJunkMemories(env());

    expect(n).toBe(1);
    expect(exists('real')).toBe(true);
    expect(exists('meta')).toBe(false);
    expect(exists('meta-new')).toBe(true);
    expect(deleted).toEqual(['meta']);
  });
});

describe('cronRebuildBatch cursor', () => {
  it('re-classifies each general row at most once, and picks up new general rows', async () => {
    mem('g1', 'general one', 3, sigma(0.5), 'episodic', 'general');
    mem('t1', 'tech one', 3);
    mem('g2', 'general two', 2, sigma(0.5), 'episodic', 'general');

    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified).toEqual(['general one', 'general two']);

    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified).toEqual(['general one', 'general two']);

    mem('g3', 'general three', 0, sigma(0.5), 'episodic', 'general');
    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified).toEqual(['general one', 'general two', 'general three']);
  });

  it('resumes after the last row of a limited batch', async () => {
    mem('g1', 'general one', 3, sigma(0.5), 'episodic', 'general');
    mem('g2', 'general two', 2, sigma(0.5), 'episodic', 'general');

    await cronRebuildBatch(env(), 1, 60_000);
    await cronRebuildBatch(env(), 1, 60_000);
    await cronRebuildBatch(env(), 1, 60_000);

    expect(mocks.classified).toEqual(['general one', 'general two']);
  });
});

describe('cronRebuildBatch: anchors and dirty rows', () => {
  it('does not advance the cursor when there are no anchors to classify against', async () => {
    db.exec('DELETE FROM domain_anchors');
    mem('g1', 'general one', 3, sigma(0.5), 'episodic', 'general');
    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified).toEqual([]);
    expect(kv.has(REBUILD_CURSOR_KEY)).toBe(false);

    db.exec("INSERT INTO domain_anchors VALUES ('tech', '[1,0]', 3, 0)");
    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified).toEqual(['general one']);
  });

  it('singleton cleanup keeps the cursor for rows moved to real anchors and rewinds only to rows moved to general', async () => {
    for (const id of ['t1', 't2', 't3']) { mem(id, `tech ${id}`, 3); }
    mem('tiny-a', 'tiny related note', 3, sigma(0.5), 'episodic', 'tiny');
    mem('tiny-b', 'tiny unrelated note', 3, sigma(0.5), 'episodic', 'tiny');
    for (const id of ['g1', 'g2', 'g3']) { mem(id, `general ${id}`, 3, sigma(0.5), 'episodic', 'general'); }
    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified).toEqual(['general g1', 'general g2', 'general g3']);

    // tiny-a moves to 'tech' (no rewind needed); tiny-b falls to 'general' behind the cursor.
    await cleanupSingletons(env());
    expect(kv.get(REBUILD_CURSOR_KEY)).toBe('8');
    expect(kv.get(REBUILD_DIRTY_KEY)).toBe('5');

    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified.slice(3)).toEqual(['tiny unrelated note', 'general g1', 'general g2', 'general g3']);
    expect(kv.has(REBUILD_DIRTY_KEY)).toBe(false);
    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified.length).toBe(7);
  });

  it('singleton cleanup that only moves rows to real anchors leaves the cursor alone', async () => {
    for (const id of ['t1', 't2', 't3']) { mem(id, `tech ${id}`, 3); }
    for (const id of ['g1', 'g2', 'g3']) { mem(id, `general ${id}`, 3, sigma(0.5), 'episodic', 'general'); }
    mem('tiny-a', 'tiny related note', 3, sigma(0.5), 'episodic', 'tiny');
    await cronRebuildBatch(env(), 2000, 60_000);
    await cleanupSingletons(env());
    expect(kv.has(REBUILD_DIRTY_KEY)).toBe(false);
    await cronRebuildBatch(env(), 2000, 60_000);
    expect(mocks.classified).toEqual(['general g1', 'general g2', 'general g3']);
  });

  it('a full rebuild commit marks the lowest rowid it set to general', async () => {
    const { rebuildDomainsStep } = await vi.importActual<typeof import('./rebuild')>('./rebuild');
    mem('m1', 'clustered memory', 3, sigma(0.5), 'episodic', 'old');
    mem('m2', 'outlier memory', 3, sigma(0.5), 'episodic', 'old');
    db.exec(`CREATE TABLE rebuild_finals (idx INTEGER, sum TEXT, count INTEGER, name TEXT);
             CREATE TABLE rebuild_micros (idx INTEGER, final_idx INTEGER);
             CREATE TABLE rebuild_assign (memory_id TEXT, mc INTEGER);
             INSERT INTO rebuild_finals VALUES (0, '[1,0]', 1, 'tech');
             INSERT INTO rebuild_micros VALUES (0, 0), (1, -1);
             INSERT INTO rebuild_assign VALUES ('m1', 0), ('m2', 1);`);
    kv.set('REBUILD_STATE', JSON.stringify({ phase: 'commit', offset: 0, mergeThreshold: 0.5, microThreshold: 0.5, anchorsWritten: true }));
    kv.set(REBUILD_CURSOR_KEY, '10');
    await rebuildDomainsStep({}, env());
    expect(kv.get(REBUILD_DIRTY_KEY)).toBe('2');
  });
});

describe('consolidateColdMemories', () => {
  it('archives nothing unless COLD_ARCHIVE is on, even with R2 bound', async () => {
    const prepare = vi.fn();
    const put = vi.fn();
    const env = { DB: { prepare }, R2: { put }, VECTORIZE: { deleteByIds: vi.fn() } } as any;
    expect(await consolidateColdMemories(env)).toEqual({ archived: 0 });
    expect(prepare).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('decay and cold archive use the usage signal', () => {
  const setUsage = (id: string, accessCount: number, usedCount: number, lastUsed: number | null = null) =>
    db.prepare('UPDATE memories SET access_count = ?, used_count = ?, last_used = ? WHERE id = ?').run(accessCount, usedCount, lastUsed, id);

  it('never decays a memory whose usage history is unknown', async () => {
    mem('unknown', 'Received a 56 on the STAT 513 midterm', 40, sigma(0.5), 'episodic', 'tech', null);
    mem('known', 'Chose D1 over PlanetScale for zero egress fees', 40, sigma(0.5));
    const r = await updateDecay(env());
    expect(r.decayed).toBe(1);
    expect(sigmaOf('unknown')).toBeCloseTo(0.5, 6);
    expect(sigmaOf('known')).toBeGreaterThan(0.5);
  });

  it('stability comes from used_count, not access_count (displays)', async () => {
    mem('shown', 'Shown 50 times, never used', 10);
    mem('unseen', 'Never shown, never used', 10);
    mem('used', 'Used five times, last over a week ago', 10);
    setUsage('shown', 50, 0);
    setUsage('used', 0, 5, now() - 10 * DAY);
    await updateDecay(env());
    expect(sigmaOf('shown')).toBeCloseTo(sigmaOf('unseen'), 6);
    expect(sigmaOf('used')).toBeLessThan(sigmaOf('unseen'));
  });

  it('does not decay a memory used in the last 7 days', async () => {
    mem('recent', 'Used yesterday', 10);
    setUsage('recent', 0, 1, now() - DAY);
    await updateDecay(env());
    expect(sigmaOf('recent')).toBeCloseTo(0.5, 6);
  });

  it('archives only never-used rows with 90+ days of known history, ignoring access_count', async () => {
    const puts: string[] = [];
    const e = { ...env(), COLD_ARCHIVE: 'on', R2: { put: async (k: string) => { puts.push(k); } } };
    mem('cold', 'Shown often, never used in 100 days of history', 120, sigma(1.8), 'episodic', 'tech', now() - 100 * DAY);
    setUsage('cold', 30, 0);
    mem('unknown', 'Old row with no usage history', 120, sigma(1.8), 'episodic', 'tech', null);
    mem('short', 'Only 10 days of usage history', 120, sigma(1.8), 'episodic', 'tech', now() - 10 * DAY);
    mem('sixty', 'Only 60 days of usage history', 120, sigma(1.8), 'episodic', 'tech', now() - 60 * DAY);
    mem('used', 'Never shown via retrieval but used once', 120, sigma(1.8), 'episodic', 'tech', now() - 100 * DAY);
    setUsage('used', 0, 1, now() - 95 * DAY);
    const r = await consolidateColdMemories(e);
    expect(r).toEqual({ archived: 1 });
    expect(puts).toEqual(['memories/cold.json']);
    expect(exists('cold')).toBe(false);
    for (const id of ['unknown', 'short', 'sixty', 'used']) { expect(exists(id)).toBe(true); }
  });
});
