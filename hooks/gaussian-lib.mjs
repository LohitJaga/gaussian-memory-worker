// Shared helpers for the Gaussian Memory Claude Code / Cursor hooks.
// Node port of the logic previously spread across the bash hooks — one codebase,
// no jq/curl/awk/sed/perl/python dependencies, runs the same on
// zsh/bash/WSL/PowerShell/cmd because the harness invokes `node <path>`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const HOME = os.homedir();

// Capture runs over raw shell commands, file writes and transcript text, so a credential
// typed inline would otherwise be persisted verbatim. Every branch keeps the surrounding
// text so the memory stays useful — only the secret itself is replaced. Ordered
// most-specific first; the generic KEY=value rule is last so named providers win.
const SECRET_PATTERNS = [
  [/-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(Authorization|X-Api-Key|X-Auth-Token)(\s*[:=]\s*)["']?[^"'\s]{8,}/gi, '$1$2[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, '[REDACTED]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[REDACTED]'],
  [/\bhf_[A-Za-z0-9]{16,}/g, '[REDACTED]'],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s:@]+@/gi, '$1[REDACTED]@'],
  [/(--(?:password|token|secret|api-?key|access-?key)[=\s]+)["']?[^"'\s]+/gi, '$1[REDACTED]'],
  [/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)[A-Za-z0-9_]*)(\s*=\s*)["']?[^"'\s]+/gi, '$1$2[REDACTED]'],
];

export function redact(text) {
  let out = String(text ?? '');
  for (const [re, sub] of SECRET_PATTERNS) { out = out.replace(re, sub); }
  return out;
}

// Env resolution: prefer real environment (set by a sourced ~/.gaussian-memory-env
// or by Windows user env vars), else read the file directly. Hooks are spawned in a
// non-login shell that does not source profile rc files, and on Windows nothing
// sources it at all — so reading the file ourselves is what makes hooks portable.
export function loadEnv() {
  let worker = process.env.GAUSSIAN_WORKER_URL || '';
  let token = process.env.GAUSSIAN_AUTH_TOKEN || '';
  if (!worker || !token) {
    try {
      const txt = fs.readFileSync(path.join(HOME, '.gaussian-memory-env'), 'utf8');
      for (const line of txt.split('\n')) {
        const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!m) { continue; }
        const val = m[2].replace(/^["']|["']$/g, '');
        if (m[1] === 'GAUSSIAN_WORKER_URL' && !worker) { worker = val; }
        if (m[1] === 'GAUSSIAN_AUTH_TOKEN' && !token) { token = val; }
      }
    } catch { /* no env file — caller handles empty worker */ }
  }
  return { worker, token };
}

export async function readStdin() {
  const chunks = [];
  try { for await (const c of process.stdin) { chunks.push(c);  }} catch { /* no stdin */ }
  return Buffer.concat(chunks).toString('utf8');
}

// Project = git-root basename, lowercased, spaces/underscores → hyphens. git returns
// forward-slash paths on every platform, so posix basename is correct on Windows too.
// Outside git: ~/.claude/gaussian-projects.json ({"<abs path or path suffix>": "name"}, longest
// match wins) as an explicit opt-in, else 'default'.
const projectSlug = (name) => name.toLowerCase().replace(/[ _]/g, '-');
export function detectProject(cwd = process.cwd(), home = HOME) {
  try {
    const root = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (root) { return projectSlug(path.posix.basename(root)); }
  } catch { /* not a git repo */ }
  const norm = (p) => {
    const n = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? n.toLowerCase() : n;
  };
  const dir = norm(path.resolve(cwd));
  try {
    const map = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'gaussian-projects.json'), 'utf8'));
    let best = '';
    let bestLen = 0;
    for (const [key, name] of Object.entries(map)) {
      const k = norm(key);
      if (!k || typeof name !== 'string' || !name.trim()) { continue; }
      if ((dir === k || dir.endsWith(k.startsWith('/') ? k : `/${k}`)) && k.length > bestLen) { best = name.trim(); bestLen = k.length; }
    }
    if (best) { return best; }
  } catch { /* no map file */ }
  return 'default';
}

