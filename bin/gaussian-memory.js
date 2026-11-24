#!/usr/bin/env node
'use strict';

const { execSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const readline = require('node:readline');

const [,, cmd, ...args] = process.argv;

// Removes a TOML table and all of its subtables ([name], [name.x], [[name.x]]) by header,
// keeping every other line. Enough for init's own upsert; not a general TOML parser.
function removeTomlTable(toml, name) {
  let skipping = false;
  return toml.split('\n').filter(line => {
    const h = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (h) { skipping = h[1] === name || h[1].startsWith(`${name}.`); }
    return !skipping;
  }).join('\n');
}

// Gaussian Memory tools Codex may run without asking: reads and additive writes only.
// Deletes, bulk cleanup, decay and rebuilds keep Codex's approval prompt.
const CODEX_AUTO_APPROVED_TOOLS = [
  'memory_retrieve', 'memory_list', 'memory_stats', 'memory_timeline', 'identity_profile_get',
  'memory_auto_store', 'memory_store', 'memory_store_decision',
];

function readJsonOrEmpty(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
}

function ask(question) {
  // Non-interactive stdin (piped, redirected, CI, agent-driven install) — nothing will
  // ever send readline a line, so waiting on it hangs forever. Resolve empty immediately
  // instead; every call site already treats '' as "skip/use default".
  if (!process.stdin.isTTY) { return Promise.resolve(''); }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(r => rl.question(question, ans => { rl.close(); r(ans.trim()); }));
}

// execSync failures put the real reason in e.stdout/e.stderr, not e.message
// (which is just "Command failed: <cmd>"). Print the real reason, truncated.
function realError(e) {
  const text = (e.stdout || e.stderr || e.message || '').toString().trim();
  return text.slice(0, 300);
}

function post(url, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch { resolve(buf); } });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

// ── ingest ────────────────────────────────────────────────────────────────────

