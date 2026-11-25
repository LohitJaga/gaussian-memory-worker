export interface Env {
  AI: Ai;
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  MICRO_VECTORIZE: VectorizeIndex;
  KV: KVNamespace;
  R2?: R2Bucket;
  AUTH_TOKEN?: string;
  WORKER_URL?: string;
  // "on" enables the Jev decision model (rerank, store-time merge decision, contradiction judge) and
  // the write-time expansions it relies on. Jev bills through prepaid AI Gateway credits, so it is opt-in.
  JEV_RERANK?: string;
  // "on" lets the nightly cron archive cold memories to R2 and delete them from D1.
  // Off by default. When on, only rows with a recorded usage history (usage_known_since, set by
  // memory_mark_used or the backfill) and used_count = 0 for 90+ days of that history qualify. Turning it on needs the user's re-approval
  // of rule 12 (see consolidateColdMemories).
  COLD_ARCHIVE?: string;
  // "on" runs the nightly sigma decay. Off by default; when on it only touches rows with a
  // recorded usage history and uses used_count/last_used, never access_count (which counted displays).
  NIGHTLY_DECAY?: string;
}