// UserPromptSubmit query plan. Q1 is the prompt match; Q2/Q3 are ambient (project + the prompt's
// content words, project + the previous reply's content words) and are null when the project is
// 'default' or the prompt carries no content words. No synthetic filler words: "recent context
// decisions" etc. matched meta memories word for word.
const QUERY_STOPWORDS = new Set(('this that what with have from just then them they there their will would could should '
  + 'about okay yeah sure please thanks thank like make does done also into your here more some been were when which '
  + "these those want need lets it's that's what's don't can't doesn't didn't isn't i'm you're where while "
  + 'again still very really much many only even well same other each over than know think good fine look give take').split(' '));
const contentWords = (text) => String(text || '').toLowerCase().split(/\s+/)
  .map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
  .filter(w => w.length > 3 && /\p{L}/u.test(w) && !QUERY_STOPWORDS.has(w));
export function buildQueries(prompt, project, prevTurn = '') {
  const words = prompt.split(/\s+/).filter(w => w.length > 3).slice(-6);
  const promptWords = words.join(' ');
  let q1;
  if (prompt.length < 25) {
    const short = promptWords || prompt.trim();
    q1 = project === 'default' ? short : `${project} ${short}`;
  } else {
    q1 = prompt;
  }
  const content = contentWords(prompt).slice(-6);
  if (project === 'default' || !content.length) { return { q1, q2: null, q3: null }; }
  const prev = contentWords(prevTurn).slice(-6);
  return {
    q1,
    q2: `${project} ${content.join(' ')}`,
    q3: prev.length ? `${project} ${prev.join(' ')}` : null,
  };
}

// Merge retrieve results: the prompt's own matches first, in rank order, then at most one line from
// each ambient result, only when it scores >= 0.9x the best Q1 line (none when Q1 found nothing).
const scoreOf = (l) => { const m = l.match(/^\[([0-9.]+)\]/); return m ? parseFloat(m[1]) : 0; };
export function mergeResults(r1, ambient = []) {
  // A result line starts with its score and project, e.g. "[1.23] (project ...". Identity-domain
  // lines are dropped (CLAUDE.md owns identity); score gate 0.70.
  const isResult = (l) => /^\[[0-9]+\.[0-9]+\] \(/.test(l) && !/\(identity[ /]/.test(l) && scoreOf(l) >= 0.70;
  const linesOf = (r) => (r || '').split('\n').filter(isResult).sort((a, b) => scoreOf(b) - scoreOf(a));
  // Near-dup key: memory text after the confidence marker (● ◑ ○), first 80 chars. The id token
  // (include_ids) is removed first, so two copies of one text still collapse.
  const textKey = (l) => { const s = splitIdToken(l).line; const m = s.match(/[●◑○]\s(.*)/); return m ? m[1].slice(0, 80) : s; };
  const seen = new Set();
  const take = (l) => { const k = textKey(l); if (seen.has(k)) { return false;  }seen.add(k); return true; };
  const merged = linesOf(r1).filter(take);
  const floor = merged.length ? 0.9 * scoreOf(merged[0]) : Infinity;
  for (const r of ambient) {
    const pick = linesOf(r).find(l => scoreOf(l) >= floor && !seen.has(textKey(l)));
    if (pick) { take(pick); merged.push(pick); }
  }
  return merged;
}

// One MCP tools/call over HTTP. Returns { ok, text }: ok is false on any error
// (network, non-2xx, JSON-RPC error) — mirrors the bash `curl -sf` success check.
export async function callToolStatus(worker, token, name, args, timeoutMs = 5000, id = 1) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(worker, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      signal: ac.signal,
    });
    if (!res.ok) { return { ok: false, text: '' }; }
    const json = await res.json();
    if (json.error) { return { ok: false, text: '' }; }
    return { ok: true, text: json?.result?.content?.[0]?.text || '' };
  } catch {
    return { ok: false, text: '' };
  } finally {
    clearTimeout(timer);
  }
}

// Convenience wrapper for callers that only want the content text ('' on any error).
export async function callTool(worker, token, name, args, timeoutMs = 5000, id = 1) {
  return (await callToolStatus(worker, token, name, args, timeoutMs, id)).text;
}

export const MIN_NEW_CHARS = 4000;

