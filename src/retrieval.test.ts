import { describe, it, expect, vi, beforeEach } from 'vitest';

// embed is mocked for the retrieve() reinforcement tests at the bottom; the pure-function tests don't use it.
vi.mock('./embed', async (orig) => {
  const actual = await orig<typeof import('./embed')>();
  const unit = () => { const v = new Float32Array(8); v[0] = 1; return v; };
  return { ...actual, embed: vi.fn(async () => unit()), batchEmbed: vi.fn(async (t: string[]) => t.map(unit)) };
});

import {
  RRF_K, rrfMerge, minMaxNormalize, normalizeCosineBatch, tokenize, jaccardSimilarity,
  dedupBySimilarity, groupSimilarByCosine, sigmaGate, applyDiversityCap, DEDUP_COS, projectScopeClause,
  retrieve, lowInfoPenalty, LOW_INFO_FACTOR,
} from './retrieval';
import { serializeSigma, deserializeSigma, meanSigma } from './gaussian';
import { handleToolCall } from './tools';

// Map.get() is typed as T | undefined; these tests assert the key was just inserted,
// so a thrown error here means the test setup itself is wrong, not a null-safety gap.
function must<T>(v: T | undefined): T {
  if (v === undefined) { throw new Error('expected map entry to be present'); }
  return v;
}

// ── rrfMerge ─────────────────────────────────────────────────────────────

describe('rrfMerge', () => {
  const atRank = (id: string, rank: number) => Array(rank).fill('filler').concat([id]);

  it('scores rank 0 in a single list as 1/(k+1)', () => {
    const scores = rrfMerge([['a', 'b']]);
    expect(scores.get('a')).toBeCloseTo(1 / (RRF_K + 1), 10);
    expect(scores.get('b')).toBeCloseTo(1 / (RRF_K + 2), 10);
  });

  it('sums contributions when an id appears in multiple lists', () => {
    const scores = rrfMerge([['a', 'b'], ['b', 'a']]);
    // a: rank0 in list1 + rank1 in list2; b: rank1 in list1 + rank0 in list2 — symmetric, equal totals
    expect(scores.get('a')).toBeCloseTo(must(scores.get('b')), 10);
    expect(scores.get('a')).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2), 10);
  });

  it('gives an id appearing only once a lower score than one appearing in every list', () => {
    const scores = rrfMerge([['a', 'x'], ['a', 'y'], ['a', 'z']]);
    expect(must(scores.get('a'))).toBeGreaterThan(must(scores.get('x')));
  });

  it('rewards better rank when list-participation count is equal', () => {
    const scores = rrfMerge([
      atRank('top', 0), atRank('top', 0), atRank('top', 0),
      atRank('deep', 49), atRank('deep', 49), atRank('deep', 49),
    ]);
    expect(must(scores.get('top'))).toBeGreaterThan(must(scores.get('deep')));
  });

  it('lets enough list-participation outweigh a single top rank (a known RRF property)', () => {
    // 'deep' appears near the bottom of 3 lists; 'top' appears at rank 0 of just 1 list.
    // Cumulative participation can beat a single best rank — this is expected RRF behavior,
    // not a bug, and worth pinning so it doesn't get "fixed" by accident later.
    const scores = rrfMerge([atRank('top', 0), atRank('deep', 49), atRank('deep', 49), atRank('deep', 49)]);
    expect(must(scores.get('deep'))).toBeGreaterThan(must(scores.get('top')));
  });

  it('returns an empty map for empty input', () => {
    expect(rrfMerge([]).size).toBe(0);
    expect(rrfMerge([[], []]).size).toBe(0);
  });

  it('respects a custom k', () => {
    const scores = rrfMerge([['a']], 10);
    expect(scores.get('a')).toBeCloseTo(1 / 11, 10);
  });
});

// ── minMaxNormalize ──────────────────────────────────────────────────────

