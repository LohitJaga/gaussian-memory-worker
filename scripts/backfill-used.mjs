#!/usr/bin/env node
// Backfill the usage columns (used_count, last_used, usage_known_since) from past Claude Code
// transcripts. DRY RUN by default: it only reads transcripts and runs SELECTs on D1.
//
// For each typed prompt: the memories the retrieve hook injected (attachment records of type
// hook_additional_context) -> the assistant's reply for that turn -> usedBy() from the hook lib,
// the same scorer the live Stop hook uses. Injected lines are mapped back to memory ids by exact
// text, then by normalizeForExactMatch equality, against every row of production D1 (paged SELECT).
//
// Usage:
//   node scripts/backfill-used.mjs [--projects-dir DIR] [--worker-dir DIR] [--out DIR] [--apply]
//     --projects-dir  Claude Code transcripts root (default ~/.claude/projects; reads DIR/*/*.jsonl)
//     --worker-dir    directory whose wrangler.toml binds the production D1 (default ../gaussian-memory-worker)
//     --out           output directory (default scripts/out)
//     --apply         also write backfill_used_apply.sql (UPDATE statements). It is NOT executed.
//     --until ISO     ignore turns after this time (default: now, when the script runs)
//
// ORDER MATTERS: generate (and apply) this BEFORE the new hooks are installed. Turns after --until
// are never counted, and the generated UPDATEs only touch rows whose usage_known_since is still
// NULL, so a row the live Stop hook has already marked is skipped entirely: a turn can never be
// counted both live and by the backfill.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assistantText, isPromptRecord, memoryTextOf, usedBy } from '../hooks/gaussian-lib.mjs';