// Session-end extraction shared by the Claude Code Stop hook and the Cursor sessionEnd
// hook. Per-session atomic mkdir lock (with 2-min stale recovery), byte-offset delta so
// only newly-appended transcript content is sent, and the offset is committed only after
// a successful POST so a failed batch is retried next run.
export async function sessionStore({ input, stateDir, worker, token, sessionKeys, syncClaudeMd }) {
  let data = {};
  try { data = JSON.parse(input); } catch { return; }
  let sessionId = '';
  for (const k of sessionKeys) { if (data[k]) { sessionId = data[k]; break; } }
  if (!sessionId) { return; }

  try { fs.mkdirSync(stateDir, { recursive: true }); } catch { return; }

  const lockDir = path.join(stateDir, `lock_${sessionId}`);
  let acquired = false;
  try { fs.mkdirSync(lockDir); acquired = true; } catch {
    // Stale-lock recovery: a killed run can strand the lock; reclaim after 2 minutes.
    try {
      if (Date.now() - fs.statSync(lockDir).mtimeMs > 120000) {
        try { fs.rmdirSync(lockDir); } catch { /* raced */ }
        try { fs.mkdirSync(lockDir); acquired = true; } catch { /* raced */ }
      }
    } catch { /* lock vanished */ }
  }
  if (!acquired) { return; }

  try {
    // The session's own cwd when the payload carries one: a Codex catch-up sweep stores
    // earlier sessions from wherever the new session started.
    const project = detectProject(data.cwd || undefined);
    const transcriptPath = data.transcript_path || '';
    if (!transcriptPath || !fs.existsSync(transcriptPath)) { return; }

    const offsetFile = path.join(stateDir, `offset_${sessionId}`);
    const fileSize = fs.statSync(transcriptPath).size;
    let lastOffset = 0;
    try { const v = parseInt(String(fs.readFileSync(offsetFile, 'utf8')).trim(), 10); if (Number.isFinite(v)) { lastOffset = v;  }} catch { /* no offset yet */ }
    if (lastOffset > fileSize) { lastOffset = 0; // transcript rotated/shrank
}
    // Gate on parsed user/assistant text, not raw bytes: tool output grows the transcript by
    // kilobytes per turn and used to trigger an extraction (and session summary) every Stop.
    // Raw bytes always exceed parsed chars, so the byte check is only a cheap pre-filter.
    if (fileSize < lastOffset + MIN_NEW_CHARS) { return; }

    const fullLog = parseTranscript(transcriptPath, lastOffset);
    if (!fullLog || fullLog.length < MIN_NEW_CHARS) { return; }
    const log = tailTurns(fullLog, 30000);

    // Extraction is an LLM pass over up to 30k chars and routinely takes ~20s; a shorter
    // timeout aborts the request, so the offset is never committed and nothing is stored.
    const { ok } = await callToolStatus(worker, token, 'memory_extract_and_store', { log_text: log, project }, 60000, 99);
    if (ok) { fs.writeFileSync(offsetFile, String(fileSize)); }

    if (syncClaudeMd) {
      const claudeMd = path.join(HOME, '.claude', 'CLAUDE.md');
      try {
        if (fs.existsSync(claudeMd) && fs.statSync(claudeMd).size > 0) {
          await callToolStatus(worker, token, 'identity_profile_set',
            { content: fs.readFileSync(claudeMd, 'utf8') }, 10000, 100);
        }
      } catch { /* CLAUDE.md sync is best-effort */ }
    }
  } finally {
    try { fs.rmdirSync(lockDir); } catch { /* already removed */ }
  }
}

// Last `max` chars of a ' | '-joined log, starting at a turn label so the server never sees a
// half turn (a leading fragment can't be matched against its label).
export function tailTurns(log, max) {
  if (log.length <= max) { return log; }
  const tail = log.slice(-max);
  const i = tail.search(/\[(User|Assistant)\]:/);
  return i > 0 ? tail.slice(i) : tail;
}

