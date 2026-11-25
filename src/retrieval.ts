import type { Env } from './types';
import { embed, batchEmbed, dotProduct } from './embed';
import { aiText, callAI, SMALL_MODEL } from './ai';
import { isJunkFact } from './junk';
import { hotTierGet, hotTierAddMany, buildKeywordQuery, QUERY_STOPWORDS } from './storage';
import {
  deserializeSigma, serializeSigma, meanSigma, sharpenSigma, distributionalScore,
} from './gaussian';

const DOMAIN_SIZE_CACHE_KEY = 'cache:domain_sizes';
const DOMAIN_SIZE_CACHE_TTL = 60; // seconds — only feeds sharpenSigma's floor, tolerant of staleness

// Corrupt/unparseable sigma_diagonal (e.g. bad base64) must not 500 the whole
// retrieve() call — falls back to a neutral single-value sigma (mean 1, same
// fallback value memory_dedupe's meanSig helper already uses).
function safeDeserializeSigma(s: string): Float32Array {
  try { return deserializeSigma(s); } catch { return new Float32Array([1]); }
}

// Cache-aside: domain sizes only inform a confidence-floor threshold (>=15 vs <5 memories),
// not the actual ranking, so a short-TTL KV cache is safe. Without this, retrieve() ran an
// unconditional `GROUP BY domain` full-table scan on every single call regardless of corpus
// size — the single most expensive query in the function relative to the value it provides.
export async function getDomainSizeMap(env: Env): Promise<Map<string, number>> {
  const raw = await env.KV.get(DOMAIN_SIZE_CACHE_KEY).catch(() => null);
  if (raw) {
    try { return new Map(Object.entries(JSON.parse(raw) as Record<string, number>)); } catch {}
  }

  const rows = await env.DB.prepare('SELECT domain, COUNT(*) as cnt FROM memories GROUP BY domain')
    .all<{ domain: string; cnt: number }>().catch(() => ({ results: [] as { domain: string; cnt: number }[] }));
  const map: Record<string, number> = {};
  for (const r of rows.results) { map[r.domain] = r.cnt; }
  await env.KV.put(DOMAIN_SIZE_CACHE_KEY, JSON.stringify(map), { expirationTtl: DOMAIN_SIZE_CACHE_TTL }).catch(() => {});
  return new Map(Object.entries(map));
}

export const RRF_K = 60;

// Reciprocal-rank fusion: merges any number of ranked ID lists into one score map.
// Extracted so the fusion math is testable without live Vectorize/FTS5 calls.
export function rrfMerge(rankedLists: string[][], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    list.forEach((id, rank) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
    });
  }
  return scores;
}

// Min-max normalization within a batch — spreads a raw score component across [0,1].
// A constant array (all-equal values) normalizes to all-1s, not all-0s or NaN.
export function minMaxNormalize(arr: number[]): number[] {
  const mn = Math.min(...arr), mx = Math.max(...arr);
  return mx === mn ? arr.map(() => 1) : arr.map(v => (v - mn) / (mx - mn));
}

// Cosine normalization with injected-candidate exemption (2026-07-09, audit finding #3).
// Candidates injected by non-cosine sources (temporal window, cluster routing, access
// frequency) carry a SYNTHETIC placeholder cosine, not a real query similarity. Running
// those through the same min-max as real cosine hits crushed them to ~0 — real hits
// cluster in a narrow high band (≈0.55–0.70), so a synthetic 0.35–0.5 was always the
// batch minimum and normalized to 0 before the score floor could ever let it surface,
// making the cluster-routing and access-frequency experiments structurally unable to
// move any result. Fix: min-max only the real-cosine candidates against each other;
// injected candidates receive their synthetic value directly as the POST-normalization
// score (0.5 temporal > 0.45 cluster > 0.35 access — mid-pack by design: they should
// compete on their own boosts, not win or lose on a fake cosine).
export function normalizeCosineBatch(items: { cosineWeighted: number; syntheticCos: number | null }[]): number[] {
  const realIdx: number[] = [];
  for (let i = 0; i < items.length; i++) { if (items[i].syntheticCos === null) { realIdx.push(i); } }
  const realNorm = minMaxNormalize(realIdx.map(i => items[i].cosineWeighted));
  const out = new Array<number>(items.length).fill(0);
  realIdx.forEach((i, j) => { out[i] = realNorm[j]; });
  for (let i = 0; i < items.length; i++) {
    const s = items[i].syntheticCos;
    if (s !== null) { out[i] = s; }
  }
  return out;
}

export const DEDUP_COS = 0.85, DEDUP_TEXT = 0.72;

export function tokenize(s: string): Set<string> {
  return new Set(
    s.toLowerCase().replace(/\[[^\]]*\]/g, ' ').replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/).filter(w => w.length > 3)
  );
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) { return 0; }
  let inter = 0; for (const w of a) { if (b.has(w)) { inter++; } }
  return inter / (a.size + b.size - inter);
}

// Near-duplicate suppression (MMR-style): keeps the highest-scored instance of each
// near-identical item, dropping later ones — embedding cosine when both have vectors,
// token-Jaccard fallback otherwise. Input must already be sorted desc by score.
export function dedupBySimilarity<T extends { text: string; vector: number[] }>(
  list: T[], cosThreshold = DEDUP_COS, textThreshold = DEDUP_TEXT
): T[] {
  const out: T[] = []; const outTok: Set<string>[] = [];
  for (const c of list) {
    const ct = tokenize(c.text); let dup = false;
    for (let k = 0; k < out.length; k++) {
      const same = (c.vector.length && out[k].vector.length)
        ? dotProduct(c.vector, out[k].vector) > cosThreshold
        : jaccardSimilarity(ct, outTok[k]) > textThreshold;
      if (same) { dup = true; break; }
    }
    if (!dup) { out.push(c); outTok.push(ct); }
  }
  return out;
}

// Batch/offline counterpart to dedupBySimilarity: instead of suppressing later
// duplicates during a single retrieve(), groups a whole item set into clusters of
// near-duplicates (transitively connected via >=threshold cosine edges) for human
// review. Used by memory_find_duplicate_clusters (cron.ts) — read-only reporting
// only, no merge/delete decision is made here. Deliberately NOT wired into any
// automatic corpus mutation — see the cross-project merge-eligibility rationale
// above selectMergeCandidate (storage.ts): silently collapsing near-duplicate
// restatements across projects/domains at write time already caused a real
// incident (fixed in baa71a2), and the same risk applies to a corpus-wide
// automatic sweep. This function only clusters; a human decides what (if
// anything) gets deleted via memory_delete/memory_bulk_delete.
export function groupSimilarByCosine<T extends { vector: number[] }>(
  items: T[], threshold = DEDUP_COS
): T[][] {
  const n = items.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    if (parent[x] !== x) { parent[x] = find(parent[x]); }
    return parent[x];
  };
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) { parent[ra] = rb; }
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (dotProduct(items[i].vector, items[j].vector) > threshold) { union(i, j); }
    }
  }

  const groups = new Map<number, T[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!groups.has(root)) { groups.set(root, []); }
    groups.get(root)?.push(items[i]);
  }
  return Array.from(groups.values()).filter(g => g.length > 1);
}

// σ hard gate: specific queries only surface memories whose confidence meets the
// query's specificity requirement. Ceiling scales with querySigmaVal so vague queries
// stay permissive. Always keeps at least a minimum number of results (never empty).
export function sigmaGate<T extends { sigma: Float32Array }>(
  items: T[], querySigmaVal: number, minResults = 2, floor = 0.65, multiplier = 1.8
): T[] {
  const sigmaCeiling = Math.max(floor, querySigmaVal * multiplier);
  const gated = items.filter(m => meanSigma(m.sigma) <= sigmaCeiling);
  return gated.length >= minResults ? gated : items.slice(0, Math.max(minResults, Math.ceil(items.length / 2)));
}

// Diversity cap: caps how many results of the same memory_type or micro-cluster can
// appear together, so one session's worth of near-identical summaries (or one tight
// cluster) can't flood the result set. Memories without a cluster_id are exempt.
// exemptIds (2026-07-09): guarantee-slot appendees bypass the caps — a "guaranteed"
// injected/temporal candidate appended after the main ranking was being silently
// re-dropped here whenever its memory_type budget was already spent (confirmed live:
// q34's access-frequency gold is episodic, and 4 episodic hits always precede it).
// Exempt items still count toward the budgets for whatever follows them.
export function applyDiversityCap<T extends { id?: string; type: string; cluster_id: string | null }>(
  items: T[], sessionLimit = 2, otherTypeLimit = 4, clusterLimit = 3, exemptIds: Set<string> = new Set()
): T[] {
  const out: T[] = [];
  const typeCounts = new Map<string, number>();
  const clusterCounts = new Map<string, number>();
  for (const m of items) {
    const tc = typeCounts.get(m.type) ?? 0;
    const cc = m.cluster_id ? (clusterCounts.get(m.cluster_id) ?? 0) : 0;
    const typeLimit = m.type === 'session' ? sessionLimit : otherTypeLimit;
    const exempt = m.id !== undefined && exemptIds.has(m.id);
    if (!exempt && (tc >= typeLimit || (m.cluster_id && cc >= clusterLimit))) { continue; }
    out.push(m);
    typeCounts.set(m.type, tc + 1);
    if (m.cluster_id) { clusterCounts.set(m.cluster_id, cc + 1); }
  }
  return out;
}

// project='default' means no project context (direct MCP call) — searches all projects, no clause.
// Otherwise, real callers usually want project-scoped results to still surface general/default
// facts (identity, preferences) alongside project-specific ones — hence the OR-default fallback,
// which is genuinely useful and stays the default. strictProject opts a specific call out of that
// fallback for true project-only isolation (e.g. tests that must not see production data).
// Shared by all 3 project-scoped queries in retrieve() so strict-mode support can't land in only
// some of them.
export function projectScopeClause(project: string, strictProject = false): { clause: string; param: string | null } {
  if (project === 'default') { return { clause: '', param: null }; }
  const clause = strictProject ? 'AND project = ?' : `AND (project = ? OR project = 'default')`;
  return { clause, param: project };
}

// Vectorize-side counterpart to projectScopeClause. Requires a metadata index on
// `project` on the live Vectorize index (`gaussian-memory-index`) before this has any
// effect; passing `filter` against an unindexed field is rejected/ignored by Vectorize,
// so this must not be wired into a query call until that index exists and the full
// corpus has been re-upserted (existing vectors are not retroactively covered by a
// metadata index created after they were inserted). Both confirmed live 2026-07-10.
//
// default/strict are single exact-match queries; the third (OR-default blend) case is
// NOT a single filter — see queryVectorizeScoped below. An earlier version used
// filter:{project:{$in:[project,'default']}} in one query, which reintroduced the exact
// starvation bug this whole fix targets one level down: `default` is the single largest
// project bucket in this account (2,133/4,845 memories, 44% of the corpus, measured
// 2026-07-10) and would win nearly every slot in a capped topK window against a genuine
// target project, the same way the whole unscoped account used to. Two separate
// exact-match queries with independent budgets (project gets its full budget, default
// gets a small supplement) is the fix — reserved capacity per bucket, same principle
// applyDiversityCap already uses downstream for memory_type, just applied one stage
// earlier at the ANN fetch itself where the candidate was previously being lost before
// any downstream capping logic ever got a chance to see it.
async function queryVectorizeScoped(
  env: Env, vector: number[],
  opts: { topK: number; returnValues?: boolean; returnMetadata?: boolean | 'all' | 'indexed' | 'none' },
  project: string, strictProject: boolean
): Promise<VectorizeMatches> {
  if (project === 'default') {
    return env.VECTORIZE.query(vector, opts);
  }
  if (strictProject) {
    return env.VECTORIZE.query(vector, { ...opts, filter: { project } });
  }
  const defaultBudget = Math.max(3, Math.round(opts.topK * 0.3));
  const [projectResult, defaultResult] = await Promise.all([
    env.VECTORIZE.query(vector, { ...opts, filter: { project } }),
    env.VECTORIZE.query(vector, { ...opts, topK: defaultBudget, filter: { project: 'default' } }),
  ]);
  const merged = new Map<string, VectorizeMatch>();
  for (const m of projectResult.matches) { merged.set(m.id, m); }
  for (const m of defaultResult.matches) {
    const existing = merged.get(m.id);
    if (!existing || (m.score ?? 0) > (existing.score ?? 0)) { merged.set(m.id, m); }
  }
  const matches = [...merged.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return { matches, count: matches.length };
}

// Stage B ablation baseline — deliberately dumb top-k cosine retrieval, mirroring what a
// naive vector-store competitor (fat-context, no confidence model) would return: no BM25
// fusion, no entity graph, no temporal boost, no cluster cohesion, no threshold expansion,
// no diversity cap. Kept fully separate from retrieve() rather than threaded in as a bypass
// flag — that function's signals are too interleaved to safely branch mid-pipeline, and this
// only needs to exist for the benchmark harness's baseline-vs-Gaussian comparison.
export async function baselineRetrieve(
  query: string, topK: number, env: Env, project: string = 'default', strictProject = false
): Promise<{ id: string; score: number; text: string; domain: string; type: string }[]> {
  if (!query?.trim()) { return []; }

  const qvec = await embed(query, env);
  const matches = (await queryVectorizeScoped(
    env, Array.from(qvec), { topK, returnValues: false, returnMetadata: 'none' }, project, strictProject
  )).matches ?? [];
  if (!matches.length) { return []; }

  const ids = matches.map(m => m.id);
  const placeholders = ids.map(() => '?').join(',');
  const { clause: projectClause, param: projectParam } = projectScopeClause(project, strictProject);
  const binds = projectParam ? [...ids, projectParam] : [...ids];
  const rows = await env.DB.prepare(
    `SELECT id, text, domain, memory_type FROM memories WHERE id IN (${placeholders}) ${projectClause}`
  ).bind(...binds).all<{ id: string; text: string; domain: string; memory_type: string }>();

  const rowMap = new Map((rows.results ?? []).map(r => [r.id, r]));
  const scoreMap = new Map(matches.map(m => [m.id, m.score]));
  return ids
    .flatMap(id => {
      const r = rowMap.get(id);
      return r ? [{ id, score: scoreMap.get(id) ?? 0, text: r.text, domain: r.domain, type: r.memory_type }] : [];
    })
    .sort((a, b) => b.score - a.score);
}

const D1_ID_CHUNK = 90; // below D1's 100-parameter cap, leaving room for project/time binds
export function chunk<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) { out.push(xs.slice(i, i + size)); }
  return out;
}

