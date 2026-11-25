#!/usr/bin/env node
// Stop hook — extracts facts from this session's transcript into Gaussian memory,
// and pushes CLAUDE.md to KV for cross-device sync.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, loadEnv, readStdin, sessionStore, markUsedFromState } from './gaussian-lib.mjs';

const input = await readStdin();
const { worker, token } = loadEnv();
if (!worker) { process.exit(0); }
const stateDir = path.join(HOME, '.claude', 'gaussian-state');

// First, record which injected memories this turn's reply used (fast, ~5 s cap). Runs every Stop,
// independent of the extraction below, which usually returns early on short turns.
// Each outcome goes to gaussian-state/usage.log (one JSON line) so a silent no-op can be told apart
// from a failed call.
const log = (entry) => {
  try { fs.appendFileSync(path.join(stateDir, 'usage.log'), `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}
`); } catch { /* best-effort */ }
};
await markUsedFromState({ input, stateDir, worker, token, log });

await sessionStore({
  input,
  worker,
  token,
  stateDir,
  sessionKeys: ['session_id'],
  syncClaudeMd: true,
});

process.exit(0);
