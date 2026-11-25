// Maintenance MCP tools: usage marks, decay, deletes, updates, dedupe, entity and project
// backfills, and domain rebuilds.
// Split out of tools.ts with behavior unchanged; tools.ts maps each tool name to its handler.
import type { Env } from '../types';
import { embed } from '../embed';
import { rebuildDomainsStep } from '../rebuild';
import { processPendingEntityQueue } from '../storage';
import { updateDecay, cleanupSingletons, findDuplicateClusters, SIGMA_CAP } from '../cron';
import { deserializeSigma, meanSigma } from '../gaussian';
import { aiText, callAI, SMALL_MODEL } from '../ai';
import { markUsed, MARK_USED_MAX } from '../usage';

/**
 * memory_mark_used: Record that memories were actually used in a reply (not merely shown).
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleMarkUsed(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  if (!Array.isArray(args.ids)) { return 'ERROR: memory_mark_used needs ids as an array of memory id strings.'; }
  if (args.ids.length > MARK_USED_MAX) { return `ERROR: memory_mark_used takes at most ${MARK_USED_MAX} ids (got ${args.ids.length}).`; }
  const project = typeof args.project === 'string' && args.project ? args.project : undefined;
  const r = await markUsed(env, args.ids as string[], project);
  const skipped = [
    r.recent.length ? `${r.recent.length} already marked in the last 10 min` : '',
    r.session.length ? `${r.session.length} session` : '',
    r.notFound.length ? `${r.notFound.length} not found` : '',
    r.otherProject.length ? `${r.otherProject.length} other project` : '',
  ].filter(Boolean);
  return `MARKED ${r.marked.length}${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}`;
}

/**
 * memory_process_entity_queue: Process the pending entity extraction queue — runs the batch that was deferred at store time.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleProcessEntityQueue(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const { processed, stoppedOnQuota } = await processPendingEntityQueue(env);
  const after = await env.KV.get('pending_entity_queue');
  const afterCount = after ? JSON.parse(after).length : 0;
  const entityCount = await env.DB.prepare('SELECT COUNT(*) as n FROM memory_entities').first<{n:number}>();
  return `Processed ${processed} memories${stoppedOnQuota ? ' (stopped: Workers AI daily quota reached, resumes after 00:00 UTC)' : ''}. Queue: ${afterCount} remaining. Total entity links: ${entityCount?.n ?? 0}`;
}

/**
 * memory_decay: Force an immediate decay pass (increase uncertainty, prune faded memories).
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleDecay(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const { decayed } = await updateDecay(env);
  return `Decay complete: ${decayed} decayed (sigma capped at ${SIGMA_CAP}, nothing deleted).`;
}

/**
 * memory_delete: Delete a single memory by ID — use memory_list or memory_retrieve first to find the ID.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleDelete(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const row = await env.DB.prepare(
    'SELECT text, domain, memory_type, timestamp FROM memories WHERE id = ?'
  ).bind(args.id).first<{ text: string; domain: string; memory_type: string; timestamp: number }>();
  if (!row) { return `Not found: ${args.id}`; }

  // Archive to R2 before hard-delete, same shape/convention as cron.ts consolidateColdMemories,
  // so all deletion paths leave a consistent undo/audit trail. Never block the delete on this.
  try {
    const payload = JSON.stringify({
      id: args.id,
      original_text: row.text,
      compressed_text: row.text,
      domain: row.domain,
      memory_type: row.memory_type,
      archived_at: Math.floor(Date.now() / 1000),
      original_timestamp: row.timestamp,
    });
    await env.R2?.put(`memories/${args.id}.json`, payload, {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch (err) {
    console.error(`memory_delete: R2 archive failed for ${args.id}`, err);
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM memories WHERE id = ?').bind(args.id),
    env.DB.prepare('DELETE FROM memories_fts WHERE id = ?').bind(args.id),
    env.DB.prepare('DELETE FROM memory_relations WHERE from_id = ? OR to_id = ?').bind(args.id, args.id),
    env.DB.prepare('DELETE FROM memory_entities WHERE memory_id = ?').bind(args.id),
    env.DB.prepare('DELETE FROM memory_sigma_history WHERE memory_id = ?').bind(args.id),
  ]);
  await env.VECTORIZE.deleteByIds([args.id]);
  return `DELETED: '${row.text.slice(0, 60)}' (id=${args.id.slice(0, 8)})`;
}

/**
 * memory_update: Correct or refine a memory\'s text in place — use when a stored fact turns out to be wrong or incomplete, not to record a new fact (use memory_store for that).
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleUpdate(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const existing = await env.DB.prepare(
    'SELECT sigma_diagonal, memory_type, domain, project FROM memories WHERE id = ?'
  ).bind(args.id).first<{ sigma_diagonal: string; memory_type: string; domain: string; project: string }>();
  if (!existing) { return `Not found: ${args.id}`; }

  const mu = await embed(args.text, env);
  const now = Math.floor(Date.now() / 1000);
  const project = existing.project ?? 'default';

  await env.DB.batch([
    env.DB.prepare('UPDATE memories SET text = ?, last_accessed = ? WHERE id = ?').bind(args.text, now, args.id),
    env.DB.prepare('DELETE FROM memories_fts WHERE id = ?').bind(args.id),
    env.DB.prepare('INSERT INTO memories_fts (id, text, project) VALUES (?, ?, ?)').bind(args.id, args.text, project),
  ]);

  await env.VECTORIZE.upsert([{
    id: args.id,
    values: Array.from(mu),
    metadata: { domain: existing.domain, memory_type: existing.memory_type, project },
  }]);

  return `UPDATED: '${args.text.slice(0, 60)}' (id=${args.id.slice(0, 8)}, sigma preserved)`;
}

/**
 * memory_bulk_delete: Delete memories by text pattern (% as wildcard) and/or exact project match.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleBulkDelete(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // project is an exact match, independent of pattern's INSTR-based text matching — added
  // because LLM-rewritten content (memory_extract_and_store's fact extraction,
  // memory_store_diff's GLM/Llama description) doesn't retain any literal substring from
  // the original input, so pattern-only cleanup can never find it, even though every store
  // call accepts and persists a project. Confirmed live 2026-07-06: e2e test cleanup left a
  // permanent 'tidewater-kite-club' domain in production because pattern-based afterAll
  // cleanup couldn't match the LLM-paraphrased text these tools actually stored.
  const conditions: string[] = [];
  const params: string[] = [];
  if (typeof args.pattern === 'string' && args.pattern.length > 0) {
    const parts = args.pattern.split('%').filter((p: string) => p.length > 0);
    if (parts.length > 0) {
      conditions.push(parts.map(() => 'INSTR(LOWER(text), LOWER(?)) > 0').join(' AND '));
      params.push(...parts);
    }
  }
  if (typeof args.project === 'string' && args.project.length > 0) {
    conditions.push('project = ?');
    params.push(args.project);
  }
  if (conditions.length === 0) { return 'Invalid pattern: at least one of pattern/project is required.'; }
  const rows = await env.DB.prepare(
    `SELECT id, text, domain, memory_type, timestamp FROM memories WHERE ${conditions.join(' AND ')}`
  ).bind(...params).all<{ id: string; text: string; domain: string; memory_type: string; timestamp: number }>();
  const matched = rows.results ?? [];
  const ids = matched.map(r => r.id);
  if (!ids.length) { return 'No memories matched pattern.'; }

  // Archive each matched memory to R2 before hard-delete, same shape/convention as
  // cron.ts consolidateColdMemories. Archival failures never block the delete.
  // Chunked to 25 concurrent puts — an unbounded Promise.all over the full matched
  // set blows past Workers subrequest/wall-time limits once matched count reaches
  // the hundreds (confirmed live: a 2356-row bulk_delete never completed at 25 chunk
  // size batches cleanly instead).
  for (let i = 0; i < matched.length; i += 25) {
    const chunk = matched.slice(i, i + 25);
    await Promise.all(chunk.map(async row => {
      try {
        const payload = JSON.stringify({
          id: row.id,
          original_text: row.text,
          compressed_text: row.text,
          domain: row.domain,
          memory_type: row.memory_type,
          archived_at: Math.floor(Date.now() / 1000),
          original_timestamp: row.timestamp,
        });
        await env.R2?.put(`memories/${row.id}.json`, payload, {
          httpMetadata: { contentType: 'application/json' },
        });
      } catch (err) {
        console.error(`memory_bulk_delete: R2 archive failed for ${row.id}`, err);
      }
    }));
  }

  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    await env.DB.batch([
      ...chunk.map(id => env.DB.prepare('DELETE FROM memories WHERE id = ?').bind(id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memories_fts WHERE id = ?').bind(id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memory_relations WHERE from_id = ? OR to_id = ?').bind(id, id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memory_entities WHERE memory_id = ?').bind(id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memory_sigma_history WHERE memory_id = ?').bind(id)),
    ]);
    await env.VECTORIZE.deleteByIds(chunk);
  }
  return `Deleted ${ids.length} memories${typeof args.pattern === 'string' && args.pattern.length > 0 ? ` matching "${args.pattern}".` : '.'}`;
}

/**
 * memory_dedupe: One-shot maintenance, not needed in normal operation since new stores already dedupe synchronously — collapses exact-text duplicate memories, keeping the most-r
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleDedupe(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Collapse exact-text duplicate groups. For each text with >1 row, keep the most-
  // reinforced copy (max access_count, then sharpest sigma, then oldest) and delete the
  // rest from D1 + FTS + Vectorize. This is a backlog artifact from before the
  // synchronous D1 exact-text guard existed (Vectorize indexing lag let rapid re-ingests
  // of the same text spawn instead of merge). Going-forward dedup is handled at write time.
  const dryRun = args.dry_run === true;
  // Pull id + access_count + sigma for every row in a duplicated text group.
  const dupRows = await env.DB.prepare(
    `SELECT m.id, m.text, m.access_count, m.sigma_diagonal, m.timestamp
     FROM memories m
     JOIN (SELECT text FROM memories GROUP BY text HAVING COUNT(*) > 1) d ON m.text = d.text`
  ).all<{ id: string; text: string; access_count: number; sigma_diagonal: string; timestamp: number }>();

  // Group by text, choose a keeper per group, mark the rest for deletion.
  const groups = new Map<string, typeof dupRows.results>();
  for (const r of dupRows.results ?? []) {
    if (!groups.has(r.text)) { groups.set(r.text, []); }
    groups.get(r.text)?.push(r);
  }
  const meanSig = (s: string) => {
    try { const a = deserializeSigma(s); return meanSigma(a); } catch { return 1; }
  };
  const deleteIds: string[] = [];
  for (const rows of groups.values()) {
    // Keeper = highest access_count, tie-break sharpest sigma (lowest), then oldest row.
    const keeper = rows.slice().sort((a, b) =>
      (b.access_count - a.access_count)
      || (meanSig(a.sigma_diagonal) - meanSig(b.sigma_diagonal))
      || (a.timestamp - b.timestamp)
    )[0];
    for (const r of rows) { if (r.id !== keeper.id) { deleteIds.push(r.id); } }
  }

  if (dryRun) {
    return `DRY RUN: ${groups.size} duplicate groups, ${deleteIds.length} rows would be deleted (keeping ${groups.size} most-reinforced copies). No changes made.`;
  }
  for (let i = 0; i < deleteIds.length; i += 100) {
    const chunk = deleteIds.slice(i, i + 100);
    await env.DB.batch([
      ...chunk.map(id => env.DB.prepare('DELETE FROM memories WHERE id = ?').bind(id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memories_fts WHERE id = ?').bind(id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memory_relations WHERE from_id = ? OR to_id = ?').bind(id, id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memory_entities WHERE memory_id = ?').bind(id)),
      ...chunk.map(id => env.DB.prepare('DELETE FROM memory_sigma_history WHERE memory_id = ?').bind(id)),
    ]);
    await env.VECTORIZE.deleteByIds(chunk);
  }
  return `Deduped ${groups.size} groups — deleted ${deleteIds.length} duplicate rows, kept ${groups.size} most-reinforced copies.`;
}

/**
 * memory_cleanup_singletons: One-shot maintenance, typically run once after a domain rebuild, not routinely — reclassifies memories sitting in domains with fewer than N memories (default 3)
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleCleanupSingletons(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const minCount = (args.min_count as number) ?? 3;
  return await cleanupSingletons(env, minCount);
}

/**
 * memory_find_duplicate_clusters: Read-only report of near-duplicate memory clusters within a domain (cosine similarity above threshold, default 0.85 — same threshold retrieval-time dedup alread
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleFindDuplicateClusters(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  return await findDuplicateClusters(env, {
    domain: args.domain as string | undefined,
    threshold: args.threshold as number | undefined,
    minClusterSize: args.min_cluster_size as number | undefined,
    fresh: args.fresh as boolean | undefined,
  });
}

/**
 * memory_build_entities: One-shot maintenance for backfilling older memories only — new memories get entities extracted automatically via the entity queue.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleBuildEntities(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Retroactive entity extraction — processes memories one at a time (own AI.run
  // call per memory, run concurrently within each batch via Promise.all), writes to
  // entity_nodes + memory_entities for 1-hop graph traversal at retrieve time.
  //
  // Previously batched N memories into one array-of-arrays prompt. That let a small
  // model (llama-3.2-3b, since replaced by SMALL_MODEL) degenerate into repeating ONE item's answer for every slot
  // when several batch items were topically similar (e.g. many Gaussian Memory
  // session notes all mentioning topK=2/Bhattacharyya) — confirmed via the debug
  // path below, which showed rawPreview repeating `["project:Gaussian Memory",
  // "parameter:topK=2"]` ~15x before truncating into invalid JSON. Raising max_tokens
  // or shrinking the batch doesn't fix that (it either truncates later or "succeeds"
  // with every slot silently wrong) — one memory per call removes the cross-item
  // interference entirely, since each call only ever sees one memory's text.
  const BATCH = 32;
  const offsetRaw = await env.KV.get('ENTITY_BUILD_OFFSET');
  const offset = offsetRaw ? parseInt(offsetRaw, 10) : 0;

  // Stable order: access_count changes on every retrieve, so paging by it between calls
  // skips some memories and repeats others.
  const rows = await env.DB.prepare(
    `SELECT id, text FROM memories ORDER BY rowid LIMIT ? OFFSET ?`
  ).bind(BATCH, offset).all<{ id: string; text: string }>();

  const batch = rows.results ?? [];
  if (!batch.length) {
    await env.KV.delete('ENTITY_BUILD_OFFSET');
    const count = await env.DB.prepare('SELECT COUNT(*) as n FROM memory_entities').first<{n:number}>();
    return `Done. ${count?.n ?? 0} entity links built.`;
  }

  const SYSTEM_PROMPT = `Extract up to 4 named entities from this memory. Entity types: tool (specific model/library names like GLM-4.7-flash, D1, Vectorize), project (Gaussian Memory, auth-service, billing-api), concept (spreading activation, Bhattacharyya), parameter (exact values like topK=2), person (proper names).
Return ONLY a JSON array: ["type:canonical_name", ...]. Return [] if no clear entities.
Example: ["tool:GLM-4.7-flash","concept:spreading activation"]`;

  async function extractOne(text: string): Promise<{ raw: string; entities: string[]; parseError: string }> {
    const result = await callAI(env, SMALL_MODEL, {
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text.slice(0, 300) },
      ],
      max_tokens: 120,
      temperature: 0,
    }) as any;

    // Coerce before use — Workers AI can return a non-string `response` (e.g. a
    // safety/moderation object) for sensitive content; without this guard a crash
    // here would propagate past this function with no per-item isolation.
    const raw = aiText(result, 'array').trim();
    try {
      const match = raw.match(/\[[\s\S]*\]/);
      if (!match) { return { raw, entities: [], parseError: '' }; }
      const parsed = JSON.parse(match[0]);
      // Validate shape here, not `as string[]` — a cast is compile-time only and
      // doesn't stop the model from emitting the old array-of-arrays form, numbers,
      // or other junk. Without this, a malformed entity reaches ent.split(':') in
      // the write loop below with no try/catch around it, throws uncaught, and
      // wedges this batch forever since the KV offset never advances on a throw.
      // Silently drop non-string entries instead — matches this function's existing
      // pattern of degrading gracefully (e.g. `if (!type || !name) continue`) rather
      // than failing the whole batch over one bad entity.
      const entities = Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === 'string') : [];
      return { raw, entities, parseError: '' };
    } catch (e) {
      return { raw, entities: [], parseError: String(e) };
    }
  }

  // Sequential, not Promise.all — firing all 8 AI.run calls concurrently was
  // silently dropping most of them (empty response, not an error): two debug
  // runs on the identical batch came back with the exact same 6/8 positions
  // empty every time, always the same two indices surviving. That's a
  // concurrency ceiling on the AI binding, not a content issue — sequential
  // calls are slower per batch but reliable.
  // Small delay between calls — the empty-response pattern persisted across
  // concurrent/sequential/fresh-content tests, which rules out prompt content,
  // scheduling order, and response caching. A per-model rate limit on this
  // account tripped by call volume (independent of the paid-tier neuron budget)
  // is the remaining explanation; this delay keeps us under it.
  const extractions: Awaited<ReturnType<typeof extractOne>>[] = [];
  for (const r of batch) {
    extractions.push(await extractOne(r.text));
    await new Promise(res => setTimeout(res, 200));
  }

  // Read-only inspection path — returns BEFORE any DB write or offset advance,
  // so it never disturbs the real backfill queue.
  if (args.debug === true) {
    return JSON.stringify({
      debug: true, offset, batchSize: batch.length,
      perMemory: batch.map((r, i) => ({
        id: r.id, rawLength: extractions[i].raw.length,
        entities: extractions[i].entities, parseError: extractions[i].parseError,
        rawPreview: extractions[i].raw.slice(0, 300),
      })),
    }, null, 2);
  }

  const now = Math.floor(Date.now() / 1000);
  const dbOps: any[] = [];
  for (let i = 0; i < batch.length; i++) {
    const memId = batch[i].id;
    for (const ent of extractions[i].entities) {
      const [type, ...nameParts] = ent.split(':');
      const name = nameParts.join(':').trim();
      if (!type || !name) { continue; }
      const entId = `ent_${type}_${name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`;
      dbOps.push(
        env.DB.prepare(`INSERT OR IGNORE INTO entity_nodes (id, type, canonical_name, last_seen) VALUES (?,?,?,?)`)
          .bind(entId, type, name, now)
      );
      dbOps.push(
        env.DB.prepare(`UPDATE entity_nodes SET last_seen = ? WHERE id = ?`).bind(now, entId)
      );
      dbOps.push(
        env.DB.prepare(`INSERT OR IGNORE INTO memory_entities (memory_id, entity_id, entity_span) VALUES (?,?,?)`)
          .bind(memId, entId, name)
      );
    }
  }
  if (dbOps.length > 0) { await env.DB.batch(dbOps); }

  await env.KV.put('ENTITY_BUILD_OFFSET', String(offset + BATCH));
  const total = await env.DB.prepare('SELECT COUNT(*) as n FROM memories').first<{n:number}>();
  return `Processed batch at offset ${offset}. ${total?.n ?? 0} memories total, ~${Math.max(0, (total?.n ?? 0) - offset - BATCH)} remaining.`;
}

/**
 * memory_retag_projects: One-shot maintenance for memories stuck in the default project pool, not something to trigger routinely — Llama classifies each memory text into the correct pro
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleRetagProjects(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const BATCH = 30;
  // Discover projects from DB rather than hardcoding personal project names
  const projectRows = await env.DB.prepare(
    `SELECT DISTINCT project FROM memories WHERE project != 'default' ORDER BY project`
  ).all<{ project: string }>();
  const PROJECTS = [...(projectRows.results ?? []).map(r => r.project), 'default'];

  const offsetRaw = await env.KV.get('RETAG_OFFSET');
  const offset = offsetRaw ? parseInt(offsetRaw, 10) : 0;

  const rows = await env.DB.prepare(
    `SELECT id, text FROM memories WHERE project = 'default' ORDER BY rowid LIMIT ? OFFSET ?`
  ).bind(BATCH, offset).all<{ id: string; text: string }>();

  const batch = rows.results ?? [];
  if (!batch.length) {
    await env.KV.delete('RETAG_OFFSET');
    const counts = await env.DB.prepare(`SELECT project, COUNT(*) as cnt FROM memories GROUP BY project ORDER BY cnt DESC`).all<{project:string;cnt:number}>();
    const summary = (counts.results ?? []).map(r => `${r.project}:${r.cnt}`).join(', ');
    return `Done. ${summary}`;
  }

  const projectList = PROJECTS.map(p => `- ${p}`).join('\n');
  const numbered = batch.map((r, i) => `${i+1}. ${r.text.slice(0, 120)}`).join('\n');
  const result = await callAI(env, SMALL_MODEL, {
    messages: [
      {
        role: 'system',
        content: `Classify each memory by project. Return ONLY a JSON array of exactly ${batch.length} project name strings.

Known projects (pick the closest match, or use "default" if unclear):
${projectList}

Return: ["project-name", "project-name", ...]`,
      },
      { role: 'user', content: numbered },
    ],
    max_tokens: 256,
  }) as any;

  // Same coercion as memory_build_entities above — a non-string `response` here
  // would throw before RETAG_OFFSET advances below, permanently wedging this
  // batch (see that fix's comment for why: safety/moderation-flagged content
  // can make Workers AI return a non-string response shape).
  const raw = aiText(result, 'array').trim();
  let moved = 0;
  try {
    const match = raw.match(/\[[\s\S]*?\]/);
    if (match) {
      const parsed: unknown = JSON.parse(match[0]);
      const labels = Array.isArray(parsed) ? parsed : [];
      const updates = batch
        .map((r, i) => {
          const p = typeof labels[i] === 'string' ? labels[i].trim() : 'default';
          return p !== 'default' && PROJECTS.includes(p) ? { id: r.id, project: p } : null;
        })
        .filter(Boolean) as { id: string; project: string }[];

      if (updates.length) {
        await env.DB.batch(
          updates.map(u => env.DB.prepare('UPDATE memories SET project = ? WHERE id = ?').bind(u.project, u.id))
        );
        moved = updates.length;
      }
    }
  } catch {}

  // The query filters on project = 'default', so retagged rows leave the result set. Advance
  // only past the rows that stayed default, or the next OFFSET skips untouched rows
  // (same approach as rebuild.ts's targeted pass).
  await env.KV.put('RETAG_OFFSET', String(offset + batch.length - moved));
  const remaining = await env.DB.prepare(`SELECT COUNT(*) as n FROM memories WHERE project = 'default'`).first<{n:number}>();
  return `Processed batch. ~${remaining?.n ?? '?'} default memories remaining.`;
}

/**
 * memory_rebuild_domains: Re-classify memories.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleRebuildDomains(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  return rebuildDomainsStep(args, env);
}