// Byte-offset delta parse of a JSONL transcript. Returns ' | '-joined turns of
// meaningful text, filtering agent bookkeeping, long code blocks, and bare paths.
// Handles Claude Code (role under .message), Cursor (role at top level), and Codex
// (response_item payloads with input_text/output_text parts).
export function parseTranscript(transcriptPath, offset) {
  let slice;
  try {
    const buf = fs.readFileSync(transcriptPath);
    slice = buf.subarray(Math.min(offset, buf.length)).toString('utf8');
  } catch {
    return '';
  }
  const out = [];
  const skipHead = /^(SPAWNED|MERGED|SKIP|ERROR|Extracted \d)/;
  const barePath = /^\/(?:Users|home)\/\S*$/;
  const bareFile = /^\S+\.(csv|jsonl|pdf|png|ts|py|sh|json)$/;
  const codexInjected = /^(<(environment_context|user_instructions|user_shell_command|turn_aborted)>|# AGENTS\.md instructions)/;
  // Hook-injected memory blocks and harness reminders: re-extracting them stored copies of
  // already-stored memories (with drifting relative ages) as new facts. Only the injected span is
  // removed (reminder blocks, header lines, memory lines); the rest of the message is kept.
  const reminder = /<system-reminder>[\s\S]*?(<\/system-reminder>|$)/g;
  const headerLine = /^(UserPromptSubmit hook additional context\b|Current time:|Relevant session context(\s*\([^)]*\))?\s*:?\s*$)/;
  const memoryLine = /^\[\d+\.\d+\] \(/;
  const clean = (text) => text.replace(reminder, '').split('\n')
    .filter(l => !memoryLine.test(l.trim()) && !headerLine.test(l.trim())).join('\n').trim();
  for (const line of slice.split('\n')) {
    if (out.length >= 300) { break; }
    if (!line.trim()) { continue; }
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    // Codex: only real user/assistant messages; developer/system turns are harness
    // instructions (hook output lands there too), and some user turns are injected
    // context blocks (environment_context, AGENTS.md) rather than something typed.
    let codex = false;
    if (e.type === 'response_item') {
      const p = e.payload || {};
      if (p.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant')) { continue; }
      e = { role: p.role, message: { content: p.content } };
      codex = true;
    } else if (e.type && e.payload) {
      continue; // other Codex rollout records (session_meta, event_msg, turn_context, ...)
    } else if (e.type !== undefined && ((e.type !== 'user' && e.type !== 'assistant') || e.isMeta)) {
      continue; // Claude Code bookkeeping: api-request-blob, attachment, system, meta user turns
    }
    const role = e.role || (e.message?.role) || '';
    if (role !== 'user' && role !== 'assistant') { continue; }
    const label = role === 'user' ? 'User' : 'Assistant';
    const raw = e.message?.content ?? '';
    const content = typeof raw === 'string' ? clean(raw) : raw;
    if (typeof content === 'string') {
      if (content.length > 25 && content !== '[REDACTED]') { out.push(`[${label}]: ${redact(content).slice(0, 300)}`); }
    } else if (Array.isArray(content)) {
      for (const c of content) {
        if (!c || typeof c !== 'object' || !['text', 'input_text', 'output_text'].includes(c.type)) { continue; }
        const text = clean((c.text || '').trim());
        if (text.length < 25 || text === '[REDACTED]') { continue; }
        if (codex && role === 'user' && codexInjected.test(text)) { continue; }
        if (skipHead.test(text)) { continue; }
        if (text.startsWith('```') && (text.split('\n').length - 1) > 3) { continue; }
        if (barePath.test(text)) { continue; }
        if (bareFile.test(text)) { continue; }
        out.push(`[${label}]: ${redact(text).slice(0, 400)}`);
      }
    }
  }
  return out.join(' | ');
}

// ── Reinforce-on-use (2026-11-24) ─────────────────────────────────────────────
// The retrieve hook asks memory_retrieve for include_ids, strips the id tokens before injecting,
// and saves {id, text} per injected memory. The Stop hook scores each one against the assistant's
// reply (usedBy) and sends the used ids to memory_mark_used. Every step fails silently: a hook
// must never break the session.

// " ⟨id:<uuid>⟩" at the end of a memory_retrieve line (include_ids=true). Anchored to the end of
// the line: a memory whose own text contains "⟨id:...⟩" keeps that text and is not mis-attributed.
const ID_TOKEN = /\s*⟨id:([^⟩\s]+)⟩\s*$/;
const ID_TOKEN_ALL = /[ \t]*⟨id:[^⟩\s]+⟩[ \t]*$/gm;

/**
 * Splits a memory_retrieve result line into the line without its id token and the id.
 * line: one output line. Returns { line, id } with id '' when the line has no token.
 */
export function splitIdToken(line) {
  const m = String(line).match(ID_TOKEN);
  return { line: m ? String(line).slice(0, m.index) : String(line), id: m ? m[1] : '' };
}

/** Removes the trailing id token from every line of injected text, so the model never sees memory ids. */
export function stripIdTokens(text) {
  return String(text).replace(ID_TOKEN_ALL, '');
}

// memory_retrieve line prefix: "[score] (domain marks/type)", optional " ~" (activated), optional
// relative age, optional confidence marker (● ◑ ○; absent when sigma is unknown).
const RESULT_PREFIX = /^\[[0-9.]+\] \([^)]*\)(?: ~)?(?: \d+(?:m|h|d|w|mo|y) ago)?(?: [●◑○])?\s*/;

/**
 * The memory's own text from a result line: the line minus its prefix (score, domain/type, age,
 * confidence marker), its id token, and the [SUPERSEDED] / [CONTRADICTED — re-evaluate] flag
 * retrieval prepends.
 */
export function memoryTextOf(line) {
  const text = splitIdToken(line).line.replace(RESULT_PREFIX, '');
  return text.replace(/^\[(SUPERSEDED|CONTRADICTED[^\]]*)\]\s*/, '').trim();
}