describe('minMaxNormalize', () => {
  it('maps the min to 0 and the max to 1', () => {
    expect(minMaxNormalize([1, 5, 10])).toEqual([0, 4 / 9, 1]);
  });

  it('maps a constant array to all 1s (not 0s or NaN)', () => {
    expect(minMaxNormalize([3, 3, 3])).toEqual([1, 1, 1]);
  });

  it('handles a single-element array', () => {
    expect(minMaxNormalize([7])).toEqual([1]);
  });

  it('preserves relative order', () => {
    const result = minMaxNormalize([10, 2, 6]);
    expect(result[1]).toBeLessThan(result[2]);
    expect(result[2]).toBeLessThan(result[0]);
  });
});

// ── normalizeCosineBatch ─────────────────────────────────────────────────

describe('normalizeCosineBatch', () => {
  const real = (v: number) => ({ cosineWeighted: v, syntheticCos: null });
  const synth = (v: number) => ({ cosineWeighted: 0, syntheticCos: v });

  it('matches minMaxNormalize exactly when no candidate is synthetic', () => {
    expect(normalizeCosineBatch([real(1), real(5), real(10)])).toEqual(minMaxNormalize([1, 5, 10]));
  });

  it('gives an injected candidate its synthetic value as the post-normalization score', () => {
    // Regression for the 2026-07-08 audit finding #3: with real hits at 0.55–0.70 a
    // synthetic 0.45 was the batch min and normalized to 0 — structurally unrankable.
    const out = normalizeCosineBatch([real(0.70), real(0.62), real(0.55), synth(0.45), synth(0.35)]);
    expect(out[3]).toBe(0.45);
    expect(out[4]).toBe(0.35);
    // and it must land mid-pack, not at the floor: strictly above the worst real hit (0)
    expect(out[3]).toBeGreaterThan(out[2]);
    expect(out[3]).toBeLessThan(out[0]);
  });

  it('excludes synthetic values from the real candidates\' min-max range', () => {
    // Real range is [0.6, 0.8]; the synthetic 0.1 must NOT drag the real min down.
    const out = normalizeCosineBatch([real(0.8), real(0.6), synth(0.1)]);
    expect(out[0]).toBe(1);
    expect(out[1]).toBe(0); // 0.6 is still the real min → 0, unaffected by the 0.1 synthetic
    expect(out[2]).toBe(0.1);
  });

  it('handles an all-synthetic batch (temporal/cluster-only candidate set)', () => {
    expect(normalizeCosineBatch([synth(0.5), synth(0.35)])).toEqual([0.5, 0.35]);
  });

  it('handles an empty batch', () => {
    expect(normalizeCosineBatch([])).toEqual([]);
  });
});

// ── tokenize / jaccardSimilarity ─────────────────────────────────────────

describe('tokenize', () => {
  it('lowercases and splits on non-alphanumeric characters', () => {
    expect(tokenize('Hello, World!')).toEqual(new Set(['hello', 'world']));
  });

  it('strips bracketed tags like [SUPERSEDED] before tokenizing', () => {
    expect(tokenize('[SUPERSEDED] some memory text here')).toEqual(
      new Set(['some', 'memory', 'text', 'here'])
    );
  });

  it('drops words of length <= 3', () => {
    expect(tokenize('a to the big idea')).toEqual(new Set(['idea']));
  });
});

describe('jaccardSimilarity', () => {
  it('returns 1 for identical sets', () => {
    const a = new Set(['alpha', 'beta']);
    expect(jaccardSimilarity(a, new Set(a))).toBe(1);
  });

  it('returns 0 for disjoint sets', () => {
    expect(jaccardSimilarity(new Set(['a']), new Set(['b']))).toBe(0);
  });

  it('returns 0 when either set is empty', () => {
    expect(jaccardSimilarity(new Set(), new Set(['a']))).toBe(0);
    expect(jaccardSimilarity(new Set(['a']), new Set())).toBe(0);
  });

  it('computes intersection-over-union for partial overlap', () => {
    const a = new Set(['a', 'b', 'c']);
    const b = new Set(['b', 'c', 'd']);
    // intersection={b,c}=2, union={a,b,c,d}=4 -> 0.5
    expect(jaccardSimilarity(a, b)).toBeCloseTo(0.5, 10);
  });
});

