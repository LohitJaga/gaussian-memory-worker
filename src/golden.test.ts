import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error node:fs has no types under the Workers-only tsconfig; vitest runs this file in Node
import { readFileSync } from 'node:fs';
// @ts-expect-error node:sqlite has no types under the Workers-only tsconfig; vitest runs this file in Node
import { DatabaseSync } from 'node:sqlite';
import { handleToolCall, isLowSignalText } from './tools';
import { retrieve } from './retrieval';
import { buildKeywordQuery, normalizeForExactMatch, isContradiction, resolveSupersedeDirection, shouldExpireOnSupersede } from './storage';
import { deriveAnchorName, bestAnchor, singletonRemapTarget, resolveLlmDomainChoice } from './domain';

// Golden master for the tools.ts / retrieval.ts refactor. Drives the public entry points
// (handleToolCall, retrieve, exported helpers) against a deterministic fake Cloudflare env:
// real SQLite (schema.sql) behind a D1 shim, brute-force in-memory Vectorize, Map KV, and a
// Workers AI stub with hashed bag-of-words embeddings and canned LLM answers. Every output, the
// final DB contents and every AI call are written to src/__golden__/*.json. A behavior-preserving
// refactor must leave those files byte-identical: `npx vitest run src/golden.test.ts` fails on any
// diff; regenerate deliberately with `-u` only when a behavior change is intended.

const SCHEMA = readFileSync('schema.sql', 'utf8');
const DIM = 64;

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function fakeEmbed(text: string): number[] {
  const v = new Array(DIM).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const w of words) { const h = hash(w); v[h % DIM] += (h & 1) ? 1 : -1; }
  for (let i = 0; i + 1 < words.length; i++) { const h = hash(`${words[i]} ${words[i + 1]}`); v[h % DIM] += 0.5; }
  v[0] += 0.3; // shared component so unrelated texts are not exactly orthogonal
  return v;
}
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

type Call = { model: string; input: unknown };