// Words of 4+ letters that carry no topic: English function words plus this corpus's own
// boilerplate (the user's name, "memory"/"session", months and weekdays from stored timestamps).
// Without the corpus words nearly every memory would "share" tokens with every reply.
const USED_STOPWORDS = new Set(('that this with from have were been will would could should about after before '
  + 'their there they them then than what when where which while into onto over under also just only more most '
  + 'some such each very like used using uses make made does done doing said says because being other these '
  + 'those your yours here both between through during without within again still even much many well same '
  + 'want wants need needs know think good fine look give take time first last next back work worked working '
  + "sure okay yeah thanks please really thing things lets it's that's don't can't didn't isn't "
  + 'lohit claude memory memories session sessions context recent decisions decided chose prefers user users '
  + 'project today yesterday week month year years days ago now new old '
  // Extractor boilerplate: the verbs stored facts open with ("Planned to ...", "Built ...",
  // "Identified ...") and filler adverbs. Short facts otherwise passed on these alone.
  + 'planned plan plans built identified determined adjusted updated changed allocated selected scheduled '
  + 'switched started finished completed created added discussed mentioned noted asked remaining mostly '
  + 'monday tuesday wednesday thursday friday saturday sunday january february march april june july august '
  + 'september october november december').split(/\s+/));
