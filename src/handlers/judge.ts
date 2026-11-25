// memory_judge: finds contradicting memories and retires the stale side within a time budget.
// Split out of tools.ts with behavior unchanged; tools.ts maps each tool name to its handler.
import type { Env } from '../types';
import { embed, dotProduct } from '../embed';
import { resolveSupersedeDirection, buildKeywordQuery, jevJudgeVerdict, shouldExpireOnSupersede, SUPERSEDE_MIN_CONFIDENCE } from '../storage';
import { aiText, callAI } from '../ai';
import { retireStaleCopies, } from './shared';

/**
 * memory_judge: Maintenance tool, not typically needed mid-conversation — judges relationships between a memory and its nearest neighbours, returning supersedes/conflicts_with/
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleJudge(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const topK = (args.top_k as number) ?? 5;
  const now = Math.floor(Date.now() / 1000);

  // One-off backfill: run retireStaleCopies over supersedes stored before it existed. Pages by rowid;
  // the last line reports where to resume.
  if (args.backfill_copies) {
    const deadline = Date.now() + ((args.budget_ms as number) ?? 45_000);
    let after = Number(args.after ?? 0);
    const lines: string[] = [];
    // Seeds stop at the rowid the backfill started from, so copies retired by this pass never become
    // seeds themselves (no copy-of-a-copy chains).
    const maxRow = (await env.DB.prepare('SELECT MAX(rowid) AS m FROM memory_relations').first<{ m: number }>())?.m ?? 0;
    while (Date.now() < deadline) {
      const page = await env.DB.prepare(
        `SELECT r.rowid AS rid, a.id AS aid, a.text AS atext, a.timestamp AS ats, a.project AS aproj,
                b.id AS bid, b.text AS btext, b.timestamp AS bts, b.project AS bproj
         FROM memory_relations r JOIN memories a ON a.id = r.from_id JOIN memories b ON b.id = r.to_id
         WHERE r.relation_type = 'supersedes' AND r.rowid > ? AND r.rowid <= ? AND (a.valid_to IS NULL OR a.valid_to > ?)
           AND r.reason NOT LIKE 'jev: copy of%' AND r.confidence >= ?
           AND COALESCE(a.project, 'default') = COALESCE(b.project, 'default')
         ORDER BY r.rowid LIMIT 25`
      ).bind(after, maxRow, now, SUPERSEDE_MIN_CONFIDENCE).all<{ rid: number; aid: string; atext: string; ats: number; aproj: string | null; bid: string; btext: string; bts: number; bproj: string | null }>();
      const rows = page.results ?? [];
      if (!rows.length) { lines.push('backfill complete'); break; }
      for (const r of rows) {
        if (Date.now() >= deadline) { break; }
        lines.push(...await retireStaleCopies(
          { id: r.aid, text: r.atext, timestamp: r.ats, project: r.aproj },
          { id: r.bid, text: r.btext, timestamp: r.bts, project: r.bproj }, env, now, deadline));
        // A seed cut off by the deadline is redone on resume rather than skipped.
        if (Date.now() < deadline) { after = r.rid; }
      }
    }
    lines.push(`next after=${after}`);
    return lines.join('\n');
  }

  type JudgeRow = { id: string; text: string; timestamp: number; project: string | null; valid_to: number | null };
  const isLive = (r: { valid_to: number | null }) => r.valid_to === null || r.valid_to > now;

  let single: JudgeRow | null = null;
  if (args.memory_id) {
    // Support both full UUIDs and 8-char display prefixes shown in tool output
    const memId = args.memory_id as string;
    const isPrefix = memId.length === 8 && !memId.includes('-');
    single = isPrefix
      ? await env.DB.prepare('SELECT id, text, timestamp, project, valid_to FROM memories WHERE id LIKE ?')
          .bind(`${memId}%`).first<JudgeRow>()
      : await env.DB.prepare('SELECT id, text, timestamp, project, valid_to FROM memories WHERE id = ?')
          .bind(memId).first<JudgeRow>();
    if (!single) { return `Not found: ${memId}`; }
  }

  // Queue runs take batches of 20 until the time budget is spent, so the backlog drains in days
  // instead of 20 memories a night. `seen` stops a target whose pass failed from being retried in the same run.
  const deadline = Date.now() + ((args.budget_ms as number) ?? 45_000);
  const seen = new Set<string>();
  const nextBatch = async (): Promise<JudgeRow[]> => {
    if (single) { return seen.size ? [] : [single]; }
    // Process pending_judge queue first (near-misses queued at store time), oldest first, then contradiction_flag
    const pendingRows = await env.DB.prepare(
      `SELECT m.id, m.text, m.timestamp, m.project, m.valid_to FROM memory_relations mr
       JOIN memories m ON m.id = mr.from_id
       WHERE mr.relation_type = 'pending_judge'
       GROUP BY m.id ORDER BY MIN(mr.created_at) LIMIT 100`
    ).all<JudgeRow>();
    let batch = (pendingRows.results ?? []).filter(r => !seen.has(r.id));
    if (!batch.length) {
      // Memories already judged as a conflict or possible supersede keep their flag on purpose, so
      // they're left out here; otherwise they would fill these slots every night.
      const flagged = await env.DB.prepare(
        `SELECT id, text, timestamp, project, valid_to FROM memories
         WHERE contradiction_flag = 1 AND (valid_to IS NULL OR valid_to > ?)
         AND id NOT IN (SELECT from_id FROM memory_relations WHERE relation_type IN ('conflicts_with','possible_supersede')
                        UNION SELECT to_id FROM memory_relations WHERE relation_type IN ('conflicts_with','possible_supersede'))
         ORDER BY timestamp LIMIT 100`
      ).bind(now).all<JudgeRow>();
      batch = (flagged.results ?? []).filter(r => !seen.has(r.id));
    }
    return batch.slice(0, 20);
  };

  const results: string[] = [];
  let batch = await nextBatch();
  if (!batch.length) { return 'No pending judgements or flagged contradictions.'; }

  while (batch.length) {
  for (const target of batch) {
    if (Date.now() >= deadline) { break; }
    seen.add(target.id);
    // Find nearest neighbours via Vectorize (cosine) + FTS5 (keyword). Vectorize alone
    // misses topically-related-but-lexically-distant pairs — confirmed live 2026-07-07: a
    // real "domain rebuild has issues" vs "domain/cluster_id split resolved" pair sat below
    // 0.70 cosine (never in Vectorize's top 10) but shared literal keywords ("domain",
    // "rebuild"). No cosine floor applies to FTS5 candidates — shared vocabulary is the
    // signal, and the LLM verdict call below is the actual precision gate, same as it
    // already is for cosine-sourced candidates.
    // Every queued pair for this target is resolved by a successful pass (judged, already judged, or its
    // partner is gone), so the queue drains instead of serving the same targets every night.
    const clearQueue = () => env.DB.prepare(
      `DELETE FROM memory_relations WHERE relation_type = 'pending_judge' AND from_id = ?`
    ).bind(target.id).run();
    // Drop the re-evaluate flag unless a stored verdict (from this pass or an earlier one) says the
    // memory conflicts or may be superseded; those keep the flag and its [CONTRADICTED] tag.
    const clearFlag = () => env.DB.prepare(
      `UPDATE memories SET contradiction_flag = 0 WHERE id = ? AND (valid_to IS NULL OR valid_to > ?)
       AND NOT EXISTS (SELECT 1 FROM memory_relations WHERE relation_type IN ('conflicts_with','possible_supersede')
                       AND (from_id = ? OR to_id = ?))`
    ).bind(target.id, now, target.id, target.id).run();
    if (!isLive(target)) {
      await clearQueue();
      results.push(`${target.id.slice(0, 8)}: expired, skipped`);
      continue;
    }

    const mu = await embed(target.text, env);
    const ftsQuery = buildKeywordQuery(target.text);
    // Neighbours come from the target's own project only (an unscoped search let a golf-coach
    // note supersede a default-project one); queued partners are still judged below.
    const targetProject = target.project ?? 'default';
    const [vecResults, ftsResults, targetMeta] = await Promise.all([
      env.VECTORIZE.query(Array.from(mu), { topK: topK + 1, returnValues: false, returnMetadata: 'indexed', filter: { project: targetProject } }),
      ftsQuery.length > 0
        ? env.DB.prepare(
            `SELECT id FROM memories_fts WHERE memories_fts MATCH ?
             AND id IN (SELECT id FROM memories WHERE COALESCE(project, 'default') = ?) ORDER BY rank LIMIT ?`
          ).bind(ftsQuery, targetProject, topK).all<{ id: string }>().catch(() => ({ results: [] }))
        : Promise.resolve({ results: [] as { id: string }[] }),
      env.DB.prepare('SELECT domain, memory_type FROM memories WHERE id = ?')
        .bind(target.id).first<{ domain: string | null; memory_type: string | null }>(),
    ]);
    const vecScores = new Map((vecResults.matches ?? []).map(m => [m.id, m.score ?? 0]));

    const vecCandidateIds = (vecResults.matches ?? [])
      .filter(m => m.id !== target.id && (m.score ?? 0) >= 0.70)
      .slice(0, topK)
      .map(m => m.id);
    const ftsCandidateIds = (ftsResults.results ?? [])
      .map(r => r.id)
      .filter(id => id !== target.id);

    // The partners queued at store time are judged even when the fresh search doesn't find them again.
    const queued = await env.DB.prepare(
      `SELECT to_id FROM memory_relations WHERE relation_type = 'pending_judge' AND from_id = ?`
    ).bind(target.id).all<{ to_id: string }>();
    const queuedIds = (queued.results ?? []).map(r => r.to_id).filter(id => id !== target.id);

    const candidateIds = [...new Set([...vecCandidateIds, ...ftsCandidateIds, ...queuedIds])];

    if (!candidateIds.length) {
      await clearQueue();
      await clearFlag();
      results.push(`${target.id.slice(0, 8)}: no candidates above 0.70 or via keyword match`);
      continue;
    }

    let targetExpired = false, failed = false;
    // Expired candidates are skipped: an expired newer memory must not expire a live one, and
    // re-expiring an expired one would push its valid_to forward. Candidates from another project
    // are skipped too: the searches above are already scoped, but a queued partner is not, and a
    // cross-project conflicts_with kept the target tagged [CONTRADICTED] in its own project.
    const candRows = await env.DB.prepare(
      `SELECT id, text, timestamp, project, domain, memory_type FROM memories WHERE id IN (${candidateIds.map(() => '?').join(',')})
       AND (valid_to IS NULL OR valid_to > ?) AND COALESCE(project, 'default') = ?`
    ).bind(...candidateIds, now, targetProject).all<{ id: string; text: string; timestamp: number; project: string | null; domain: string | null; memory_type: string | null }>();

    for (const cand of candRows.results ?? []) {
      // Check if relation already judged. The pair's own pending_judge row is not a verdict: counting it
      // skipped every queued pair, so the queue never drained (2,253 rows back to June on 2026-10-21).
      const existing = await env.DB.prepare(
        `SELECT id FROM memory_relations WHERE relation_type != 'pending_judge'
         AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))`
      ).bind(target.id, cand.id, cand.id, target.id).first();
      if (existing) { continue; }

      // LLM verdict — Llama 3.3 70B for reliability
      // Jev first (2026-10-09): on 120 pairs with known answers it scored 91% vs Llama 3.3 70B's 86%,
      // mainly by not calling added detail a supersede (85% vs 70% on "extends", which matters because a
      // supersede expires the older memory), at ~330 ms vs ~1.1 s. Llama stays as the fallback.
      const jevV = await jevJudgeVerdict(target, cand, env);
      const judgeResult = jevV ? null : await callAI(env, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
        messages: [
          {
            role: 'system',
            content: `Compare two memories and return their relationship.
Verdicts:
- "supersedes": Memory A is a newer/more accurate version of B (A replaces B)
- "conflicts_with": A and B make contradictory claims about the same topic
- "extends": A adds detail to B without contradicting it
- "compatible": A and B are about different things, no conflict

Examples:
A: "My salary is $120k" B: "My salary is $95k" → {"verdict":"supersedes","confidence":0.95,"reason":"A is a newer salary figure that replaces B"}
A: "The meeting is on Tuesday" B: "The meeting is on Thursday" → {"verdict":"conflicts_with","confidence":0.92,"reason":"A and B give contradictory days for the same meeting"}
A: "Uses PostgreSQL with pgBouncer connection pooling" B: "Uses PostgreSQL for storage" → {"verdict":"extends","confidence":0.88,"reason":"A adds implementation detail without contradicting B"}
A: "Prefers dark mode in VSCode" B: "Favorite language is Python" → {"verdict":"compatible","confidence":0.97,"reason":"A and B are about different preferences with no conflict"}

Return ONLY valid JSON: {"verdict":"supersedes|conflicts_with|extends|compatible","confidence":0.0-1.0,"reason":"one sentence"}`,
          },
          {
            role: 'user',
            content: `<memory_a stored_at="${target.timestamp}">${target.text}</memory_a>\n<memory_b stored_at="${cand.timestamp}">${cand.text}</memory_b>\nIf one supersedes the other, the newer memory (higher stored_at) supersedes the older.`,
          },
        ],
        max_tokens: 80,
        temperature: 0,
      }) as any;

      const rawV = aiText(judgeResult, 'any').trim();
      let verdict = 'compatible', confidence = 0.5, reason = '', parsedOk = Boolean(jevV);
      try {
        const match = rawV.match(/\{[^}]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          if (['supersedes','conflicts_with','extends','compatible'].includes(parsed.verdict)) {
            verdict = parsed.verdict;
            confidence = Math.min(1, Math.max(0, Number(parsed.confidence) || 0.5));
            reason = (parsed.reason ?? '').slice(0, 200);
            parsedOk = true;
          }
        }
      } catch (e) {
        console.error('[memory_judge] JSON parse failed, defaulting to compatible:', e);
      }
      if (jevV) { verdict = jevV.verdict; confidence = jevV.confidence; reason = 'jev'; }
      // No usable verdict: store nothing and keep the queue row, so the pair is retried next run
      // instead of being recorded as a permanent "compatible".
      if (!parsedOk) { failed = true; results.push(`${target.id.slice(0, 8)} → ${cand.id.slice(0, 8)}: no verdict, retry later`); continue; }

      const direction = resolveSupersedeDirection(target, cand);
      const [fromId, toId] = verdict === 'supersedes'
        ? [direction.fromId, direction.toId]
        : [target.id, cand.id];
      const targetIsNewer = direction.newerId === target.id;
      const relationType = verdict === 'supersedes' && !shouldExpireOnSupersede(confidence, target.project, cand.project, {
        newerType: targetIsNewer ? targetMeta?.memory_type : cand.memory_type,
        olderType: targetIsNewer ? cand.memory_type : targetMeta?.memory_type,
        domainA: targetMeta?.domain, domainB: cand.domain,
        sim: vecScores.get(cand.id) ?? dotProduct(mu, await embed(cand.text, env)),
      })
        ? 'possible_supersede'
        : verdict;

      await env.DB.prepare(
        'INSERT INTO memory_relations (id, from_id, to_id, relation_type, confidence, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).bind(crypto.randomUUID(), fromId, toId, relationType, confidence, reason, now).run();

      // Clear pending_judge entry now that verdict is stored
      await env.DB.prepare(
        `DELETE FROM memory_relations WHERE relation_type = 'pending_judge'
         AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))`
      ).bind(target.id, cand.id, cand.id, target.id).run();

      // If supersedes: expire the older memory so it never surfaces again, and clear the
      // survivor's contradiction_flag (both sides get flagged at store time — leaving the
      // winner flagged after judging keeps showing it as "[CONTRADICTED — re-evaluate]"
      // even though the relation is now resolved).
      if (relationType === 'supersedes') {
        await env.DB.prepare('UPDATE memories SET contradiction_flag = 1, valid_to = ? WHERE id = ?')
          .bind(Math.floor(Date.now() / 1000), direction.olderId).run();
        await env.DB.prepare('UPDATE memories SET contradiction_flag = 0 WHERE id = ?')
          .bind(direction.newerId).run();
        if (direction.olderId === target.id) { targetExpired = true; }
        const [newerRow, olderRow] = direction.newerId === target.id ? [target, cand] : [cand, target];
        results.push(...await retireStaleCopies(newerRow, olderRow, env, now, deadline));
      }

      results.push(`${target.id.slice(0, 8)} → ${cand.id.slice(0, 8)}: ${relationType} (${(confidence * 100).toFixed(0)}%) — ${reason}`);
      // An expired target must not go on to expire its remaining candidates.
      if (targetExpired) { break; }
    }
    if (failed) { continue; }
    await clearQueue();
    if (!targetExpired) { await clearFlag(); }
  }
  if (Date.now() >= deadline) { break; }
  batch = await nextBatch();
  }

  return results.length ? results.join('\n') : 'All relations already judged.';
}
