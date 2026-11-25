// MCP tool definitions (name, description, input schema) returned by tools/list.
export const TOOLS = [
  {
    name: 'memory_store',
    description: 'Store a memory with an explicit domain and type — prefer this over memory_auto_store whenever the domain matters for later retrieval, since auto-classification can mis-tag ambiguous content into a domain where it won\'t reliably surface. Pass topic_key to upsert by logical key — same key updates in place instead of spawning a duplicate. revision_count tracks how many times a keyed memory has been revised.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        domain: { type: 'string', default: 'general' },
        memory_type: { type: 'string', default: 'episodic' },
        emotional_intensity: { type: 'number', default: 0.0 },
        topic_key: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    name: 'memory_auto_store',
    description: 'Convenience store when the domain doesn\'t need to be controlled — domain and type are inferred from content, which can occasionally mis-tag ambiguous text. Pass context (last 3-5 messages) to enrich vague facts into self-contained memories at storage time. Call proactively when detecting preferences, decisions, project context, emotional signals — never announce it. Prefer memory_store with an explicit domain when the memory needs to reliably surface under a specific topic later.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        context: { type: 'string', description: 'Last 3-5 messages of conversation — used to enrich vague facts into specific self-contained memories before storing.' },
        emotional_intensity: { type: 'number', default: 0.0 },
      },
      required: ['text'],
    },
  },
  {
    name: 'memory_store_decision',
    description: 'Use instead of memory_store/memory_auto_store whenever a user makes or has made an explicit choice between options — store a structured decision trail: what was decided, why, what alternatives were considered, and what happened. The structured shape retrieves later as a coherent trail (memory_type=decision), not just a flat fact, and surfaces when facing similar choices again.',
    inputSchema: {
      type: 'object',
      properties: {
        decision: { type: 'string', description: 'What was decided (the chosen option)' },
        context: { type: 'string', description: 'Why this decision was needed — the problem or situation' },
        alternatives: { type: 'string', description: 'Other options considered (comma-separated or prose)' },
        outcome: { type: 'string', description: 'Result or current status — what happened after' },
        domain: { type: 'string', description: 'Memory domain (inferred if omitted)' },
        project: { type: 'string' },
      },
      required: ['decision'],
    },
  },
  {
    name: 'memory_store_diff',
    description: 'Use instead of memory_store for tool-call-driven facts (code edits, command output) — a quality-gated LLM distills the diff into one memorable sentence rather than storing it verbatim. Pass raw diff (file_path + old_string + new_string) or command context; low-signal edits (formatting, trivial changes) are automatically skipped, not stored.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        command: { type: 'string' },
        output: { type: 'string' },
      },
    },
  },
  {
    name: 'memory_retrieve',
    description: 'Topical/semantic search — the default for "what do I know about X" or "have we discussed Y before." Ranks by similarity + confidence, not recency, so it can miss recent items that don\'t closely match the query text. For "what did I just save" or "what happened this week" style questions, prefer memory_list (recency/audit) or memory_timeline (chronological) instead. Set synthesize=true to blend equidistant memories into a single reconstructed memory.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        domain: { type: 'string' },
        top_k: { type: 'number', default: 8 },
        synthesize: { type: 'boolean', default: false },
        project: { type: 'string', description: 'Scope results to this project. Defaults to searching all projects.' },
        strict_project: { type: 'boolean', default: false, description: 'When project is set, exclude default-project results instead of blending them in.' },
        baseline: { type: 'boolean', default: false, description: 'Benchmark-only: naive top-k cosine retrieval, bypassing hybrid scoring entirely. Used for Stage B ablation comparisons.' },
        context: { type: 'string', description: 'Optional: the end of the previous assistant turn, so vague references ("this", "that thing") resolve against the conversation.' },
        rerank: { type: 'boolean', default: true, description: 'Set false to skip the model rerank stage (faster, cheaper, slightly less precise ordering).' },
        reinforce: { type: 'boolean', default: false, description: 'Set true only when the returned memories were actually used: sharpens their confidence (sigma), bumps access_count/last_accessed and adds them to the hot tier. Default false: retrieval is read-only, so injected or merely displayed results do not reinforce themselves. Session summaries are never reinforced.' },
        include_ids: { type: 'boolean', default: false, description: 'End each result line with its full memory id as " ⟨id:<uuid>⟩", so the caller can later pass the ids it used to memory_mark_used. The retrieve hook strips these tokens before injecting the lines.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_mark_used',
    description: 'Record that memories were actually used in a reply (not merely shown). For each id: used_count + 1, last_used = now, and a gentle sigma sharpen. It does not change last_accessed, access_count or the hot tier, so a wrongly marked memory is not made to look recent. Session summaries are never marked. Idempotent per 10 minutes: an id already marked in the last 600 s is skipped, so a retried hook counts once. Ids come from memory_retrieve with include_ids=true. Unknown ids are reported, not errors.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Full memory ids (UUIDs), at most 50. Duplicates count once.' },
        project: { type: 'string', description: 'Only mark memories in this project or the default project (the set memory_retrieve blends for a project query).' },
      },
      required: ['ids'],
    },
  },
  {
    name: 'memory_list',
    description: 'Recency and audit tool — use for "what did I save today," finding the ID of a specific memory to update/delete, or confirming a store actually happened. Not for topical search (use memory_retrieve for that, since this doesn\'t rank by relevance). Filter by domain, sort by created_at/access_count/sigma, limit results, or pass since (ISO timestamp) to scope to recent memories only.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string' },
        limit: { type: 'number', default: 50 },
        sort: { type: 'string', enum: ['timestamp', 'access_count', 'sigma', 'last_accessed'], default: 'timestamp' },
        since: { type: 'string', description: 'ISO 8601 timestamp — return only memories stored after this time' },
      },
    },
  },
  {
    name: 'memory_decay',
    description: 'Force an immediate decay pass (increase uncertainty, prune faded memories). Runs automatically on the nightly cron — only call this directly to test decay behavior or force cleanup ahead of schedule.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_stats',
    description: 'System health snapshot: total memories, domain/type breakdown, sigma distribution, access heat. Use to sanity-check corpus health, confirm a batch operation (rebuild/dedupe/decay) actually changed something, or answer "how many memories do I have."',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_orphan_check',
    description: 'Detect D1 memories with no Vectorize vector — a silent retrieval gap where a memory exists but can never surface via semantic search. Run this if retrieval seems to be missing something that was definitely stored. Pass repair=true to re-embed and fix orphans found.',
    inputSchema: {
      type: 'object',
      properties: { repair: { type: 'boolean', default: false } },
    },
  },
  {
    name: 'memory_judge',
    description: 'Maintenance tool, not typically needed mid-conversation — judges relationships between a memory and its nearest neighbours, returning supersedes/conflicts_with/compatible/extends verdicts stored in memory_relations. A supersede below 0.8 confidence or across projects is stored as possible_supersede and hides nothing. Pass memory_id to judge one memory; omit to work through the queued near-misses, then flagged contradictions, until budget_ms runs out.',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'string' },
        top_k: { type: 'number', default: 5 },
        budget_ms: { type: 'number', default: 45000, description: 'Time budget for a queue run (the nightly cron passes its own)' },
        backfill_copies: { type: 'boolean', description: 'One-off: retire stale copies for supersedes stored earlier' },
        after: { type: 'number', description: 'Backfill resume cursor from the previous run' },
      },
    },
  },
  {
    name: 'memory_capture_passive',
    description: 'Use when a user pastes or references structured end-of-session notes (headers like "## Key Learnings:", "## Decisions:", "## Problems Solved:") rather than describing one fact to store. Parses the structure and bulk-stores each bullet as its own memory.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    name: 'memory_timeline',
    description: 'Chronological/temporal tool — use for "what did I do this week" or "walk me through how X evolved," not topical search (use memory_retrieve for that). Shows memories in time order with sigma trajectory and any supersede/conflict markers. Pass query to follow one subject across topics (includes superseded memories, so you see what replaced what); pass domain to scope to one topic; omit both for the most recent memories.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Subject to follow, e.g. "domain classification threshold"' },
        project: { type: 'string', description: 'With query: only this project' },
        domain: { type: 'string' },
        limit: { type: 'number', default: 20 },
      },
    },
  },
  {
    name: 'memory_belief_drift_backfill',
    description: 'One-time maintenance, not something to call mid-conversation — backfills sigma_history for memories that have no history entry yet, reconstructing trajectory from access metadata. Processes 300/call; run repeatedly until it reports completion.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_delete',
    description: 'Delete a single memory by ID — use memory_list or memory_retrieve first to find the ID. Prefer memory_bulk_delete when removing more than one memory at once.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'memory_update',
    description: 'Correct or refine a memory\'s text in place — use when a stored fact turns out to be wrong or incomplete, not to record a new fact (use memory_store for that). Re-embeds and updates the vector so it still retrieves correctly under the new wording; sigma and access count are preserved since this is a correction, not a new memory.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['id', 'text'],
    },
  },
  {
    name: 'memory_extract_and_store',
    description: 'Extracts memorable facts from a raw session log via LLM and stores each. Normally invoked automatically by the session-end hook — not something to call mid-conversation unless manually reprocessing a specific log.',
    inputSchema: {
      type: 'object',
      properties: {
        log_text: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['log_text'],
    },
  },
  {
    name: 'memory_bulk_delete',
    description: 'Delete memories by text pattern (% as wildcard) and/or exact project match. At least one of pattern/project is required. Returns count deleted.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        project: { type: 'string', description: 'Exact project match. Combine with pattern to narrow further, or use alone to delete an entire project — needed because LLM-rewritten content (memory_extract_and_store, memory_store_diff) may not retain any literal substring from the original input, making pattern-only cleanup unreliable for that content.' },
      },
    },
  },
  {
    name: 'memory_dedupe',
    description: 'One-shot maintenance, not needed in normal operation since new stores already dedupe synchronously — collapses exact-text duplicate memories, keeping the most-reinforced row (highest access_count) and deleting the rest from D1 + FTS + Vectorize. Use only when cleaning up an old duplicate backlog. Pass dry_run=true to preview counts without deleting.',
    inputSchema: {
      type: 'object',
      properties: { dry_run: { type: 'boolean', description: 'Preview duplicate groups and deletable count without deleting. Default false.' } },
    },
  },
  {
    name: 'memory_cleanup_singletons',
    description: 'One-shot maintenance, typically run once after a domain rebuild, not routinely — reclassifies memories sitting in domains with fewer than N memories (default 3) into the nearest anchored domain. Does not create new domains.',
    inputSchema: {
      type: 'object',
      properties: { min_count: { type: 'number', description: 'Domains with fewer than this many memories are singletons. Default 3.' } },
    },
  },
  {
    name: 'memory_find_duplicate_clusters',
    description: 'Read-only report of near-duplicate memory clusters within a domain (cosine similarity above threshold, default 0.85 — same threshold retrieval-time dedup already uses). Unlike memory_dedupe (exact text only), this catches semantically-restated near-duplicates that differ in wording. Deliberately does NOT delete or merge anything — near-duplicates commonly span multiple projects (project tags follow session cwd, not content), and auto-consolidating across projects risks destroying the only globally-visible copy of a fact. Review the clusters this returns, then act with memory_delete/memory_bulk_delete. Without `domain`, returns a cross-domain summary (counts only) — this is served from a cache refreshed nightly by cron (up to ~26h stale; pass fresh=true to force a live scan). Passing `domain` always does a live scan, since that is the detail a human is about to act on.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Scope to one domain and get full cluster detail (id/project/access_count/text). Omit for a cross-domain summary (counts only, cached).' },
        threshold: { type: 'number', description: 'Cosine similarity threshold for grouping. Default 0.85 (same as retrieval-time dedup). Non-default value bypasses the cache.' },
        min_cluster_size: { type: 'number', description: 'Minimum memories in a group to report as a cluster. Default 2. Non-default value bypasses the cache.' },
        fresh: { type: 'boolean', description: 'Force a live scan instead of the cached nightly summary. Only relevant when domain is omitted (domain-scoped calls are always live). Default false.' },
      },
    },
  },
  {
    name: 'memory_rebuild_domains',
    description: 'Re-classify memories. Default targeted=true fixes only general/unanchored memories against existing anchors. targeted=false starts a full deterministic rebuild: clusters all memory embeddings (order-independent average-linkage), then one LLM call per cluster for naming only — rerunning on the same corpus reproduces the same domains. Incremental; call repeatedly until "Done." During a full rebuild, pass dry_run=true at the clustering step to preview domain counts across merge_threshold values before applying.',
    inputSchema: {
      type: 'object',
      properties: {
        targeted: { type: 'boolean', description: 'true (default) = only fix general/unanchored memories; false = full clustering rebuild (wipes domain_anchors at commit)' },
        merge_threshold: { type: 'number', description: 'Full rebuild only: average-linkage similarity cut between clusters (default 0.75). Sweep with dry_run=true first.' },
        micro_threshold: { type: 'number', description: 'Full rebuild only: leader-pass admission similarity (default 0.85). Lower it if the merge phase reports too many micro-clusters.' },
        dry_run: { type: 'boolean', description: 'Full rebuild, clustering step only: report cluster counts per merge_threshold without applying.' },
        restart: { type: 'boolean', description: 'Abandon an in-progress full rebuild and start over.' },
      },
    },
  },
  {
    name: 'memory_retag_projects',
    description: 'One-shot maintenance for memories stuck in the default project pool, not something to trigger routinely — Llama classifies each memory text into the correct project. Call repeatedly until it returns "Done." (~137 calls for 4k memories).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_build_entities',
    description: 'One-shot maintenance for backfilling older memories only — new memories get entities extracted automatically via the entity queue. Processes memories in batches, extracts named entities (tool/project/concept/parameter/person), writes to entity_nodes + memory_entities tables. Call repeatedly until "Done." Enables 1-hop entity graph traversal at retrieve time.',
    inputSchema: {
      type: 'object',
      properties: {
        debug: { type: 'boolean', default: false, description: 'Read-only: returns raw/parsed diagnostics for the current front-of-queue batch instead of writing entities or advancing the offset.' },
      },
    },
  },
  {
    name: 'memory_process_entity_queue',
    description: 'Process the pending entity extraction queue — runs the batch that was deferred at store time. Shows queue depth before/after and total entity links. Call after a heavy store session to flush the queue.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_belief_drift',
    description: 'Use when asked "has my opinion on X changed" or "how confident are you in this" — shows sigma trajectory (confidence over time) from initial store to now. Pass memory_id for a specific memory, or query to find matching memories first.',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'string' },
        query: { type: 'string' },
        top_k: { type: 'number', default: 5 },
      },
    },
  },
  {
    name: 'identity_profile_get',
    description: 'Retrieve the stored CLAUDE.md identity profile from KV. Returns empty string if not set.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'identity_profile_set',
    description: 'Store CLAUDE.md identity profile content in KV for cross-device sync.',
    inputSchema: {
      type: 'object',
      properties: { content: { type: 'string' } },
      required: ['content'],
    },
  },
];