const WORD = /[\p{L}\p{N}]+(?:['.\-+#][\p{L}\p{N}]+)*/gu;
const words = (text) => String(text || '').match(WORD) ?? [];

// Relative ages the formatter or the extractor wrote into a memory ("4h ago", "about 2 days ago",
// "~3 weeks ago"). They say when, not what, and match any reply that mentions a duration.
const RELATIVE_AGE = /(?:\b(?:about|around|roughly)\s+|~\s*)?\b\d+\s*(?:m|h|d|w|mo|y|mins?|minutes?|hrs?|hours?|days?|weeks?|months?|years?)\s+ago\b/giu;
export function stripRelativeAges(text) {
  return String(text || '').replace(RELATIVE_AGE, ' ');
}

// Numbers and number-like tokens (3, 417, 1:30 -> "1" "30", 2026-10-25, 4.1, v1.0.0, 5pm, 90-minute)
// recur across unrelated text (times, course numbers, counts), so they never count.
const NUMBER_LIKE = /^v?\d/i;

// Used thresholds: at least USED_MIN_SHARED distinctive tokens in common that the user's prompt did
// not contain, AND that is at least USED_MIN_SHARE of the memory's distinctive tokens; or a
// USED_PHRASE_WORDS-word phrase of the memory copied into the reply and not taken from the prompt.
export const USED_MIN_SHARED = 3;
export const USED_MIN_SHARE = 0.3;
export const USED_PHRASE_WORDS = 6;

/**
 * The tokens that identify a memory's content: lowercased words of 4+ characters that are not
 * stopwords and not number-like, after relative ages ("4 hours ago") are removed.
 */
export function distinctiveTokens(text) {
  const out = new Set();
  for (const w of words(stripRelativeAges(text))) {
    const lower = w.toLowerCase();
    if (lower.length >= 4 && !NUMBER_LIKE.test(lower) && !USED_STOPWORDS.has(lower)) { out.add(lower); }
  }
  return out;
}

/**
 * Whether a reply used a memory. Either: the reply shares >= USED_MIN_SHARED of the memory's
 * distinctive tokens that are not also in the user's prompt, and those are >= USED_MIN_SHARE of
 * the memory's distinctive tokens; or the reply contains a USED_PHRASE_WORDS-word phrase of the
 * memory verbatim (case and punctuation ignored) that the prompt does not contain. A word the user
 * typed shows up in the reply whether or not the memory helped, so it is no evidence of use.
 * memoryText: the stored memory text. replyText: the assistant's reply for the turn.
 * promptText: the user's prompt for the turn ('' when unknown).
 */
export function usedBy(memoryText, replyText, promptText = '') {
  const mem = distinctiveTokens(memoryText);
  const replyWords = words(replyText).map(w => w.toLowerCase());
  if (!mem.size || !replyWords.length) { return false; }
  const replySet = new Set(replyWords);
  const promptWords = words(promptText).map(w => w.toLowerCase());
  const promptSet = new Set(promptWords);
  let shared = 0;
  for (const t of mem) {
    if (replySet.has(t) && !promptSet.has(t)) { shared++; }
  }
  if (shared >= USED_MIN_SHARED && shared / mem.size >= USED_MIN_SHARE) { return true; }
  const memWords = words(stripRelativeAges(memoryText)).map(w => w.toLowerCase());
  if (memWords.length < USED_PHRASE_WORDS) { return false; }
  const replyJoined = ` ${replyWords.join(' ')} `;
  const promptJoined = ` ${promptWords.join(' ')} `;
  for (let i = 0; i + USED_PHRASE_WORDS <= memWords.length; i++) {
    const run = memWords.slice(i, i + USED_PHRASE_WORDS);
    // A run of numbers and function words ("5 1 2 and 1 4") is no evidence either.
    if (!run.some(w => mem.has(w))) { continue; }
    const phrase = ` ${run.join(' ')} `;
    if (replyJoined.includes(phrase) && !promptJoined.includes(phrase)) { return true; }
  }
  return false;
}

/** Path of the per-session injected-memory file; the session id is sanitized for the file system. */
export function injectedStatePath(stateDir, sessionId) {
  return path.join(stateDir, `injected_${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

// Prompt text kept in the state file for usedBy (words the user typed are no evidence of use).
const STATE_PROMPT_CHARS = 20000;

/**
 * Saves the memories injected for this prompt (overwrites the previous prompt's file), with the
 * prompt text so the Stop hook can ignore words the reply took from the prompt. With no items the
 * file is removed, so an older prompt's set is never scored against a newer reply.
 * Returns true when written. Errors are swallowed.
 */
export function saveInjected(stateDir, sessionId, project, items, prompt = '') {
  try {
    const file = injectedStatePath(stateDir, sessionId);
    if (!items.length) {
      fs.rmSync(file, { force: true });
      return false;
    }
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ session_id: sessionId, ts: Date.now(), project, prompt: String(prompt).slice(0, STATE_PROMPT_CHARS), items }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes injected_*.json state files older than maxAgeMs (a session that ended without a Stop
 * leaves its file behind). Best-effort: errors are swallowed. Returns the number removed.
 */
export function cleanupInjectedState(stateDir, maxAgeMs = 24 * 3600 * 1000, now = Date.now()) {
  let removed = 0;
  try {
    for (const f of fs.readdirSync(stateDir)) {
      if (!/^injected_.*\.json$/.test(f)) { continue; }
      try {
        const file = path.join(stateDir, f);
        if (now - fs.statSync(file).mtimeMs > maxAgeMs) {
          fs.rmSync(file, { force: true });
          removed++;
        }
      } catch { /* raced with another hook */ }
    }
  } catch { /* no state dir yet */ }
  return removed;
}

// A real typed prompt starts a turn; tool results, meta records, sub-agent records and background
// task notifications (user-role records Claude Code writes when a background task finishes) do not.
export function isPromptRecord(o) {
  if (o?.type === 'user' && !o.isMeta && !o.isSidechain) {
    const c = o.message?.content;
    const text = typeof c === 'string' ? c
      : Array.isArray(c) ? c.filter(b => b?.type === 'text').map(b => b.text || '').join('\n') : '';
    if (text.trimStart().startsWith('<task-notification>')) { return false; }
    if (typeof c === 'string') { return c.trim().length > 0; }
    return Array.isArray(c) && c.some(b => b?.type === 'text') && !c.some(b => b?.type === 'tool_result');
  }
  return o?.type === 'response_item' && o.payload?.type === 'message' && o.payload?.role === 'user';
}

export function assistantText(o) {
  const blocks = o?.type === 'assistant' && !o.isSidechain ? o.message?.content
    : o?.type === 'response_item' && o.payload?.role === 'assistant' ? o.payload.content : null;
  if (!Array.isArray(blocks)) { return ''; }
  return blocks.filter(b => b?.type === 'text' || b?.type === 'output_text').map(b => b.text || '').join('\n').trim();
}

/**
 * All assistant text since the last typed prompt (the reply for the turn that just ended), read
 * from the transcript's last maxBytes. Handles Claude Code and Codex rollout lines. '' on error.
 */
export function lastTurnAssistantText(file, maxBytes = 4 * 1024 * 1024) {
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
    let parts = [];
    for (const line of buf.toString('utf8').split('\n')) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (isPromptRecord(o)) {
        parts = [];
        continue;
      }
      const t = assistantText(o);
      if (t) { parts.push(t); }
    }
    return parts.join('\n');
  } catch {
    return '';
  }
}

// Retries for a reply not yet flushed to the transcript when Stop fires: 4 x 750 ms = 3 s max.
const REPLY_READ_RETRIES = 4;
const REPLY_READ_RETRY_MS = 750;
// How much of the final message's end must appear in the transcript text to count as present.
const FINAL_MATCH_CHARS = 200;

/**
 * Stop-hook step: scores the memories injected for this session's last prompt against the reply
 * and calls memory_mark_used with the used ids (deduplicated, at most 50). The state file is
 * removed afterwards so a later Stop can't count the same injection again.
 * Returns the ids sent (for tests), or [] when nothing was sent. Never throws.
 */
export async function markUsedFromState({ input, stateDir, worker, token, timeoutMs = 5000, log = () => {} }) {
  let file = '';
  try {
    const data = JSON.parse(input);
    if (!data.session_id) { log({ result: 'no-session' }); return []; }
    file = injectedStatePath(stateDir, data.session_id);
    if (!fs.existsSync(file)) { log({ session: data.session_id, result: 'no-state' }); return []; }
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    // With a transcript, its last turn is the reply; an empty turn skips scoring rather than falling
    // back to last_assistant_message, which may be an earlier turn's text. Stop can fire before the
    // final assistant message is flushed to the transcript (logged 2026-11-25: replyChars 0 on a turn
    // that had a reply), so an empty read is retried a few times before giving up.
    // A turn that wrote text, ran tools, then answered can also be read with only its earlier text
    // (logged 2026-11-25: 288 chars read vs a 1,103-char final message). Stop's own
    // last_assistant_message is that final message, so it's appended when the transcript doesn't
    // have it yet, but only for a turn that wrote some text (otherwise it may be an earlier turn's).
    const lastMsg = typeof data.last_assistant_message === 'string' ? data.last_assistant_message.trim() : '';
    const hasFinal = (text) => !lastMsg || text.includes(lastMsg.slice(-FINAL_MATCH_CHARS));
    let reply = '';
    let retries = 0;
    if (data.transcript_path) {
      reply = lastTurnAssistantText(data.transcript_path);
      while ((!reply || !hasFinal(reply)) && retries < REPLY_READ_RETRIES) {
        await new Promise(res => setTimeout(res, REPLY_READ_RETRY_MS));
        retries++;
        reply = lastTurnAssistantText(data.transcript_path);
      }
      if (reply && !hasFinal(reply)) { reply = `${reply}\n${lastMsg}`; }
    } else if (lastMsg) {
      reply = lastMsg;
    }
    const lastMsgChars = lastMsg ? lastMsg.length : -1;
    const base = { session: data.session_id, items: Array.isArray(state.items) ? state.items.length : 0, replyChars: reply.length, retries, lastMsgChars };
    if (!reply || !Array.isArray(state.items)) { log({ ...base, result: 'no-reply' }); return []; }
    const prompt = typeof state.prompt === 'string' ? state.prompt : '';
    const ids = [...new Set(state.items.filter(it => it?.id && usedBy(it.text, reply, prompt)).map(it => it.id))].slice(0, 50);
    if (!ids.length) { log({ ...base, result: 'none-used' }); return []; }
    const project = state.project && state.project !== 'default' ? { project: state.project } : {};
    const res = await callToolStatus(worker, token, 'memory_mark_used', { ids, ...project }, timeoutMs, 98);
    log({ ...base, result: res.ok ? 'marked' : 'call-failed', ids, worker: res.text.slice(0, 80) });
    return ids;
  } catch (err) {
    log({ result: 'error', error: String(err).slice(0, 120) });
    return [];
  } finally {
    if (file) {
      try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
    }
  }
}