// Same window as MARK_USED_WINDOW_S in src/usage.ts: two uses of one memory within 10 minutes
// count once, as they would live.
export const MARK_WINDOW_S = 600;
const MEMORY_LINE = /^\[\d+\.\d+\] \(/;
const D1_PAGE = 3000;

// Copy of normalizeForExactMatch + FORMATTER_AGE (src/storage.ts, src/junk.ts); this plain-Node
// script can't import the worker's TypeScript. scripts/backfill-used.test.ts checks they agree.
const FORMATTER_AGE = /\s*(?:\b(?:about|around|roughly)\s+|~\s*)?\b\d+(?:m|h|d|w|mo|y) ago\b(?:\s*[●◑○])?|\s*(?:\b(?:about|around|roughly)\s+|~\s*)?\b\d+ (?:minutes?|hours?|days?|weeks?|months?|years?) ago\s*[●◑○]/gi;
export function normalizeForExactMatch(s) {
  return s.normalize('NFC').toLowerCase()
    .replace(FORMATTER_AGE, ' ')
    .replace(/[^\p{L}\p{M}\p{N}+#./\-\s]/gu, '')
    .split(/\s+/)
    .map(w => w.replace(/[./-]+$/, ''))
    .filter(Boolean)
    .join(' ');
}

/** Memory lines a UserPromptSubmit hook injected, from one transcript record ([] for any other record). */
export function injectedLinesOf(o) {
  if (o?.type !== 'attachment' || o.isSidechain || o.attachment?.type !== 'hook_additional_context') { return []; }
  if (o.attachment.hookEvent && o.attachment.hookEvent !== 'UserPromptSubmit') { return []; }
  const content = Array.isArray(o.attachment.content) ? o.attachment.content.join('\n') : String(o.attachment.content ?? '');
  return content.split('\n').filter(l => MEMORY_LINE.test(l));
}

/** The typed text of a prompt record (Claude Code or Codex), '' for anything else. */
export function promptTextOf(o) {
  const c = o?.type === 'response_item' ? o.payload?.content : o?.message?.content;
  if (typeof c === 'string') { return c; }
  return Array.isArray(c) ? c.filter(b => b?.type === 'text' || b?.type === 'input_text').map(b => b.text || '').join('\n') : '';
}

/**
 * Streams one transcript and returns its turns: { ts (unix s), items: [{ text, used }] } for each
 * typed prompt that had injected memories, plus the earliest record timestamp and prompt count.
 * Each item is scored with usedBy(text, reply, prompt), as the live Stop hook does.
 */
export async function scanTranscript(file) {
  const turns = [];
  let minTs = Infinity;
  let prompts = 0;
  let current = null;
  const flush = () => {
    if (current?.injected.length) {
      const reply = current.reply.join('\n');
      const texts = [...new Set(current.injected.map(memoryTextOf).filter(Boolean))];
      turns.push({ ts: current.ts, items: texts.map(text => ({ text, used: Boolean(reply) && usedBy(text, reply, current.prompt) })) });
    }
  };
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = o.timestamp ? Math.floor(Date.parse(o.timestamp) / 1000) : NaN;
    if (Number.isFinite(ts) && ts < minTs) { minTs = ts; }
    if (isPromptRecord(o)) {
      flush();
      prompts++;
      current = { ts: Number.isFinite(ts) ? ts : 0, prompt: promptTextOf(o), injected: [], reply: [] };
      continue;
    }
    if (!current) { continue; }
    const lines = injectedLinesOf(o);
    if (lines.length) {
      current.injected.push(...lines);
      continue;
    }
    const t = assistantText(o);
    if (t) { current.reply.push(t); }
  }
  flush();
  return { turns, minTs, prompts };
}

/** Exact-text and normalized-text indexes over D1 rows ({ id, text }); each maps to every id with that text. */
export function buildIndex(rows) {
  const exact = new Map();
  const normalized = new Map();
  const add = (map, key, id) => { if (!map.has(key)) { map.set(key, []); } map.get(key).push(id); };
  for (const r of rows) {
    if (typeof r.text !== 'string') { continue; }
    add(exact, r.text.trim(), r.id);
    add(normalized, normalizeForExactMatch(r.text), r.id);
  }
  return { exact, normalized };
}

/** Ids for an injected memory text and how they matched ('exact' | 'normalized' | null). */
export function resolveText(index, text) {
  const ex = index.exact.get(text.trim());
  if (ex) { return { ids: ex, how: 'exact' }; }
  const norm = index.normalized.get(normalizeForExactMatch(text));
  return norm ? { ids: norm, how: 'normalized' } : { ids: [], how: null };
}

/**
 * Aggregates per memory id over all turns in time order. A text shared by several ids (duplicate
 * rows) is credited to each. Uses of one id within MARK_WINDOW_S count once. Turns after until
 * (unix s, the --until cutoff) are dropped.
 * Returns { perId: Map(id -> { used_count, first_seen_ts, last_used_ts, text }), stats }.
 */
export function aggregate(allTurns, index, until = Infinity) {
  const perId = new Map();
  const turns = allTurns.filter(t => t.ts <= until);
  const stats = { turns: turns.length, droppedAfterUntil: allTurns.length - turns.length, lines: 0, matchedLines: 0, normalizedLines: 0, usedLines: 0, usedMatchedLines: 0, ambiguousTexts: new Set(), unmatchedTexts: new Set(), texts: new Set() };
  for (const turn of [...turns].sort((a, b) => a.ts - b.ts)) {
    const seenThisTurn = new Set();
    for (const item of turn.items) {
      stats.lines++;
      stats.texts.add(item.text);
      if (item.used) { stats.usedLines++; }
      const { ids, how } = resolveText(index, item.text);
      if (!how) { stats.unmatchedTexts.add(item.text); continue; }
      stats.matchedLines++;
      if (how === 'normalized') { stats.normalizedLines++; }
      if (ids.length > 1) { stats.ambiguousTexts.add(item.text); }
      if (item.used) { stats.usedMatchedLines++; }
      for (const id of ids) {
        if (seenThisTurn.has(id)) { continue; }
        seenThisTurn.add(id);
        credit(perId, id, turn.ts, item);
      }
    }
  }
  return { perId, stats };
}

// One sighting of memory id in a turn at ts (unix s); item.used counts a use unless one was
// already counted for this id within MARK_WINDOW_S.
function credit(perId, id, ts, item) {
  const rec = perId.get(id) ?? { used_count: 0, first_seen_ts: ts, last_used_ts: null, lastCounted: null, text: item.text };
  if (item.used) {
    if (rec.lastCounted === null || ts - rec.lastCounted >= MARK_WINDOW_S) {
      rec.used_count++;
      rec.lastCounted = ts;
    }
    rec.last_used_ts = ts;
  }
  perId.set(id, rec);
}

const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * UPDATE statements for --apply (never executed by this script), one per memory with
 * used_count > 0. Rows the backfill saw but never scored as used get no statement: their usage
 * stays unknown (NULL), so decay and cold archive keep leaving them alone. Each UPDATE only applies
 * while usage_known_since IS NULL, so a second run changes nothing and a row the live hook already
 * marked is skipped (no turn counted twice). Session summaries are skipped, as memory_mark_used
 * skips them. until: the --until cutoff (unix s), for the header.
 */
export function buildApplySql(perId, knownSince, until, generatedAt = new Date().toISOString()) {
  const out = [
    `-- Generated by scripts/backfill-used.mjs --apply at ${generatedAt}. NOT executed by the script.`,
    '-- Requires sql/manual/0001_usage_columns.sql (or a worker run of ensureUsageColumns) first.',
    '-- Generate and apply BEFORE installing the reinforce-on-use hooks; rows already marked live are skipped.',
    `-- usage_known_since = ${knownSince} (${new Date(knownSince * 1000).toISOString()}), the earliest scanned transcript record.`,
    `-- Turns counted: up to --until ${until} (${new Date(until * 1000).toISOString()}).`,
  ];
  for (const [id, r] of [...perId.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (r.used_count > 0) {
      out.push(`UPDATE memories SET used_count = used_count + ${r.used_count}, last_used = MAX(COALESCE(last_used, 0), ${r.last_used_ts}), usage_known_since = ${knownSince} WHERE id = ${sqlStr(id)} AND usage_known_since IS NULL AND memory_type != 'session';`);
    }
  }
  return `${out.join('\n')}\n`;
}

/** Every memory row (id, text) from production D1, paged by rowid. SELECT only. */
function fetchAllMemories(workerDir) {
  const rows = [];
  let cursor = 0;
  for (;;) {
    const sql = `SELECT rowid AS rid, id, text FROM memories WHERE rowid > ${cursor} ORDER BY rowid LIMIT ${D1_PAGE}`;
    const res = spawnSync('npx', ['wrangler', 'd1', 'execute', 'gaussian-memory', '--remote', '--json', '--command', `"${sql}"`],
      { cwd: workerDir, shell: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const start = (res.stdout || '').indexOf('[');
    if (res.status !== 0 || start < 0) { throw new Error(`wrangler SELECT failed: ${(res.stderr || res.stdout || '').slice(0, 500)}`); }
    const page = JSON.parse(res.stdout.slice(start))[0]?.results ?? [];
    rows.push(...page);
    if (page.length < D1_PAGE) { break; }
    cursor = page[page.length - 1].rid;
  }
  return rows;
}

const iso = (ts) => (ts ? new Date(ts * 1000).toISOString() : '');
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : 'n/a');

async function main() {
  const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const projectsDir = arg('--projects-dir', path.join(os.homedir(), '.claude', 'projects'));
  const workerDir = arg('--worker-dir', path.resolve(here, '..', '..', 'gaussian-memory-worker'));
  const outDir = arg('--out', path.join(here, 'out'));
  const apply = process.argv.includes('--apply');
  const untilArg = arg('--until', '');
  const until = untilArg ? Math.floor(Date.parse(untilArg) / 1000) : Math.floor(Date.now() / 1000);
  if (!Number.isFinite(until)) { throw new Error(`--until: not a date: ${untilArg}`); }

  const files = [];
  for (const d of fs.readdirSync(projectsDir)) {
    const p = path.join(projectsDir, d);
    if (!fs.statSync(p).isDirectory()) { continue; }
    for (const f of fs.readdirSync(p)) { if (f.endsWith('.jsonl')) { files.push(path.join(p, f)); } }
  }

  const turns = [];
  let minTs = Infinity;
  let prompts = 0;
  for (const f of files) {
    const r = await scanTranscript(f);
    turns.push(...r.turns);
    prompts += r.prompts;
    if (r.minTs < minTs) { minTs = r.minTs; }
  }
  const knownSince = minTs;

  const rows = fetchAllMemories(workerDir);
  const index = buildIndex(rows);
  const { perId, stats } = aggregate(turns, index, until);

  fs.mkdirSync(outDir, { recursive: true });
  const csv = ['id,used_count,first_seen_ts,last_used_ts'];
  for (const [id, r] of [...perId.entries()].sort((a, b) => b[1].used_count - a[1].used_count)) {
    csv.push(`${id},${r.used_count},${r.first_seen_ts},${r.last_used_ts ?? ''}`);
  }
  fs.writeFileSync(path.join(outDir, 'backfill_used.csv'), `${csv.join('\n')}\n`);

  const used = [...perId.values()].filter(r => r.used_count > 0);
  const top = [...perId.entries()].filter(([, r]) => r.used_count > 0)
    .sort((a, b) => b[1].used_count - a[1].used_count).slice(0, 20);
  const unmatchedUnique = stats.unmatchedTexts.size;
  const summary = [
    `Backfill dry run, ${new Date().toISOString()}`,
    `Transcripts: ${files.length} files under ${projectsDir}`,
    `Window: ${iso(knownSince)} .. ${iso(until)} (--until; usage_known_since = ${knownSince}); turns after --until dropped: ${stats.droppedAfterUntil}`,
    `Prompts scanned: ${prompts}; prompts with injected memories: ${stats.turns}`,
    `Injected lines: ${stats.lines} (${stats.texts.size} unique texts)`,
    `D1 rows fetched: ${rows.length}`,
    `Matched lines: ${stats.matchedLines} (${pct(stats.matchedLines, stats.lines)}); via normalized fallback: ${stats.normalizedLines}`,
    `Unique texts unmatched: ${unmatchedUnique} of ${stats.texts.size} (${pct(unmatchedUnique, stats.texts.size)}; deleted/merged/edited since)`,
    `Unique texts matching >1 id (credited to each): ${stats.ambiguousTexts.size}`,
    `Used lines: ${stats.usedLines} (${pct(stats.usedLines, stats.lines)} of injected lines); used and matched: ${stats.usedMatchedLines}`,
    `Memories seen in an injection: ${perId.size}; with used_count > 0 (get UPDATE + usage_known_since): ${used.length} (${pct(used.length, perId.size)})`,
    `Total used_count: ${used.reduce((s, r) => s + r.used_count, 0)}`,
    '',
    'Top 20 most-used memories:',
    ...top.map(([id, r], i) => `${String(i + 1).padStart(2)}. ${r.used_count}x  ${id.slice(0, 8)}  ${r.text.replace(/\s+/g, ' ').slice(0, 110)}`),
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'backfill_summary.txt'), `${summary}\n`);
  console.log(summary);

  if (apply) {
    const sqlFile = path.join(outDir, 'backfill_used_apply.sql');
    fs.writeFileSync(sqlFile, buildApplySql(perId, knownSince, until));
    console.log(`\nWrote ${sqlFile} (${used.length} UPDATE statements). NOT executed. To apply after review:`);
    console.log(`  npx wrangler d1 execute gaussian-memory --remote --file ${sqlFile}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
