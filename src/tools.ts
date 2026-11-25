// MCP tool entry point: tools/list returns TOOLS, and tools/call dispatches by name to a handler
// in src/handlers/. Also hosts the nightly pending-ingest drain.
import type { Env } from './types';
import { storeMemory, ensurePendingIngestTable } from './storage';
import { QuotaExceededError, QUOTA_COOLDOWN_KV_KEY } from './ai';
import { missingArgsError, inferTypeAndIntensity } from './handlers/shared';
import { handleStore, handleAutoStore, handleStoreDecision, handleStoreDiff, handleCapturePassive, handleExtractAndStore } from './handlers/write';
import { handleRetrieve, handleList, handleTimeline, handleStats, handleBeliefDrift, handleBeliefDriftBackfill, handleOrphanCheck } from './handlers/read';
import { handleJudge } from './handlers/judge';
import { handleMarkUsed, handleProcessEntityQueue, handleDecay, handleDelete, handleUpdate, handleBulkDelete, handleDedupe, handleCleanupSingletons, handleFindDuplicateClusters, handleBuildEntities, handleRetagProjects, handleRebuildDomains } from './handlers/maintenance';
import { handleIdentityProfileGet, handleIdentityProfileSet } from './handlers/identity';

export { TOOLS } from './tool-schema';
export { isJunkFact, stripRelativeAge } from './junk';
export { isLowSignalText, retireStaleCopies, missingArgsError, isInjectedSegment, stripInjectedContext, buildExtractionPrompt, buildSessionSummary, SESSION_SUMMARY_WINDOW_S } from './handlers/shared';

// Rows drained from pending_ingest per nightly cron run (last step in index.ts's scheduled()).
// Deliberately capped and tunable in one place: quota resets fresh at 00:00 UTC but cron runs at
// 06:00 after ~11 other AI-using steps already had first claim on the day's budget — an uncapped
// drain of a large backlog could burn through what's left in one run and starve same-day live
// traffic. 50 is a starting point, not a measured value; raise if the backlog reliably outpaces it.
export const PENDING_INGEST_DRAIN_CAP = 50;

type ToolHandler = (args: any, env: Env, ctx?: ExecutionContext) => Promise<string>;

// Tool name -> handler. Any other name is answered with "Unknown tool".
const HANDLERS: Record<string, ToolHandler> = {
  memory_store: handleStore,
  memory_auto_store: handleAutoStore,
  memory_store_decision: handleStoreDecision,
  memory_store_diff: handleStoreDiff,
  memory_capture_passive: handleCapturePassive,
  memory_extract_and_store: handleExtractAndStore,
  memory_retrieve: handleRetrieve,
  memory_list: handleList,
  memory_timeline: handleTimeline,
  memory_stats: handleStats,
  memory_belief_drift: handleBeliefDrift,
  memory_belief_drift_backfill: handleBeliefDriftBackfill,
  memory_orphan_check: handleOrphanCheck,
  memory_judge: handleJudge,
  memory_mark_used: handleMarkUsed,
  memory_process_entity_queue: handleProcessEntityQueue,
  memory_decay: handleDecay,
  memory_delete: handleDelete,
  memory_update: handleUpdate,
  memory_bulk_delete: handleBulkDelete,
  memory_dedupe: handleDedupe,
  memory_cleanup_singletons: handleCleanupSingletons,
  memory_find_duplicate_clusters: handleFindDuplicateClusters,
  memory_build_entities: handleBuildEntities,
  memory_retag_projects: handleRetagProjects,
  memory_rebuild_domains: handleRebuildDomains,
  identity_profile_get: handleIdentityProfileGet,
  identity_profile_set: handleIdentityProfileSet,
};

/**
 * Runs one MCP tool call.
 * @param name tool name from tools/call
 * @param args tool arguments, checked for required fields first
 * @param env worker bindings
 * @param ctx execution context for background work
 * @returns the tool's text result, an argument error, or "Unknown tool: <name>"
 */