// ── dedupBySimilarity ────────────────────────────────────────────────────

describe('dedupBySimilarity', () => {
  it('keeps the first (highest-scored) of near-identical vectors, drops the rest', () => {
    const list = [
      { text: 'first copy', vector: [1, 0, 0] },
      { text: 'near duplicate', vector: [0.99, 0.01, 0] }, // cosine > 0.85 vs [1,0,0]
      { text: 'unrelated', vector: [0, 1, 0] },
    ];
    const result = dedupBySimilarity(list);
    expect(result.map(r => r.text)).toEqual(['first copy', 'unrelated']);
  });

  it('falls back to token-Jaccard when either item has no vector', () => {
    const list = [
      { text: 'quick brown fox jumps over lazy sleepy hound', vector: [] },
      { text: 'quick brown fox jumps over lazy sleepy mound', vector: [] }, // 6/8 tokens shared = 0.75 > 0.72
      { text: 'something totally unrelated content entirely', vector: [] },
    ];
    const result = dedupBySimilarity(list);
    expect(result).toHaveLength(2);
    expect(result[0].text).toBe('quick brown fox jumps over lazy sleepy hound');
  });

  it('keeps all items when nothing is similar', () => {
    const list = [
      { text: 'apple orange banana grapefruit', vector: [1, 0] },
      { text: 'car truck bicycle motorcycle', vector: [0, 1] },
    ];
    expect(dedupBySimilarity(list)).toHaveLength(2);
  });

  it('handles an empty list', () => {
    expect(dedupBySimilarity([])).toEqual([]);
  });

  it('respects a custom cosine threshold', () => {
    // dotProduct([1,0,0], [0.9,0.436,0]) ≈ 0.9 — above the default 0.85 bar (dedups),
    // but below a stricter custom 0.95 bar (should NOT dedup).
    const list = [
      { text: 'first copy', vector: [1, 0, 0] },
      { text: 'somewhat similar', vector: [0.9, 0.436, 0] },
    ];
    expect(dedupBySimilarity(list, 0.95)).toHaveLength(2);
    expect(dedupBySimilarity(list, 0.85)).toHaveLength(1);
  });

  it('respects a custom text-Jaccard threshold', () => {
    const list = [
      { text: 'quick brown fox jumps over lazy sleepy hound', vector: [] },
      { text: 'quick brown fox jumps over lazy sleepy mound', vector: [] }, // jaccard = 0.75
    ];
    const strict = dedupBySimilarity(list, DEDUP_COS, 0.9); // 0.75 < 0.9 -> not a dup
    expect(strict).toHaveLength(2);
    const loose = dedupBySimilarity(list, DEDUP_COS, 0.7); // 0.75 > 0.7 -> dup
    expect(loose).toHaveLength(1);
  });
});

// ── groupSimilarByCosine ─────────────────────────────────────────────────

describe('groupSimilarByCosine', () => {
  it('groups near-identical vectors into a cluster, excludes unrelated items', () => {
    const items = [
      { id: 'a', vector: [1, 0, 0] },
      { id: 'b', vector: [0.99, 0.01, 0] }, // cosine > 0.85 vs a
      { id: 'c', vector: [0, 1, 0] }, // unrelated
    ];
    const clusters = groupSimilarByCosine(items);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].map(x => x.id).sort()).toEqual(['a', 'b']);
  });

  it('does not return singleton groups', () => {
    const items = [
      { id: 'a', vector: [1, 0] },
      { id: 'b', vector: [0, 1] },
      { id: 'c', vector: [0.7, 0.7] },
    ];
    expect(groupSimilarByCosine(items)).toEqual([]);
  });

  it('transitively merges a chain of near-duplicates into one cluster', () => {
    // a~b (cos high), b~c (cos high), a~c lower but still connected via b
    const items = [
      { id: 'a', vector: [1, 0, 0] },
      { id: 'b', vector: [0.95, 0.31, 0] },
      { id: 'c', vector: [0.85, 0.53, 0] },
    ];
    const clusters = groupSimilarByCosine(items, 0.85);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].map(x => x.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('respects a custom threshold', () => {
    const items = [
      { id: 'a', vector: [1, 0, 0] },
      { id: 'b', vector: [0.9, 0.436, 0] }, // cosine ~0.9
    ];
    expect(groupSimilarByCosine(items, 0.95)).toEqual([]);
    expect(groupSimilarByCosine(items, 0.85)).toHaveLength(1);
  });

  it('handles an empty list', () => {
    expect(groupSimilarByCosine([])).toEqual([]);
  });

  it('can produce multiple independent clusters', () => {
    const items = [
      { id: 'a', vector: [1, 0, 0] },
      { id: 'b', vector: [0.99, 0.01, 0] },
      { id: 'c', vector: [0, 1, 0] },
      { id: 'd', vector: [0, 0.99, 0.01] },
      { id: 'e', vector: [0, 0, 1] }, // unrelated singleton, excluded
    ];
    const clusters = groupSimilarByCosine(items).map(c => c.map(x => x.id).sort());
    expect(clusters).toHaveLength(2);
    expect(clusters).toContainEqual(['a', 'b']);
    expect(clusters).toContainEqual(['c', 'd']);
  });
});