function makeEnv(opts: { jev?: boolean; extraction?: string } = {}) {
  const db = new DatabaseSync(':memory:');
  // Node's bundled SQLite has no fts5: FTS tables become plain tables with a generated column named
  // after the table, so "<t> MATCH ?" resolves to the match() function; scores are matched-term counts.
  db.exec(SCHEMA.replace(/CREATE VIRTUAL TABLE IF NOT EXISTS (\w+) USING fts5\(\s*id UNINDEXED,\s*text,\s*project UNINDEXED\s*\);/g,
    'CREATE TABLE $1 (id TEXT, text TEXT, project TEXT, $1 TEXT GENERATED ALWAYS AS (text) VIRTUAL);'));
  const terms = (q: string) => (q.match(/"([^"]+)"|[\p{L}\p{N}]+/gu) ?? []).map(t => t.replace(/"/g, '').toLowerCase()).filter(t => t !== 'or' && t !== 'and');
  const ftsScore = (q: string, text: string) => { const w = new Set(String(text ?? '').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []); return terms(q).filter(t => w.has(t)).length; };
  db.function('match', (q: string, text: string) => ftsScore(q, text) > 0 ? 1 : 0);
  db.function('fts_score', (q: string, text: string) => ftsScore(q, text));
  const rewrite = (sql: string, params: unknown[]): [string, unknown[]] => {
    if (!/\bMATCH \?/.test(sql)) { return [sql, params]; }
    const qIdx = (sql.slice(0, sql.indexOf('MATCH ?')).match(/\?/g) ?? []).length;
    const q = params[qIdx];
    const s = sql.replace(/-bm25\((\w+)\)/, 'fts_score(?, text)').replace(/ORDER BY rank/, /fts_score/.test(sql.replace(/-bm25\((\w+)\)/, 'fts_score')) ? 'ORDER BY bm25_score DESC, id' : 'ORDER BY fts_score(?, text) DESC, id');
    const p = [...params];
    if (/-bm25\(/.test(sql)) { p.unshift(q); }
    if (!/-bm25\(/.test(sql)) { const lim = (s.slice(0, s.indexOf('ORDER BY fts_score')).match(/\?/g) ?? []).length; p.splice(lim, 0, q); }
    return [s, p];
  };
  const calls: Call[] = [];
  const norm = (p: unknown[]) => p.map(x => x === undefined ? null : typeof x === 'boolean' ? Number(x) : x);
  const stmt = (sql0: string, params0: unknown[] = []): any => { const [sql, params] = rewrite(sql0, params0); return stmtRaw(sql0, sql, params, params0); };
  const stmtRaw = (sql0: string, sql: string, params: unknown[], params0: unknown[]): any => ({
    bind: (...p: unknown[]) => { void params0; return stmt(sql0, p); },
    first: async (col?: string) => {
      const row = db.prepare(sql).get(...norm(params)) as any;
      return row ? (col ? row[col] : { ...row }) : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...norm(params)) as any[]).map(r => ({ ...r })), success: true }),
    run: async () => { const r = db.prepare(sql).run(...norm(params)); return { success: true, meta: { changes: Number(r.changes) } }; },
  });
  const vstore = () => {
    const m = new Map<string, { values: number[]; metadata: any }>();
    return {
      _m: m,
      upsert: async (vs: any[]) => { for (const v of vs) { m.set(v.id, { values: Array.from(v.values), metadata: v.metadata ?? {} });  }return { count: vs.length }; },
      insert: async (vs: any[]) => { for (const v of vs) { m.set(v.id, { values: Array.from(v.values), metadata: v.metadata ?? {} });  }return { count: vs.length }; },
      deleteByIds: async (ids: string[]) => { for (const id of ids) { m.delete(id);  }return { count: ids.length }; },
      getByIds: async (ids: string[]) => ids.filter(id => m.has(id)).map(id => ({ id, values: m.get(id)!.values, metadata: m.get(id)!.metadata })),
      query: async (q: number[], o: any = {}) => {
        const qn = Math.sqrt(q.reduce((s, x) => s + x * x, 0)) || 1;
        const matches = [...m.entries()]
          .filter(([, v]) => !o.filter || Object.entries(o.filter).every(([k, val]) => v.metadata?.[k] === val))
          .map(([id, v]) => {
            const vn = Math.sqrt(v.values.reduce((s, x) => s + x * x, 0)) || 1;
            const score = v.values.reduce((s, x, i) => s + x * (q[i] ?? 0), 0) / (qn * vn);
            return { id, score, ...(o.returnValues ? { values: v.values } : {}), ...(o.returnMetadata && o.returnMetadata !== 'none' ? { metadata: v.metadata } : {}) };
          })
          .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
          .slice(0, o.topK ?? 5);
        return { matches, count: matches.length };
      },
    };
  };
  const kv = new Map<string, string>();
  const env: any = {
    DB: { prepare: (sql: string) => stmt(sql), batch: async (s: any[]) => { const out = []; for (const x of s) { out.push(await x.run());  }return out; } },
    VECTORIZE: vstore(),
    MICRO_VECTORIZE: vstore(),
    KV: {
      get: async (k: string, t?: any) => { const v = kv.get(k) ?? null; return v !== null && (t === 'json' || t?.type === 'json') ? JSON.parse(v) : v; },
      put: async (k: string, v: string) => { kv.set(k, v); },
      delete: async (k: string) => { kv.delete(k); },
      list: async () => ({ keys: [...kv.keys()].sort().map(name => ({ name })), list_complete: true }),
    },
    JEV_RERANK: opts.jev ? 'on' : undefined,
    AI: {
      run: async (model: string, input: any) => {
        if (model.includes('reranker')) {
          const qw = new Set(String(input.query).toLowerCase().match(/[a-z0-9]+/g) ?? []);
          calls.push({ model, input: { n: input.contexts.length } });
          return { response: input.contexts.map((c: { text: string }, id: number) => ({ id, score: (c.text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(w => qw.has(w)).length - id / 100 })) };
        }
        if (model.includes('bge')) {
          calls.push({ model, input: { n: input.text.length } });
          return { data: input.text.map((t: string) => fakeEmbed(t)) };
        }
        if (model === 'typesafe/jev') {
          const q = (String(input.state).match(/"([^"]*)"/)?.[1] ?? '').toLowerCase();
          const qw = new Set(q.match(/[a-z0-9]+/g) ?? []);
          const crit = input.questions?.best?.criteria ?? {};
          const raw = Object.fromEntries(Object.entries(crit).map(([k, t]) => [k, 1 + (String(t).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(w => qw.has(w)).length]));
          const tot = Object.values(raw).reduce((s, x) => s + x, 0) || 1;
          calls.push({ model, input: { keys: Object.keys(crit) } });
          return { result: { answers: { best: { probabilities: Object.fromEntries(Object.entries(raw).map(([k, x]) => [k, x / tot])) } } } };
        }
        const sys = String(input.messages?.[0]?.content ?? '');
        const user = String(input.messages?.[1]?.content ?? '');
        calls.push({ model, input: { sys: sys.slice(0, 60), user } });
        if (sys.startsWith('Extract facts')) { return { response: opts.extraction ?? '[]' }; }
        return { response: '' };
      },
    },
  };
  const dump = () => {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%fts_%' ORDER BY name").all() as any[]).map(r => r.name);
    return Object.fromEntries(tables.map(t => [t, (db.prepare(`SELECT * FROM "${t}" ORDER BY 1, 2`).all() as any[]).map(r => ({ ...r }))]));
  };
  return { env, db, calls, kv, dump };
}

const CORPUS: [string, string, string][] = [
  ['Switched the embedding model from GLM to bge-base-en-v1.5 because GLM exhausted the token budget', 'gaussian', 'episodic'],
  ['Prefers concise responses without emojis and with file:line references', 'default', 'procedural'],
  ['Retrieval uses reciprocal rank fusion with k=60 across Vectorize and FTS5 keyword hits', 'gaussian', 'semantic'],
  ['The Bayer UAV merge joins on Field-Location plus Year plus Plot to build uav_id', 'bayer', 'episodic'],
  ['Cron decay lowers sigma by 0.02 per night for memories that were not accessed', 'gaussian', 'semantic'],
  ['Deployed the worker to Cloudflare with D1 and Vectorize bindings on Tuesday', 'gaussian', 'episodic'],
  ['Purdue MA 416 probability exam covers conditional expectation and moment generating functions', 'default', 'semantic'],
  ['The contradiction judge neighbour search ignores project scope, a known bug', 'gaussian', 'episodic'],
  ['Always asks before committing or pushing to git', 'default', 'procedural'],
  ['Dedup threshold dedupCos changed from 0.85 to 0.90 after the orphan vector cleanup', 'gaussian', 'episodic'],
  ['Maize yield prediction pipeline uses UAV imagery and genotype features for G2F', 'bayer', 'semantic'],
  ['Jev reranker is opt-in through JEV_RERANK because it bills through AI Gateway credits', 'gaussian', 'semantic'],
];

const QUERIES = [
  'what embedding model do we use',
  'how does rank fusion work in retrieval',
  'uav merge key',
  'response style preferences',
  'sigma decay',
  'git commit rules',
  'Jev reranker cost',
  'probability exam topics',
  'what did I work on this week',
  'sigma decay changes last month',
  'UAV merge key from Bayer yesterday',
];

async function seed(env: any) {
  const out: string[] = [];
  for (let i = 0; i < CORPUS.length; i++) {
    vi.setSystemTime(new Date(Date.UTC(2026, 9, 1 + i, 12)));
    const [text, project, memory_type] = CORPUS[i];
    out.push(await handleToolCall('memory_store', { text, project, memory_type }, env));
  }
  vi.setSystemTime(new Date(Date.UTC(2026, 10, 1, 12)));
  return out;
}

let uuid = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(Date.UTC(2026, 9, 1, 12)));
  uuid = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}` as any);
  vi.spyOn(Math, 'random').mockReturnValue(0.42);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const snap = (v: unknown) => `${JSON.stringify(v, null, 1)}\n`;
const slim = (rs: any[]) => rs.map(r => ({ id: r.id, score: r6(r.score), domain: r.domain, type: r.type, activated: r.activated ?? null, sigma: r.sigma === undefined ? null : r6(r.sigma) }));

describe('golden master', () => {
  it('pure helpers', async () => {
    const texts = [
      'yea idk', 'hm what do u thnk about this', 'Prefers concise responses without emojis',
      'ok so we did the thing', 'The worker still has issues with D1 overloaded errors',
      'Fixed the D1 overloaded errors by batching writes', 'No longer using GLM for classification',
      'Using GLM for classification', 'not fixed yet but resolved later?', "café naïve — “smart quotes” and   spaces!!",
    ];
    const anchors = [{ name: 'gaussian', emb: [1, 0, 0] }, { name: 'bayer', emb: [0, 1, 0] }, { name: 'school', emb: [0.6, 0.8, 0] }];
    const out = {
      isLowSignalText: texts.map(isLowSignalText),
      buildKeywordQuery: texts.map(t => buildKeywordQuery(t)),
      normalizeForExactMatch: texts.map(normalizeForExactMatch),
      deriveAnchorName: texts.slice(2).map(deriveAnchorName),
      isContradiction: [[4, 5, 0.8], [6, 7, 0.9], [6, 7, 0.87], [5, 4, 0.74], [8, 4, 0.9]].map(([a, b, c]) => isContradiction(texts[a], texts[b], c)),
      resolveSupersedeDirection: [resolveSupersedeDirection({ id: 'a', timestamp: 5 }, { id: 'b', timestamp: 3 }), resolveSupersedeDirection({ id: 'a', timestamp: 3 }, { id: 'b', timestamp: 3 })],
      shouldExpireOnSupersede: [[0.8, 'p', 'p'], [0.79, 'p', 'p'], [0.95, null, 'default'], [0.95, 'p', 'q']].map(([c, a, b]) => shouldExpireOnSupersede(c as number, a as any, b as any)),
      bestAnchor: [[0.9, 0.1, 0], [0, 0, 1], [0.5, 0.5, 0]].map(mu => bestAnchor(mu, anchors)),
      singletonRemapTarget: [[0.9, 0.1, 0], [0, 0, 1], [0.2, 0.1, 0.97]].map(mu => singletonRemapTarget(mu, anchors)),
      resolveLlmDomainChoice: [
        [null, false], ['general', false], ['gaussian', false], ['bayer', false], ['brand-new', false], ['brand-new', true],
      ].map(([c, cap]) => resolveLlmDomainChoice(c as any, anchors, [0.9, 0.1, 0], cap as boolean, 'fallback')),
    };
    await expect(snap(out)).toMatchFileSnapshot('./__golden__/helpers.json');
  });

  it('memory_store seed: outputs, DB state, AI calls', async () => {
    const { env, calls, dump } = makeEnv();
    const stored = await seed(env);
    stored.push(await handleToolCall('memory_store', { text: CORPUS[0][0], project: 'gaussian' }, env)); // exact re-store
    stored.push(await handleToolCall('memory_store', { text: 'yea idk lol' }, env));
    const d = dump();
    for (const r of d.memories ?? []) { r.sigma_diagonal = String(r.sigma_diagonal).slice(0, 24); }
    await expect(snap({ stored, db: d, calls })).toMatchFileSnapshot('./__golden__/store.json');
  });

  it('retrieve(): rankings across variants (frozen)', async () => {
    const out: Record<string, unknown> = {};
    for (const jev of [false, true]) {
      const { env } = makeEnv({ jev });
      await seed(env);
      for (const q of QUERIES) {
        out[`jev=${jev} ${q}`] = slim(await retrieve(q, null, 5, env, 'gaussian', false, { frozen: true }));
        out[`jev=${jev} strict ${q}`] = slim(await retrieve(q, null, 3, env, 'default', true, { frozen: true }));
      }
      out[`jev=${jev} domain-filter`] = slim(await retrieve('sigma decay', 'general', 5, env, 'gaussian', false, { frozen: true }));
      out[`jev=${jev} empty`] = slim(await retrieve('   ', null, 5, env));
      for (const q of QUERIES.slice(0, 3)) {
        out[`jev=${jev} rerank5 ${q}`] = slim(await retrieve(q, null, 5, env, 'gaussian', false, { frozen: true, variant: { rerank: 5 } }));
        out[`jev=${jev} jev2 ${q}`] = slim(await retrieve(q, null, 5, env, 'gaussian', false, { frozen: true, variant: { jev: 40, jev2: true } }));
        for (const [name, variant] of Object.entries({ clarity: { clarity: true }, prf: { prf: 0.5 }, hyde: { hyde: true }, expFts: { expFts: true, expCap: 2 }, ctxFts: { ctxFts: true } })) {
          out[`jev=${jev} ${name} ${q}`] = slim(await retrieve(q, null, 5, env, 'gaussian', false, { frozen: true, variant, context: 'we switched the embedding model and tuned rank fusion weights last week' }));
        }
      }
    }
    await expect(snap(out)).toMatchFileSnapshot('./__golden__/retrieve.json');
  });

  it('memory_retrieve tool: formatted output + write-backs (not frozen)', async () => {
    const { env, dump } = makeEnv();
    await seed(env);
    const outs: string[] = [];
    for (const q of QUERIES.slice(0, 4)) { outs.push(await handleToolCall('memory_retrieve', { query: q, project: 'gaussian', top_k: 4 }, env)); }
    outs.push(await handleToolCall('memory_retrieve', { query: 'uav', baseline: true, top_k: 3 }, env));
    const d = dump();
    const mem = (d.memories ?? []).map((r: any) => ({ id: r.id, access_count: r.access_count, last_accessed: r.last_accessed, sigma: String(r.sigma_diagonal).slice(0, 24) }));
    await expect(snap({ outs, mem, sigma_history: d.memory_sigma_history })).toMatchFileSnapshot('./__golden__/memory_retrieve.json');
  });

  it('every handleToolCall case: outputs + final DB state', async () => {
    const { env, dump, calls } = makeEnv();
    await seed(env);
    const id1 = '00000000-0000-4000-8000-000000000001';
    const steps: [string, any][] = [
      ['memory_auto_store', { text: 'Decided to keep the golden master files in src/__golden__ for the refactor', project: 'gaussian' }],
      ['memory_auto_store', { text: 'yea idk' }],
      ['memory_store', { text: 'Refactor plan splits tools.ts into one module per tool family', topic_key: 'refactor-plan', project: 'gaussian' }],
      ['memory_store', { text: 'Refactor plan splits tools.ts into handlers plus a registry', topic_key: 'refactor-plan', project: 'gaussian' }],
      ['memory_store_decision', { decision: 'Use golden snapshots to gate the refactor', context: 'tools.ts has 21% coverage', alternatives: 'manual review', outcome: 'pending', project: 'gaussian' }],
      ['memory_store_diff', { file_path: 'src/tools.ts', old_string: 'const a = 1;', new_string: 'const a = 2;', project: 'gaussian' }],
      ['memory_store_diff', { command: 'npm test', output: '289 passed', project: 'gaussian' }],
      ['memory_capture_passive', { text: 'Ran the full vitest suite after splitting retrieve into stages', project: 'gaussian' }],
      ['memory_list', {}],
      ['memory_list', { project: 'gaussian', domain: 'general' }],
      ['memory_stats', {}],
      ['memory_timeline', { query: 'dedup threshold', project: 'gaussian' }],
      ['memory_timeline', {}],
      ['memory_belief_drift', { memory_id: id1 }],
      ['memory_belief_drift', { query: 'embedding model' }],
      ['memory_belief_drift_backfill', {}],
      ['memory_update', { id: id1, text: 'Switched the embedding model from GLM to bge-base-en-v1.5 to save tokens' }],
      ['memory_orphan_check', {}],
      ['memory_dedupe', {}],
      ['memory_find_duplicate_clusters', { domain: 'general' }],
      ['memory_process_entity_queue', {}],
      ['memory_build_entities', { debug: true }],
      ['memory_judge', {}],
      ['memory_decay', {}],
      ['identity_profile_set', { content: 'CS + stats student, building a Bayesian memory worker' }],
      ['identity_profile_get', {}],
      ['memory_retag_projects', {}],
      ['memory_delete', { id: '00000000-0000-4000-8000-000000000003' }],
      ['memory_bulk_delete', { pattern: '%Maize%' }],
      ['memory_cleanup_singletons', {}],
      ['memory_rebuild_domains', { targeted: true }],
      ['no_such_tool', {}],
    ];
    const outs: string[] = [];
    for (const [name, args] of steps) {
      let out: string;
      try { out = await handleToolCall(name, args, env); } catch (e) { out = `THROW ${String(e).slice(0, 200)}`; }
      outs.push(`${name} ${JSON.stringify(args)}\n=> ${out}`);
    }
    const d = dump();
    for (const r of d.memories ?? []) { r.sigma_diagonal = String(r.sigma_diagonal).slice(0, 24); }
    await expect(snap({ outs, db: d, aiCalls: calls.length })).toMatchFileSnapshot('./__golden__/tools.json');
  });

  it('fixed (normalizeForExactMatch keeps symbols): facts differing only in punctuation stay distinct', async () => {
    const { env } = makeEnv();
    const a = await handleToolCall('memory_store', { text: 'Pinned the worker runtime to Node 22.1 for the bench harness', project: 'p' }, env);
    const b = await handleToolCall('memory_store', { text: 'Pinned the worker runtime to Node 221 for the bench harness', project: 'p' }, env);
    expect([a.split(':')[0], b.split(':')[0]]).toEqual(['SPAWNED', 'SPAWNED']);
  });

  it('memory_extract_and_store: pre-filter + fact cleaning + stores', async () => {
    const log = [
      'Switched retrieval dedupCos from 0.85 to 0.90 because distinct facts folded at cos 0.852',
      'short line',
      'see https://example.com/docs for the full writeup of the change',
      'C:\\Users\\someone\\project\\notes.txt has the raw numbers we need',
      'Edited src/retrieval.ts and the README.md to describe the new threshold',
      'session 123e4567-e89b-12d3-a456-426614174000 started for the benchmark run',
      'Chose Cloudflare D1 over PlanetScale because of zero egress fees and edge-native reads',
    ].join(' | ');
    const extraction = JSON.stringify([
      { text: 'Switched retrieval dedupCos from 0.85 to 0.90 because distinct facts folded at cosine 0.852', type: 'episodic' },
      { text: 'Chose Cloudflare D1 over PlanetScale because of zero egress fees and edge-native reads', type: 'episodic' },
      { text: 'Here are the facts', type: 'episodic' },
      { text: 'too short', type: 'episodic' },
      'Prefers concise responses without emojis in every reply',
    ]);
    const { env, calls, dump } = makeEnv({ extraction });
    const out = await handleToolCall('memory_extract_and_store', { log_text: log, project: 'gaussian' }, env);
    const d = dump();
    const mem = (d.memories ?? []).map((r: any) => ({ id: r.id, text: r.text, domain: r.domain, memory_type: r.memory_type, project: r.project }));
    await expect(snap({ out, extractionUser: calls.filter(c => c.model.includes('llama-3.3')).map(c => (c.input as any).user), mem, calls })).toMatchFileSnapshot('./__golden__/extract.json');
  });
});
