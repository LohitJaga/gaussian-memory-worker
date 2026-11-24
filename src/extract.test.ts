import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callAI: vi.fn(),
  storeMemory: vi.fn(),
}));

vi.mock('./ai', async (orig) => ({ ...(await orig<typeof import('./ai')>()), callAI: mocks.callAI }));
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), storeMemory: mocks.storeMemory }));
vi.mock('./embed', async (orig) => ({
  ...(await orig<typeof import('./embed')>()),
  embed: vi.fn(async () => new Float32Array([1, 0, 0, 0])),
  // Orthogonal vectors so the intra-batch 0.92 dedup never fires.
  batchEmbed: vi.fn(async (texts: string[]) => texts.map((_, i) => {
    const v = new Float32Array(16); v[i % 16] = 1; return v;
  })),
}));
vi.mock('./domain', async (orig) => ({
  ...(await orig<typeof import('./domain')>()),
  classifyDomainForStore: vi.fn(async () => ({ domain: 'tech', confident: true })),
  updateDomainCentroid: vi.fn(async () => {}),
}));
vi.mock('./microcluster', () => ({
  assignMicroCluster: vi.fn(async () => ({ clusterId: null, isNew: false })),
  commitMicroClusterAssignment: vi.fn(async () => {}),
}));

import {
  handleToolCall, stripInjectedContext, isInjectedSegment, isJunkFact, stripRelativeAge, buildExtractionPrompt, buildSessionSummary,
} from './tools';
import { embed } from './embed';

const INJECTED_TURN = '[Assistant]: UserPromptSubmit hook additional context: Relevant session context\n' +
  '[1.54] (tech/episodic) 23d ago ● Chose Cloudflare D1 over PlanetScale for zero egress fees | ' +
  'Session 2026-11-01: Switched extractor to Llama 3.3 70B because GLM failed on JSON';
const USER_TURN = '[User]: I decided to cap retrieval at topK=5 because the hook prompt was too long';

describe('stripInjectedContext', () => {
  it('drops the injected hook turn, including its "|"-joined session summary', () => {
    const out = stripInjectedContext(`${USER_TURN} | ${INJECTED_TURN}`);
    expect(out).toBe(USER_TURN);
  });

  it('drops formatter lines and Current time markers', () => {
    expect(stripInjectedContext('[User]: Current time: 2026-11-24 10:00 something long enough')).toBe('');
    expect(stripInjectedContext('[Assistant]: [0.91] (career/semantic) 4d ago ◑ Targets Google and Amazon new grad roles')).toBe('');
  });

  it('removes a <system-reminder> block but keeps the rest of the user turn', () => {
    const out = stripInjectedContext('[User]: <system-reminder>Relevant session context [1.2] (x/y) 1d ago ● z</system-reminder> switched the cron schedule to 06:00 UTC daily');
    expect(out).toBe('[User]:   switched the cron schedule to 06:00 UTC daily');
  });

  it('drops only the injected turn from a 30k tail that starts mid-turn', () => {
    const turns: string[] = [];
    for (let i = 0; i < 160; i++) {
      turns.push(i % 2 ? `[Assistant]: Applied change ${i} to the cron decay window and reran tests ${'y'.repeat(150)}`
        : `[User]: Decided to set parameter ${i} for the retrieval pipeline because recall dropped ${'z'.repeat(150)}`);
      if (i === 80) { turns.push(INJECTED_TURN); }
    }
    const log = turns.join(' | ').slice(-30000);
    expect(log).not.toMatch(/^\[(User|Assistant)\]:/);
    const out = stripInjectedContext(log);
    expect(out).not.toMatch(/UserPromptSubmit|Relevant session context|Chose Cloudflare D1|Session 2026-11-01/);
    const kept = out.split(' | ');
    const expected = log.split(/ \| (?=\[(?:User|Assistant)\]:)/).filter(t => t !== INJECTED_TURN);
    expect(kept).toEqual(expected);
  });

  it('keeps turns that discuss the markers in prose and strips only anchored lines', () => {
    const prose = '[User]: Why does the hook add a Relevant session context header and a Current time: line? Also the Deferred tools list';
    expect(stripInjectedContext(prose)).toBe(prose);
    expect(stripInjectedContext(`[User]: Current time: Monday, November 23, 2026\nSet the decay half-life to 45 days for episodic | ${prose}`))
      .toBe(`[User]: Set the decay half-life to 45 days for episodic | ${prose}`);
    expect(stripInjectedContext('[Assistant]: # Environment\n - Primary working directory: C:/x\nMoved the env config into wrangler.toml for staging'))
      .toBe('[Assistant]: Moved the env config into wrangler.toml for staging');
    expect(isInjectedSegment(prose)).toBe(false);
  });

  it('removes only marked lines from an unlabelled log', () => {
    const log = 'Relevant session context\n[1.54] (tech/episodic) 3d ago ● old fact\nUser set decay to 0.6 for episodic memories';
    expect(stripInjectedContext(log)).toBe('User set decay to 0.6 for episodic memories');
  });
});

