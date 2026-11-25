// Write-path MCP tools: store a fact, auto-store with an inferred type, store a decision
// or a diff, capture passive notes, and extract facts from a session log.
// Split out of tools.ts with behavior unchanged; tools.ts maps each tool name to its handler.
import type { Env } from '../types';
import { embed, batchEmbed, dotProduct } from '../embed';
import { classifyDomainForStore, updateDomainCentroid, shouldUpdateCentroid } from '../domain';
import { assignMicroCluster, commitMicroClusterAssignment } from '../microcluster';
import { storeMemory, ensurePendingIngestTable } from '../storage';
import { aiText, callAI, SMALL_MODEL, QuotaExceededError } from '../ai';
import { isJunkFact, stripRelativeAge } from '../junk';
import { inferTypeAndIntensity, isLowSignalText, unwrapParamBleed, isInjectedSegment, stripInjectedContext, buildExtractionPrompt, buildSessionSummary, SESSION_SUMMARY_WINDOW_S } from './shared';

/**
 * memory_store: Store a memory with an explicit domain and type — prefer this over memory_auto_store whenever the domain matters for later retrieval, since auto-classification 
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleStore(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  if (!args.text || isLowSignalText(args.text as string)) { return 'SKIP: low-signal or chat-filler text'; }
  const topicKey = args.topic_key as string | undefined;
  const project = (args.project as string) ?? 'default';
  const now = Math.floor(Date.now() / 1000);

  // topic_key upsert: if a memory with this key exists, update in place
  if (topicKey) {
    const existing = await env.DB.prepare(
      'SELECT id, revision_count, domain, memory_type FROM memories WHERE topic_key = ? AND (project = ? OR project = \'default\') LIMIT 1'
    ).bind(topicKey, project).first<{ id: string; revision_count: number; domain: string; memory_type: string }>();

    if (existing) {
      const mu = await embed(args.text, env);
      const revisions = (existing.revision_count ?? 0) + 1;
      await env.DB.batch([
        env.DB.prepare(
          'UPDATE memories SET text = ?, last_accessed = ?, access_count = access_count + 1, revision_count = ? WHERE id = ?'
        ).bind(args.text, now, revisions, existing.id),
        env.DB.prepare('DELETE FROM memories_fts WHERE id = ?').bind(existing.id),
        env.DB.prepare('INSERT INTO memories_fts (id, text, project) VALUES (?, ?, ?)').bind(existing.id, args.text, project),
      ]);
      await env.VECTORIZE.upsert([{
        id: existing.id, values: Array.from(mu),
        metadata: { domain: existing.domain, memory_type: existing.memory_type, project },
      }]);
      return `REVISED (r${revisions}): '${args.text.slice(0, 60)}' topic_key='${topicKey}' (id=${existing.id.slice(0, 8)})`;
    }
  }

  // No topic_key or no existing match — normal store path
  const { action, id, conflict_candidates } = await storeMemory(
    args.text, args.memory_type ?? 'episodic',
    args.domain ?? 'general', args.emotional_intensity ?? 0.0, env,
    undefined, project
  );

  // Persist topic_key on the new memory if provided
  if (topicKey && action === 'spawned') {
    await env.DB.prepare('UPDATE memories SET topic_key = ? WHERE id = ?').bind(topicKey, id).run();
  }

  let out = `${action.toUpperCase()}: '${args.text.slice(0, 60)}' in domain='${args.domain ?? 'general'}'${topicKey ? ` topic_key='${topicKey}'` : ''} (id=${id.slice(0, 8)})`;
  if (conflict_candidates?.length) { out += `\nconflict_candidates: ${JSON.stringify(conflict_candidates)}`; }
  return out;
}

/**
 * memory_auto_store: Convenience store when the domain doesn\'t need to be controlled — domain and type are inferred from content, which can occasionally mis-tag ambiguous text.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleAutoStore(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Context enrichment: if caller passes conversation context, use Llama to rewrite
  // the fact as a specific self-contained sentence before embedding.
  // Runs in the PostToolUse hook — up to 1500ms added per call when context is provided.
  let storedText = args.text as string;
  if (args.context) {
    try {
      const enrichResult = await Promise.race([
        callAI(env, SMALL_MODEL, {
          messages: [
            {
              role: 'system',
              content: 'Given conversation context, rewrite the fact as a single specific self-contained sentence (15-80 words). Preserve exact names, numbers, technologies. No preamble, no quotes — just the sentence.',
            },
            {
              role: 'user',
              content: `<context>${(args.context as string).slice(0, 800)}</context>\n<fact>${storedText}</fact>\nRewritten:`,
            },
          ],
          max_tokens: 120,
          temperature: 0,
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500)),
      ]) as any;
      const enriched = aiText(enrichResult).trim();
      if (enriched && enriched.length > 20 && enriched.length < 300) { storedText = enriched; }
    } catch {}
  }
  // Quality gate AFTER enrichment: enriched text is a clean sentence and passes; raw
  // chat-filler that wasn't enriched (no context passed) gets dropped here.
  if (isLowSignalText(storedText)) { return `SKIP: low-signal or chat-filler text`; }
  const mu = await embed(storedText, env);
  const { domain, confident } = await classifyDomainForStore(storedText, env, mu);
  const { clusterId, isNew: isNewCluster } = await assignMicroCluster(mu, env);
  const { memory_type, emotional_intensity: inferred } = inferTypeAndIntensity(storedText);
  const emotional_intensity = Math.max(args.emotional_intensity ?? 0.0, inferred);
  const { action, id, conflict_candidates } = await storeMemory(
    storedText, memory_type, domain, emotional_intensity, env, mu, args.project ?? 'default', clusterId
  );
  if (action === 'spawned') {
    if (shouldUpdateCentroid(confident, memory_type)) { await updateDomainCentroid(domain, mu, env, ctx).catch(() => {}); }
    await commitMicroClusterAssignment(clusterId, isNewCluster, mu, env).catch(() => {});
  }
  let out = `${action.toUpperCase()}: '${storedText.slice(0, 60)}' -> (${domain}/${memory_type}, id=${id.slice(0, 8)})`;
  if (conflict_candidates?.length) {
    out += `\nconflict_candidates: ${JSON.stringify(conflict_candidates)}`;
  }
  return out;
}

/**
 * memory_store_decision: Use instead of memory_store/memory_auto_store whenever a user makes or has made an explicit choice between options — store a structured decision trail: what was
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleStoreDecision(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Fix #8: guard required field before .trim()
  if (!args.decision || typeof args.decision !== 'string') {
    return "ERROR: 'decision' field is required and must be a non-empty string";
  }
  const decision = args.decision.trim();
  if (!decision) { return "ERROR: 'decision' must not be blank"; }

  const parts = [`Decision: ${decision}`];
  // Fix #9: trim before truthiness check so whitespace-only values are skipped
  for (const [label, key] of [['Context', 'context'], ['Alternatives considered', 'alternatives'], ['Outcome', 'outcome']] as const) {
    const raw = typeof args[key] === 'string' ? (args[key] as string).trim() : '';
    const val = raw ? unwrapParamBleed(raw, args as Record<string, unknown>) : '';
    if (val) { parts.push(`${label}: ${val}`); }
  }
  const text = parts.join(' | ');
  const mu = await embed(text, env);
  // Fix #5: fallback to 'general' if classification fails
  const { domain, confident } = (typeof args.domain === 'string' && args.domain.trim())
    ? { domain: args.domain.trim(), confident: false }
    : await classifyDomainForStore(text, env, mu).catch(() => ({ domain: 'general', confident: false }));
  // cluster_id is independent of any caller-supplied domain override — always assign.
  const { clusterId, isNew: isNewCluster } = await assignMicroCluster(mu, env);
  // Fix #7: nudge centroid when auto-classifying (matches memory_auto_store pattern)
  const { action, id, conflict_candidates } = await storeMemory(
    text, 'decision', domain, 0.6, env, mu, args.project ?? 'default', clusterId
  );
  if (action === 'spawned') {
    if (shouldUpdateCentroid(confident, 'decision')) { await updateDomainCentroid(domain, mu, env, ctx).catch(() => {}); }
    await commitMicroClusterAssignment(clusterId, isNewCluster, mu, env).catch(() => {});
  }
  // Fix #4: surface conflict_candidates like sibling store handlers
  let out = `${action.toUpperCase()}: '${text.slice(0, 80)}' -> (${domain}/decision, id=${id.slice(0, 8)})`;
  if (conflict_candidates?.length) { out += `\nconflict_candidates: ${JSON.stringify(conflict_candidates)}`; }
  return out;
}

/**
 * memory_store_diff: Use instead of memory_store for tool-call-driven facts (code edits, command output) — a quality-gated LLM distills the diff into one memorable sentence rather t
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleStoreDiff(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Build raw context for Llama to interpret
  let diffContext = '';
  if (args.command) {
    const cmd = (args.command as string).slice(0, 200);
    const out = ((args.output as string) ?? '').trim().slice(0, 200);
    diffContext = `Command: ${cmd}${out ? `\nOutput: ${out}` : ''}`;
  } else if (args.file_path || args.new_string) {
    const filePath = (args.file_path as string) ?? '';
    const file = filePath.split('/').pop() ?? 'unknown';
    const projectFromPath = filePath.match(/\/([^/]+)\/(?:src|lib|app)\//)?.[1] ?? '';
    const oldSnip = ((args.old_string as string) ?? '').trim().replace(/\s+/g, ' ').slice(0, 150);
    const newSnip = ((args.new_string as string) ?? '').trim().replace(/\s+/g, ' ').slice(0, 150);
    diffContext = `File: ${projectFromPath ? `${projectFromPath}/` : ''}${file}\nBefore: ${oldSnip}\nAfter: ${newSnip}`;
  }
  if (!diffContext) { return 'SKIP: no diff context provided'; }

  // Semantic entropy gate: skip diffs where old and new are mechanically identical
  // after stripping digits, punctuation, whitespace — catches version bumps, count
  // changes, semicolon fixes, blank line additions that have zero semantic content.
  if (args.old_string != null && args.new_string != null) {
    const strip = (s: string) => s.replace(/[\d\s.,;:'"()[\]{}\-_=+!?@#$%^&*|\\/<>]/g, '').toLowerCase();
    const strippedOld = strip(args.old_string as string);
    const strippedNew = strip(args.new_string as string);
    // Only skip if both sides have content that strips to the same thing —
    // avoids skipping new-file writes where old is genuinely empty
    if (strippedOld === strippedNew && (strippedOld.length > 0 || (args.old_string as string).length > 0)) {
      return 'SKIP: trivial mechanical change (digits/punctuation only)';
    }
  }

  // GLM quality gate: is this diff worth storing as a long-term memory?
  // Replaces hardcoded skip lists — generalizes to any user's workflow.
  // Runs before Llama description to avoid wasting tokens on low-signal diffs.
  // Timeout-guarded (matches memory_auto_store's enrichment call, tools.ts:359) — confirmed
  // live 2026-07-06 that an unguarded GLM call here can run long enough for the Workers
  // runtime itself to cancel the request (observed via `wrangler tail`: status "Canceled"),
  // silently dropping every diff from that call with no response ever returned to the
  // caller. This tool fires on every Bash/Write tool call via the PostToolUse hook, so an
  // unbounded hang here is a live reliability gap, not just a test-only concern.
  let gateResult: any;
  try {
    gateResult = await Promise.race([
      callAI(env, '@cf/zai-org/glm-4.7-flash', {
        messages: [
          {
            role: 'system',
            content: 'You decide if a code change or command is worth storing as a long-term developer memory. Answer ONLY "YES" or "NO". Store YES for: decisions with rationale (why X was chosen over Y), non-trivial logic changes, bug fixes, architecture choices, meaningful command outputs. Store NO for: formatting, imports, trivial edits, read-only commands, test runs with no insight, boilerplate. If a senior engineer could reconstruct this change just by reading the file, answer NO.',
          },
          { role: 'user', content: `<diff>${diffContext}</diff>` },
        ],
        max_tokens: 1024,
        temperature: 0,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('GLM gate timeout')), 12_000)),
    ]) as any;
  } catch {
    // Timeout or AI binding error is an infra failure, not a verdict on the content's
    // worth — skip rather than store unverified content, consistent with this gate's
    // conservative default elsewhere (unclassifiable content falls back to 'general', not
    // a forced guess).
    return 'SKIP: quality gate unavailable (timeout)';
  }
  // GLM-4.7-flash is a thinking model: reasoning goes into reasoning_content,
  // the final answer is in choices[0].message.content (null until reasoning completes).
  // Must use max_tokens >= 1024 so the model can finish reasoning and emit content.
  const rawGate = aiText(gateResult);
  const gateAnswer = rawGate.trim().toUpperCase();
  if (!gateAnswer.startsWith('YES')) { return 'SKIP: low signal (GLM quality gate)'; }

  // Ask Llama to describe the change semantically in one sentence
  // Llama 3.1 8B for diff description — GLM fails on short/minimal diffs (returns {})
  const descResult = await callAI(env, SMALL_MODEL, {
    messages: [
      {
        role: 'system',
        content: 'Summarize this code change or command in ONE factual sentence for a developer memory system. Be specific about what changed and why it matters. Do not start with "I" or "The developer". Under 30 words. Return ONLY the sentence, no JSON, no quotes.',
      },
      { role: 'user', content: `<diff>${diffContext}</diff>` },
    ],
    max_tokens: 60,
  }) as any;

  // `as string` is compile-time only — coerce for real, same crash class as
  // memory_build_entities (Workers AI can return a non-string response shape).
  const description = aiText(descResult).trim();
  if (!description || description.length < 10) { return 'SKIP: model returned empty description'; }

  const mu = await embed(description, env);
  const { domain, confident } = await classifyDomainForStore(description, env, mu);
  const { clusterId, isNew: isNewCluster } = await assignMicroCluster(mu, env);
  const { action, id } = await storeMemory(description, 'episodic', domain, 0, env, mu, args.project ?? 'default', clusterId);
  if (action === 'spawned') {
    if (shouldUpdateCentroid(confident, 'episodic')) { await updateDomainCentroid(domain, mu, env, ctx); }
    await commitMicroClusterAssignment(clusterId, isNewCluster, mu, env).catch(() => {});
  }
  return `${action.toUpperCase()}: '${description.slice(0, 60)}' -> (${domain}/episodic, id=${id.slice(0, 8)})`;
}

/**
 * memory_capture_passive: Use when a user pastes or references structured end-of-session notes (headers like "## Key Learnings:", "## Decisions:", "## Problems Solved:") rather than desc
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleCapturePassive(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const rawText = args.text as string;
  const project = (args.project as string) ?? 'default';

  // Section headers that indicate storable content
  const SECTION_PATTERNS = [
    /^#{1,3}\s*(key\s*learnings?|learnings?)/i,
    /^#{1,3}\s*(decisions?(\s+made)?)/i,
    /^#{1,3}\s*(problems?\s*(solved|fixed|resolved))/i,
    /^#{1,3}\s*(insights?|takeaways?)/i,
    /^#{1,3}\s*(todo|action\s*items?|next\s*steps?)/i,
    /^#{1,3}\s*(context|notes?|summary)/i,
  ];

  // Parse: split into lines, find section headers, collect bullets under them
  const lines = rawText.split('\n');
  const items: { text: string; type: string }[] = [];
  let inSection = false;
  let sectionType = 'episodic';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) { continue; }

    // Check if this line is a matching section header
    if (SECTION_PATTERNS.some(p => p.test(trimmed))) {
      inSection = true;
      // Infer memory type from section name
      if (/preference|style|habit|always|never/i.test(trimmed)) { sectionType = 'procedural'; }
      else if (/belief|value|insight|principle/i.test(trimmed)) { sectionType = 'semantic'; }
      else { sectionType = 'episodic'; }
      continue;
    }

    // Non-matching header resets section context
    if (/^#{1,3}\s/.test(trimmed)) { inSection = false; continue; }

    if (!inSection) { continue; }

    // Collect bullet points and numbered list items
    const bullet = trimmed.replace(/^[-*+•]\s+/, '').replace(/^\d+[.)]\s+/, '').trim();
    if (bullet.length >= 20 && bullet.split(' ').length >= 4) {
      items.push({ text: bullet, type: sectionType });
    }
  }

  if (!items.length) { return 'No storable items found. Use headers like "## Key Learnings:", "## Decisions:", "## Problems Solved:" with bullet points underneath.'; }

  // Embed + classify + store each item
  let stored = 0, skipped = 0;
  const storedMus: Float32Array[] = [];

  const capturedItems = items.slice(0, 20); // cap at 20 per call
  const mus = await batchEmbed(capturedItems.map(i => i.text), env);

  for (let i = 0; i < capturedItems.length; i++) {
    const item = capturedItems[i];
    const mu = mus[i];
    const tooSimilar = storedMus.some(prev => dotProduct(Array.from(mu), Array.from(prev)) > 0.92);
    if (tooSimilar) { skipped++; continue; }

    const { domain, confident } = await classifyDomainForStore(item.text, env, mu);
    const { clusterId, isNew: isNewCluster } = await assignMicroCluster(mu, env);
    const { memory_type: inferred, emotional_intensity } = inferTypeAndIntensity(item.text);
    const memType = item.type !== 'episodic' ? item.type : inferred;
    const { action } = await storeMemory(item.text, memType, domain, emotional_intensity, env, mu, project, clusterId);
    if (action === 'spawned') {
      if (shouldUpdateCentroid(confident, memType)) { await updateDomainCentroid(domain, mu, env, ctx).catch(() => {}); }
      await commitMicroClusterAssignment(clusterId, isNewCluster, mu, env).catch(() => {});
      storedMus.push(mu);
      stored++;
    } else {
      skipped++;
    }
  }

  return `Captured ${stored} memories from structured notes (${skipped} skipped — duplicates or intra-batch similar).`;
}

/**
 * memory_extract_and_store: Extracts memorable facts from a raw session log via LLM and stores each.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleExtractAndStore(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  // Pre-filter: strip file paths, URLs, extensions before Llama sees them
  const rawLog = args.log_text as string;
  const filteredLog = stripInjectedContext(rawLog)
    .split(/\s*\|\s*/)
    .filter(line => {
      const t = line.trim();
      if (t.length < 25) { return false; }
      if (isInjectedSegment(t)) { return false; }
      if (/https?:\/\//.test(t)) { return false; }
      if (/^\/Users|^\/home|^[A-Z]:\\/.test(t)) { return false; }
      if (/\.(csv|jsonl|pdf|png|jpg|jpeg|js|ts|md|json|txt|py|sh|sql|ipynb)\b/i.test(t)) { return false; }
      if (/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}/.test(t)) { return false; }
      return true;
    })
    .join(' | ')
    .slice(0, 60000); // GLM has 131K context — was 4000 for Llama 3.1 8B, now captures full sessions

  interface ExtractedFact { text: string; type?: string }
  let facts: ExtractedFact[] = [];
  let cleanFacts: ExtractedFact[];
  let factMus: Float32Array[];

  // Llama 3.3 70B for extraction — GLM fails on complex multi-object JSON with long prompts.
  // Extraction runs once per session end so cost vs Llama 3.1 8B is negligible.
  //
  // Extraction call AND the batchEmbed call below are both wrapped here (not just
  // extraction) — a QuotaExceededError from either leaves this session's facts nowhere:
  // extraction succeeding but the immediately-following batchEmbed then hitting an
  // exhausted quota would otherwise throw uncaught and discard whatever extraction already
  // produced. Falling back to re-queuing the whole raw log is slightly wasteful (re-extracts
  // facts that may have already embedded successfully in a partial batch) but never lossy —
  // storeMemory's own exact-text/near-duplicate merge logic collapses any re-extracted
  // duplicates against whatever partial set a future retry did land, so the only real cost is
  // one extra LLM call on the retry, not corrupted or missing data.
  try {
    const extraction = await callAI(env, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages: [
        {
          role: 'system',
          content: buildExtractionPrompt(new Date().toISOString().slice(0, 10)),
        },
        { role: 'user', content: `<session_log>${filteredLog}</session_log>` },
      ],
      max_tokens: 800,
      temperature: 0,
    }) as any;

    const raw = aiText(extraction, 'array').trim();
    try {
      const match = raw.match(/\[[\s\S]*\]/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        // Handle both object array and legacy string array
        facts = (Array.isArray(parsed) ? parsed : [])
          .map((f: any) => typeof f === 'string' ? { text: f } : f)
          .filter((f: any) => f && typeof f === 'object' && !Array.isArray(f) && typeof f.text === 'string');
      }
    } catch {}

    if (!facts.length) {
      facts = raw.split('\n')
        .map((l: string) => l.replace(/^[-*\d.)\s]+/, '').trim())
        .filter((l: string) =>
          l.length > 25 &&
          !l.startsWith('{') &&
          !l.startsWith('[') &&
          !/^here are/i.test(l) &&
          !/^extracted/i.test(l) &&
          !/^json/i.test(l)
        )
        .map((t: string) => ({ text: t }));
    }

    // Filter out obvious garbage before embedding
    cleanFacts = facts.slice(0, 12).map(f => ({ ...f, text: stripRelativeAge(f.text ?? '') })).filter(f => {
      const t = (f.text ?? '').trim();
      if (t.length < 20) { return false; }
      if (t.startsWith('{') || t.startsWith('[')) { return false; }
      if (/^here are/i.test(t) || /^extracted/i.test(t)) { return false; }
      if (t.split(' ').length < 4) { return false; }
      if (isJunkFact(t)) { return false; }
      return true;
    });

    factMus = await batchEmbed(cleanFacts.map(f => f.text ?? ''), env);
  } catch (e) {
    if (!(e instanceof QuotaExceededError)) { throw e; }
    await ensurePendingIngestTable(env);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO pending_ingest (id, kind, payload, project, domain, created_at) VALUES (?, 'raw_log', ?, ?, NULL, ?)`
    ).bind(id, rawLog, args.project ?? 'default', Math.floor(Date.now() / 1000)).run();
    return `QUEUED (quota exceeded): raw log queued for extraction on next nightly drain (pending_ingest id=${id.slice(0, 8)})`;
  }

  let stored = 0;
  const storedMus: Float32Array[] = [];  // intra-batch dedup
  const spawnedTexts: string[] = [];

  for (let i = 0; i < cleanFacts.length; i++) {
    const fact = cleanFacts[i];
    const text = fact.text ?? '';
    const mu = factMus[i];

    // Intra-batch dedup: skip if too similar to something already stored this run
    const tooSimilar = storedMus.some(prev => {
      const sim = dotProduct(Array.from(mu), Array.from(prev));
      return sim > 0.92;
    });
    if (tooSimilar) { continue; }

    const { domain, confident } = await classifyDomainForStore(text, env, mu);
    const { clusterId, isNew: isNewCluster } = await assignMicroCluster(mu, env);
    const llmType = fact.type && ['episodic','semantic','procedural'].includes(fact.type)
      ? fact.type : null;
    const { memory_type: inferredType, emotional_intensity } = inferTypeAndIntensity(text);
    const memory_type = llmType ?? inferredType;
    const { action } = await storeMemory(text, memory_type, domain, emotional_intensity, env, mu, args.project ?? 'default', clusterId);
    if (action === 'spawned') {
      if (shouldUpdateCentroid(confident, memory_type)) { await updateDomainCentroid(domain, mu, env, ctx).catch(() => {}); }
      await commitMicroClusterAssignment(clusterId, isNewCluster, mu, env).catch(() => {});
      storedMus.push(mu);
      spawnedTexts.push(text);
      stored++;
    }
  }

  // Session summary — compose from extracted facts, no extra LLM call.
  // Avoids rate limit failures after N domain classification calls.
  // Stored as memory_type='session' so it gets +0.20 retrieval boost and slow decay.
  const summaryText = buildSessionSummary(spawnedTexts, new Date().toISOString().slice(0, 10));
  const summaryKey = `session_summary_last:${args.project ?? 'default'}`;
  if (summaryText && !(await env.KV.get(summaryKey).catch(() => null))) {
    try {
      const summaryMu = await embed(summaryText, env);
      const { domain: summaryDomain } = await classifyDomainForStore(summaryText, env, summaryMu);
      const { clusterId: summaryClusterId, isNew: isNewSummaryCluster } = await assignMicroCluster(summaryMu, env);
      const { action: sAction } = await storeMemory(
        summaryText, 'session', summaryDomain, 0.9, env, summaryMu, args.project ?? 'default', summaryClusterId
      );
      // Window starts only once a summary is actually stored: a failed embed/store must not block the retry.
      await env.KV.put(summaryKey, '1', { expirationTtl: SESSION_SUMMARY_WINDOW_S }).catch(() => {});
      if (sAction === 'spawned') {
        await commitMicroClusterAssignment(summaryClusterId, isNewSummaryCluster, summaryMu, env).catch(() => {});
        stored++;
      }
    } catch {}
  }

  return `Extracted ${facts.length} facts, stored ${stored}.`;
}
