// Read-only MCP tools: retrieval, listing, timeline, stats, belief drift and orphan checks.
// Split out of tools.ts with behavior unchanged; tools.ts maps each tool name to its handler.
import type { Env } from '../types';
import { embed, batchEmbed } from '../embed';
import { buildKeywordQuery } from '../storage';
import { retrieve, baselineRetrieve } from '../retrieval';
import { deserializeSigma, meanSigma } from '../gaussian';
import { aiText, callAI, SMALL_MODEL, } from '../ai';

/**
 * memory_retrieve: Topical/semantic search — the default for "what do I know about X" or "have we discussed Y before." Ranks by similarity + confidence, not recency, so it can mis
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleRetrieve(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Stage B ablation path — naive top-k cosine only, no hybrid scoring. Formatted
  // identically to the normal output below (score/domain/type/text) so the bench
  // harness's existing parser works unchanged against either mode.
  if (args.baseline === true) {
    const baseResults = await baselineRetrieve(args.query, args.top_k ?? 8, env, args.project ?? 'default', args.strict_project === true);
    if (!baseResults.length) { return 'No memories found.'; }
    return baseResults.map(r => `[${r.score.toFixed(2)}] (${r.domain}/${r.type}) ${r.text}`).join('\n');
  }

  // Default 8 — must match the declared inputSchema default (was 5, silently diverging from schema)
  // context: end of the previous assistant turn, sent by the hook; used by Jev and the keyword query.
  // rerank:false skips the Jev stage (the hook's ambient queries contribute one line each, so the
  // ~5k-token rerank isn't worth it there).
  // reinforce: read-only unless the caller explicitly says it used the results.
  const results = await retrieve(args.query, args.domain ?? null, args.top_k ?? 8, env, args.project ?? 'default', args.strict_project === true, { context: typeof args.context === 'string' ? args.context : undefined, variant: args.rerank === false ? { jev: 0 } : undefined, reinforce: args.reinforce === true });
  if (!results.length) { return 'No memories found.'; }

  // Fetch domain summaries for domains present in results (uses clean domain, not display)
  const domainsHit = [...new Set(results.map(r => r.domain))];
  const summaries: Record<string, string> = {};
  for (const d of domainsHit) {
    const s = await env.KV.get(`domain_summary:${d}`);
    if (s) { summaries[d] = s; }
  }

  // Relative age. Absolute dates force the reader to do arithmetic against a "now" it
  // may not have; recency is already 25% of baseScore, so surface the same signal.
  // Placed after the closing paren so the hook's /session) and (identity/ filters still match.
  const relAge = (ts: number | null | undefined) => {
    if (!ts) { return ''; }
    const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (s < 3600) { return ` ${Math.max(1, Math.floor(s / 60))}m ago`; }
    if (s < 86400) { return ` ${Math.floor(s / 3600)}h ago`; }
    if (s < 2592000) { return ` ${Math.floor(s / 86400)}d ago`; }
    if (s < 31536000) { return ` ${Math.floor(s / 2592000)}mo ago`; }
    return ` ${Math.floor(s / 31536000)}y ago`;
  };

  const fmt = (r: any) => {
    const dd = (r as any).displayDomain ?? r.domain;
    const conf = r.sigma !== undefined ? (r.sigma < 0.3 ? '●' : r.sigma < 0.5 ? '◑' : '○') : '';
    const idToken = args.include_ids === true ? ` ⟨id:${r.id}⟩` : '';
    return `[${r.score.toFixed(2)}] (${dd}/${r.type})${r.activated ? ' ~' : ''}${relAge(r.timestamp)} ${conf} ${r.text}${idToken}`;
  };

  // If summaries exist: group output by domain with summary header
  if (Object.keys(summaries).length > 0) {
    const sections = domainsHit.map(d => {
      const mems = results.filter(r => r.domain === d);
      const lines: string[] = [`[DOMAIN: ${d}]`];
      if (summaries[d] && mems.length >= 2) { lines.push(`Summary: ${summaries[d]}`); }
      lines.push(...mems.map(fmt));
      return lines.join('\n');
    });
    return sections.join('\n\n');
  }

  // Soft-collapse fallback: flat list with optional synthesis
  let preamble = '';
  if (args.synthesize && results.length >= 2
      && results[0].score > 0.85
      && (results[0].score - results[1].score) < 0.04) {
    const blendInput = results.slice(0, 3).map(r => r.text).join('\n');
    // Deviation from the literal spec (which only named storeMemory's embed() call and
    // memory_extract_and_store's extraction call for quota handling): this call had NO
    // try/catch before this refactor, so on a QuotaExceededError it would throw out of the
    // whole memory_retrieve case, failing retrieval entirely over an optional
    // nice-to-have (synthesis) — a real result, not a hypothetical, once every AI.run()
    // call site starts observing the shared cooldown. Degrading to "no synthesis preamble"
    // (same as the non-synthesize path) instead.
    try {
      const blend = await callAI(env, SMALL_MODEL, {
        messages: [
          { role: 'system', content: 'Memory synthesis: given 2-3 closely related memories, write one sentence that reconstructs the underlying belief or fact. Be specific. No preamble.' },
          { role: 'user', content: blendInput },
        ],
        max_tokens: 100,
      }) as any;
      const blended = aiText(blend).trim();
      if (blended) { preamble = `[SYNTHESIS] ${blended}\n`; }
    } catch {}
  }

  return preamble + results.map(fmt).join('\n');
}

/**
 * memory_list: Recency and audit tool — use for "what did I save today," finding the ID of a specific memory to update/delete, or confirming a store actually happened.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleList(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const conditions: string[] = [];
  const params: any[] = [];
  if (args.domain) { conditions.push('domain = ?'); params.push(args.domain); }
  if (args.since) { conditions.push('timestamp >= ?'); params.push(Math.floor(new Date(args.since).getTime() / 1000)); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.min(Number(args.limit) || 50, 500);

  // Corrupt/unparseable sigma_diagonal (e.g. bad base64) must not 500 the whole
  // list — same tolerance memory_dedupe's meanSig helper already applies.
  const safeMeanSigma = (s: string): number => {
    try { return meanSigma(deserializeSigma(s)); } catch { return 1; }
  };

  // sort=sigma: sigma_diagonal is base64-serialized Float32 — SQL ORDER BY on it is a
  // lexicographic string sort, not numeric. Fetch a wider window and sort by meanSigma in JS.
  let resultRows: any[];
  if (args.sort === 'sigma') {
    const rows = await env.DB.prepare(
      `SELECT id, text, sigma_diagonal, domain, memory_type, access_count, timestamp FROM memories ${where} LIMIT 2000`
    ).bind(...params).all<any>();
    resultRows = (rows.results ?? [])
      .sort((a: any, b: any) => safeMeanSigma(a.sigma_diagonal) - safeMeanSigma(b.sigma_diagonal))
      .slice(0, limit);
  } else {
    const sortCol = args.sort === 'access_count' ? 'access_count DESC'
      : args.sort === 'last_accessed' ? 'last_accessed DESC'
      : 'timestamp DESC';
    const rows = await env.DB.prepare(
      `SELECT id, text, sigma_diagonal, domain, memory_type, access_count, timestamp FROM memories ${where} ORDER BY ${sortCol} LIMIT ?`
    ).bind(...params, limit).all<any>();
    resultRows = rows.results ?? [];
  }

  if (!resultRows.length) { return 'No memories stored.'; }
  return resultRows.map((r: any) => {
    const sigmaMean = safeMeanSigma(r.sigma_diagonal);
    const ts = r.timestamp ? new Date(r.timestamp * 1000).toISOString().slice(0, 16) : '';
    return `[${r.id}] [${ts}] [σ=${sigmaMean.toFixed(3)}] [${r.access_count}x] (${r.domain}/${r.memory_type}) ${r.text.slice(0, 80)}`;
  }).join('\n');
}

/**
 * memory_timeline: Chronological/temporal tool — use for "what did I do this week" or "walk me through how X evolved," not topical search (use memory_retrieve for that).
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleTimeline(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const limit = Math.min((args.limit as number) ?? 20, 50);
  const domain = args.domain as string | undefined;
  const query = (args.query as string | undefined)?.trim();
  type TimelineRow = { id: string; text: string; domain: string; memory_type: string;
    sigma_diagonal: string; access_count: number; contradiction_flag: number; timestamp: number };

  // query: follow one subject across topics. Topic labels group by phrasing as much as subject, so
  // a subject's history is found by vector + keyword search instead, including memories already
  // retired by the judge, so a superseded fact shows up next to the one that replaced it.
  let queried: TimelineRow[] | null = null;
  if (query) {
    const mu = await embed(query, env);
    const project = args.project as string | undefined;
    const kw = buildKeywordQuery(query);
    const [vec, fts] = await Promise.all([
      env.VECTORIZE.query(Array.from(mu), { topK: 50, returnValues: false, returnMetadata: 'indexed', ...(project ? { filter: { project } } : {}) }),
      kw ? env.DB.prepare(`SELECT id FROM memories_fts WHERE memories_fts MATCH ?${project ? " AND COALESCE(project, 'default') = ?" : ''} ORDER BY rank LIMIT 20`)
            .bind(kw, ...(project ? [project] : [])).all<{ id: string }>().catch(() => ({ results: [] as { id: string }[] }))
         : Promise.resolve({ results: [] as { id: string }[] }),
    ]);
    const score = new Map<string, number>();
    for (const m of vec.matches ?? []) { if ((m.score ?? 0) >= 0.7) { score.set(m.id, m.score ?? 0); } }
    for (const r of fts.results ?? []) { if (!score.has(r.id)) { score.set(r.id, 0.7); } }
    const top = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id);
    if (!top.length) { return `No memories found about "${query}".`; }
    const found = await env.DB.prepare(
      `SELECT id, text, domain, memory_type, sigma_diagonal, access_count, contradiction_flag, timestamp
       FROM memories WHERE id IN (${top.map(() => '?').join(',')})${project ? " AND COALESCE(project, 'default') = ?" : ''}`
    ).bind(...top, ...(project ? [project] : [])).all<TimelineRow>();
    queried = (found.results ?? []).sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  }

  // Pull the most recent `limit` rows (DESC), then reverse in JS so the
  // displayed timeline still reads oldest→newest — previously this sorted
  // ASC directly, which returned the OLDEST N rows in a domain and could
  // never surface anything recent once a domain passed `limit` in size.
  const rows = queried ? { results: [...queried].reverse() } : await env.DB.prepare(
    domain
      ? `SELECT id, text, domain, memory_type, sigma_diagonal, access_count,
                contradiction_flag, timestamp
         FROM memories WHERE domain = ?
         ORDER BY timestamp DESC LIMIT ?`
      : `SELECT id, text, domain, memory_type, sigma_diagonal, access_count,
                contradiction_flag, timestamp
         FROM memories
         ORDER BY timestamp DESC LIMIT ?`
  ).bind(...(domain ? [domain, limit] : [limit]))
   .all<TimelineRow>();

  const memories = (rows.results ?? []).reverse();
  if (!memories.length) { return domain ? `No memories in domain "${domain}".` : 'No memories found.'; }

  // Fetch supersede relations for these IDs in one query
  const ids = memories.map(m => m.id);
  const relRows = await env.DB.prepare(
    `SELECT from_id, to_id, relation_type FROM memory_relations
     WHERE relation_type IN ('supersedes','conflicts_with')
       AND (from_id IN (${ids.map(() => '?').join(',')})
         OR to_id IN (${ids.map(() => '?').join(',')}))`
  ).bind(...ids, ...ids).all<{ from_id: string; to_id: string; relation_type: string }>();

  const supersededIds = new Set(
    (relRows.results ?? [])
      .filter(r => r.relation_type === 'supersedes')
      .map(r => r.to_id)
  );
  const conflictIds = new Set(
    (relRows.results ?? []).flatMap(r =>
      r.relation_type === 'conflicts_with' ? [r.from_id, r.to_id] : []
    )
  );

  // Group by month for readability
  const groups = new Map<string, typeof memories>();
  for (const m of memories) {
    const d = new Date((m.timestamp ?? 0) * 1000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (!groups.has(key)) { groups.set(key, []); }
    groups.get(key)?.push(m);
  }

  const lines: string[] = [
    query ? `TIMELINE: "${query}" (${memories.length} memories)`
      : domain ? `TIMELINE: ${domain} (${memories.length} memories)` : `TIMELINE: ${memories.length} most recent memories`,
    '',
  ];

  for (const [month, mems] of groups) {
    lines.push(`── ${month} ──`);
    for (const m of mems) {
      const sigma = meanSigma(deserializeSigma(m.sigma_diagonal));
      const conf = sigma < 0.3 ? '●' : sigma < 0.5 ? '◑' : '○';
      const marker = supersededIds.has(m.id) ? '[SUPERSEDED] '
        : conflictIds.has(m.id) ? '[CONFLICT] '
        : m.contradiction_flag ? '[FLAGGED] '
        : '';
      const day = new Date((m.timestamp ?? 0) * 1000).toISOString().slice(0, 10);
      const accessed = m.access_count > 0 ? ` · ${m.access_count}x` : '';
      lines.push(`  ${day} ${conf} σ=${sigma.toFixed(2)}${accessed}  ${marker}${m.text}`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

/**
 * memory_stats: System health snapshot: total memories, domain/type breakdown, sigma distribution, access heat.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleStats(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Paged by rowid and aggregated per page: sigma_diagonal is ~4 KB of base64 per row, so one
  // unpaged SELECT passed D1's 50 MB result limit at ~15k memories, and holding every row
  // would approach the isolate's memory limit instead.
  const PAGE = 2000;
  const byDomain: Record<string, number> = {};
  const byType: Record<string, number> = {};
  let sharp = 0, medium = 0, fuzzy = 0, prunable = 0;
  let hot = 0, warm = 0, cold = 0;
  let contradictions = 0;
  let totalSigma = 0;
  let total = 0;
  for (let after = -1; ; ) {
    const page = (await env.DB.prepare(
      `SELECT rowid AS rid, sigma_diagonal, domain, memory_type, access_count, contradiction_flag
       FROM memories WHERE rowid > ? ORDER BY rowid LIMIT ?`
    ).bind(after, PAGE).all<{ rid: number; sigma_diagonal: string; domain: string; memory_type: string; access_count: number; contradiction_flag: number }>()).results ?? [];
    for (const r of page) {
      total++;
      byDomain[r.domain] = (byDomain[r.domain] ?? 0) + 1;
      byType[r.memory_type] = (byType[r.memory_type] ?? 0) + 1;

      // Corrupt/unparseable sigma_diagonal must not 500 the whole stats call.
      let s: number;
      try { s = meanSigma(deserializeSigma(r.sigma_diagonal)); } catch { s = 1; }
      totalSigma += s;
      if (s < 0.3) { sharp++; }
      else if (s < 0.8) { medium++; }
      else if (s < 1.8) { fuzzy++; }
      else { prunable++; }

      if (r.access_count > 50) { hot++; }
      else if (r.access_count > 0) { warm++; }
      else { cold++; }

      if (r.contradiction_flag) { contradictions++; }
    }
    if (page.length < PAGE) { break; }
    after = page[page.length - 1].rid;
  }

  // Anchor stats from D1
  let anchorLine = 'Anchors: 0 domains discovered';
  try {
    const anchorRows = await env.DB.prepare('SELECT name FROM domain_anchors').all<{ name: string }>();
    const anchorNames = (anchorRows.results ?? []).map(r => r.name);
    if (anchorNames.length) { anchorLine = `Anchors: ${anchorNames.length} domains discovered — ${anchorNames.join(', ')}`; }
  } catch {}

  if (total === 0) { return `No memories stored.
${anchorLine}`; }

  const avgSigma = (totalSigma / total).toFixed(4);
  const domainLines = Object.entries(byDomain).sort((a, b) => b[1] - a[1])
    .map(([d, n]) => `  ${d}: ${n}`).join('\n');
  const typeLines = Object.entries(byType).sort((a, b) => b[1] - a[1])
    .map(([t, n]) => `  ${t}: ${n}`).join('\n');

  return [
    `Total: ${total} memories  (avg σ=${avgSigma})`,
    `Sigma: sharp(<0.3)=${sharp}  medium=${medium}  fuzzy=${fuzzy}  prunable(>1.8)=${prunable}`,
    `Access: hot(>50x)=${hot}  warm(1-50x)=${warm}  cold(0x)=${cold}`,
    `Contradictions flagged: ${contradictions}`,
    anchorLine,
    `\nBy domain:\n${domainLines}`,
    `\nBy type:\n${typeLines}`,
  ].join('\n');
}

/**
 * memory_belief_drift: Use when asked "has my opinion on X changed" or "how confident are you in this" — shows sigma trajectory (confidence over time) from initial store to now.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleBeliefDrift(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Resolve which memory IDs to inspect
  let targetIds: string[] = [];
  if (args.memory_id) {
    targetIds = [args.memory_id as string];
  } else if (args.query) {
    const qvec = await embed(args.query as string, env);
    const hits = await env.VECTORIZE.query(Array.from(qvec), { topK: args.top_k ?? 5, returnValues: false, returnMetadata: 'none' });
    targetIds = (hits.matches ?? []).map(m => m.id);
  }
  if (!targetIds.length) { return 'No memories found.'; }

  const placeholders = targetIds.map(() => '?').join(',');
  const mems = await env.DB.prepare(
    `SELECT id, text, sigma_diagonal, access_count, timestamp, domain FROM memories WHERE id IN (${placeholders})`
  ).bind(...targetIds).all<{ id: string; text: string; sigma_diagonal: string; access_count: number; timestamp: number; domain: string }>();

  const lines: string[] = ['## Belief Drift Report\n'];

  for (const m of mems.results ?? []) {
    const currentSigma = meanSigma(deserializeSigma(m.sigma_diagonal));
    const agedays = Math.floor((Date.now() / 1000 - (m.timestamp ?? 0)) / 86400);

    // Pull sigma history for this memory
    const hist = await env.DB.prepare(
      'SELECT sigma, event_type, recorded_at FROM memory_sigma_history WHERE memory_id = ? ORDER BY recorded_at ASC'
    ).bind(m.id).all<{ sigma: number; event_type: string; recorded_at: number }>();
    const histRows = hist.results ?? [];

    const initialSigmaVal = histRows.length > 0 ? histRows[0].sigma : 0.5;
    const drift = initialSigmaVal - currentSigma; // positive = sharpened, negative = faded

    // Verdict
    let verdict: string;
    if (drift > 0.3) { verdict = `strongly reinforced — confident belief`; }
    else if (drift > 0.15) { verdict = `sharpening — belief gaining confidence`; }
    else if (drift > 0.05) { verdict = `slightly reinforced`; }
    else if (drift < -0.1) { verdict = `fading — belief losing confidence`; }
    else { verdict = `stable — unchanged since storage`; }

    const conf = currentSigma < 0.3 ? '●' : currentSigma < 0.5 ? '◑' : '○';
    lines.push(`**${conf} ${m.text.slice(0, 120)}**`);
    lines.push(`Domain: ${m.domain} · Age: ${agedays}d · Accessed: ${m.access_count}x`);
    lines.push(`σ: ${initialSigmaVal.toFixed(3)} → ${currentSigma.toFixed(3)} (Δ${drift >= 0 ? '+' : ''}${drift.toFixed(3)}) — ${verdict}`);

    if (histRows.length > 1) {
      lines.push(`Trajectory (${histRows.length} snapshots):`);
      for (const h of histRows) {
        const d = new Date(h.recorded_at * 1000).toISOString().slice(0, 10);
        lines.push(`  ${d}  σ=${h.sigma.toFixed(3)}  [${h.event_type}]`);
      }
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

/**
 * memory_belief_drift_backfill: One-time maintenance, not something to call mid-conversation — backfills sigma_history for memories that have no history entry yet, reconstructing trajectory fr
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleBeliefDriftBackfill(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Backfill sigma_history for memories that have no 'store' entry.
  // Reconstructs plausible trajectory from access metadata.
  // Run repeatedly — processes 300/call.
  const bfBatch = await env.DB.prepare(`
    SELECT m.id, m.sigma_diagonal, m.timestamp, m.last_accessed, m.access_count
    FROM memories m
    WHERE NOT EXISTS (
      SELECT 1 FROM memory_sigma_history h WHERE h.memory_id = m.id AND h.event_type = 'store'
    )
    LIMIT 300
  `).all<{ id: string; sigma_diagonal: string; timestamp: number; last_accessed: number; access_count: number }>();

  const bfRows = bfBatch.results ?? [];
  if (!bfRows.length) { return 'Backfill complete — all memories have sigma history.'; }

  const inserts: D1PreparedStatement[] = [];
  for (const row of bfRows) {
    const currentSigma = meanSigma(deserializeSigma(row.sigma_diagonal));
    const t0 = row.timestamp ?? 0;
    const t1 = row.last_accessed ?? t0;
    const accesses = Math.min(row.access_count ?? 0, 8);

    inserts.push(env.DB.prepare(
      'INSERT OR IGNORE INTO memory_sigma_history (id, memory_id, sigma, event_type, recorded_at) VALUES (?,?,?,?,?)'
    ).bind(crypto.randomUUID(), row.id, 0.5, 'store', t0));

    if (accesses >= 2 && t1 > t0) {
      for (let i = 1; i < accesses; i++) {
        const t = Math.floor(t0 + (t1 - t0) * (i / accesses));
        const sigma = parseFloat((0.5 - (0.5 - currentSigma) * (i / accesses)).toFixed(4));
        inserts.push(env.DB.prepare(
          'INSERT OR IGNORE INTO memory_sigma_history (id, memory_id, sigma, event_type, recorded_at) VALUES (?,?,?,?,?)'
        ).bind(crypto.randomUUID(), row.id, sigma, 'synthetic', t));
      }
    }

    if (currentSigma !== 0.5) {
      inserts.push(env.DB.prepare(
        'INSERT OR IGNORE INTO memory_sigma_history (id, memory_id, sigma, event_type, recorded_at) VALUES (?,?,?,?,?)'
      ).bind(crypto.randomUUID(), row.id, currentSigma, 'sharpen', t1));
    }
  }

  for (let i = 0; i < inserts.length; i += 100) {
    await env.DB.batch(inserts.slice(i, i + 100));
  }

  const remaining = await env.DB.prepare(`
    SELECT COUNT(*) as n FROM memories m
    WHERE NOT EXISTS (SELECT 1 FROM memory_sigma_history h WHERE h.memory_id = m.id AND h.event_type = 'store')
  `).first<{ n: number }>();

  return `Backfilled ${bfRows.length} memories. ${remaining?.n ?? '?'} remaining — call again to continue.`;
}

/**
 * memory_orphan_check: Detect D1 memories with no Vectorize vector — a silent retrieval gap where a memory exists but can never surface via semantic search.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleOrphanCheck(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const repair = args.repair === true;
  // Only ids up front; text etc. is loaded for orphans alone, at repair time.
  const rows = (await env.DB.prepare('SELECT id FROM memories ORDER BY rowid').all<{ id: string }>()).results ?? [];
  if (!rows.length) { return 'No memories found.'; }

  // getByIds takes at most 20 ids. ~800 sequential calls took over 90 s at 15k memories, so
  // run them 10 at a time.
  const CHUNK = 20;
  const PARALLEL = 10;
  const chunks: string[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) { chunks.push(rows.slice(i, i + CHUNK).map(r => r.id)); }
  const orphanIds: string[] = [];
  for (let i = 0; i < chunks.length; i += PARALLEL) {
    const results = await Promise.all(chunks.slice(i, i + PARALLEL).map(ids => (env.VECTORIZE as any).getByIds(ids)));
    results.forEach((vecResult, j) => {
      const foundIds = new Set((vecResult ?? []).map((v: any) => v.id));
      for (const id of chunks[i + j]) { if (!foundIds.has(id)) { orphanIds.push(id); } }
    });
  }

  if (!orphanIds.length) { return `No orphans found. All ${rows.length} D1 rows have Vectorize vectors.`; }

  if (!repair) {
    return `Found ${orphanIds.length} orphans (D1 rows with no Vectorize vector) out of ${rows.length} total.\nFirst 5: ${orphanIds.slice(0, 5).join(', ')}\nCall with repair=true to re-embed and fix.`;
  }

  // Repair: re-embed orphans and upsert into Vectorize
  type OrphanRow = { id: string; text: string; domain: string; memory_type: string; project: string };
  const orphanRows: OrphanRow[] = [];
  for (let i = 0; i < orphanIds.length; i += 90) {
    const ids = orphanIds.slice(i, i + 90);
    const got = await env.DB.prepare(
      `SELECT id, text, domain, memory_type, project FROM memories WHERE id IN (${ids.map(() => '?').join(',')})`
    ).bind(...ids).all<OrphanRow>();
    orphanRows.push(...(got.results ?? []));
  }
  let fixed = 0;
  const EMBED_BATCH = 20;
  for (let i = 0; i < orphanRows.length; i += EMBED_BATCH) {
    const batch = orphanRows.slice(i, i + EMBED_BATCH);
    const mus = await batchEmbed(batch.map(r => r.text), env);
    await env.VECTORIZE.upsert(batch.map((row, j) => ({
      id: row.id,
      values: Array.from(mus[j]),
      metadata: { domain: row.domain, memory_type: row.memory_type, project: row.project ?? 'default' },
    })));
    fixed += batch.length;
  }
  return `Repaired ${fixed} orphans — re-embedded and upserted to Vectorize.`;
}