async function ingest(file) {
  const workerUrl = process.env.GAUSSIAN_WORKER_URL;
  const token = process.env.GAUSSIAN_AUTH_TOKEN;
  if (!workerUrl || !token) {
    console.error('Set GAUSSIAN_WORKER_URL and GAUSSIAN_AUTH_TOKEN environment variables first.');
    process.exit(1);
  }
  if (!file || !fs.existsSync(file)) {
    console.error(`Usage: npx gaussian-memory ingest <file.md>`);
    process.exit(1);
  }

  const raw = fs.readFileSync(file, 'utf8');

  // Strip YAML frontmatter
  const text = raw.replace(/^---[\s\S]*?---\n?/, '');
  const lines = text.split('\n');

  // Parse: extract header + content into atomic memory strings
  const memories = [];
  let currentHeader = '';
  let inCodeBlock = false;

  for (const line of lines) {
    // Track fenced code blocks — skip contents entirely
    if (/^```/.test(line)) { inCodeBlock = !inCodeBlock; continue; }
    if (inCodeBlock) { continue; }

    // Skip tables and horizontal rules
    if (/^\|/.test(line) || /^[-*_]{3,}$/.test(line.trim())) { continue; }

    if (/^#{1,4}\s/.test(line)) {
      currentHeader = line.replace(/^#+\s*/, '').trim();
    } else if (/^[-*]\s+\[[ x]\]\s+/i.test(line)) {
      // Checkbox list item — strip checkbox marker
      const bullet = line.replace(/^[-*]\s+\[[ x]\]\s+/i, '').trim();
      if (bullet.length >= 20) { memories.push(currentHeader ? `${currentHeader}: ${bullet}` : bullet); }
    } else if (/^[-*]\s+/.test(line) || /^\s{2,}[-*]\s+/.test(line)) {
      // Bullet (top-level or nested)
      const bullet = line.replace(/^\s*[-*]\s+/, '').trim();
      if (bullet.length >= 20) { memories.push(currentHeader ? `${currentHeader}: ${bullet}` : bullet); }
    } else if (/^\d+\.\s+/.test(line)) {
      // Ordered list
      const bullet = line.replace(/^\d+\.\s+/, '').trim();
      if (bullet.length >= 20) { memories.push(currentHeader ? `${currentHeader}: ${bullet}` : bullet); }
    } else if (line.trim().length > 40 && currentHeader && !/^#/.test(line)) {
      // Plain paragraph line under a header
      memories.push(line.trim());
    }
  }

  if (!memories.length) {
    console.error('No content found. Use ## headers with - bullet points.');
    process.exit(1);
  }

  console.log(`Ingesting ${memories.length} items from ${path.basename(file)}...`);

  let stored = 0, skipped = 0;
  for (const memText of memories) {
    process.stdout.write(`  ${memText.slice(0, 65).padEnd(67)} `);
    try {
      const res = await post(workerUrl, token, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'memory_auto_store', arguments: { text: memText } }
      });
      const result = res?.result?.content?.[0]?.text ?? '';
      const action = result.match(/^(SPAWNED|MERGED|SKIP)/)?.[1] ?? 'SKIP';
      if (action === 'SPAWNED') { stored++; }
      else { skipped++; }
      console.log(`→ ${action}`);
    } catch {
      skipped++;
      console.log(`→ error`);
    }
  }
  console.log(`\nDone. ${stored} stored, ${skipped} skipped/merged.`);
}

// ── init ──────────────────────────────────────────────────────────────────────

async function init() {
  console.log('\nGaussian Memory — one-command setup\n');

  // Check wrangler
  try { execSync('npx wrangler --version', { stdio: 'pipe' }); }
  catch { console.error('wrangler not found. Run: npm install -g wrangler'); process.exit(1); }

  console.log('Creating Cloudflare resources (this takes ~30s)...\n');

  // D1
  process.stdout.write('  Creating D1 database... ');
  let d1Id;
  const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/;
  try {
    const out = execSync('npx wrangler d1 create gaussian-memory 2>&1', { encoding: 'utf8' });
    // Try the documented TOML-snippet format first, then fall back to any bare
    // UUID in the output — wrangler's human-readable output format has changed
    // between versions and D1 database IDs are always UUIDs regardless of formatting.
    d1Id = out.match(/database_id\s*=\s*"([^"]+)"/)?.[1] || out.match(uuidPattern)?.[0];
    if (d1Id) { console.log(`done (${d1Id})`); }
    else { console.log('done, but could not parse the database ID from output:'); console.log(`    ${realError({ stdout: out })}`); }
  } catch (e) {
    const text = e.stdout || e.message || '';
    d1Id = text.match(/database_id\s*=\s*"([^"]+)"/)?.[1] || text.match(uuidPattern)?.[0];
    if (!d1Id) {
      try {
        const list = execSync('npx wrangler d1 list 2>&1', { encoding: 'utf8' });
        d1Id = list.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[^|]*│[^|]*gaussian-memory/)?.[1]
            || list.match(/gaussian-memory[^|]*│[^|]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1];
      } catch {}
    }
    if (d1Id) { console.log(`exists (${d1Id})`); }
    else { console.log('failed — check wrangler auth'); console.log(`    ${realError(e)}`); }
  }

  // Vectorize
  function vectorizeExists(name) {
    try {
      const list = execSync('npx wrangler vectorize list 2>&1', { encoding: 'utf8' });
      return list.includes(name);
    } catch { return false; }
  }

  process.stdout.write('  Creating Vectorize index... ');
  try {
    execSync('npx wrangler vectorize create gaussian-memory-index --dimensions=768 --metric=cosine 2>&1', { encoding: 'utf8' });
    console.log('done');
  } catch (e) {
    if (vectorizeExists('gaussian-memory-index')) { console.log('exists'); }
    else { console.log('failed — continuing'); console.log(`    ${realError(e)}`); }
  }

  // Vectorize — microcluster centroids (internal retrieval signal, separate from the
  // named/capped domain index above)
  process.stdout.write('  Creating microcluster Vectorize index... ');
  try {
    execSync('npx wrangler vectorize create gaussian-memory-microclusters --dimensions=768 --metric=cosine 2>&1', { encoding: 'utf8' });
    console.log('done');
  } catch (e) {
    if (vectorizeExists('gaussian-memory-microclusters')) { console.log('exists'); }
    else { console.log('failed — continuing'); console.log(`    ${realError(e)}`); }
  }

  // KV
  process.stdout.write('  Creating KV namespace... ');
  let kvId;
  const kvIdPattern = /\b[0-9a-f]{32}\b/;
  try {
    const out = execSync('npx wrangler kv namespace create gaussian-memory-kv 2>&1', { encoding: 'utf8' });
    kvId = out.match(/id\s*=\s*"([^"]+)"/)?.[1] || out.match(kvIdPattern)?.[0];
    if (kvId) { console.log(`done (${kvId})`); }
    else { console.log('done, but could not parse the namespace ID from output:'); console.log(`    ${realError({ stdout: out })}`); }
  } catch (e) {
    const text = e.stdout || e.message || '';
    kvId = text.match(/id\s*=\s*"([^"]+)"/)?.[1] || text.match(kvIdPattern)?.[0];
    if (!kvId) {
      try {
        const list = execSync('npx wrangler kv namespace list 2>&1', { encoding: 'utf8' });
        const parsed = JSON.parse(list.match(/\[.*\]/s)?.[0] ?? '[]');
        kvId = parsed.find(ns => ns.title?.includes('gaussian-memory-kv'))?.id;
      } catch {}
    }
    if (kvId) { console.log(`exists (${kvId})`); }
    else { console.log('failed — check wrangler auth'); console.log(`    ${realError(e)}`); }
  }

  // R2 — optional. Only used for nightly cold-storage archival, not core
  // retrieval, so a failure here should never block install or deploy.
  // Cloudflare requires a one-time manual "enable R2" step in the dashboard
  // (code 10042) before the API will create buckets, even on the free tier.
  process.stdout.write('  Creating R2 bucket (cold storage)... ');
  let r2Available = false;
  try {
    execSync('npx wrangler r2 bucket create gaussian-memory-cold 2>&1', { encoding: 'utf8' });
    console.log('done');
    r2Available = true;
  } catch {
    try {
      const list = execSync('npx wrangler r2 bucket list 2>&1', { encoding: 'utf8' });
      r2Available = /gaussian-memory-cold/.test(list);
    } catch {}
    if (r2Available) {
      console.log('exists');
    } else {
      console.log('unavailable — continuing without cold-storage archival');
      console.log('    (R2 needs a one-time manual enable at dash.cloudflare.com — see README. Re-run init after enabling it to turn archival on.)');
    }
  }

  // Patch wrangler.toml (create from example if not present — wrangler.toml is gitignored)
  const tomlPath = path.join(__dirname, '..', 'wrangler.toml');
  const examplePath = path.join(__dirname, '..', 'wrangler.example.toml');
  if (!fs.existsSync(tomlPath) && fs.existsSync(examplePath)) {
    fs.copyFileSync(examplePath, tomlPath);
  }
  {
    let toml = fs.readFileSync(tomlPath, 'utf8');
    if (d1Id) { toml = toml.replace('YOUR_D1_DATABASE_ID', d1Id); }
    if (kvId) { toml = toml.replace('YOUR_KV_NAMESPACE_ID', kvId); }
    const hasR2Block = /\[\[r2_buckets\]\]/.test(toml);
    if (!r2Available && hasR2Block) {
      // Strip the r2_buckets block entirely — deploying with a binding that
      // points at a bucket which doesn't exist fails the whole deploy, not
      // just the archival feature.
      toml = toml.replace(/\[\[r2_buckets\]\][^[]*?bucket_name = "gaussian-memory-cold"\n?/, '');
    } else if (r2Available && !hasR2Block && fs.existsSync(examplePath)) {
      // R2 wasn't available on a previous run (block got stripped) but is
      // now — re-add it from the template so "enable R2 and re-run init"
      // (per the README) actually does something instead of being a no-op.
      const exampleR2Block = fs.readFileSync(examplePath, 'utf8').match(/\[\[r2_buckets\]\][^[]*?bucket_name = "gaussian-memory-cold"\n?/)?.[0];
      if (exampleR2Block) { toml = `${toml.trimEnd()}\n\n${exampleR2Block}`; }
    }
    fs.writeFileSync(tomlPath, toml);
    console.log('\n  wrangler.toml updated with real IDs.');
  }

  // Run D1 schema
  process.stdout.write('  Running D1 schema migrations... ');
  try {
    execSync('npx wrangler d1 execute gaussian-memory --remote --file=schema.sql 2>&1', { encoding: 'utf8', cwd: path.join(__dirname, '..') });
    console.log('done');
  } catch (e) { console.log('failed:'); console.log(`    ${realError(e)}`); }

  // Column migrations — safe to run on existing installs (ALTER TABLE errors = already exists)
  process.stdout.write('  Applying column migrations... ');
  for (const col of [
    "ALTER TABLE memories ADD COLUMN valid_from INTEGER",
    "ALTER TABLE memories ADD COLUMN valid_to INTEGER",
    "ALTER TABLE memories ADD COLUMN cluster_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_memories_cluster_id ON memories(cluster_id)",
    "CREATE TABLE IF NOT EXISTS micro_clusters (id TEXT PRIMARY KEY, sum TEXT NOT NULL, count INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  ]) {
    try { execSync(`npx wrangler d1 execute gaussian-memory --remote --command "${col}" 2>&1`, { stdio: 'pipe' }); }
    catch { /* column already exists — ignore */ }
  }
  try {
    execSync('npx wrangler d1 execute gaussian-memory --remote --command "UPDATE memories SET valid_from = timestamp WHERE valid_from IS NULL" 2>&1', { stdio: 'pipe' });
  } catch {}
  console.log('done');

  // Deploy
  // Root cause confirmed against a real fresh account: brand-new Cloudflare
  // accounts have no workers.dev subdomain yet, and wrangler interactively
  // asks (a) "register a workers.dev subdomain now?" then (b) what the
  // subdomain should be — a real, permanent, globally-unique choice, not
  // something safe to silently auto-fill. With no stdin attached at all,
  // that first prompt defaults to "no" — the worker still deploys, it just
  // never gets a URL, which is why nothing was ever there for our
  // output-parsing to find. Inherit stdin so the user answers this live
  // (one-time, only on a brand-new account) while we still capture
  // stdout/stderr for our own success/URL detection afterward.
  console.log('\n  Deploying worker...');
  const deployResult = spawnSync('npx', ['wrangler', 'deploy'], {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: true, // Windows: npx is npx.cmd, which only resolves through a shell
  });
  const deployOut = (deployResult.stdout || '') + (deployResult.stderr || '');
  // Don't use 'Total Upload:' as a success marker — it prints early, before
  // the actual publish step, so a deploy that fails later would still read
  // as successful. Exit code and/or a real workers.dev URL are the only
  // markers that only appear once the deploy has actually completed.
  const deployed = deployResult.status === 0 || /https:\/\/[^\s]+\.workers\.dev/.test(deployOut);
  if (deployed) {
    const out = deployOut;
    const url = out.match(/https:\/\/[^\s]+\.workers\.dev/)?.[0];
    console.log(url ? `deployed → ${url}` : 'deployed (URL could not be determined automatically — check `npx wrangler deploy` output)');

    // AUTH_TOKEN — the exit status was previously never checked, so a failed deploy
    // (confirmed live 2026-08-12: a transient failure, not deterministic — a fresh
    // isolated retry of the identical call succeeded) still printed "AUTH_TOKEN set."
    // and went on to write the never-actually-deployed token into every config file
    // (~/.gaussian-memory-env, claude mcp add, Cursor, Zed, ~/.mcp.json) — every one of
    // them silently broken, with no error anywhere telling the user why. Since this can
    // be transient, retry once before giving up; if it still fails, stop init entirely
    // rather than proceed to write a token that was never actually deployed.
    console.log('\n  Setting AUTH_TOKEN secret...');
    const token = require('node:crypto').randomBytes(32).toString('hex');
    const putSecret = () => spawnSync('npx', ['wrangler', 'secret', 'put', 'AUTH_TOKEN'], {
      input: token, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], shell: true,
    });
    let r = putSecret();
    if (r.status !== 0) {
      console.log('  First attempt failed, retrying once...');
      r = putSecret();
    }
    if (r.status !== 0) {
      console.error('\nFailed to set AUTH_TOKEN secret after 2 attempts:');
      console.error(`  ${realError(r)}`);
      console.error('\nSetup cannot continue safely — nothing was written to your config files.');
      console.error('Fix the error above, then re-run `npx gaussian-memory init`.');
      process.exit(1);
    }
    console.log('  AUTH_TOKEN set.\n');

    // Auto-install Claude Code hooks if ~/.claude exists
    const claudeDir = path.join(os.homedir(), '.claude');
    const hooksDir = path.join(claudeDir, 'hooks');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const repoHooks = path.join(__dirname, '..', 'hooks');

    if (fs.existsSync(claudeDir)) {
      // Hook safety UX — show what will be installed, ask for confirmation
      console.log('\n  Claude Code hooks to install:');
      console.log('    UserPromptSubmit → gaussian-retrieve.mjs  (inject memories before each prompt)');
      console.log('    PostToolUse      → gaussian-posttool.mjs  (capture tool observations, async)');
      console.log('    Stop             → gaussian-store.mjs     (store session memories on exit)');
      console.log('\n  These hooks write to ~/.claude/settings.json and run on every Claude Code session.');
      const confirmHooks = await ask('\n  Install hooks? [Y/n] ');
      if (confirmHooks.toLowerCase() === 'n') {
        console.log('  Skipping hooks. Install manually — see hooks/README.md');
      } else {
        process.stdout.write('  Installing Claude Code hooks... ');
        fs.mkdirSync(hooksDir, { recursive: true });
        // Node hooks (portable across zsh/bash/WSL/PowerShell/cmd) + shared lib they import.
        for (const f of ['gaussian-lib.mjs', 'gaussian-retrieve.mjs', 'gaussian-posttool.mjs', 'gaussian-store.mjs']) {
          const src = path.join(repoHooks, f);
          const dst = path.join(hooksDir, f);
          if (fs.existsSync(src)) {
            fs.writeFileSync(dst, fs.readFileSync(src, 'utf8'));
            fs.chmodSync(dst, '755');
          }
        }

        // Patch settings.json — merge into existing hooks rather than replacing.
        // Absolute quoted paths: the harness may run the command via cmd/PowerShell,
        // neither of which expands `~`, so an absolute path is required on Windows.
        const settings = readJsonOrEmpty(settingsPath);
        if (!settings.hooks) { settings.hooks = {}; }
        const nodeHook = (f) => `node "${path.join(hooksDir, f)}"`;
        const gaussianHooks = {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: nodeHook('gaussian-retrieve.mjs'), statusMessage: 'Recalling memories...' }] }],
          PostToolUse:      [{ hooks: [{ type: 'command', command: nodeHook('gaussian-posttool.mjs'), timeout: 15, async: true }] }],
          Stop:             [{ hooks: [{ type: 'command', command: nodeHook('gaussian-store.mjs'), timeout: 90, async: true }] }],
        };
        for (const [event, val] of Object.entries(gaussianHooks)) {
          const existing = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
          // Drop any prior gaussian entries (e.g. legacy `bash …*.sh`) so re-running init
          // upgrades an existing install in place instead of leaving stale hooks behind.
          const cleaned = existing.filter(e => !JSON.stringify(e).includes('gaussian'));
          settings.hooks[event] = [...cleaned, ...val];
        }
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
        console.log('done');
      }

      // Register with Claude Code's actual MCP config via the `claude` CLI.
      // Writing ~/.claude/mcp.json directly (the old approach) doesn't work: Claude
      // Code reads user-scoped MCP servers from ~/.claude.json (managed by `claude mcp
      // add`), not from ~/.claude/mcp.json — that file is never consulted, so servers
      // registered that way silently never connect. `claude mcp add` is also a `.cmd`
      // shim on Windows, same as `npx`, so it needs shell:true there for the same
      // ENOENT reason.
      if (url) {
        process.stdout.write('  Registering MCP server with Claude Code (`claude mcp add`)... ');
        // Remove any prior registration first so re-running init updates the token/URL
        // in place instead of erroring on a duplicate name. Ignore failure — there may
        // be nothing to remove yet.
        spawnSync('claude', ['mcp', 'remove', 'gaussian-memory', '-s', 'user'], {
          encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'], shell: true,
        });
        const addResult = spawnSync('claude', [
          'mcp', 'add', '--transport', 'http', 'gaussian-memory', url,
          // Quote the header value: with shell:true the shell word-splits on the
          // spaces in "Authorization: Bearer <token>" otherwise, mangling the --header
          // arg (fails as `Invalid header format: "Bearer"`). cmd.exe and sh both strip
          // the outer quotes, so this is correct on Windows, macOS, and Linux.
          '--header', `"Authorization: Bearer ${token}"`,
          '-s', 'user',
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true });
        if (addResult.status === 0) {
          console.log('done');
        } else {
          console.log('failed');
          console.error('  Could not run `claude mcp add` automatically:',
            (addResult.stderr || addResult.stdout || 'unknown error').toString().trim().slice(0, 300));
          console.error(`  Register it manually: claude mcp add --transport http gaussian-memory ${url} --header "Authorization: Bearer ${token}" -s user`);
        }
      }
    }

    // Write env vars to a sourceable file
    if (!url) {
      console.error('\nWarning: could not detect worker URL from deploy output.');
      console.error('Check `npx wrangler deploy` output and set GAUSSIAN_WORKER_URL manually in ~/.gaussian-memory-env');
      return;
    }
    const envFile = path.join(os.homedir(), '.gaussian-memory-env');
    fs.writeFileSync(envFile, `export GAUSSIAN_WORKER_URL="${url}"\nexport GAUSSIAN_AUTH_TOKEN="${token}"\n`, { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);

    // Auto-install OpenCode plugin + MCP server if ~/opencode.json exists
    const opencodeJson = path.join(os.homedir(), 'opencode.json');
    const pluginPkg = path.join(__dirname, '..', 'hooks', 'opencode-gaussian-memory.mjs');
    const pluginDst = path.join(os.homedir(), '.opencode', 'gaussian-memory.mjs');
    if (fs.existsSync(opencodeJson) || fs.existsSync(path.join(os.homedir(), '.config', 'opencode'))) {
      process.stdout.write('  Installing OpenCode plugin + MCP server... ');
      try {
        // Copy plugin file
        if (fs.existsSync(pluginPkg)) {
          fs.mkdirSync(path.dirname(pluginDst), { recursive: true });
          fs.copyFileSync(pluginPkg, pluginDst);
        }
        // Patch opencode.json
        const oconfig = readJsonOrEmpty(opencodeJson);
        if (!oconfig.$schema) { oconfig.$schema = 'https://opencode.ai/config.json'; }
        if (!oconfig.plugin) { oconfig.plugin = []; }
        if (!oconfig.plugin.includes(pluginDst)) { oconfig.plugin.push(pluginDst); }
        if (!oconfig.mcp) { oconfig.mcp = {}; }
        oconfig.mcp['gaussian-memory'] = { type: 'remote', url, headers: { Authorization: `Bearer ${token}` } };
        fs.writeFileSync(opencodeJson, JSON.stringify(oconfig, null, 2), { mode: 0o600 });
        fs.chmodSync(opencodeJson, 0o600); // writeFileSync's mode is ignored when the file already existed
        console.log('done');
      } catch (e) {
        console.log('failed:', e.message);
      }
    }

    // Auto-install Cursor hooks + MCP config if ~/.cursor exists
    const cursorDir = path.join(os.homedir(), '.cursor');
    if (fs.existsSync(cursorDir)) {
      process.stdout.write('  Installing Cursor hooks + MCP config... ');
      try {
        // Copy sessionEnd hook script
        const cursorHooksDir = path.join(cursorDir, 'hooks');
        fs.mkdirSync(cursorHooksDir, { recursive: true });
        const hookSrc = path.join(__dirname, '..', 'hooks', 'cursor-gaussian-store.mjs');
        const hookDst = path.join(cursorHooksDir, 'gaussian-store.mjs');
        let hookCopied = false;
        if (fs.existsSync(hookSrc)) {
          fs.writeFileSync(hookDst, fs.readFileSync(hookSrc, 'utf8'));
          fs.chmodSync(hookDst, '755');
          // Copy the shared lib the hook imports (relative to its own dir).
          const libSrc = path.join(__dirname, '..', 'hooks', 'gaussian-lib.mjs');
          if (fs.existsSync(libSrc)) { fs.writeFileSync(path.join(cursorHooksDir, 'gaussian-lib.mjs'), fs.readFileSync(libSrc, 'utf8')); }
          hookCopied = true;
        }

        // Only register hooks.json/mcp.json if the hook script was actually copied —
        // otherwise we'd point Cursor at a script that doesn't exist.
        if (hookCopied) {
          // Write hooks.json — merge alongside existing sessionEnd hooks
          const cursorHooksJson = path.join(cursorDir, 'hooks.json');
          const hooksConfig = readJsonOrEmpty(cursorHooksJson);
          if (!hooksConfig.version) { hooksConfig.version = 1; }
          if (!hooksConfig.hooks) { hooksConfig.hooks = {}; }
          const gaussianCursorHook = { type: 'command', command: `node "${path.join(cursorHooksDir, 'gaussian-store.mjs')}"`, timeout: 90 };
          const existingSessionEnd = Array.isArray(hooksConfig.hooks.sessionEnd) ? hooksConfig.hooks.sessionEnd : [];
          const cleanedSessionEnd = existingSessionEnd.filter(e => !JSON.stringify(e).includes('gaussian'));
          hooksConfig.hooks.sessionEnd = [...cleanedSessionEnd, gaussianCursorHook];
          fs.writeFileSync(cursorHooksJson, JSON.stringify(hooksConfig, null, 2));

          // Write mcp.json
          if (url) {
            const cursorMcpJson = path.join(cursorDir, 'mcp.json');
            const mcpCursorConfig = readJsonOrEmpty(cursorMcpJson);
            if (!mcpCursorConfig.mcpServers) { mcpCursorConfig.mcpServers = {}; }
            mcpCursorConfig.mcpServers['gaussian-memory'] = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } };
            fs.writeFileSync(cursorMcpJson, JSON.stringify(mcpCursorConfig, null, 2), { mode: 0o600 });
            fs.chmodSync(cursorMcpJson, 0o600); // writeFileSync's mode is ignored when the file already existed
          }
        }
        console.log('done');
      } catch (e) {
        console.log('failed:', e.message);
      }
    }

    // Auto-install Codex hooks + MCP server if ~/.codex exists
    const codexDir = path.join(os.homedir(), '.codex');
    const installCodex = fs.existsSync(codexDir)
      && (await ask('\n  Install Codex hooks + MCP server (~/.codex/hooks.json, config.toml, AGENTS.md)? [Y/n] ')).toLowerCase() !== 'n';
    if (installCodex) {
      process.stdout.write('  Installing Codex hooks + MCP server... ');
      try {
        const codexHooksDir = path.join(codexDir, 'hooks');
        fs.mkdirSync(codexHooksDir, { recursive: true });
        // Same retrieve/posttool hooks as Claude Code; the Stop hook is Codex-specific.
        const files = {
          'gaussian-lib.mjs': 'gaussian-lib.mjs',
          'gaussian-retrieve.mjs': 'gaussian-retrieve.mjs',
          'gaussian-posttool.mjs': 'gaussian-posttool.mjs',
          'codex-gaussian-store.mjs': 'gaussian-store.mjs',
        };
        for (const [src, dst] of Object.entries(files)) {
          fs.writeFileSync(path.join(codexHooksDir, dst), fs.readFileSync(path.join(__dirname, '..', 'hooks', src), 'utf8'));
        }

        // hooks.json — merge, dropping prior gaussian entries so re-running init upgrades in place.
        // Stop stores each turn in the background; Codex drops it if still running at exit, so
        // SessionStart sweeps up what earlier sessions left (see codex-gaussian-store.mjs).
        const codexHooksJson = path.join(codexDir, 'hooks.json');
        const codexHooks = readJsonOrEmpty(codexHooksJson);
        if (!codexHooks.hooks) { codexHooks.hooks = {}; }
        const nodeHook = (f) => `node "${path.join(codexHooksDir, f)}"`;
        const gaussianCodexHooks = {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${nodeHook('gaussian-retrieve.mjs')} --codex`, statusMessage: 'Recalling memories...', timeout: 15, additionalContextLimit: 6000 }] }],
          PostToolUse:      [{ hooks: [{ type: 'command', command: nodeHook('gaussian-posttool.mjs'), timeout: 15, async: true }] }],
          Stop:             [{ hooks: [{ type: 'command', command: nodeHook('gaussian-store.mjs'), timeout: 90, async: true }] }],
          SessionStart:     [{ matcher: 'startup|resume', hooks: [{ type: 'command', command: `${nodeHook('gaussian-store.mjs')} --sweep`, timeout: 300, async: true }] }],
        };
        for (const [event, val] of Object.entries(gaussianCodexHooks)) {
          const existing = Array.isArray(codexHooks.hooks[event]) ? codexHooks.hooks[event] : [];
          codexHooks.hooks[event] = [...existing.filter(e => !JSON.stringify(e).includes('gaussian')), ...val];
        }
        fs.writeFileSync(codexHooksJson, JSON.stringify(codexHooks, null, 2));

        // AGENTS.md — without it Codex tends to ignore the injected block and go searching
        // files for the answer. Appended once; an existing AGENTS.md is kept intact.
        const agentsMd = path.join(codexDir, 'AGENTS.md');
        const existingAgents = fs.existsSync(agentsMd) ? fs.readFileSync(agentsMd, 'utf8') : '';
        if (!existingAgents.includes('# Gaussian Memory')) {
          const section = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'codex-AGENTS.md'), 'utf8');
          fs.writeFileSync(agentsMd, existingAgents ? `${existingAgents.trimEnd()}\n\n${section}` : section);
        }

        // config.toml — replace the [mcp_servers.gaussian-memory] table and its subtables,
        // leaving everything else (Codex keeps hook trust hashes in this file). A static header
        // rather than bearer_token_env_var: Codex launched from a GUI or on Windows never sources
        // ~/.gaussian-memory-env. Only read and additive tools are auto-approved, so recall
        // doesn't prompt; delete/cleanup tools still ask.
        if (url) {
          const codexConfig = path.join(codexDir, 'config.toml');
          const existingToml = fs.existsSync(codexConfig) ? fs.readFileSync(codexConfig, 'utf8') : '';
          let toml = removeTomlTable(existingToml, 'mcp_servers.gaussian-memory').trim();
          toml += `${toml ? '\n\n' : ''}[mcp_servers.gaussian-memory]\nurl = ${JSON.stringify(url)}\n`
            + `http_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }\n`
            + 'default_tools_approval_mode = "prompt"\n'
            + CODEX_AUTO_APPROVED_TOOLS.map(t => `\n[mcp_servers.gaussian-memory.tools.${t}]\napproval_mode = "approve"\n`).join('');
          fs.writeFileSync(codexConfig, toml, { mode: 0o600 });
          fs.chmodSync(codexConfig, 0o600); // writeFileSync's mode is ignored when the file already existed
        }
        console.log('done');
        console.log('  Codex asks you to trust new hooks once: run `codex`, then /hooks to review and trust them.');
      } catch (e) {
        console.log('failed:', e.message);
      }
    }

    // Auto-configure Zed if ~/.config/zed exists
    const zedDir = path.join(os.homedir(), '.config', 'zed');
    const zedSettings = path.join(zedDir, 'settings.json');
    if (url && (fs.existsSync(zedSettings) || fs.existsSync(zedDir))) {
      process.stdout.write('  Configuring Zed context server... ');
      try {
        fs.mkdirSync(zedDir, { recursive: true });
        const zedConfig = readJsonOrEmpty(zedSettings);
        if (!zedConfig.context_servers) { zedConfig.context_servers = {}; }
        zedConfig.context_servers['gaussian-memory'] = {
          url,
          headers: { Authorization: `Bearer ${token}` },
        };
        fs.writeFileSync(zedSettings, JSON.stringify(zedConfig, null, 2), { mode: 0o600 });
        fs.chmodSync(zedSettings, 0o600); // writeFileSync's mode is ignored when the file already existed
        console.log('done');
      } catch (e) {
        console.log('failed:', e.message);
      }
    }
      process.stdout.write('  Writing ~/.mcp.json (universal MCP fallback)... ');
      try {
        const universalMcpPath = path.join(os.homedir(), '.mcp.json');
        const universalMcp = readJsonOrEmpty(universalMcpPath);
        if (!universalMcp.mcpServers) { universalMcp.mcpServers = {}; }
        universalMcp.mcpServers['gaussian-memory'] = {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` },
        };
        fs.writeFileSync(universalMcpPath, JSON.stringify(universalMcp, null, 2), { mode: 0o600 });
        fs.chmodSync(universalMcpPath, 0o600); // writeFileSync's mode is ignored when the file already existed
        console.log('done');
      } catch (e) {
        console.log('failed:', e.message);
      }

    // Cold start onboarding survey
    console.log(`\n${'━'.repeat(60)}`);
    console.log('Quick setup — a few questions to seed your memory (Enter to skip any):\n');

    const askFree = async (prompt, domain, key) => {
      const answer = await ask(`  ${prompt}\n  > `);
      if (!answer || answer.length < 10) { return false; }
      try {
        await post(url, token, {
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'memory_store', arguments: { text: answer, domain, memory_type: 'semantic', topic_key: key } }
        });
        return true;
      } catch { return false; }
    };

    const askChoice = async (prompt, choices, domain, key) => {
      console.log(`  ${prompt}`);
      choices.forEach((c, i) => {
        console.log(`    ${String.fromCharCode(97 + i)}) ${c.label}`);
      });
      const raw = await ask('  > ');
      const idx = raw.trim().toLowerCase().charCodeAt(0) - 97;
      // Number.isInteger(NaN) is false, unlike the old idx < 0 || idx >= choices.length
      // check — NaN fails both comparisons, so it fell through instead of being rejected.
      // charCodeAt(0) on an empty string (blank answer, or non-interactive stdin
      // resolving '' via ask()) is exactly the case that produced NaN here.
      if (!Number.isInteger(idx) || idx < 0 || idx >= choices.length) { return false; }
      const text = choices[idx].memory;
      try {
        await post(url, token, {
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'memory_store', arguments: { text, domain, memory_type: 'procedural', topic_key: key } }
        });
        return true;
      } catch { return false; }
    };

    let seeded = 0;
    if (await askFree('What are you currently building or working on?', 'project-context', 'current-project')) { seeded++; }
    if (await askFree('Main programming language and tech stack?', 'technical-identity', 'tech-stack')) { seeded++; }
    if (await askFree('Current goals? (e.g. ship MVP, job search, learning)', 'career-goals', 'goals')) { seeded++; }

    if (await askChoice('When you hit ambiguity mid-task:', [
      { label: 'Guess and go — I\'ll correct you if wrong', memory: 'When hitting ambiguity mid-task: prefer to guess and proceed, user will correct if wrong. Do not stop to ask clarifying questions.' },
      { label: 'Stop and ask — I\'d rather wait than redo work',  memory: 'When hitting ambiguity mid-task: stop and ask before proceeding. User prefers waiting over redoing work.' },
    ], 'working-style', 'ambiguity-pref')) { seeded++; }

    if (await askChoice('What annoys you most in AI responses?', [
      { label: 'Over-explains things I already know',     memory: 'User frustration trigger: AI over-explaining things they already know. Keep explanations minimal, assume competence.' },
      { label: 'Too confident — doesn\'t flag uncertainty', memory: 'User frustration trigger: AI being overconfident. Always flag uncertainty and tradeoffs explicitly.' },
      { label: 'Asks too many clarifying questions',      memory: 'User frustration trigger: too many clarifying questions. Bias toward action over asking.' },
      { label: 'Ignores context I already gave',          memory: 'User frustration trigger: AI ignoring previously given context. Always reference and respect prior context.' },
    ], 'working-style', 'frustration-trigger')) { seeded++; }

    if (await askChoice('Response style preference:', [
      { label: 'Concise — just the answer, no explanation', memory: 'Response style: concise. Give the answer directly, skip explanations and reasoning unless asked.' },
      { label: 'Detailed — show reasoning and tradeoffs',   memory: 'Response style: detailed. Show reasoning, tradeoffs, and explain the why behind decisions.' },
    ], 'working-style', 'response-style')) { seeded++; }

    if (await askFree('Anything else to always remember? (optional)', 'working-style', 'misc-pref')) { seeded++; }

    if (seeded > 0) { console.log(`\n  ${seeded} seed memories stored.`); }

    // Auto-append source line to shell profile
    const shellProfile = process.env.SHELL?.includes('zsh')
      ? path.join(os.homedir(), '.zshrc')
      : path.join(os.homedir(), '.bashrc');
    let profileContent = '';
    try { profileContent = fs.readFileSync(shellProfile, 'utf8'); } catch {}
    if (!profileContent.includes('gaussian-memory-env')) {
      fs.appendFileSync(shellProfile, `\n# Gaussian Memory\nsource ~/.gaussian-memory-env\n`);
      console.log(`\n  Auto-added source line to ${path.basename(shellProfile)}.`);
    } else {
      console.log(`\n  Shell profile already sources gaussian-memory-env — skipping.`);
    }

    console.log(`\n${'━'.repeat(60)}`);
    console.log('Setup complete.\n');
    console.log('Run this to activate in your current shell:');
    console.log(`  source ~/.gaussian-memory-env`);
    if (!fs.existsSync(claudeDir)) {
      console.log('\nFor Claude Code hooks, see hooks/README.md');
    }
    console.log('━'.repeat(60));

    // For other MCP-compatible editors — print a copy-paste snippet
    console.log('\nFor other editors, add this to your MCP config:\n');
    console.log(JSON.stringify({
      mcpServers: {
        'gaussian-memory': {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    }, null, 2));
    console.log('\n(A universal copy was written to ~/.mcp.json — some editors pick this up automatically.)');
    console.log('━'.repeat(60));
  } else {
    console.log('failed:');
    console.log(`    ${deployOut.trim().slice(0, 300)}`);
  }
}