describe('isJunkFact', () => {
  it('keeps facts that carry a relative age (the age is stripped instead)', () => {
    expect(isJunkFact('Switched to D1 23 days ago because of egress fees')).toBe(false);
    expect(isJunkFact('Received a 56 on an exam in STAT 513 10 days ago')).toBe(false);
  });

  it('rejects meta starters', () => {
    for (const s of ['Established context for the session about memory', 'Current time is 2026-11-24 10:00 UTC',
      'Used current date 2026-11-24 to resolve dates', 'Defined storage triggers for memory_auto_store',
      'Session context updated with recent decisions']) {
      expect(isJunkFact(s)).toBe(true);
    }
  });

  it('keeps ordinary facts with numbers and absolute dates', () => {
    expect(isJunkFact('Set decay half-life to 30 days for episodic memories on 2026-11-20')).toBe(false);
    expect(isJunkFact('Chose Cloudflare D1 over PlanetScale for zero egress fees')).toBe(false);
  });
});

describe('buildExtractionPrompt', () => {
  it('has the user-only, ignore-recalled-memory and absolute-date rules', () => {
    const p = buildExtractionPrompt('2026-11-24');
    expect(p).toContain('Today: 2026-11-24');
    expect(p).toMatch(/only what the USER stated, decided, or did/);
    expect(p).toMatch(/Never store the assistant's suggestions/);
    expect(p).toMatch(/Ignore recalled-memory or context blocks/);
    expect(p).toMatch(/Never write relative ages/);
  });
});

describe('stripRelativeAge', () => {
  it('removes the age phrase and trailing filler, keeping the fact', () => {
    expect(stripRelativeAge('Received a 56 on an exam in STAT 513 10d ago')).toBe('Received a 56 on an exam in STAT 513');
    expect(stripRelativeAge('Switched to D1 23 days ago ● because of egress fees')).toBe('Switched to D1 because of egress fees');
    expect(stripRelativeAge('Switched to D1 ~3d ago because of egress fees')).toBe('Switched to D1 because of egress fees');
    expect(stripRelativeAge('Chose Llama 3.3 70B 3d ago for extraction')).toBe('Chose Llama 3.3 70B for extraction');
    expect(stripRelativeAge('Moved to Vectorize (about 1mo ago), for embeddings')).toBe('Moved to Vectorize, for embeddings');
    expect(stripRelativeAge('Fixed the cron bug, 2w ago.')).toBe('Fixed the cron bug.');
    expect(stripRelativeAge('Moved to Chicago 5 years ago')).toBe('Moved to Chicago 5 years ago');
    expect(stripRelativeAge('Fixed the cron bug 2 weeks ago.')).toBe('Fixed the cron bug 2 weeks ago.');
    expect(stripRelativeAge('Set decay half-life to 30 days for episodic memories')).toBe('Set decay half-life to 30 days for episodic memories');
  });
});

describe('isInjectedSegment blob noise', () => {
  it('drops system-prompt blob lines', () => {
    for (const s of ['<total_tokens>1000000</total_tokens>', '# Environment', '  # Environment', ' - Primary working directory: C:/x',
      'Deferred tools are listed below']) {
      expect(isInjectedSegment(s)).toBe(true);
    }
    expect(isInjectedSegment('Moved the environment config to wrangler.toml')).toBe(false);
    // A real turn that mentions a token budget is kept; <total_tokens> already catches the blob.
    expect(isInjectedSegment('I have 79% tokens left this week, so keep it cheap')).toBe(false);
  });
});

describe('buildSessionSummary', () => {
  it('needs at least two spawned facts', () => {
    expect(buildSessionSummary([], '2026-11-24')).toBeNull();
    expect(buildSessionSummary(['one fact'], '2026-11-24')).toBeNull();
    expect(buildSessionSummary(['a', 'b'], '2026-11-24')).toBe('Session 2026-11-24: a | b');
  });
});

function makeEnv() {
  const kv = new Map<string, string>();
  return {
    kv,
    env: {
      KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
      DB: { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) },
    } as any,
  };
}