export type RetrievalVariant = {
  ftsOr?: boolean; ftsStopwords?: boolean; hotTier?: boolean; recencyCreated?: boolean; dedupCos?: number;
  typeCap?: number; resort?: boolean; entityFix?: boolean; trim?: number;
  weights?: number[]; noBhatt?: boolean; normFix?: boolean; pool50?: boolean; entDistinct?: boolean;
  qSigma?: number; noGuarantee?: boolean; noAccessFreq?: boolean; bhatt?: number[]; clarity?: boolean; noSigma?: boolean; sigmaByClarity?: boolean;
  rawCos?: boolean; prf?: number; hyde?: boolean; rerank?: number; lanes?: number; priorScale?: boolean; jev?: number; jevCut?: number; wide?: boolean; jevMeta?: boolean; expFts?: boolean; ctxFts?: boolean; jevAvg?: boolean; jevFast?: number; expCap?: number; jev2?: boolean;
};
// Defaults changed 2026-10-08 after the orphan-vector cleanup, each measured on its own against
// frozen gold (53 queries) and through a hook simulation (BENCHMARKING.md 2026-10-08):
// dedupCos 0.85→0.90 (0.85 folded distinct facts at cos 0.852), typeCap 7→12 (episodic is
// 68% of the corpus, the cap was cutting gold), resort (appended rows were never re-sorted),
// entityFix (sentence-initial capitals no longer disable the vague-query paths), weights
// recency/access 0.27/0.08→0.10/0.05 (both mostly measured past retrieval), normFix
// (keyword-only candidates were min-maxed as cos=0). pool50/entDistinct/noHot measured
// neutral or worse and stay off. DEDUP_COS itself stays 0.85 for the cron duplicate report.
// Defaults changed 2026-10-09 after a real-prompt eval (250 prompts from Lohit's transcripts, LLM
// relevance judgments with a reliability check, leak-filtered, near-duplicate-aware) plus the frozen
// gold and a 480-query synthetic set (BENCHMARKING.md 2026-10-09). On; everything else stays a bench switch:
//   sigmaByClarity  memory σ only counts when the top match isn't near-verbatim (σ gate was hiding
//                   rarely-used memories on precise queries: synthetic precise recall 0.86 → 0.98)
//   wide            vector top 100 + 60 keyword hits, so the reranker sees more candidates
//   jev 80          TypeSafe's Jev reads the query and 80 candidate notes and picks (gold MRR 0.52 → 0.76)
//   jevMeta         notes carry age/domain/type; the state carries the previous assistant turn
//   jevAvg          two Jev calls on reversed orders, averaged (cancels position sensitivity)
//   expFts, ctxFts  write-time expansions table and previous-turn keywords in the BM25 query
//   trim 10         at most 10 notes (or top_k if larger); the 0.03 probability cutoff lost recall
// Full-hook simulation, real prompts: first injected memory useful 53% → 73%, useful share 33% → 57%.
export const DEFAULT_VARIANT: Required<RetrievalVariant> = {
  ftsOr: true, ftsStopwords: true, hotTier: true, recencyCreated: false, dedupCos: 0.90,
  typeCap: 12, resort: true, entityFix: true, trim: 10,
  weights: [0.70, 0.15, 0.10, 0.05], noBhatt: false, normFix: true, pool50: false, entDistinct: false,
  // Bench-only ablation/fitting switches (2026-10-09): qSigma > 0 pins the query σ (turns the
  // vagueness heuristic off), noGuarantee/noAccessFreq drop those candidate paths, bhatt is
  // [base, slope, min, max] of the Bhattacharyya multiplier.
  qSigma: 0, noGuarantee: false, noAccessFreq: false, bhatt: [0.70, 0.70, 0.70, 1.40], clarity: false, noSigma: false, sigmaByClarity: true,
  rawCos: false, prf: 0, hyde: false, rerank: 0, lanes: 0, priorScale: false, jev: 80, jevCut: 0, wide: true, jevMeta: true, expFts: true, ctxFts: true, jevAvg: true, jevFast: 1, expCap: 0, jev2: false,
};

// Sharpen σ + bump access_count/last_accessed + hot tier for memories the caller actually used.
// Batched: one D1 batch + one KV read-modify-write. Session summaries are skipped: reinforcing
// them let per-turn summaries outrank the facts they summarize.
export async function reinforceAccessed(
  mems: { id: string; type: string; domain: string; sigma: Float32Array; contradiction: boolean }[],
  env: Env, domainSizeMap: Map<string, number>
): Promise<void> {
  const targets = mems.filter(m => m.type !== 'session');
  if (!targets.length) { return; }
  const now = Math.floor(Date.now() / 1000);
  const writeStmts: D1PreparedStatement[] = [];
  for (const mem of targets) {
    const domSize = domainSizeMap.get(mem.domain) ?? 10;
    const newSigma = sharpenSigma(mem.sigma, 0.85, 0.15, mem.contradiction, domSize);
    writeStmts.push(env.DB.prepare(
      'UPDATE memories SET last_accessed = ?, access_count = access_count + 1, sigma_diagonal = ? WHERE id = ?'
    ).bind(now, serializeSigma(newSigma), mem.id));
    // Record sigma history if it moved by more than 0.05 — avoids spammy writes on tiny changes
    const oldMean = meanSigma(mem.sigma);
    const newMean = meanSigma(newSigma);
    if (Math.abs(newMean - oldMean) >= 0.05) {
      writeStmts.push(env.DB.prepare(
        'INSERT INTO memory_sigma_history (id, memory_id, sigma, event_type, recorded_at) VALUES (?, ?, ?, ?, ?)'
      ).bind(crypto.randomUUID(), mem.id, newMean, 'sharpen', now));
    }
  }
  await env.DB.batch(writeStmts).catch(() => {});
  await hotTierAddMany(targets.map(m => m.id), env); // hot tier = recently used, not recently stored
}

// Low-information penalty: text made mostly of meta words ("Established context for recent work
// and decisions") matches the hook's ambient queries word for word but carries no fact. Penalized when it
// opens with a meta starter (junk.ts) or is mostly the narrow meta set below; common words such as
// 'used', 'session', 'date' and 'work' are left out so real facts that use them aren't demoted.
const META_TOKENS = new Set(['context', 'decisions', 'established', 'recent']);
const LOW_INFO_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'onto', 'are', 'was', 'were', 'has', 'have', 'its', 'our', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'by', 'or', 'is', 'be', 'as']);
export const LOW_INFO_META_SHARE = 0.6;
export const LOW_INFO_FACTOR = 0.3;
export function lowInfoPenalty(text: string): number {
  const toks = text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  // Numbers, dates and 'ago' carry no fact on their own, so they don't dilute the meta share.
  const content = toks.filter(t => !LOW_INFO_STOPWORDS.has(t) && t !== 'ago' && !/^\d+(-\d+)*$/.test(t));
  if (isJunkFact(text)) { return LOW_INFO_FACTOR; }
  if (!content.length) { return 1; }
  const meta = content.filter(t => META_TOKENS.has(t)).length;
  return meta / content.length > LOW_INFO_META_SHARE ? LOW_INFO_FACTOR : 1;
}

// Capitalized tokens, @cf/ model ids and CW-style SKU codes count as entities.
const CAP_PATTERN = /\b([A-Z][a-zA-Z0-9._-]{2,}|@cf\/[^\s]+|CW[0-9]+[A-Z]?)\b/g;
// Same, but keeps apostrophe names ("L'Oreal") whole and needs a non-word boundary before.
const ENTITY_PATTERN = /(^|[^A-Za-z0-9'])([A-Z][a-zA-Z0-9._'-]{2,}|@cf\/[^\s]+|CW[0-9]+[A-Z]?)(?![A-Za-z0-9])/g;
const MAX_ENTITY_TOKENS = 3;

/**
 * Pulls up to MAX_ENTITY_TOKENS named things out of a query, for entity graph lookups and
 * for the query-sigma estimate.
 * @param query the raw user query
 * @param entityFix true (production): a capitalized sentence-initial word ("What", "Why") is
 *   not an entity unless it is all caps, and a trailing 's is dropped. false: the older plain
 *   capitalized-word pattern, kept for bench A/B runs.
 * @returns distinct entity strings in query order
 */