// ── show ──────────────────────────────────────────────────────────────────────

async function show(rawN) {
  const workerUrl = process.env.GAUSSIAN_WORKER_URL;
  const token = process.env.GAUSSIAN_AUTH_TOKEN;
  if (!workerUrl || !token) {
    console.error('Set GAUSSIAN_WORKER_URL and GAUSSIAN_AUTH_TOKEN environment variables first.');
    process.exit(1);
  }
  const limit = Math.max(1, Math.min(parseInt(rawN || '10', 10) || 10, 200));
  const res = await post(workerUrl, token, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'memory_list', arguments: { limit, sort: 'last_accessed' } }
  });
  // post() resolves with raw string on non-JSON body (auth error, 502, etc.) — detect and surface it
  if (typeof res === 'string') { console.error('Worker error:', res.slice(0, 200)); process.exit(1); }
  if (res?.error) { console.error('RPC error:', res.error.message ?? JSON.stringify(res.error)); process.exit(1); }
  const text = res?.result?.content?.[0]?.text ?? '';
  if (!text || text === 'No memories stored.') { console.log('No memories stored.'); return; }

  const lines = text.split('\n').filter(Boolean);
  const re = /^\[([^\]]+)\] \[([^\]]*)\] \[σ=([^\]]+)\] \[(\d+)x\] \(([^/]+)\/([^)]+)\) (.+)$/;
  console.log(`\nLast ${lines.length} memor${lines.length === 1 ? 'y' : 'ies'} (newest first):\n`);
  for (const line of lines) {
    const m = line.match(re);
    if (!m) { console.log(`  ${line}`); continue; }
    const [, , ts, sigmaStr, accCount, domain, type, memText] = m;
    const sigma = parseFloat(sigmaStr);
    const sym = sigma < 0.3 ? '●' : sigma < 0.5 ? '◑' : '○';
    console.log(`  ${sym} ${memText}`);
    console.log(`     ${domain}/${type} · ${ts.slice(0, 10)} · σ=${sigmaStr} · ${accCount}x`);
    console.log();
  }
}

