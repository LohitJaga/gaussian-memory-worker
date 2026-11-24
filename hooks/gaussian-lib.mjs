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
  // Near-dup key: memory text after the confidence marker (● ◑ ○), first 80 chars.
  const textKey = (l) => { const m = l.match(/[●◑○]\s(.*)/); return m ? m[1].slice(0, 80) : l; };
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