const FACTS = [
  'Chose Cloudflare D1 over PlanetScale because of zero egress fees and edge reads',
  'Capped retrieval at topK=5 because the hook prompt exceeded the context budget',
  'Switched extractor from GLM-4.7-flash to Llama 3.3 70B because GLM broke on JSON',
  'Switched Vectorize to cosine metric 23d ago for the memory index embeddings',
  'Established context for the session regarding Gaussian Memory work and decisions',
];

describe('memory_extract_and_store', () => {
  beforeEach(() => {
    mocks.callAI.mockReset();
    mocks.storeMemory.mockReset();
    mocks.callAI.mockResolvedValue({ response: JSON.stringify(FACTS.map(text => ({ text, type: 'episodic' }))) });
  });

  const factStores = () => mocks.storeMemory.mock.calls.filter(c => c[1] !== 'session');
  const summaryStores = () => mocks.storeMemory.mock.calls.filter(c => c[1] === 'session');

  it('never sends the injected memory block to the extractor', async () => {
    mocks.storeMemory.mockResolvedValue({ action: 'spawned', id: 'x' });
    const { env } = makeEnv();
    await handleToolCall('memory_extract_and_store', { log_text: `${USER_TURN} | ${INJECTED_TURN}` }, env);
    const sent = mocks.callAI.mock.calls[0][2].messages[1].content as string;
    expect(sent).toContain('topK=5');
    expect(sent).not.toMatch(/Relevant session context|23d ago|PlanetScale|Session 2026-11-01/);
  });

  it('strips relative ages and drops meta facts before storing', async () => {
    mocks.storeMemory.mockResolvedValue({ action: 'spawned', id: 'x' });
    const { env } = makeEnv();
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN }, env);
    expect(factStores().map(c => c[0])).toEqual([...FACTS.slice(0, 3), 'Switched Vectorize to cosine metric for the memory index embeddings']);
  });

  it('builds the session summary only from spawned facts', async () => {
    mocks.storeMemory.mockImplementation(async (text: string) =>
      ({ action: text.startsWith('Chose') ? 'merged' : 'spawned', id: 'x' }));
    const { env } = makeEnv();
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN, project: 'p' }, env);
    expect(summaryStores()).toHaveLength(1);
    const summary = summaryStores()[0][0] as string;
    expect(summary).not.toContain('PlanetScale');
    expect(summary).toContain('topK=5');
    expect(summary).toContain('Llama 3.3 70B');
  });

  it('writes no session summary when fewer than two facts spawned', async () => {
    mocks.storeMemory.mockImplementation(async (text: string) =>
      ({ action: text.startsWith('Capped') ? 'spawned' : 'merged', id: 'x' }));
    const { env } = makeEnv();
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN }, env);
    expect(summaryStores()).toHaveLength(0);
  });

  it('writes at most one session summary per project per window', async () => {
    mocks.storeMemory.mockResolvedValue({ action: 'spawned', id: 'x' });
    const { env } = makeEnv();
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN, project: 'p' }, env);
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN, project: 'p' }, env);
    expect(summaryStores()).toHaveLength(1);
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN, project: 'q' }, env);
    expect(summaryStores()).toHaveLength(2);
  });

  it('does not start the summary window when the summary embed fails', async () => {
    mocks.storeMemory.mockResolvedValue({ action: 'spawned', id: 'x' });
    const { env, kv } = makeEnv();
    vi.mocked(embed).mockRejectedValueOnce(new Error('AI down'));
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN, project: 'p' }, env);
    expect(summaryStores()).toHaveLength(0);
    expect(kv.has('session_summary_last:p')).toBe(false);
    await handleToolCall('memory_extract_and_store', { log_text: USER_TURN, project: 'p' }, env);
    expect(summaryStores()).toHaveLength(1);
  });
});
