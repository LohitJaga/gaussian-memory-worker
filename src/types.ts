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
  // Off by default: nothing reinforces on use yet, so access_count=0 is not a coldness signal.
  COLD_ARCHIVE?: string;
  // "on" runs the nightly sigma decay. Off by default for the same reason as COLD_ARCHIVE:
  // without reinforce-on-use, decay only blurs the oldest rows until the sigma gate hides them.
  NIGHTLY_DECAY?: string;
}
