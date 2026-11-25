#!/usr/bin/env node
// Stop hook — extracts facts from this session's transcript into Gaussian memory,
// and pushes CLAUDE.md to KV for cross-device sync.
import path from 'node:path';
import { HOME, loadEnv, readStdin, sessionStore, markUsedFromState } from './gaussian-lib.mjs';

const input = await readStdin();
const { worker, token } = loadEnv();
if (!worker) { process.exit(0); }
const stateDir = path.join(HOME, '.claude', 'gaussian-state');

// First, record which injected memories this turn's reply used (fast, ~5 s cap). Runs every Stop,
// independent of the extraction below, which usually returns early on short turns.
await markUsedFromState({ input, stateDir, worker, token });

await sessionStore({
  input,
  worker,
  token,
  stateDir,
  sessionKeys: ['session_id'],
  syncClaudeMd: true,
});

process.exit(0);