// ── sigmaGate ────────────────────────────────────────────────────────────

describe('sigmaGate', () => {
  const item = (sigma: number) => ({ sigma: new Float32Array([sigma, sigma, sigma]) });

  it('keeps items at or below the ceiling for a precise (low sigma) query', () => {
    const items = [item(0.2), item(0.9)];
    // querySigmaVal=0.1 -> ceiling = max(0.65, 0.18) = 0.65
    const result = sigmaGate(items, 0.1, 2);
    expect(result).toHaveLength(2); // falls back to slice since only 1 passes the gate (< minResults)
  });

  it('filters out high-sigma items once the gated set meets minResults', () => {
    const items = [item(0.2), item(0.3), item(0.9)];
    const result = sigmaGate(items, 0.1, 2);
    expect(result).toEqual([item(0.2), item(0.3)]);
  });

  it('never returns fewer than minResults even if nothing passes the gate', () => {
    const items = [item(0.9), item(0.95), item(0.99)];
    const result = sigmaGate(items, 0.1, 2);
    expect(result.length).toBeGreaterThanOrEqual(2);
  });

  it('scales the ceiling up for vague (high sigma) queries', () => {
    const items = [item(0.2), item(1.0)]; // 1.0 only passes when querySigmaVal is high
    const result = sigmaGate(items, 0.9, 2); // ceiling = max(0.65, 1.62) = 1.62
    expect(result).toHaveLength(2);
  });

  it('returns exactly minResults when the gate filters everything and minResults is customized', () => {
    // Fallback is max(minResults, ceil(items.length/2)); with 4 items ceil(4/2)=2, so
    // minResults below 2 doesn't shrink the result — minResults above 2 does grow it.
    const items = [item(0.9), item(0.95), item(0.99), item(0.99)];
    expect(sigmaGate(items, 0.1, 1)).toHaveLength(2);
    expect(sigmaGate(items, 0.1, 3)).toHaveLength(3);
  });

  it('respects a custom floor/multiplier for the sigma ceiling', () => {
    // 3 items so the gated set already meets minResults=2 either way — isolates the
    // floor's effect from the "fall back to a slice" branch tested elsewhere.
    const items = [item(0.3), item(0.5), item(0.9)];
    expect(sigmaGate(items, 0.1, 2, 0.65)).toEqual([item(0.3), item(0.5)]); // default floor gates out 0.9
    expect(sigmaGate(items, 0.1, 2, 1.0)).toEqual(items); // custom floor=1.0 keeps everything
  });
});

// ── applyDiversityCap ────────────────────────────────────────────────────

