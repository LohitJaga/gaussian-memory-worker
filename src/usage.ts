import type { Env } from './types';
import { deserializeSigma, meanSigma, serializeSigma, sharpenSigma } from './gaussian';
import { getDomainSizeMap } from './retrieval';

// Usage signal (2026-11-24). Retrieval stopped reinforcing what it SHOWS; this records what the
// assistant actually USED. The client Stop hook scores each injected memory against the reply
// and calls memory_mark_used with the ids that were used.
//   used_count         times a memory was marked used (at most once per MARK_USED_WINDOW_S)
//   last_used          unix seconds of the latest counted mark
//   usage_known_since  unix seconds from which usage was being recorded for this row;
//                      NULL = history unknown, so decay and cold archive must leave it alone

// Ids accepted per memory_mark_used call; one reply never uses more than the injected set (12).
export const MARK_USED_MAX = 50;

// A second mark of the same id inside this window (seconds) counts once, so a retried or
// duplicated Stop hook can't inflate used_count.
export const MARK_USED_WINDOW_S = 600;

let usageColumnsReady: Promise<void> | null = null;

/**
 * Adds the usage columns to an existing deployment. ALTER TABLE ADD COLUMN has no IF NOT EXISTS
 * form, so each ALTER is tried and its "duplicate column" error ignored (same pattern as
 * ensureDomainColumns). Runs once per isolate; fresh installs get the columns from schema.sql.
 * env: worker bindings (only DB is used). Errors are swallowed by design.
 */
export function ensureUsageColumns(env: Env): Promise<void> {
  if (!usageColumnsReady) {
    usageColumnsReady = (async () => {
      const alters = [
        'ALTER TABLE memories ADD COLUMN used_count INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE memories ADD COLUMN last_used INTEGER',
        'ALTER TABLE memories ADD COLUMN usage_known_since INTEGER',
      ];
      for (const sql of alters) {
        try { await env.DB.prepare(sql).run(); } catch {}
      }
    })();
  }
  return usageColumnsReady;
}

/** Test hook: forget that the columns were ensured, so a fresh in-memory DB gets them again. */
export function resetUsageColumnsForTest(): void {
  usageColumnsReady = null;
}

export type MarkUsedResult = {
  marked: string[];
  notFound: string[];
  session: string[];
  recent: string[];
  otherProject: string[];
};

// Sigma factor for a counted use: gentler than retrieval's 0.85, since a use is scored by token
// overlap and some marks are false positives.
export const USED_SHARPEN_FACTOR = 0.95;

/**
 * Records that the assistant used these memories: used_count + 1, last_used = now,
 * usage_known_since (if unset) = now, and a gentle sigma sharpen. It deliberately does NOT touch
 * last_accessed, access_count or the hot tier: those feed ranking, and refreshing them on a false
 * mark would make a stale memory look recent, re-surface, and get marked again (a loop).
 * Session summaries are never marked.
 * ids: memory ids (full UUIDs), deduplicated here; at most MARK_USED_MAX.
 * project: when set, only memories in this project or 'default' are marked (the set retrieval
 *   blends for a project query); others are reported in otherProject.
 * now: unix seconds, injectable for tests.
 * Returns which ids were marked and why the rest were skipped. Ids marked within the last
 * MARK_USED_WINDOW_S seconds are skipped (recent); the UPDATE and the sigma-history INSERT
 * re-check this, and an id counts as marked only when its UPDATE changed a row, so two concurrent
 * calls can't both count. Write errors propagate so the tool can report them.
 */
export async function markUsed(
  env: Env, ids: string[], project?: string, now = Math.floor(Date.now() / 1000)
): Promise<MarkUsedResult> {
  await ensureUsageColumns(env);
  const unique = [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0))];
  const result: MarkUsedResult = { marked: [], notFound: [], session: [], recent: [], otherProject: [] };
  if (!unique.length) { return result; }

  const rows = await env.DB.prepare(
    `SELECT id, memory_type, domain, project, sigma_diagonal, contradiction_flag, last_used
     FROM memories WHERE id IN (${unique.map(() => '?').join(',')})`
  ).bind(...unique).all<{
    id: string; memory_type: string; domain: string; project: string; sigma_diagonal: string;
    contradiction_flag: number; last_used: number | null;
  }>();
  const byId = new Map((rows.results ?? []).map(r => [r.id, r]));

  const targets: { id: string; domain: string; sigma: Float32Array; contradiction: boolean }[] = [];
  for (const id of unique) {
    const row = byId.get(id);
    if (!row) {
      result.notFound.push(id);
    } else if (row.memory_type === 'session') {
      result.session.push(id);
    } else if (project && row.project !== project && row.project !== 'default') {
      result.otherProject.push(id);
    } else if (row.last_used !== null && row.last_used > now - MARK_USED_WINDOW_S) {
      result.recent.push(id);
    } else {
      targets.push({
        id, domain: row.domain, sigma: deserializeSigma(row.sigma_diagonal), contradiction: row.contradiction_flag === 1,
      });
    }
  }
  if (!targets.length) { return result; }

  const domainSizes = await getDomainSizeMap(env);
  const notRecent = '(last_used IS NULL OR last_used <= ?)';
  const since = now - MARK_USED_WINDOW_S;
  const stmts: D1PreparedStatement[] = [];
  const updateAt: number[] = [];
  for (const t of targets) {
    const newSigma = sharpenSigma(t.sigma, USED_SHARPEN_FACTOR, 0.15, t.contradiction, domainSizes.get(t.domain) ?? 10);
    const newMean = meanSigma(newSigma);
    // History first, guarded like the UPDATE (same batch = one transaction, so both see the
    // pre-update row): a raced duplicate mark writes neither.
    if (Math.abs(newMean - meanSigma(t.sigma)) >= 0.05) {
      stmts.push(env.DB.prepare(
        `INSERT INTO memory_sigma_history (id, memory_id, sigma, event_type, recorded_at)
         SELECT ?, ?, ?, 'sharpen', ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ? AND ${notRecent})`
      ).bind(crypto.randomUUID(), t.id, newMean, now, t.id, since));
    }
    updateAt.push(stmts.length);
    stmts.push(env.DB.prepare(
      `UPDATE memories SET sigma_diagonal = ?, used_count = used_count + 1, last_used = ?,
         usage_known_since = COALESCE(usage_known_since, ?)
       WHERE id = ? AND ${notRecent}`
    ).bind(serializeSigma(newSigma), now, now, t.id, since));
  }
  const res = await env.DB.batch(stmts);
  targets.forEach((t, i) => {
    if ((res[updateAt[i]]?.meta?.changes ?? 0) > 0) { result.marked.push(t.id); } else { result.recent.push(t.id); }
  });
  return result;
}