export async function handleToolCall(name: string, args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const argsError = missingArgsError(name, args ?? {});
  if (argsError) { return argsError; }
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
  if (!handler) { return `Unknown tool: ${name}`; }
  return handler(args, env, ctx);
}

// Nightly cron step (wired in index.ts's scheduled(), deliberately LAST — see comment there).
// Drains pending_ingest — writes that were deferred instead of dropped when a Workers AI daily
// quota exhaustion interrupted storeMemory()'s embed() call or memory_extract_and_store()'s
// extraction call (see storage.ts's storeMemory and the memory_extract_and_store case above) —
// through the exact same real store/extraction path a live call uses, now that quota has (or may
// have) reset at 00:00 UTC.
//
// Capped to maxRows per run and stops the moment it detects quota is out again — checked both
// before AND after each row, since storeMemory()/memory_extract_and_store() swallow
// QuotaExceededError internally (they catch it themselves to requeue, per their own quota
// handling) rather than throwing it back out to this loop. Checking the KV cooldown flag directly
// is therefore the reliable signal here, not a try/catch around the call — a defensive
// instanceof QuotaExceededError catch is kept too in case some future call path in the chain
// doesn't swallow it, but the cooldown-flag check is what actually fires in practice.
export async function drainPendingIngest(env: Env, maxRows: number = PENDING_INGEST_DRAIN_CAP): Promise<{ processed: number; remaining: number; stoppedOnQuota: boolean }> {
  await ensurePendingIngestTable(env);

  const rows = await env.DB.prepare(
    `SELECT id, kind, payload, project, domain FROM pending_ingest ORDER BY created_at ASC LIMIT ?`
  ).bind(maxRows).all<{ id: string; kind: string; payload: string; project: string; domain: string | null }>();

  const batch = rows.results ?? [];
  let processed = 0;
  let stoppedOnQuota = false;

  for (const row of batch) {
    try {
      const cooldownBefore = await env.KV.get(QUOTA_COOLDOWN_KV_KEY).catch(() => null);
      if (cooldownBefore) { stoppedOnQuota = true; break; }

      if (row.kind === 'fact') {
        const { memory_type, emotional_intensity } = inferTypeAndIntensity(row.payload);
        await storeMemory(row.payload, memory_type, row.domain ?? 'general', emotional_intensity, env, undefined, row.project ?? 'default');
      } else {
        // Same code path (this exact handler) a live memory_extract_and_store call uses — full
        // pre-filter + extraction + per-fact store, not a separate/duplicated implementation.
        await handleToolCall('memory_extract_and_store', { log_text: row.payload, project: row.project ?? 'default' }, env);
      }

      // Row's content is now durably somewhere — either stored as a real memory, or (if quota
      // ran out mid-call) re-queued as a FRESH pending_ingest row by storeMemory's/
      // memory_extract_and_store's own QuotaExceededError catch. Either way this original row is
      // done; delete it so it isn't reprocessed (and, in the requeue case, doesn't duplicate).
      await env.DB.prepare('DELETE FROM pending_ingest WHERE id = ?').bind(row.id).run();

      const cooldownAfter = await env.KV.get(QUOTA_COOLDOWN_KV_KEY).catch(() => null);
      if (cooldownAfter) { stoppedOnQuota = true; break; }
      processed++;
    } catch (e) {
      if (e instanceof QuotaExceededError) { stoppedOnQuota = true; break; }
      // Non-quota failure on this one row — log and leave it queued for the next run rather than
      // losing it or wedging the whole drain over one bad row (matches this codebase's existing
      // per-item tolerance, e.g. cron.ts's consolidateColdMemories R2-put catch).
      console.error('[drainPendingIngest] row failed, left queued:', row.id, e);
    }
  }

  const remainingRow = await env.DB.prepare('SELECT COUNT(*) as n FROM pending_ingest').first<{ n: number }>();
  return { processed, remaining: remainingRow?.n ?? 0, stoppedOnQuota };
}