// ── backup ────────────────────────────────────────────────────────────────────

async function backup() {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = path.resolve(process.cwd(), `gaussian-backup-${ts}.sql`);
  process.stdout.write(`Exporting D1 database to ${path.basename(outFile)}... `);
  // Export only real tables. `wrangler d1 export` cannot serialize FTS5 virtual tables
  // ("cannot export databases with Virtual Tables (fts5)") — without listing tables it
  // aborts and writes nothing. memories_fts is derived from memories and is rebuilt on
  // restore, so excluding it is lossless.
  const REAL_TABLES = ['memories', 'domain_anchors', 'memory_relations', 'memory_sigma_history', 'entity_nodes', 'memory_entities'];
  const tableArgs = REAL_TABLES.flatMap(t => ['--table', t]);
  const result = spawnSync('npx', ['wrangler', 'd1', 'export', 'gaussian-memory', '--remote', ...tableArgs, '--output', outFile], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true, // Windows: resolve npx.cmd via shell
  });
  if (result.status !== 0) {
    console.error('failed:', result.stderr || result.stdout || 'unknown error');
    console.error('Make sure wrangler is authenticated: npx wrangler login');
    process.exit(1);
  }
  console.log('done');
  console.log(`\nBackup saved: ${outFile}`);
  console.log(`Restore with: npx wrangler d1 execute gaussian-memory --remote --file <backup.sql>`);
}

// ── dispatch ──────────────────────────────────────────────────────────────────

switch (cmd) {
  case 'ingest': ingest(args[0]); break;
  case 'init':   init(); break;
  case 'backup': backup(); break;
  case 'show':   show(args[0]).catch(e => { console.error('Error:', e.message); process.exit(1); }); break;
  default:
    console.log('Usage:');
    console.log('  npx gaussian-memory init              — deploy worker + configure resources');
    console.log('  npx gaussian-memory ingest <file.md>  — seed memories from markdown file');
    console.log('  npx gaussian-memory backup            — export D1 database to SQL file');
    console.log('  npx gaussian-memory show [N]          — pretty-print last N memories (default: 10)');
    process.exit(0);
}