export function extractEntityTokens(query: string, entityFix: boolean): string[] {
  if (!entityFix) {
    return [...new Set(query.match(CAP_PATTERN) ?? [])].slice(0, MAX_ENTITY_TOKENS);
  }
  const matches = [...query.matchAll(ENTITY_PATTERN)].filter((m) => {
    const atSentenceStart = query.slice(0, m.index! + m[1].length).trim() === '';
    return !(atSentenceStart && (m[2] !== m[2].toUpperCase()));
  });
  return [...new Set(matches.map(m => m[2].replace(/'s$/, '')))].slice(0, MAX_ENTITY_TOKENS);
}

// Query sigma bounds and weights. Longer queries are vaguer; named entities make a query more
// precise. Length alone scored short casual queries ("that db thing again") as precise, which
// is the vague case sigma-widening exists for (bench/gold/retrieval_gold.vague.json, 2026-07-08).
const QUERY_SIGMA_MIN = 0.2;
const QUERY_SIGMA_MAX = 0.8;
const QUERY_SIGMA_BASE = 0.3;
const QUERY_LENGTH_SIGMA_WEIGHT = 0.5;
const QUERY_LENGTH_FULL_CHARS = 300;
const ENTITY_SIGMA_STEP = -0.1;
const NO_ENTITY_SIGMA_ADJ = 0.05;

/**
 * Heuristic query vagueness, used as the query's sigma when no bench override is set.
 * @param query the raw user query
 * @param entityCount number of entity tokens found in it
 * @returns sigma in [QUERY_SIGMA_MIN, QUERY_SIGMA_MAX]; higher means vaguer
 */
export function estimateQuerySigma(query: string, entityCount: number): number {
  const lengthSigma = QUERY_LENGTH_SIGMA_WEIGHT * Math.min(query.length / QUERY_LENGTH_FULL_CHARS, 1.0);
  const specificityAdj = entityCount > 0 ? ENTITY_SIGMA_STEP * Math.min(entityCount, 2) : NO_ENTITY_SIGMA_ADJ;
  return Math.max(QUERY_SIGMA_MIN, Math.min(QUERY_SIGMA_MAX, QUERY_SIGMA_BASE + lengthSigma + specificityAdj));
}

// Time words in a query and how many days back they reach (0 = today only).
const TEMPORAL_DAYS: Record<string, number> = {
  'today': 0, 'this session': 0, 'just now': 0,
  'yesterday': 1,
  'this week': 5, 'last week': 12,
  'this month': 25, 'last month': 55,
  'recently': 2,
};
const TEMPORAL_CUE = /\b(today|this session|just now|yesterday|this week|last week|this month|last month|recently)\b/i;

/**
 * Reads a time cue ("yesterday", "this week") from a query, for the timestamp-window boost.
 * @param query the raw user query
 * @returns days back the cue covers, or -1 when the query has no time cue
 */
export function temporalWindowFor(query: string): number {
  const cue = query.match(TEMPORAL_CUE);
  return cue ? (TEMPORAL_DAYS[cue[1].toLowerCase()] ?? -1) : -1;
}

// Quality gate thresholds: text shorter than this, or with fewer words, is a fragment.
const MIN_SCORABLE_CHARS = 30;
const MIN_SCORABLE_SPACES = 3;

/**
 * Quality gate run before scoring. Bare names, IDs, URLs and fragments get entity-boosted
 * into top results despite having no semantic value, so they are dropped.
 * @param text the memory text (null or undefined counts as empty)
 * @returns true when the text is long enough and has at least 4 words
 */
export function isScorableText(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (t.length < MIN_SCORABLE_CHARS) { return false; }
  if (/^https?:\/\//.test(t)) { return false; }
  if (/^[a-zA-Z0-9_.-]+$/.test(t)) { return false; }
  return (t.match(/\s/g) ?? []).length >= MIN_SCORABLE_SPACES;
}

// Score floor = median of the top-topK scores times this factor.
const SCORE_FLOOR_FACTOR = 0.88;
// Query sigma below this is precise (inject up to 3 x topK); above the vague bound, only topK.
const PRECISE_QUERY_SIGMA = 0.4;
const VAGUE_QUERY_SIGMA = 0.7;

/**
 * Threshold-based selection: everything scoring above a floor, not a hard topK, so a query
 * with lots of relevant memories surfaces more of them. The cap adapts to query vagueness.
 * @param kept candidates sorted by score, descending
 * @param topK requested result count; at least this many survive when available
 * @param querySigma query vagueness in [0.2, 0.8]
 * @returns the candidates at or above the floor, capped at 1-3 x topK
 */
export function selectAboveFloor<T extends { score: number }>(kept: T[], topK: number, querySigma: number): T[] {
  const topKSlice = kept.slice(0, topK);
  const floor = topKSlice.length > 0
    ? topKSlice[Math.floor(topKSlice.length / 2)].score * SCORE_FLOOR_FACTOR
    : 0;
  let injectCap = topK * 2;
  if (querySigma < PRECISE_QUERY_SIGMA) {
    injectCap = topK * 3;
  } else if (querySigma > VAGUE_QUERY_SIGMA) {
    injectCap = topK;
  }
  return kept.filter(c => c.score >= floor).slice(0, injectCap);
}

// Sigma-aware exemption from the diversity cap (bounded 2026-07-17). 0.35 is sharpenSigma's
// worst-case floor in sparse domains. At most 2 candidates, each within 10% of the top score:
// unbounded, the low-sigma long tail exempted everything (21 of 21 rows on a vague query).
const SIGMA_EXEMPT_CEILING = 0.35;
const SIGMA_EXEMPT_MAX = 2;
const SIGMA_EXEMPT_SCORE_MARGIN = 0.9;

/**
 * Picks the confident, competitive candidates the diversity cap must not drop.
 * @param finalTop scored candidates after the sigma gate
 * @returns ids of at most SIGMA_EXEMPT_MAX candidates with mean sigma <= SIGMA_EXEMPT_CEILING
 *   that score within SIGMA_EXEMPT_SCORE_MARGIN of the best one
 */
export function pickSigmaExemptIds<T extends { id: string; score: number; sigma: Float32Array }>(finalTop: T[]): Set<string> {
  const topHitScore = finalTop.reduce((mx, c) => Math.max(mx, c.score), 0);
  return new Set(
    finalTop
      .filter(c => (meanSigma(c.sigma) <= SIGMA_EXEMPT_CEILING) && (c.score >= topHitScore * SIGMA_EXEMPT_SCORE_MARGIN))
      .sort((a, b) => b.score - a.score)
      .slice(0, SIGMA_EXEMPT_MAX)
      .map(c => c.id)
  );
}

// Multi-hop spreading activation: hop 1 takes the vector neighbours of the top direct hits,
// hop 2 the neighbours of hop 1. Each hop multiplies the score by BFS_HOP_DECAY, and links
// under BFS_MIN_COSINE are ignored.
const BFS_DEPTH = 2;
const BFS_SEEDS = 3;
const BFS_NEIGHBOURS = 3;
const BFS_HOP_DECAY = 0.6;
const BFS_MIN_COSINE = 0.65;

/**
 * Finds associated memories the query didn't match directly, by walking the vector graph out
 * from the best hits.
 * @param env worker bindings (Vectorize for neighbours, D1 for rows)
 * @param seeds the top scored candidates; only those with a vector start a walk
 * @param seenIds ids already in the candidate set; activated ids are added as they are found
 * @param project project scope, applied the same way as the main fetch
 * @param strictProject when true, exclude 'default'-project memories too
 * @param nowSec current unix time in seconds, for the valid_to check
 * @returns activated memories (activated: true), best score first
 */
async function spreadActivation(
  env: Env, seeds: { id: string; vector: number[] }[], seenIds: Set<string>,
  project: string, strictProject: boolean, nowSec: number,
): Promise<any[]> {
  const activatedExtras: any[] = [];
  let frontier = seeds
    .filter(c => c.vector.length > 0)
    .map(c => ({ id: c.id, vector: c.vector }));

  for (let hop = 0; (hop < BFS_DEPTH) && (frontier.length > 0); hop++) {
    const decay = BFS_HOP_DECAY ** (hop + 1);
    // Only request vectors when there's a next hop to feed; final hop vectors are unused.
    const needValues = hop < BFS_DEPTH - 1;
    const neighborQueries = frontier.map(node =>
      queryVectorizeScoped(env, node.vector, { topK: BFS_NEIGHBOURS, returnValues: needValues, returnMetadata: 'indexed' }, project, strictProject)
    );
    const neighborResults = await Promise.all(neighborQueries);

    const newMatches = new Map<string, { score: number; values: number[] }>();
    for (const result of neighborResults) {
      for (const m of result.matches ?? []) {
        // Don't add to seenIds here — process all frontier results first so the
        // best score across all frontier nodes wins, not whichever fires first.
        if (!seenIds.has(m.id) && (m.score ?? 0) >= BFS_MIN_COSINE) {
          const activatedScore = (m.score ?? 0) * decay;
          // biome-ignore lint/style/noNonNullAssertion: guarded by the !has() short-circuit before the ||
          if (!newMatches.has(m.id) || newMatches.get(m.id)!.score < activatedScore) {
            newMatches.set(m.id, { score: activatedScore, values: (m.values as number[]) ?? [] });
          }
        }
      }
    }
    // Seal all matched IDs after processing the full hop so cross-frontier best-score wins.
    for (const id of newMatches.keys()) { seenIds.add(id); }

    if (newMatches.size === 0) { break; }

    const newIds = [...newMatches.keys()];
    // Mirror the main fetch's project scoping.
    const { clause: bfsProjectClause, param: bfsProjectParam } = projectScopeClause(project, strictProject);
    const bfsBinds = bfsProjectParam ? [...newIds, bfsProjectParam, nowSec] : [...newIds, nowSec];
    const newRows = await env.DB.prepare(
      `SELECT id, text, domain, cluster_id, memory_type, sigma_diagonal, access_count, contradiction_flag, timestamp, last_accessed
       FROM memories WHERE id IN (${newIds.map(() => '?').join(',')}) ${bfsProjectClause} AND (valid_to IS NULL OR valid_to > ?)`
    ).bind(...bfsBinds).all<{
      id: string; text: string; domain: string; cluster_id: string | null; memory_type: string;
      sigma_diagonal: string; access_count: number; contradiction_flag: number; timestamp: number; last_accessed: number;
    }>();

    frontier = [];
    for (const row of newRows.results ?? []) {
      const isFileEdit = /^(Edited:|Worked on .+edited|Ran:)/i.test(row.text);
      if (isFileEdit) { continue; }
      // Same quality gate as the primary candidate path, so BFS can't re-surface rejected rows.
      if (!isScorableText(row.text)) { continue; }
      const memSigma = safeDeserializeSigma(row.sigma_diagonal);
      // biome-ignore lint/style/noNonNullAssertion: row.id comes from newIds, which is newMatches.keys()
      const match = newMatches.get(row.id)!;
      activatedExtras.push({
        id: row.id, text: row.text, domain: row.domain, cluster_id: row.cluster_id, type: row.memory_type,
        timestamp: row.timestamp,
        sigma: memSigma, primaryScore: match.score, score: match.score,
        vector: [], contradiction: row.contradiction_flag === 1,
        freshnessBoost: 0, isFileEdit: false, activated: true,
      });
      if (match.values.length > 0) {
        frontier.push({ id: row.id, vector: match.values });
      }
    }
  }
  activatedExtras.sort((a, b) => b.score - a.score);
  return activatedExtras;
}

// Temporal cue window, in days: it starts TEMPORAL_WINDOW_PAD_DAYS before the cue's reach.
const TEMPORAL_WINDOW_PAD_DAYS = 2;
const SECONDS_PER_DAY = 86400;
const TEMPORAL_CANDIDATE_LIMIT = 20;
const TEMPORAL_SESSION_LIMIT = 10;

/**
 * Pulls memories stored inside a query's time window ("yesterday", "this week") straight
 * from D1. Cosine search misses these when the text doesn't embed near the query.
 * @param env worker bindings
 * @param windowDays days back the cue covers (from temporalWindowFor), >= 0
 * @param nowSec current unix time in seconds
 * @param project project scope
 * @param strictProject when true, exclude 'default'-project memories too
 * @returns distinct ids: up to TEMPORAL_CANDIDATE_LIMIT of any type plus up to
 *   TEMPORAL_SESSION_LIMIT session summaries, newest first. A failed query contributes none.
 */
async function fetchTemporalIds(
  env: Env, windowDays: number, nowSec: number, project: string, strictProject: boolean,
): Promise<string[]> {
  const windowStart = nowSec - (windowDays + TEMPORAL_WINDOW_PAD_DAYS) * SECONDS_PER_DAY;
  const windowEnd = nowSec - Math.max(0, windowDays - 1) * SECONDS_PER_DAY;
  const { clause, param } = projectScopeClause(project, strictProject);
  const binds: any[] = [windowStart, windowEnd, ...(param ? [param] : [])];
  // Two passes: general candidates, plus session summaries for the guarantee slots.
  const [rows, sessionRows] = await Promise.all([
    env.DB.prepare(
      `SELECT id FROM memories WHERE timestamp BETWEEN ? AND ? ${clause} ORDER BY timestamp DESC LIMIT ${TEMPORAL_CANDIDATE_LIMIT}`
    ).bind(...binds).all<{ id: string }>().catch(() => ({ results: [] })),
    env.DB.prepare(
      `SELECT id FROM memories WHERE timestamp BETWEEN ? AND ? AND memory_type = 'session' ${clause} ORDER BY timestamp DESC LIMIT ${TEMPORAL_SESSION_LIMIT}`
    ).bind(...binds).all<{ id: string }>().catch(() => ({ results: [] })),
  ]);
  return [...new Set([
    ...(rows.results ?? []).map(r => r.id),
    ...(sessionRows.results ?? []).map(r => r.id),
  ])];
}

// Entity boosts (Mem0-style). Graph: +0.1 per shared entity, capped at 0.2. Vector: each
// entity's boost is split across its matches (0.5 / matches, capped at 0.25), so an entity
// that matches everything boosts each match only a little.
const GRAPH_BOOST_PER_ENTITY = 0.1;
const GRAPH_BOOST_MAX = 0.2;
const ENTITY_VECTOR_TOPK = 10;
const ENTITY_VECTOR_BOOST_TOTAL = 0.5;
const ENTITY_VECTOR_BOOST_MAX = 0.25;

/**
 * Score boosts for memories linked to the query's named entities, from two sources: the
 * entity graph (memory_entities) and one vector search per entity.
 * @param env worker bindings
 * @param entityTokens entities from extractEntityTokens (may be empty)
 * @param entDistinct bench switch: count distinct canonical names instead of links
 * @param project project scope for the vector search
 * @param strictProject when true, exclude 'default'-project memories too
 * @returns memory id -> additive boost (empty when there are no entities)
 */
async function computeEntityBoosts(
  env: Env, entityTokens: string[], entDistinct: boolean, project: string, strictProject: boolean,
): Promise<Map<string, number>> {
  const entityBoostMap = new Map<string, number>();
  if (entityTokens.length === 0) { return entityBoostMap; }

  // 1-hop entity graph traversal: entity_nodes by name, then their linked memories.
  const entityNamePlaceholders = entityTokens.map(() => '?').join(',');
  const graphRows = await env.DB.prepare(
    `SELECT me.memory_id, ${entDistinct ? 'COUNT(DISTINCT en.canonical_name)' : 'COUNT(*)'} as shared_entities
     FROM entity_nodes en
     JOIN memory_entities me ON en.id = me.entity_id
     WHERE en.canonical_name IN (${entityNamePlaceholders})
     GROUP BY me.memory_id`
  ).bind(...entityTokens).all<{ memory_id: string; shared_entities: number }>().catch(() => ({ results: [] }));
  for (const r of (graphRows.results ?? [])) {
    const graphBoost = Math.min(GRAPH_BOOST_MAX, GRAPH_BOOST_PER_ENTITY * r.shared_entities);
    entityBoostMap.set(r.memory_id, (entityBoostMap.get(r.memory_id) ?? 0) + graphBoost);
  }

  const entityVecs = await batchEmbed(entityTokens, env);
  const entityResults = await Promise.all(entityVecs.map(ev =>
    queryVectorizeScoped(env, Array.from(ev), { topK: ENTITY_VECTOR_TOPK, returnValues: false, returnMetadata: 'none' }, project, strictProject)
  ));
  for (const er of entityResults) {
    const matches = er.matches ?? [];
    const boost = Math.min(ENTITY_VECTOR_BOOST_MAX, ENTITY_VECTOR_BOOST_TOTAL / Math.max(1, matches.length));
    for (const m of matches) {
      entityBoostMap.set(m.id, (entityBoostMap.get(m.id) ?? 0) + boost);
    }
  }
  return entityBoostMap;
}

// Cohesion bonus: 0.03 per weighted co-member, capped at 0.10. It used to be 0.04 per member
// capped at 0.18, which rewarded tight clusters of near-duplicate session summaries. MMR
// handles duplicates, so cohesion stays a mild signal.
const COHESION_PER_MEMBER = 0.03;
const COHESION_MAX = 0.10;

/**
 * Rewards candidates that share entities with other candidates in the same retrieval (a
 * coherent belief cluster) over isolated matching facts. Rarer entities weigh more.
 * @param env worker bindings
 * @param allIds every candidate id in this retrieval
 * @returns memory id -> bonus in (0, COHESION_MAX]; ids that share no entity are absent
 */
async function computeClusterCohesion(env: Env, allIds: string[]): Promise<Map<string, number>> {
  const clusterCohesionMap = new Map<string, number>();
  if (allIds.length === 0) { return clusterCohesionMap; }
  const entChunks = await Promise.all(chunk(allIds, D1_ID_CHUNK).map(ids => env.DB.prepare(
    `SELECT memory_id, entity_id FROM memory_entities WHERE memory_id IN (${ids.map(() => '?').join(',')})`
  ).bind(...ids).all<{ memory_id: string; entity_id: string }>().catch(() => ({ results: [] as { memory_id: string; entity_id: string }[] }))));
  const entRows = entChunks.flatMap(r => r.results ?? []);

  // Bidirectional maps: entity -> members, memory -> entities.
  const entityToMembers = new Map<string, Set<string>>();
  const memToEntities = new Map<string, Set<string>>();
  for (const r of entRows) {
    if (!entityToMembers.has(r.entity_id)) { entityToMembers.set(r.entity_id, new Set()); }
    entityToMembers.get(r.entity_id)?.add(r.memory_id);
    if (!memToEntities.has(r.memory_id)) { memToEntities.set(r.memory_id, new Set()); }
    memToEntities.get(r.memory_id)?.add(r.entity_id);
  }

  // For each memory, count the OTHER candidates sharing its entities, weighting rare ones more.
  for (const id of allIds) {
    const myEntities = memToEntities.get(id) ?? new Set<string>();
    let clusterSize = 0;
    for (const eid of myEntities) {
      const members = entityToMembers.get(eid) ?? new Set<string>();
      const weight = 1 / Math.log2(Math.max(2, members.size));
      clusterSize += (members.size - 1) * weight;
    }
    if (clusterSize > 0) {
      clusterCohesionMap.set(id, Math.min(COHESION_MAX, COHESION_PER_MEMBER * clusterSize));
    }
  }
  return clusterCohesionMap;
}

/**
 * Finds which of the given memories a newer memory has superseded, so callers can flag them.
 * @param env worker bindings
 * @param ids returned memory ids
 * @returns the subset of ids that are the target of a 'supersedes' relation
 */
async function fetchSupersededIds(env: Env, ids: string[]): Promise<Set<string>> {
  const supersededSet = new Set<string>();
  if (ids.length === 0) { return supersededSet; }
  const relRows = await env.DB.prepare(
    `SELECT to_id FROM memory_relations WHERE relation_type = 'supersedes' AND to_id IN (${ids.map(() => '?').join(',')})`
  ).bind(...ids).all<{ to_id: string }>();
  for (const r of relRows.results ?? []) { supersededSet.add(r.to_id); }
  return supersededSet;
}

// Display markers. Drift arrow from mean sigma: confident (up) below 0.35, uncertain (down)
// above 0.6. Cluster mark from the cohesion bonus: strong above 0.08, weak above 0.03.
const DRIFT_CONFIDENT_SIGMA = 0.35;
const DRIFT_UNCERTAIN_SIGMA = 0.6;
const STRONG_COHESION = 0.08;
const WEAK_COHESION = 0.03;

/**
 * Shapes one ranked candidate into retrieve()'s return row.
 * @param m the ranked candidate
 * @param superseded true when a newer memory supersedes this one
 * @param cohesion its cluster cohesion bonus (0 when none)
 * @returns the public row: text prefixed with [SUPERSEDED] or [CONTRADICTED ...] when
 *   relevant, the clean domain plus a display domain with drift and cluster markers, and
 *   mean sigma rounded to 3 places
 */
function formatRetrieved(m: any, superseded: boolean, cohesion: number) {
  const sig = meanSigma(m.sigma);
  let drift = '→';
  if (sig < DRIFT_CONFIDENT_SIGMA) {
    drift = '↑';
  } else if (sig > DRIFT_UNCERTAIN_SIGMA) {
    drift = '↓';
  }
  let clusterMark = '';
  if (cohesion > STRONG_COHESION) {
    clusterMark = ' ◆';
  } else if (cohesion > WEAK_COHESION) {
    clusterMark = ' ◇';
  }
  let baseText = m.text;
  if (superseded) {
    baseText = `[SUPERSEDED] ${m.text}`;
  } else if (m.contradiction) {
    baseText = `[CONTRADICTED — re-evaluate] ${m.text}`;
  }
  return {
    id: m.id as string,                             // internal/bench only; the tool text never prints it
    score: m.score as number,
    text: baseText as string,
    domain: m.domain as string,                     // clean, used for the KV summary lookup
    displayDomain: `${m.domain} ${drift}${clusterMark}`,
    type: m.type as string,
    activated: (m.activated ?? false) as boolean,
    timestamp: (m.timestamp ?? null) as number | null,
    sigma: parseFloat(sig.toFixed(3)),
  };
}

// A top-1 cosine at or above this is a near-verbatim match; Jev may skip or halve its calls.
const CLEAR_MATCH_COSINE = 0.85;
// Jev deadline: a slow (cold) call falls back to the first-stage order instead of pushing the
// whole retrieval past the hook's timeout (seen live: 5.5 s cold vs ~3.3 s warm).
const JEV_DEADLINE_MS = 2500;
const JEV_NOTE_CHARS = 220;
const JEV_CONTEXT_CHARS = 300;
// Re-spaced scores step down 1% per rank under the old top score, so floors and caps still work.
const RESPACE_STEP = 0.01;

/** Human age of a memory for Jev's note metadata ("today", "3 days ago", "2 months ago"). */
function jevAge(ts: number, nowSec: number): string {
  const d = Math.max(0, (nowSec - ts) / 86400);
  if (d < 1) { return 'today'; }
  if (d < 2) { return 'yesterday'; }
  if (d < 14) { return `${Math.round(d)} days ago`; }
  if (d < 60) { return `${Math.round(d / 7)} weeks ago`; }
  return `${Math.round(d / 30)} months ago`;
}

/**
 * Listwise rerank with Jev (TypeSafe's decision model on Workers AI): one choice call over the
 * top v.jev candidates returns a probability per note. Notes are re-ordered by probability and
 * re-spaced under the old top score. Any error or timeout keeps the original order.
 * @param env worker bindings (AI)
 * @param kept candidates sorted by score; the head is re-ordered IN PLACE
 * @param query the user query
 * @param v variant switches: jev (head size), jevMeta (age/domain/type per note and the
 *   previous turn), jevAvg (second call in reverse order, averaged, to cancel position bias),
 *   jevFast === 1 (one call on a clear match)
 * @param clearMatch true when the top-1 cosine is a near-verbatim match
 * @param nowSec current unix time in seconds, for note ages
 * @param context end of the previous assistant turn, if the caller passed it
 * @param jevProb filled with id -> Jev probability for each reranked note
 */
async function jevRerank(
  env: Env, kept: any[], query: string, v: Required<RetrievalVariant>, clearMatch: boolean,
  nowSec: number, context: string | undefined, jevProb: Map<string, number>,
): Promise<void> {
  const head = kept.slice(0, v.jev);
  const criteria = Object.fromEntries(head.map((c, k) => [
    `n${k}`,
    (v.jevMeta ? `[${jevAge(c.timestamp ?? nowSec, nowSec)}, ${c.domain}, ${c.type}] ` : '') + c.text.replace(/\s+/g, ' ').slice(0, JEV_NOTE_CHARS),
  ]));
  const prevTurn = (v.jevMeta && context) ? `\n\nThe end of the assistant's previous reply was:\n"${context.slice(-JEV_CONTEXT_CHARS)}"` : '';
  const ask = (order: number[]) => (env.AI.run as any)('typesafe/jev', {
    state: `A developer sent this message to their AI coding assistant:\n"${query}"${prevTurn}\n\nThe assistant can attach notes it saved earlier about this developer and their work.`,
    questions: { best: { type: 'choice', instructions: 'Which saved note is the most useful context for responding to this message?', criteria: Object.fromEntries(order.map(k => [`n${k}`, criteria[`n${k}`]])) } },
  }).catch((e: unknown) => { console.warn('[jev] rerank failed, keeping first-stage order:', String(e).slice(0, 200)); return null; });
  const idx = head.map((_, k) => k);
  const withDeadline = (pr: Promise<any>) => Promise.race([pr, new Promise(res => setTimeout(() => { console.warn('[jev] rerank timed out after 2.5 s'); res(null); }, JEV_DEADLINE_MS))]);
  const twoCalls = v.jevAvg && !((v.jevFast === 1) && clearMatch);
  const answers = await Promise.all((twoCalls ? [ask(idx), ask([...idx].reverse())] : [ask(idx)]).map(withDeadline));
  const probSets = answers.map(jr => (jr?.result?.answers?.best?.probabilities ?? jr?.answers?.best?.probabilities) as Record<string, number> | undefined).filter(Boolean) as Record<string, number>[];
  if (!probSets.length) { return; }
  const probs = Object.fromEntries(idx.map(k => [`n${k}`, probSets.reduce((sum, p) => sum + (p[`n${k}`] ?? 0), 0) / probSets.length]));
  head.forEach((c, k) => { jevProb.set(c.id, probs[`n${k}`] ?? 0); });
  const topScore = head[0].score;
  const sorted = [...head].sort((a, b) => (jevProb.get(b.id) ?? 0) - (jevProb.get(a.id) ?? 0));
  sorted.forEach((c, i) => { c.score = topScore * (1 - RESPACE_STEP * i); });
  kept.splice(0, head.length, ...sorted);
}

type MemoryRow = {
  id: string; text: string; domain: string; cluster_id: string | null; memory_type: string;
  sigma_diagonal: string; access_count: number; contradiction_flag: number; timestamp: number; last_accessed: number;
};

/**
 * Loads the live (not expired) memory rows for a candidate pool, in the caller's project
 * scope. D1 caps a statement at 100 bound parameters and the pool can reach 120+, so ids
 * are fetched in chunks (one statement used to throw "too many SQL variables").
 * @param env worker bindings
 * @param ids candidate ids, any order
 * @param project project scope
 * @param strictProject when true, exclude 'default'-project memories too
 * @param nowSec current unix time in seconds, for the valid_to check
 * @returns the rows that exist, are live and are in scope (order not guaranteed)
 */
async function fetchLiveRows(
  env: Env, ids: string[], project: string, strictProject: boolean, nowSec: number,
): Promise<MemoryRow[]> {
  const { clause, param } = projectScopeClause(project, strictProject);
  const chunks = await Promise.all(chunk(ids, D1_ID_CHUNK).map(part => env.DB.prepare(
    `SELECT id, text, domain, cluster_id, memory_type, sigma_diagonal, access_count, contradiction_flag, timestamp, last_accessed
     FROM memories WHERE id IN (${part.map(() => '?').join(',')}) ${clause} AND (valid_to IS NULL OR valid_to > ?)`
  ).bind(...(param ? [...part, param, nowSec] : [...part, nowSec])).all<MemoryRow>()));
  return chunks.flatMap(r => r.results ?? []);
}

// Synthetic cosines for candidates injected without a real query cosine, strongest evidence
// first: a date cue (temporal) > cluster membership > keyword-only (FTS) > access frequency >
// hot tier. They stay out of min-max normalization (see normalizeCosineBatch): normalized
// alongside real hits they were crushed to ~0 and the injection sources did nothing.
const SYNTHETIC_COS_TEMPORAL = 0.5;
const SYNTHETIC_COS_CLUSTER = 0.45;
const SYNTHETIC_COS_FTS = 0.4;
const SYNTHETIC_COS_HOT_ACCESS = 0.35;
const SYNTHETIC_COS_HOT = 0.3;

/**
 * Assigns a synthetic cosine to each injected candidate that has no real one. When a
 * candidate came from several sources, the first source in the order below wins:
 * temporal, cluster, hot-access, FTS-only, hot tier.
 * @param cosineMap real query cosines by id (these ids are skipped)
 * @param sources injected id lists; pass [] for fts and hot to switch them off (bench normFix)
 * @returns id -> synthetic cosine
 */
export function buildSyntheticCosines(
  cosineMap: Map<string, number>,
  sources: { temporal: string[]; cluster: string[]; hotAccess: string[]; fts: string[]; hot: string[] },
): Map<string, number> {
  const synthetic = new Map<string, number>();
  const assign = (ids: string[], value: number) => {
    for (const id of ids) {
      if (!cosineMap.has(id) && !synthetic.has(id)) { synthetic.set(id, value); }
    }
  };
  assign(sources.temporal, SYNTHETIC_COS_TEMPORAL);
  assign(sources.cluster, SYNTHETIC_COS_CLUSTER);
  assign(sources.hotAccess, SYNTHETIC_COS_HOT_ACCESS);
  assign(sources.fts, SYNTHETIC_COS_FTS);
  assign(sources.hot, SYNTHETIC_COS_HOT);
  return synthetic;
}

const JEV2_POOL = 25;
const JEV2_ANCHORS = 3;
const JEV2_NEIGHBOURS = 8;
const JEV2_MAX_NEW = 20;

/**
 * Bench switch jev2: a second Jev round for multi-hop questions. Vector neighbours of the
 * current top 3 join the top 25 and Jev picks again, so a fact that only connects through
 * another fact (not the question's wording) can still be chosen. Re-orders kept IN PLACE;
 * any error or timeout leaves it unchanged.
 * @param env worker bindings
 * @param kept candidates after the first Jev round, best first
 * @param query the user query
 * @param project project scope for the neighbour search
 * @param strictProject when true, exclude 'default'-project memories too
 */
async function jevSecondRound(
  env: Env, kept: any[], query: string, project: string, strictProject: boolean,
): Promise<void> {
  const anchors = kept.slice(0, JEV2_ANCHORS).filter(c => Array.isArray(c.vector) && c.vector.length > 0);
  const nb = await Promise.all(anchors.map(a => queryVectorizeScoped(env, a.vector as number[], { topK: JEV2_NEIGHBOURS, returnValues: false, returnMetadata: 'none' }, project, strictProject).catch(() => ({ matches: [], count: 0 }) as VectorizeMatches)));
  const keptIds = new Set(kept.map(c => c.id));
  const newIds = [...new Set(nb.flatMap(r => (r.matches ?? []).map(m => m.id)))].filter(id => !keptIds.has(id)).slice(0, JEV2_MAX_NEW);
  if (!newIds.length) { return; }
  const nowS = Math.floor(Date.now() / 1000);
  const rowsNb = (await env.DB.prepare(
    `SELECT id, text, domain, cluster_id, memory_type, sigma_diagonal, contradiction_flag, timestamp FROM memories WHERE id IN (${newIds.map(() => '?').join(',')}) AND (valid_to IS NULL OR valid_to > ?)`
  ).bind(...newIds, nowS).all<{ id: string; text: string; domain: string; cluster_id: string; memory_type: string; sigma_diagonal: string; contradiction_flag: number; timestamp: number }>().catch(() => ({ results: [] }))).results ?? [];
  const extras = rowsNb.map(r => ({ id: r.id, text: r.text, domain: r.domain, cluster_id: r.cluster_id, type: r.memory_type, timestamp: r.timestamp,
    sigma: safeDeserializeSigma(r.sigma_diagonal), primaryScore: 0, score: 0, vector: [], contradiction: r.contradiction_flag === 1, freshnessBoost: 0, isFileEdit: false, activated: true } as any));
  const pool2 = [...kept.slice(0, JEV2_POOL), ...extras];
  const crit2 = Object.fromEntries(pool2.map((c, k) => [`n${k}`, c.text.replace(/\s+/g, ' ').slice(0, JEV_NOTE_CHARS)]));
  const r2 = await Promise.race([(env.AI.run as any)('typesafe/jev', {
    state: `A developer sent this message to their AI coding assistant:\n"${query}"\n\nThe assistant can attach notes it saved earlier about this developer and their work. Some notes only matter because they connect to other notes.`,
    questions: { best: { type: 'choice', instructions: 'Which saved note is the most useful context for responding to this message?', criteria: crit2 } },
  }).catch(() => null), new Promise(res => setTimeout(() => res(null), JEV_DEADLINE_MS))]) as any;
  const p2 = (r2?.result?.answers?.best?.probabilities ?? r2?.answers?.best?.probabilities) as Record<string, number> | undefined;
  if (!p2) { return; }
  const topScore = kept[0].score;
  const order = pool2.map((c, k) => [c, p2[`n${k}`] ?? 0] as const).sort((a, b) => b[1] - a[1]).map(x => x[0]);
  order.forEach((c, i) => { c.score = topScore * (1 - RESPACE_STEP * i); });
  kept.splice(0, JEV2_POOL, ...order);
}

const CROSS_ENCODER_TEXT_CHARS = 1500;

/**
 * Bench switch rerank (2026-10-09): a cross-encoder reads the query and each memory together
 * and re-orders the top n; scores are re-spaced under the old top score so the floor and caps
 * still work. Re-orders kept IN PLACE; a failed or partial answer leaves it unchanged.
 * @param env worker bindings (AI)
 * @param kept candidates, best first
 * @param query the user query
 * @param n how many of the top candidates to rerank
 */
async function crossEncoderRerank(env: Env, kept: any[], query: string, n: number): Promise<void> {
  const head = kept.slice(0, n);
  const rr = await callAI(env, '@cf/baai/bge-reranker-base', { query, contexts: head.map(c => ({ text: c.text.slice(0, CROSS_ENCODER_TEXT_CHARS) })) }).catch(() => null) as any;
  const order = (rr?.response ?? []) as { id: number; score: number }[];
  if (order.length !== head.length) { return; }
  const topScore = head[0].score;
  const sorted = [...order].sort((a, b) => b.score - a.score).map(o => head[o.id]);
  sorted.forEach((c, i) => { c.score = topScore * (1 - RESPACE_STEP * i); });
  kept.splice(0, head.length, ...sorted);
}

// Guarantee slots: activation clusters can drown temporal hits and injected sources even
// with a boost, so a few that missed the floor are appended anyway.
const TEMPORAL_SESSION_SLOTS = 2;
const INJECTED_SLOTS = 2;

/**
 * Session summaries from a time-cue window ("yesterday") that missed the cut.
 * @param kept all ranked candidates
 * @param top the current result list
 * @param temporalIds every id inside the time window
 * @returns up to TEMPORAL_SESSION_SLOTS session memories to append, in kept order
 */
export function pickMissedTemporalSessions<T extends { id: string; type: string }>(
  kept: T[], top: T[], temporalIds: Set<string>,
): T[] {
  const inTop = new Set(top.map(c => c.id));
  return kept
    .filter(c => temporalIds.has(c.id) && (c.type === 'session') && !inTop.has(c.id))
    .slice(0, TEMPORAL_SESSION_SLOTS);
}

/**
 * Injected-source picks for vague queries (2026-07-09). The floor is anchored to the top
 * cosine-native scores, so cluster-routed and access-frequency candidates could never clear
 * it. The injected pool has no topical signal by construction, so slots go by query-token
 * overlap first, score second (e.g. "key value" finds the Bayesian-vs-KV decision, q34).
 * @param kept all ranked candidates
 * @param top the current result list
 * @param injectedIds ids that came from the cluster or access-frequency sources
 * @param searchQuery the query text used for token overlap
 * @returns up to INJECTED_SLOTS candidates to append
 */
export function pickMissedInjected<T extends { id: string; text: string; score: number }>(
  kept: T[], top: T[], injectedIds: Set<string>, searchQuery: string,
): T[] {
  const inTop = new Set(top.map(c => c.id));
  const qTokens = tokenize(searchQuery);
  return kept
    .filter(c => injectedIds.has(c.id) && !inTop.has(c.id))
    .map(c => ({ c, ov: jaccardSimilarity(qTokens, tokenize(c.text)) }))
    .sort((a, b) => (b.ov - a.ov) || (b.c.score - a.c.score))
    .slice(0, INJECTED_SLOTS)
    .map(w => w.c);
}

// Time-cue boost: peaks at the cue's target day and falls to 0 over a 2-day window.
const TEMPORAL_BOOST_MAX = 0.35;
const TEMPORAL_BOOST_WINDOW_S = 2 * SECONDS_PER_DAY;

/**
 * Score boost for a memory stored near the day a time cue points at ("yesterday" peaks 24h ago).
 * @param timestamp memory store time, unix seconds
 * @param nowSec current unix time in seconds
 * @param windowDays days back the cue points (from temporalWindowFor); -1 means no cue
 * @returns boost in [0, TEMPORAL_BOOST_MAX]
 */
export function temporalBoostFor(timestamp: number, nowSec: number, windowDays: number): number {
  if (windowDays < 0) { return 0; }
  const dist = Math.abs(timestamp - (nowSec - windowDays * SECONDS_PER_DAY));
  return dist <= TEMPORAL_BOOST_WINDOW_S ? TEMPORAL_BOOST_MAX * (1 - dist / TEMPORAL_BOOST_WINDOW_S) : 0;
}

// Density-bias dampener (2026-07-27): long session blobs match many queries by sheer size.
// No penalty up to 500 chars, log-scaled after, capped at 15%. Harmless across 3 deploys; the
// multihop gain it seemed to give did not reproduce, so it's kept as a guard, not a proven fix.
const SESSION_PENALTY_FREE_CHARS = 500;
const SESSION_PENALTY_PER_DOUBLING = 0.04;
const SESSION_PENALTY_MAX = 0.15;

/**
 * Size penalty for session summaries (other memory types are never penalized).
 * @param memoryType the memory's type
 * @param length its text length in characters
 * @returns penalty fraction in [0, SESSION_PENALTY_MAX], applied as (1 - penalty)
 */
export function sessionLengthPenaltyFor(memoryType: string, length: number): number {
  if ((memoryType !== 'session') || (length <= SESSION_PENALTY_FREE_CHARS)) { return 0; }
  return Math.min(SESSION_PENALTY_MAX, SESSION_PENALTY_PER_DOUBLING * Math.log2(length / SESSION_PENALTY_FREE_CHARS));
}

// Freshness: +0.10 at store time, fading to 0 over 48h. Halved from 0.20 because recency is
// already in the base score and the hot tier; the old value let fresh sessions run away.
const FRESHNESS_BOOST_MAX = 0.10;
const FRESHNESS_WINDOW_S = 48 * 3600;

/**
 * Short-lived boost for just-stored memories.
 * @param ageSeconds seconds since the memory was stored
 * @returns boost in [0, FRESHNESS_BOOST_MAX]
 */
export function freshnessBoostFor(ageSeconds: number): number {
  return Math.min(FRESHNESS_BOOST_MAX, Math.max(0, FRESHNESS_BOOST_MAX * (1 - ageSeconds / FRESHNESS_WINDOW_S)));
}

// Spreading activation weights.
const NEIGHBOUR_WEIGHT = 0.4;
const NO_SIGMA_WEIGHT = 0.5;
const CONTRADICTION_FACTOR = 0.3;
const DOMAIN_MATCH_BOOST = 0.05;
// Session boost scales with cosine, so off-topic sessions get ~0. It was a flat +0.20 that
// buried procedural facts under recent summaries; only time-cue or vague queries lift it.
const SESSION_BOOST_RELEVANT = 0.10;
const SESSION_BOOST_DEFAULT = 0.04;
// "Edited: foo.ts" notes have short generic embeddings that match almost anything.
const FILE_EDIT_FACTOR = 0.55;

/**
 * Final activation score for one candidate: its primary score plus how close it sits to the
 * top hits (weighted by its own confidence, cut for contested memories), plus small boosts.
 * @param c the candidate (primary score, vector, sigma, flags)
 * @param anchors the top primary hits that have vectors
 * @param opts noSigma: bench switch, confidence ignored; domain: requested domain filter or
 *   null; sessionRelevant: true for time-cue or vague queries
 * @returns the activation score used for ranking
 */
export function activationScore(
  c: { id: string; primaryScore: number; vector: number[]; sigma: Float32Array; contradiction: boolean;
    domain: string; type: string; normCosine: number; freshnessBoost: number; isFileEdit: boolean },
  anchors: { id: string; vector: number[] }[],
  opts: { noSigma: boolean; domain: string | null; sessionRelevant: boolean },
): number {
  let neighborScore = 0;
  if ((anchors.length > 0) && (c.vector.length > 0)) {
    const sims = anchors.filter(a => a.id !== c.id).map(a => dotProduct(a.vector, c.vector));
    if (sims.length) { neighborScore = sims.reduce((sum, x) => sum + x, 0) / sims.length; }
  }
  // Sharp (low sigma) memories radiate stronger activation.
  const sigmaWeight = opts.noSigma ? NO_SIGMA_WEIGHT : Math.max(0, 1 - meanSigma(c.sigma));
  const contradictionFactor = c.contradiction ? CONTRADICTION_FACTOR : 1.0;
  const domainBoost = (opts.domain && (c.domain === opts.domain)) ? DOMAIN_MATCH_BOOST : 0;
  const sessionBoost = c.type === 'session'
    ? (opts.sessionRelevant ? SESSION_BOOST_RELEVANT : SESSION_BOOST_DEFAULT) * c.normCosine
    : 0;
  const fileEditPenalty = c.isFileEdit ? FILE_EDIT_FACTOR : 1.0;
  return (c.primaryScore
    + NEIGHBOUR_WEIGHT * neighborScore * sigmaWeight * contradictionFactor
    + domainBoost
    + sessionBoost
    + c.freshnessBoost) * fileEditPenalty;
}

// Scores closer than this count as a tie, broken by confidence.
const SIGMA_TIE_BAND = 0.05;

/**
 * Sorts best first, IN PLACE. Within SIGMA_TIE_BAND the sharper memory (lower sigma, more
 * reinforced) wins, which makes sigma matter without ever filtering anything out.
 * @param scored candidates with score and sigma
 * @param noSigma bench switch: plain score order
 */
export function sortWithSigmaTiebreak<T extends { score: number; sigma: Float32Array }>(scored: T[], noSigma: boolean): void {
  scored.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > SIGMA_TIE_BAND) { return diff; }
    return noSigma ? diff : meanSigma(a.sigma) - meanSigma(b.sigma);
  });
}

// Vector pool: 4x topK for precise queries up to 8x for vague ones. Sigma gating downstream can
// only filter what was fetched, so a vague query needs the wider fetch (vague gold set,
// 2026-07-08). Vectorize caps topK at 50 when returning values.
const VECTOR_POOL_MAX = 50;
const POOL_MULT_MIN = 4;
const POOL_MULT_RANGE = 4;
// QUERY_SIGMA_MAX - QUERY_SIGMA_MIN, written as a literal: 0.8 - 0.2 is 0.6000000000000001 in
// floating point, which could move a rounding edge relative to the original formula.
const QUERY_SIGMA_SPAN = 0.6;

/**
 * How many vector candidates to fetch for a query.
 * @param topK requested result count
 * @param querySigma query vagueness in [0.2, 0.8]
 * @returns pool size, at most VECTOR_POOL_MAX
 */
export function vectorPoolSize(topK: number, querySigma: number): number {
  const vagueness = Math.max(0, Math.min(1, (querySigma - QUERY_SIGMA_MIN) / QUERY_SIGMA_SPAN));
  return Math.min(topK * (POOL_MULT_MIN + Math.round(POOL_MULT_RANGE * vagueness)), VECTOR_POOL_MAX);
}

// FTS: OR of keywords, longest 20, min length 3 (keeps AWS, GCP, SQL). A raw query read as an
// implicit AND matched almost nothing on natural questions (2026-09-30).
const FTS_MAX_TERMS = 20;
const FTS_MIN_TERM_LEN = 3;
const FTS_CONTEXT_CHARS = 200;

/**
 * Keyword query for the FTS5 first stage.
 * @param searchQuery the user query
 * @param context end of the previous assistant turn, if any
 * @param v variant: ftsOr (OR of keywords instead of the raw text), ftsStopwords, ctxFts
 *   (context terms fill only the slots the prompt's own terms leave free; measured to help
 *   through BM25 and hurt inside the embedding)
 * @returns the FTS5 MATCH expression ('' when nothing usable)
 */
export function buildRetrievalFtsQuery(searchQuery: string, context: string | undefined, v: Required<RetrievalVariant>): string {
  const stop = v.ftsStopwords ? QUERY_STOPWORDS : undefined;
  if (!v.ftsOr) { return searchQuery.replace(/['"*()]/g, ' ').trim(); }
  const ftsQuery = buildKeywordQuery(searchQuery, FTS_MAX_TERMS, FTS_MIN_TERM_LEN, stop);
  if (!v.ctxFts || !context) { return ftsQuery; }
  const promptTerms = ftsQuery ? ftsQuery.split(' OR ') : [];
  const room = FTS_MAX_TERMS - promptTerms.length;
  const ctxTerms = buildKeywordQuery(context.slice(-FTS_CONTEXT_CHARS), FTS_MAX_TERMS, FTS_MIN_TERM_LEN, stop)
    .split(' OR ').filter(t => t && !promptTerms.includes(t)).slice(0, Math.max(0, room));
  return [...promptTerms, ...ctxTerms].join(' OR ');
}

/**
 * Bench switch expFts: merges hits from the write-time expansions index into the main FTS
 * hits, keeping each id's best BM25.
 * @param main main FTS hits
 * @param expansion expansion-index hits
 * @param expCap bench switch: at most this many expansion-only hits (0 = no cap)
 * @returns merged hits, best BM25 first
 */
export function mergeExpansionHits(
  main: { id: string; bm25_score: number }[], expansion: { id: string; bm25_score: number }[], expCap: number,
): { id: string; bm25_score: number }[] {
  const mainIds = new Set(main.map(r => r.id));
  let expOnly = 0;
  const expRows = expansion.filter(r => mainIds.has(r.id) || !(expCap > 0) || ++expOnly <= expCap);
  const best = new Map<string, number>();
  for (const r of [...main, ...expRows]) { best.set(r.id, Math.max(best.get(r.id) ?? -Infinity, r.bm25_score ?? 0)); }
  return [...best.entries()].sort((a, b) => b[1] - a[1]).map(([id, bm25_score]) => ({ id, bm25_score }));
}

// Clarity mapping: top-1 cosine 0.90 -> sigma 0.2 (precise), 0.68 -> 0.8 (vague). The length/
// entity heuristic scored AUC 0.49 at telling them apart; top-1 cosine scored 0.996.
const CLARITY_PRECISE_COS = 0.90;
const CLARITY_COS_SPAN = 0.22;
const VAGUE_POOL_SIGMA = 0.6;

/**
 * Bench switch clarity: query vagueness measured from the retrieval itself.
 * @param top1Cos best raw cosine in the vector pool
 * @returns sigma in [QUERY_SIGMA_MIN, QUERY_SIGMA_MAX]
 */
export function sigmaFromTopCosine(top1Cos: number): number {
  return Math.max(QUERY_SIGMA_MIN, Math.min(QUERY_SIGMA_MAX, QUERY_SIGMA_MIN + QUERY_SIGMA_SPAN * (CLARITY_PRECISE_COS - top1Cos) / CLARITY_COS_SPAN));
}

const PRF_TOP_HITS = 3;
const EXTRA_SEARCH_POOL = 50;

/**
 * Bench switch prf: Rocchio pseudo-relevance feedback, the query blended with its top hits.
 * @param qvec query embedding
 * @param tops top vector hits (only those with values are used)
 * @param weight total weight spread across the hits
 * @returns the normalized blended vector, or null when no hit has values
 */
export function rocchioVector(qvec: Float32Array, tops: VectorizeMatch[], weight: number): Float32Array | null {
  const usable = tops.filter(m => m.values && (m.values as ArrayLike<number>).length);
  if (!usable.length) { return null; }
  const q2 = Array.from(qvec);
  for (const m of usable) {
    const mv = Array.from(m.values as ArrayLike<number>);
    for (let i = 0; i < q2.length; i++) { q2[i] += (weight / usable.length) * mv[i]; }
  }
  const n = Math.sqrt(q2.reduce((a, x) => a + x * x, 0)) || 1;
  return new Float32Array(q2.map(x => x / n));
}

const HYDE_MAX_TOKENS = 60;

/**
 * Bench switch hyde: a small model writes the note the query probably refers to.
 * @param env worker bindings (AI)
 * @param query the user query
 * @returns that note's embedding, or null if the model returned nothing
 */
async function hydeVector(env: Env, query: string): Promise<Float32Array | null> {
  const r = await callAI(env, SMALL_MODEL, {
    messages: [{ role: 'user', content: `A developer typed this to their AI coding assistant: "${query}"
Write the one-sentence note the assistant probably saved earlier that this message refers to. Output only the note.` }],
    max_tokens: HYDE_MAX_TOKENS,
  }).catch(() => null) as any;
  const note = aiText(r).trim();
  return note ? await embed(note, env) : null;
}

/**
 * Re-searches with extra query vectors (prf, hyde) and merges into the base pool. Each id keeps
 * its best similarity to any vector, so the new hits compete on the same scale.
 * @param env worker bindings
 * @param base the original vector results
 * @param extraVecs additional query vectors
 * @param queryOpts the original Vectorize query options
 * @param project project scope
 * @param strictProject when true, exclude 'default'-project memories too
 * @returns merged matches, best first, at most EXTRA_SEARCH_POOL
 */
async function searchWithExtraVectors(
  env: Env, base: VectorizeMatches, extraVecs: Float32Array[],
  queryOpts: { topK: number; returnValues?: boolean; returnMetadata?: boolean | 'all' | 'indexed' | 'none' },
  project: string, strictProject: boolean,
): Promise<VectorizeMatches> {
  const merged = new Map<string, VectorizeMatch>();
  for (const m of base.matches ?? []) { merged.set(m.id, m); }
  for (const ev of extraVecs) {
    const res = await queryVectorizeScoped(env, Array.from(ev), queryOpts, project, strictProject);
    for (const m of res.matches ?? []) {
      const prev = merged.get(m.id);
      if (!prev || ((m.score ?? 0) > (prev.score ?? 0))) { merged.set(m.id, m); }
    }
  }
  const matches = [...merged.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, EXTRA_SEARCH_POOL);
  return { matches, count: matches.length } as VectorizeMatches;
}

export async function retrieve(
  query: string, domain: string | null, topK: number, env: Env, project: string = 'default',
  strictProject = false,
  // reinforce: opt-in sigma-sharpen / access_count / hot-tier write-back for the returned
  // memories. Off by default: showing a memory is not using it, and reinforcing everything the
  // hook injected (3 calls per prompt) pinned junk at the sigma floor (2026-11-24 audit, R2).
  // Session-type memories are never reinforced. frozen (bench trials) overrides reinforce.
  // opts.trace: bench-only pipeline introspection — pass an empty object and retrieve()
  // fills it with per-stage candidate id lists so a "why didn't memory X surface" question
  // is answerable from data instead of deduction. No effect on scoring.
  // opts.variant: bench-only switches for A/B-testing scoring changes against the live store
  // in one deploy. Defaults are production behavior; agent calls never set it.
  opts: { frozen?: boolean; reinforce?: boolean; trace?: Record<string, unknown>; variant?: RetrievalVariant; context?: string } = {}
): Promise<{ id: string; score: number; text: string; domain: string; type: string; activated?: boolean; sigma?: number }[]> {
  // Empty/whitespace query: embedding it is meaningless and may throw — return no results.
  if (!query?.trim()) { return []; }
  const v = { ...DEFAULT_VARIANT, ...opts.variant };
  // Jev is opt-in (JEV_RERANK = "on"): it bills through AI Gateway credits. Without it, run the
  // pipeline that was measured without a reranker (gated σ, no wide pool / trim / expansions), unless a
  // bench variant asks for these explicitly.
  if (env.JEV_RERANK !== 'on' && opts.variant?.jev === undefined) {
    Object.assign(v, { jev: 0, jevAvg: false, wide: opts.variant?.wide ?? false, trim: opts.variant?.trim ?? 0, expFts: opts.variant?.expFts ?? false, ctxFts: opts.variant?.ctxFts ?? false });
  }

  // Pure semantic retrieval — no LLM query rewriting.
  // Memories are stored with context-enriched text (via memory_auto_store context param),
  // so retrieval is pure vector math. No blocking LLM call.
  const searchQuery = query;
  const qvec = await embed(searchQuery, env);

  const entityTokens = extractEntityTokens(query, v.entityFix);
  let querySigmaVal = v.qSigma > 0 ? v.qSigma : estimateQuerySigma(query, entityTokens.length);
  const temporalWindowDays = temporalWindowFor(query);

  // Domain sizes — used to set adaptive sigma floor in sharpenSigma.
  // Large domains (>=15) use floor=0.15; small (<5) use floor=0.35 to prevent premature certainty.
  const domainSizeMap = await getDomainSizeMap(env);

  // Vector search + FTS5 keyword search in parallel (hybrid retrieval).
  const queryOpts = { topK: v.pool50 ? VECTOR_POOL_MAX : vectorPoolSize(topK, querySigmaVal), returnValues: true, returnMetadata: 'indexed' as const };

  const ftsQuery = buildRetrievalFtsQuery(searchQuery, opts.context, v);

  // EXPERIMENTAL (2026-07-08), 4th candidate source: pure access-frequency ranking,
  // zero embeddings involved. Heavily-reinforced memories (high access_count) are
  // pulled in directly for vague queries, on the premise that a vague reference is
  // more likely pointing at something you've actually discussed a lot, independent
  // of whether the query's WORDING embeds anywhere near it. Kept always-on (not
  // fallback-gated like cluster-routing below): single cheap D1 query, and it has a
  // confirmed real win (q34) at that low cost — cluster-routing's cost/benefit case
  // was much weaker (see below), access-frequency's wasn't.
  // Project-scoped as of 2026-07-09 (audit finding): this query had no project
  // filter at all, unlike every other query in this file — for multi-project
  // accounts, "top 20 by access_count" was pulling globally-hot ids from whatever
  // project dominates total activity, which then silently got dropped at the
  // project-scoped row fetch below. Harmless (no cross-project leak, since the row
  // fetch always filters), but wasteful and meant this source could contribute
  // nothing useful for any project other than the dominant one.
  // clarity mode decides after the vector fetch, so the cheap access-frequency query always runs.
  const useAccessFrequency = !v.noAccessFreq && (v.clarity || querySigmaVal > 0.35 || entityTokens.length === 0);
  const { clause: afClause, param: afParam } = projectScopeClause(project, strictProject);
  const afBinds = afParam ? [afParam] : [];
  const { clause: ftsProjectClause, param: ftsProjectParam } = projectScopeClause(project, strictProject);
  const ftsLimit = v.wide ? 60 : topK * 4;
  const ftsBinds = ftsProjectParam ? [ftsQuery, ftsProjectParam, ftsLimit] : [ftsQuery, ftsLimit];

  // Started alongside the first stage (they only need qvec / ftsQuery), awaited where they're merged.
  const expPromise = v.expFts && ftsQuery.length >= 3
    ? env.DB.prepare(
        `SELECT id, -bm25(memories_exp_fts) as bm25_score FROM memories_exp_fts WHERE memories_exp_fts MATCH ? ${ftsProjectClause} ORDER BY rank LIMIT ?`
      ).bind(...ftsBinds).all<{ id: string; bm25_score: number }>().catch(() => ({ results: [] as { id: string; bm25_score: number }[] }))
    : null;
  const widePromise = v.wide
    ? queryVectorizeScoped(env, Array.from(qvec), { topK: 100, returnValues: false, returnMetadata: 'indexed' }, project, strictProject).catch(() => null)
    : null;
  let [vecFinal, ftsResults, hotAccessRows] = await Promise.all([
    queryVectorizeScoped(env, Array.from(qvec), queryOpts, project, strictProject),
    ftsQuery.length >= 3
      ? env.DB.prepare(
          `SELECT id, -bm25(memories_fts) as bm25_score FROM memories_fts WHERE memories_fts MATCH ? ${ftsProjectClause} ORDER BY rank LIMIT ?`
        ).bind(...ftsBinds).all<{ id: string; bm25_score: number }>().catch(() => ({ results: [] }))
      : Promise.resolve({ results: [] as { id: string; bm25_score: number }[] }),
    useAccessFrequency
      ? env.DB.prepare(`SELECT id FROM memories WHERE 1=1 ${afClause} ORDER BY access_count DESC LIMIT 20`)
          .bind(...afBinds).all<{ id: string }>().catch(() => ({ results: [] }))
      : Promise.resolve({ results: [] as { id: string }[] }),
  ]);
  let hotAccessIds = (hotAccessRows.results ?? []).map(r => r.id);

  // expFts (bench switch): also search memories_exp_fts, the write-time expansions (casual later
  // references + keywords per memory), and merge by best BM25 so vocabulary-gap matches can enter.
  if (expPromise) {
    const exp = await expPromise;
    ftsResults = { ...ftsResults, results: mergeExpansionHits(ftsResults.results ?? [], exp.results ?? [], v.expCap) } as typeof ftsResults;
  }

  // clarity (bench switch, 2026-10-09): measure query vagueness from the retrieval itself instead
  // of the length/entity heuristic. The heuristic scored AUC 0.49 at separating vague from precise
  // queries (480 synthetic queries); top-1 raw cosine scored 0.996. Map top-1 cosine to σ
  // (0.90 → 0.2 precise, 0.68 → 0.8 vague), widen the vector pool when the measured σ is vague,
  // and keep the access-frequency source only when the query isn't clearly precise.
  // sigmaByClarity (bench switch): σ acts as a usage prior only when the match itself is uncertain.
  // A near-verbatim top-1 match (cosine >= 0.85, fixed a priori) is trusted and σ gets no say.
  const top1Cos = Math.max(0, ...(vecFinal.matches ?? []).map(m => m.score ?? 0));
  const noSig = v.noSigma || (v.sigmaByClarity && (top1Cos >= CLEAR_MATCH_COSINE));
  if (v.clarity && !(v.qSigma > 0)) {
    querySigmaVal = sigmaFromTopCosine(top1Cos);
    if ((querySigmaVal > VAGUE_POOL_SIGMA) && (queryOpts.topK < VECTOR_POOL_MAX)) {
      vecFinal = await queryVectorizeScoped(env, Array.from(qvec), { ...queryOpts, topK: VECTOR_POOL_MAX }, project, strictProject);
    }
    if (querySigmaVal <= 0.35 && entityTokens.length > 0) { hotAccessIds = []; }
  }

  // wide (bench switch): a second vector query for the top 100 ids (no values, so the 50 cap doesn't
  // apply) widens the candidate pool for a downstream reranker such as jev.
  const more = widePromise ? await widePromise : null;
  if (more) {
    const have = new Set((vecFinal.matches ?? []).map(m => m.id));
    const matches = [...(vecFinal.matches ?? []), ...(more.matches ?? []).filter(m => !have.has(m.id))];
    vecFinal = { matches, count: matches.length } as VectorizeMatches;
  }
  // prf / hyde (bench switches, 2026-10-09), both only when the top match is not near-verbatim:
  // prf blends the query with its top-3 hits (Rocchio) and searches again; hyde has a small LLM
  // write the memory the query probably refers to and searches with that. Hits found this way
  // keep the best similarity to either vector, so they compete on the same scale.
  const extraVecs: Float32Array[] = [];
  if ((top1Cos < CLEAR_MATCH_COSINE) && (v.prf > 0)) {
    const prf = rocchioVector(qvec, (vecFinal.matches ?? []).slice(0, PRF_TOP_HITS), v.prf);
    if (prf) { extraVecs.push(prf); }
  }
  if ((top1Cos < CLEAR_MATCH_COSINE) && v.hyde) {
    const hyde = await hydeVector(env, query);
    if (hyde) { extraVecs.push(hyde); }
  }
  if (extraVecs.length) {
    vecFinal = await searchWithExtraVectors(env, vecFinal, extraVecs, queryOpts, project, strictProject);
  }

  // Search-time cluster routing was removed on 2026-07-09 (centroids carry no signal beyond
  // cosine); this stays empty so the downstream code needs no special case.
  const clusterRoutedIds: string[] = [];

  // BM25 score map — negated so higher = better match (FTS5 rank is negative)
  const bm25Map = new Map<string, number>();
  for (const r of (ftsResults.results ?? [])) { bm25Map.set(r.id, r.bm25_score ?? 0); }

  // RRF fusion (k=60): combine vector ranks + FTS5 ranks for candidate set ordering
  const rrfScores = rrfMerge([
    (vecFinal.matches ?? []).map(m => m.id),
    (ftsResults.results ?? []).map(r => r.id),
  ]);

  // Build merged ID set sorted by RRF score, preserve vector metadata for top vector hits
  const mergedIds = [...rrfScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, v.wide ? 120 : topK * 4)
    .map(([id]) => id);

  const results = vecFinal;
  // Inject RRF-only IDs (from FTS5) that weren't in vector results
  const vecIds = new Set((vecFinal.matches ?? []).map(m => m.id));
  const ftsOnlyIds = mergedIds.filter(id => !vecIds.has(id));

  // Temporal query — fetch memories by timestamp range directly from D1.
  // Cosine search misses temporal matches if the text doesn't embed close to the query.
  // "yesterday" should surface session summaries even without semantic overlap.
  const nowSecEarly = Math.floor(Date.now() / 1000);
  const allTempIds = temporalWindowDays >= 0
    ? await fetchTemporalIds(env, temporalWindowDays, nowSecEarly, project, strictProject)
    : [];
  // Every id in the window feeds the guarantee logic; only those the vector/FTS pool missed
  // need to be force-added.
  const allTemporalIds = new Set(allTempIds);
  const mergedIdSet = new Set(mergedIds);
  const temporalOnlyIds = allTempIds.filter(id => !mergedIdSet.has(id));

  // Hot tier — inject recently stored/accessed memory IDs into candidate pool
  const hotIds = v.hotTier ? await hotTierGet(env) : [];
  const mergedSet = new Set(mergedIds);
  const hotOnlyIds = hotIds.filter(id => !mergedSet.has(id));

  if (!results.matches.length && !ftsOnlyIds.length && !hotOnlyIds.length && !temporalOnlyIds.length) { return []; }

  const entityBoostMap = await computeEntityBoosts(env, entityTokens, v.entDistinct, project, strictProject);

  // Merge IDs for D1 fetch — hot tier first, then temporal candidates, then vector/fts,
  // (cluster-routing removed 2026-07-09 — clusterRoutedIds is always [] now, see above).
  const clusterOnlyIds = clusterRoutedIds.filter(id => !results.matches.some(m => m.id === id));
  const hotAccessOnlyIds = hotAccessIds.filter(id => !results.matches.some(m => m.id === id));
  const allIds = [...new Set([...hotOnlyIds.slice(0, 10), ...temporalOnlyIds.slice(0, 15), ...results.matches.map(m => m.id), ...ftsOnlyIds, ...clusterOnlyIds, ...hotAccessOnlyIds])].slice(0, v.wide ? 200 : 120);
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = { results: await fetchLiveRows(env, allIds, project, strictProject, nowSec) };

  const cosineMap = new Map(results.matches.map(m => [m.id, m.score]));
  const syntheticCosMap = buildSyntheticCosines(cosineMap, {
    temporal: temporalOnlyIds, cluster: clusterOnlyIds, hotAccess: hotAccessOnlyIds,
    fts: v.normFix ? ftsOnlyIds : [], hot: v.normFix ? hotOnlyIds : [],
  });
  const vectorMap = new Map(results.matches.map(m => [m.id, m.values as number[] ?? []]));

  const clusterCohesionMap = await computeClusterCohesion(env, allIds);

  // Build candidates — compute raw components first, then normalize within batch
  const NINETY_DAYS = 90 * 24 * 3600;

  const qualityRows = (rows.results ?? []).filter(row => isScorableText(row.text));

  // Pass 1: compute raw scores
  const rawCandidates = qualityRows.map(row => {
    const memSigma = safeDeserializeSigma(row.sigma_diagonal);
    const cosineSim = cosineMap.get(row.id) ?? 0;
    const syntheticCos = syntheticCosMap.get(row.id) ?? null;
    const lastAccessed = v.recencyCreated ? (row.timestamp ?? 0) : (row.last_accessed ?? row.timestamp ?? 0);
    const recency = Math.max(0, 1 - (nowSec - lastAccessed) / NINETY_DAYS);
    const accessFreq = Math.min(1, Math.log1p(row.access_count ?? 0) / Math.log1p(50));
    const sigExcess = Math.max(0, meanSigma(memSigma) - querySigmaVal);
    // noSigma (bench switch): memory σ plays no part in relevance (no cosine penalty, Bhattacharyya,
    // activation weight, tiebreak, or σ gate).
    const cosineWeighted = noSig ? cosineSim : cosineSim * Math.max(0.75, 1.0 - 0.25 * sigExcess);
    const bm25Raw = bm25Map.get(row.id) ?? 0;
    return { row, memSigma, cosineWeighted, syntheticCos, recency, accessFreq, bm25Raw, cosineSim };
  });

  // Min-max normalization within batch — spreads scores across [0,1] per component.
  // Cosine: real hits min-max against each other; injected candidates keep their
  // synthetic value as the post-normalization score (see normalizeCosineBatch).
  const normCosine = v.rawCos ? rawCandidates.map(c => c.syntheticCos ?? c.cosineWeighted) : normalizeCosineBatch(rawCandidates);
  const normRecency = minMaxNormalize(rawCandidates.map(c => c.recency));
  const normAccess = minMaxNormalize(rawCandidates.map(c => c.accessFreq));
  // BM25: if all candidates have zero score (no FTS5 hits), return zeros — not ones.
  // minMax's constant-array fallback of 1 is correct for cosine/recency but wrong for BM25:
  // zero signal should mean zero weight, not uniform +0.15 across all candidates.
  const bm25Vals = rawCandidates.map(c => c.bm25Raw);
  const normBm25 = bm25Vals.every(v => v === 0) ? bm25Vals.map(() => 0) : minMaxNormalize(bm25Vals);

  // Pass 2: build scored candidates using normalized components
  const featRows: Record<string, number | string>[] = [];
  const candidates = rawCandidates.map(({ row, memSigma }, i) => {
    const entityBoost = Math.min(0.25, entityBoostMap.get(row.id) ?? 0);
    const rrfBoost = Math.min(0.1, (rrfScores.get(row.id) ?? 0) * 6); // reduced — BM25 now first-class
    const cohesionBonus = normCosine[i] >= 0.4 ? (clusterCohesionMap.get(row.id) ?? 0) : 0;
    // Temporal boost — memories whose timestamp falls within the cue window score higher.
    // "yesterday" → peak at 24h ago, falls off over a 2-day window (max +0.35).
    const temporalBoost = temporalBoostFor(row.timestamp ?? 0, nowSec, temporalWindowDays);
    // Bhattacharyya distribution overlap: measures how well query and memory uncertainty match.
    const currentSigma = meanSigma(memSigma);
    const bhattScore = distributionalScore(normCosine[i], querySigmaVal, currentSigma);
    const bhattMultiplier = v.bhatt[0] + v.bhatt[1] * bhattScore;
    // BM25 as first-class rerank signal: keyword-matching memories surface even with mediocre cosine.
    // Weights: cosine (semantic) 50%, BM25 (keyword) 15%, recency 27%, access 8%. Recency raised /
    // access lowered from 22/13 (2026-07-07) — access_count was letting stale memories that got
    // surfaced repeatedly outrank newer, corrected ones (rich-get-richer); see isContradiction's
    // UNRESOLVED/RESOLVED class for the complementary fix at the retrieval-eligibility level.
    // priorScale (bench switch): recency/access count less as the top match gets more exact
    // (full weight at top-1 cosine <= 0.70, none at >= 0.85), with that weight moved to cosine.
    const ps = v.priorScale ? Math.max(0, Math.min(1, (0.85 - top1Cos) / 0.15)) : 1;
    const [wCos0, wBm25, wRec0, wAcc0] = v.weights;
    const wRec = wRec0 * ps, wAcc = wAcc0 * ps, wCos = wCos0 + (wRec0 + wAcc0) * (1 - ps);
    const baseScore = wCos * normCosine[i] + wBm25 * normBm25[i] + wRec * normRecency[i] + wAcc * normAccess[i] + entityBoost + rrfBoost + cohesionBonus + temporalBoost;
    // Density-bias dampener (2026-07-27): large `session`-type blobs have more surface area
    // to match against than a small atomic decision/episodic fact, so they can win multihop
    // queries on sheer size rather than precision (see BENCHMARKING.md session log 2026-07-27
    // — q36/q39). NOTE: the apparent multihop gain from this (0.33→0.36) did NOT reproduce on
    // a repeat run of identical code — this benchmark's access-count-driven noise floor at
    // n=20 is bigger than this effect size, so treat this as theoretically-motivated and
    // provably-harmless (no regression to exact/paraphrase across 3 deploys), NOT a confirmed
    // fix. Widening to all memory_types was tried and reverted (measured regression: canceled
    // out on long-but-correct gold answers too). Log-scaled and bounded: 0 penalty up to 500
    // chars, capped at -15% past ~16,000.
    const sessionLengthPenalty = sessionLengthPenaltyFor(row.memory_type, row.text.length);
    const primaryScore = baseScore * lowInfoPenalty(row.text) * (1 - sessionLengthPenalty) * (v.noBhatt || noSig ? 1 : Math.min(v.bhatt[3], Math.max(v.bhatt[2], bhattMultiplier)));
    if (opts.trace || v.lanes > 0) { featRows.push({
      id: row.id.slice(0, 8), cos: normCosine[i], rc: rawCandidates[i].syntheticCos === null ? rawCandidates[i].cosineSim : -1,
      bm25: normBm25[i], rec: normRecency[i], acc: normAccess[i],
      boost: entityBoost + rrfBoost + cohesionBonus + temporalBoost, bhatt: bhattScore, msig: currentSigma, pen: sessionLengthPenalty, primary: primaryScore,
    }); }
    const ageSeconds = nowSec - (row.timestamp ?? 0);
    return {
      id: row.id,
      text: row.text,
      domain: row.domain,
      cluster_id: row.cluster_id,
      type: row.memory_type,
      timestamp: row.timestamp,
      sigma: memSigma,
      primaryScore,
      normCosine: normCosine[i],
      vector: vectorMap.get(row.id) ?? [],
      contradiction: row.contradiction_flag === 1,
      freshnessBoost: freshnessBoostFor(ageSeconds),
      isFileEdit: /^(Edited:|Worked on .+edited|Ran:)/i.test(row.text),
    };
  });

  // Top-3 primary hits become activation anchors
  const sorted = [...candidates].sort((a, b) => b.primaryScore - a.primaryScore);
  const anchors = sorted.slice(0, 3).filter(c => c.vector.length > 0);

  const scored = candidates.map(c => ({ ...c, score: activationScore(c, anchors, {
    noSigma: noSig, domain, sessionRelevant: (temporalWindowDays >= 0) || (querySigmaVal > 0.6),
  }) }));
  sortWithSigmaTiebreak(scored, noSig);

  const activatedExtras: typeof scored = await spreadActivation(
    env, scored.slice(0, BFS_SEEDS), new Set(candidates.map(c => c.id)), project, strictProject, nowSec,
  );

  // Near-duplicate suppression (MMR-style). The corpus stores the same session summary
  // once per domain; without this they self-reinforce (mutual neighbours + shared entities)
  // and flood injection 8-10x. Keep the highest-scored instance, drop later near-identical
  // ones — embedding cosine when both have vectors, token-Jaccard fallback otherwise.
  const kept = dedupBySimilarity(scored, v.dedupCos); // scored is already sorted desc by score

  // jev (bench switch, 2026-10-09): TypeSafe's Jev decision model reads the query and the top N
  // candidate notes and returns a probability per note (one listwise choice call). Notes are re-ordered
  // by that probability and re-spaced under the old top score, like the rerank switch. Any error keeps
  // the original order. jevCut drops final notes below that probability (keeping at least 3).
  const jevProb = new Map<string, number>();
  if ((v.jev > 0) && (kept.length > 1) && !((v.jevFast === 2) && (top1Cos >= CLEAR_MATCH_COSINE))) {
    await jevRerank(env, kept, query, v, top1Cos >= CLEAR_MATCH_COSINE, nowSec, opts.context, jevProb);
  }
  // jev2 (bench switch): second round for multi-hop questions. Vector neighbours of Jev's top 3 picks
  // join the top 25, and Jev picks again from the combined set, so a fact that only connects through
  // another fact (not through the question's wording) can still be chosen.
  if (v.jev2 && jevProb.size && kept.length > 1) {
    await jevSecondRound(env, kept, query, project, strictProject);
  }

  // rerank (bench switch, 2026-10-09): a cross-encoder reads query and memory together and
  // re-orders the top N; their scores are re-spaced under the old top score so the floor and
  // caps below keep working unchanged.
  if (v.rerank > 0 && kept.length > 1) {
    await crossEncoderRerank(env, kept, query, v.rerank);
  }

  // Threshold-based retrieval: return ALL above score floor, not a hard topK.
  // Context window is 200k — injecting 15 relevant memories costs nothing vs 5.
  // Floor = median of top-topK scores * 0.88, so we always get at least topK
  // but surface more when the corpus has genuinely relevant content.
  const top = selectAboveFloor(kept, topK, querySigmaVal);
  // lanes (bench switch): the best `lanes` candidates by pure relevance (cosine + BM25, no usage
  // prior) always make the cut, so an old but exact match can't be buried by recency/access.
  if (v.lanes > 0) {
    const relOf = new Map(featRows.map(f => [f.id as string, 0.85 * (f.cos as number) + 0.15 * (f.bm25 as number)]));
    const inTop = new Set(top.map(c => c.id));
    const byRel = kept.filter(c => relOf.has(c.id.slice(0, 8))).sort((a, b) => (relOf.get(b.id.slice(0, 8)) ?? 0) - (relOf.get(a.id.slice(0, 8)) ?? 0));
    for (const c of byRel.slice(0, v.lanes)) { if (!inTop.has(c.id)) { top.push(c); } }
  }

  // Append activated associations not already in results
  const topIdSet = new Set(top.map(c => c.id));
  const bfsExtras = querySigmaVal < 0.5 ? 5 : 2;
  top.push(...activatedExtras.filter(a => !topIdSet.has(a.id)).slice(0, bfsExtras));

  // De-biasing: surface one high-value contradiction that got penalty-suppressed.
  // Skip if it already made the cut — top can extend past index topK, so without
  // this check the same memory could be injected twice.
  const suppressed = kept.slice(topK).find(c => c.contradiction && (c as any).primaryScore > 0.7 && !topIdSet.has(c.id));
  if (suppressed) { top.push(suppressed); }

  // Temporal de-biasing: activation clusters can drown temporal hits even with a score boost.
  // Guarantee up to 2 session summaries from the temporal window make it into results.
  const guaranteedTemporalIds = new Set<string>();
  if ((temporalWindowDays >= 0) && (allTemporalIds.size > 0)) {
    const picks = pickMissedTemporalSessions(kept, top, allTemporalIds);
    top.push(...picks);
    picks.forEach(c => { guaranteedTemporalIds.add(c.id); });
  }

  // Injected-source guarantee (2026-07-09, experiments 3/4 redesigned): the adaptive
  // floor is anchored to the median of the top cosine-native activation scores (~1.2+
  // on this corpus), so cluster-routed / access-frequency candidates — fairly scored
  // ~0.5-0.8 after the normalization fix — could STILL never clear it. Same failure
  // shape the temporal guarantee above exists for. For vague queries only (no named
  // entity in the query — the profile these sources were added for), append the best
  // 2 injected candidates that missed the floor. Confirmed concrete case: q34 "why
  // not just do simple key value yk" — the gold Bayesian-vs-KV decision is not
  // cosine-reachable in a top-100 window but sits at rank 8 of the global access pool;
  // it was injected, scored, and then floor-cut on every earlier run.
  const guaranteedInjectedIds = new Set<string>();
  if (!v.noGuarantee && (entityTokens.length === 0) && ((clusterOnlyIds.length > 0) || (hotAccessOnlyIds.length > 0))) {
    const picks = pickMissedInjected(kept, top, new Set([...clusterOnlyIds, ...hotAccessOnlyIds]), searchQuery);
    top.push(...picks);
    // Exempt from the diversity cap below (see applyDiversityCap).
    picks.forEach(c => { guaranteedInjectedIds.add(c.id); });
  }

  if (opts.trace) {
    const brief = (list: { id: string; score: number }[]) => list.map(c => `${c.id.slice(0, 8)}:${c.score.toFixed(2)}`);
    opts.trace.querySigmaVal = querySigmaVal;
    opts.trace.entityTokens = entityTokens;
    opts.trace.poolCounts = {
      vector: results.matches.length, ftsOnly: ftsOnlyIds.length, hotOnly: hotOnlyIds.length,
      temporalOnly: temporalOnlyIds.length, clusterOnly: clusterOnlyIds.length,
      hotAccessOnly: hotAccessOnlyIds.length, allIds: allIds.length, fetched: (rows.results ?? []).length,
      quality: qualityRows.length,
    };
    opts.trace.clusterOnlyIds = clusterOnlyIds.map(id => id.slice(0, 8));
    opts.trace.hotAccessOnlyIds = hotAccessOnlyIds.map(id => id.slice(0, 8));
    opts.trace.kept = brief(kept);
    opts.trace.top = brief(top);
    opts.trace.guaranteedInjected = [...guaranteedInjectedIds].map(id => id.slice(0, 8));
    opts.trace.features = featRows;
  }

  // Final near-dup sweep: the BFS/temporal/contradiction de-biasing above can re-introduce
  // near-duplicates the main pass already dropped — collapse them once more before gating.
  const topDeduped = dedupBySimilarity(top, v.dedupCos);

  // σ hard gate: specific queries only surface memories whose confidence meets the
  // query's specificity requirement. Always keep at least 2 results to prevent empty injection.
  const finalTop = noSig ? topDeduped : sigmaGate(topDeduped, querySigmaVal, 2);

  // A confident, competitive candidate may bypass the diversity cap (see pickSigmaExemptIds).
  const sigmaExemptIds = pickSigmaExemptIds(finalTop);
  const capExemptIds = new Set([...guaranteedInjectedIds, ...sigmaExemptIds]);

  // Diversity cap: prevent same type/micro-cluster from flooding results.
  // Max 2 session summaries, max 7 of any other single type (raised from 4 on
  // 2026-07-09 — traced a real case where multiple genuinely-distinct episodic
  // facts about one multi-step event, e.g. separate OAuth setup steps, were
  // capped out even though none were near-duplicates; swept 4/5/6/7/8/10 against
  // the full 44-query benchmark, gains plateaued at 7 with zero regressions found
  // at any tested value up to 10 — see BENCHMARKING.md), max 3 from any single
  // cluster_id — the raw, uncapped internal grouping signal (microcluster.ts), not
  // the human-facing capped/named `domain` field. Memories without a cluster_id yet
  // (pre-backfill) are exempt rather than all bucketed under one null key, so old
  // rows aren't penalized as if they were one giant cluster.
  const diversityCapped = applyDiversityCap(finalTop, 2, v.typeCap, 3, capExemptIds);
  // If diversity cap is too aggressive (< 2 results), fall back to finalTop
  let postDiversity = diversityCapped.length >= 2 ? diversityCapped : finalTop;
  if (v.resort) { postDiversity = [...postDiversity].sort((a, b) => b.score - a.score); }
  // Guaranteed slots (temporal session summaries, injected-source picks) sit below the Jev-respaced
  // scores after resort, so a plain slice would always drop them; they ride along past the trim (max 3).
  if (v.trim > 0) {
    const n = Math.max(v.trim, topK);
    const exempt = postDiversity.slice(n).filter(c => guaranteedTemporalIds.has(c.id) || guaranteedInjectedIds.has(c.id)).slice(0, 3);
    postDiversity = [...postDiversity.slice(0, n), ...exempt];
  }
  if (v.jevCut > 0 && jevProb.size) {
    const keep = postDiversity.filter((c, i) => i < 3 || (jevProb.get(c.id) ?? 0) >= v.jevCut);
    postDiversity = keep;
  }

  if (opts.trace) {
    opts.trace.topDeduped = topDeduped.map(c => c.id.slice(0, 8));
    opts.trace.afterSigmaGate = finalTop.map(c => c.id.slice(0, 8));
    opts.trace.sigmaExempt = [...sigmaExemptIds].map(id => id.slice(0, 8));
    opts.trace.afterDiversityCap = postDiversity.map(c => c.id.slice(0, 8));
  }

  // Sharpen accessed memories, only when the caller asked to reinforce (see opts.reinforce).
  if (opts.reinforce === true && !opts.frozen) { await reinforceAccessed(postDiversity, env, domainSizeMap); }

  const supersededSet = await fetchSupersededIds(env, postDiversity.map(m => m.id));
  return postDiversity.map(m => formatRetrieved(m, supersededSet.has(m.id), clusterCohesionMap.get(m.id) ?? 0));
}