describe('applyDiversityCap', () => {
  const mem = (type: string, cluster_id: string | null) => ({ type, cluster_id });

  it('caps session-type items at the session limit (default 2)', () => {
    const items = [mem('session', null), mem('session', null), mem('session', null)];
    const result = applyDiversityCap(items);
    expect(result).toHaveLength(2);
  });

  it('lets an exempt id through an exhausted type budget (guarantee-slot appendee)', () => {
    // Regression: a guaranteed injected candidate appended after 4 episodic hits was
    // silently re-dropped by the cap, making the guarantee a no-op (q34, 2026-07-09).
    const items = [
      { id: 'a', type: 'episodic', cluster_id: null },
      { id: 'b', type: 'episodic', cluster_id: null },
      { id: 'c', type: 'episodic', cluster_id: null },
      { id: 'd', type: 'episodic', cluster_id: null },
      { id: 'guaranteed', type: 'episodic', cluster_id: null },
      { id: 'e', type: 'episodic', cluster_id: null },
    ];
    const result = applyDiversityCap(items, 2, 4, 3, new Set(['guaranteed']));
    expect(result.map(m => m.id)).toEqual(['a', 'b', 'c', 'd', 'guaranteed']); // 'e' still capped
  });

  it('drops the same item without the exemption (cap unchanged by default)', () => {
    const items = [
      { id: 'a', type: 'episodic', cluster_id: null },
      { id: 'b', type: 'episodic', cluster_id: null },
      { id: 'c', type: 'episodic', cluster_id: null },
      { id: 'd', type: 'episodic', cluster_id: null },
      { id: 'guaranteed', type: 'episodic', cluster_id: null },
    ];
    expect(applyDiversityCap(items).map(m => m.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('caps non-session items at the higher default limit (4)', () => {
    const items = Array(5).fill(null).map(() => mem('episodic', null));
    const result = applyDiversityCap(items);
    expect(result).toHaveLength(4);
  });

  it('caps items sharing a cluster_id at the cluster limit (default 3)', () => {
    const items = [
      mem('episodic', 'c1'), mem('episodic', 'c1'), mem('episodic', 'c1'), mem('episodic', 'c1'),
    ];
    const result = applyDiversityCap(items);
    expect(result).toHaveLength(3);
  });

  it('exempts items with no cluster_id from the cluster cap', () => {
    const items = Array(4).fill(null).map(() => mem('episodic', null));
    const result = applyDiversityCap(items);
    expect(result).toHaveLength(4); // only the type cap (4) applies, not the cluster cap
  });

  it('preserves input order for items that pass', () => {
    const items = [mem('episodic', 'a'), mem('episodic', 'b'), mem('episodic', 'a')];
    const result = applyDiversityCap(items);
    expect(result).toEqual(items);
  });

  it('respects custom limit overrides', () => {
    const items = [mem('session', null), mem('session', null)];
    const result = applyDiversityCap(items, 1, 4, 3);
    expect(result).toHaveLength(1);
  });
});

// ── projectScopeClause ───────────────────────────────────────────────────

describe('projectScopeClause', () => {
  it('returns no clause for the default project (searches everything)', () => {
    expect(projectScopeClause('default')).toEqual({ clause: '', param: null });
    expect(projectScopeClause('default', true)).toEqual({ clause: '', param: null });
  });

  it('defaults to the OR-default fallback for a scoped project', () => {
    const result = projectScopeClause('my-project');
    expect(result.param).toBe('my-project');
    expect(result.clause).toContain("OR project = 'default'");
  });

  it('excludes the OR-default fallback when strictProject is true', () => {
    const result = projectScopeClause('my-project', true);
    expect(result).toEqual({ clause: 'AND project = ?', param: 'my-project' });
  });
});

// ── retrieve() reinforcement + low-information penalty ─────────────────

type Row = {
  id: string; text: string; domain: string; cluster_id: string | null; memory_type: string;
  sigma_diagonal: string; access_count: number; contradiction_flag: number; timestamp: number; last_accessed: number;
};

const now = Math.floor(Date.now() / 1000);
const sig = (x: number) => serializeSigma(new Float32Array(8).fill(x));

function makeEnv(rows: Row[]) {
  const store = new Map(rows.map(r => [r.id, { ...r }]));
  const kv = new Map<string, string>();
  // Distinct vectors per row (pairwise cosine 0.5) so near-duplicate dedup keeps them all.
  const vecFor = (k: number) => Array.from({ length: 8 }, (_, i) => (i === 0 || i === k + 1 ? Math.SQRT1_2 : 0));
  const stmt = (sql: string) => {
    let args: unknown[] = [];
    const s = {
      sql,
      get args() { return args; },
      bind(...a: unknown[]) { args = a; return s; },
      async all() {
        if (/FROM memories WHERE id IN/.test(sql)) { return { results: [...store.values()].filter(r => args.includes(r.id)).map(r => ({ ...r })) }; }
        return { results: [] };
      },
      async first() { return null; },
      async run() { return { success: true }; },
    };
    return s;
  };
  const env: any = {
    DB: {
      prepare: vi.fn(stmt),
      batch: vi.fn(async (stmts: ReturnType<typeof stmt>[]) => {
        for (const st of stmts) {
          if (!st.sql.startsWith('UPDATE memories SET last_accessed')) { continue; }
          const [ts, sigma, id] = st.args as [number, string, string];
          const r = store.get(id);
          if (r) { r.last_accessed = ts; r.access_count += 1; r.sigma_diagonal = sigma; }
        }
        return [];
      }),
    },
    KV: { get: vi.fn(async (k: string) => kv.get(k) ?? null), put: vi.fn(async (k: string, v: string) => { kv.set(k, v); }) },
    VECTORIZE: { query: vi.fn(async () => ({ matches: rows.map((r, i) => ({ id: r.id, score: 0.9 - i * 0.01, values: vecFor(i) })), count: rows.length })) },
    AI: { run: vi.fn(async () => null) },
  };
  return { env, store, kv };
}

const ROWS: Row[] = [
  { id: 'fact-1', text: 'Lohit chose Cloudflare D1 for the memory store because Vectorize pairs with it', domain: 'infra', cluster_id: null, memory_type: 'episodic', sigma_diagonal: sig(0.6), access_count: 3, contradiction_flag: 0, timestamp: now - 86400, last_accessed: now - 86400 },
  { id: 'sess-1', text: 'Session summary: worked on the Cloudflare D1 memory store and Vectorize indexing today', domain: 'infra', cluster_id: null, memory_type: 'session', sigma_diagonal: sig(0.6), access_count: 3, contradiction_flag: 0, timestamp: now - 86400, last_accessed: now - 86400 },
];

const snapshot = (store: Map<string, Row>) => [...store.values()].map(r => ({ id: r.id, ac: r.access_count, sigma: r.sigma_diagonal, la: r.last_accessed }));

describe('retrieve reinforcement', () => {
  beforeEach(() => vi.clearAllMocks());

  it('default retrieve (twice) does not touch access_count, sigma, last_accessed or the hot tier', async () => {
    const { env, store, kv } = makeEnv(ROWS);
    const before = snapshot(store);
    const r1 = await retrieve('Cloudflare D1 memory store', null, 8, env);
    const r2 = await retrieve('Cloudflare D1 memory store', null, 8, env);
    expect(r1.length).toBeGreaterThan(0);
    expect(r2.length).toBeGreaterThan(0);
    expect(snapshot(store)).toEqual(before);
    expect(env.DB.batch).not.toHaveBeenCalled();
    expect(kv.has('hot_tier')).toBe(false);
    expect([...kv.keys()].filter(k => k.includes('hot'))).toEqual([]);
  });

  it('memory_retrieve tool with default args is read-only', async () => {
    const { env, store } = makeEnv(ROWS);
    const before = snapshot(store);
    await handleToolCall('memory_retrieve', { query: 'Cloudflare D1 memory store' }, env);
    await handleToolCall('memory_retrieve', { query: 'Cloudflare D1 memory store' }, env);
    expect(snapshot(store)).toEqual(before);
  });

  it('reinforce=true updates returned non-session memories, never session ones', async () => {
    const { env, store, kv } = makeEnv(ROWS);
    const shown = await retrieve('Cloudflare D1 memory store', null, 8, env, 'default', false, { frozen: true });
    expect(shown.map(r => r.id).sort()).toEqual(['fact-1', 'sess-1']);
    await handleToolCall('memory_retrieve', { query: 'Cloudflare D1 memory store', reinforce: true }, env);
    const fact = must(store.get('fact-1'));
    const sess = must(store.get('sess-1'));
    expect(fact.access_count).toBe(4);
    expect(meanSigma(deserializeSigma(fact.sigma_diagonal))).toBeLessThan(0.6);
    expect(fact.last_accessed).toBeGreaterThan(now - 60);
    expect(sess.access_count).toBe(3);
    expect(sess.sigma_diagonal).toBe(sig(0.6));
    const hot = [...kv.entries()].find(([k]) => k.includes('hot'));
    expect(JSON.parse(must(hot)[1])).toEqual(['fact-1']);
  });

  it('include_ids ends every result line with its full id; default output has none', async () => {
    const { env } = makeEnv(ROWS);
    const withIds = await handleToolCall('memory_retrieve', { query: 'Cloudflare D1 memory store', include_ids: true }, env);
    const lines = withIds.split('\n').filter(l => /^\[\d+\.\d+\] \(/.test(l));
    expect(lines.length).toBe(2);
    const ids = lines.map(l => must(l.match(/ ⟨id:([^⟩]+)⟩$/) ?? undefined)[1]);
    expect(ids.sort()).toEqual(['fact-1', 'sess-1']);
    expect(lines.find(l => l.includes('⟨id:fact-1⟩'))).toContain('Lohit chose Cloudflare D1');
    const plain = await handleToolCall('memory_retrieve', { query: 'Cloudflare D1 memory store' }, env);
    expect(plain).not.toContain('⟨id:');
  });

  it('frozen overrides reinforce', async () => {
    const { env, store } = makeEnv(ROWS);
    const before = snapshot(store);
    await retrieve('Cloudflare D1 memory store', null, 8, env, 'default', false, { frozen: true, reinforce: true });
    expect(snapshot(store)).toEqual(before);
  });
});

describe('lowInfoPenalty', () => {
  it('penalizes meta-word junk', () => {
    expect(lowInfoPenalty('Established context for recent work and decisions using date 2026-11-09')).toBe(LOW_INFO_FACTOR);
  });

  it('ignores numbers, dates and "ago" when measuring the meta share', () => {
    expect(lowInfoPenalty('Used current date 2026-10-26 to resolve 13 days ago')).toBe(LOW_INFO_FACTOR);
  });

  it('penalizes only meta starters or a high share of the narrow meta set', () => {
    expect(lowInfoPenalty('Used current session date after work')).toBe(1);
    expect(lowInfoPenalty('Established context for recent work and decisions in the memory project')).toBe(LOW_INFO_FACTOR);
    expect(lowInfoPenalty('Recent decisions and context, established')).toBe(LOW_INFO_FACTOR);
  });

  it('leaves real memories alone', () => {
    expect(lowInfoPenalty('Lohit chose Cloudflare D1 for the memory store because Vectorize pairs with it')).toBe(1);
    expect(lowInfoPenalty('Decided to move the session store to D1 after the recent KV outage')).toBe(1);
  });

  it('ranks junk below a real memory at the same cosine', async () => {
    const junk: Row = { ...ROWS[0], id: 'junk-1', text: 'Established context for recent work and decisions using date 2026-11-09' };
    const real: Row = { ...ROWS[0], id: 'real-1', text: 'Lohit chose Cloudflare D1 for recent work on the memory store' };
    const { env } = makeEnv([junk, real]);
    env.VECTORIZE.query = vi.fn(async () => ({ matches: [junk, real].map(r => ({ id: r.id, score: 0.8, values: [1, 0, 0, 0, 0, 0, 0, 0] })), count: 2 }));
    const res = await retrieve('recent work context decisions', null, 8, env);
    const j = res.find(r => r.id === 'junk-1');
    const rl = res.find(r => r.id === 'real-1');
    const realScore = must(rl).score;
    expect(j === undefined || j.score < realScore).toBe(true);
  });
});
