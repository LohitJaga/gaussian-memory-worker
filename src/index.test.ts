import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ retrieve: vi.fn(async () => []), updateDecay: vi.fn(async () => ({ decayed: 0 })) }));
vi.mock('./retrieval', async (orig) => ({ ...(await orig<typeof import('./retrieval')>()), retrieve: mocks.retrieve }));
vi.mock('./cron', async (orig) => ({ ...(await orig<typeof import('./cron')>()), updateDecay: mocks.updateDecay }));

import worker from './index';

// Workers-only API; Node's SubtleCrypto lacks it.
(crypto.subtle as any).timingSafeEqual ??= (a: Uint8Array, b: Uint8Array) => a.every((x, i) => x === b[i]);

const bench = (body: object) => worker.fetch(new Request('https://w.invalid/bench/retrieve', {
  method: 'POST',
  headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}), { AUTH_TOKEN: 't' } as any, {} as any);

describe('/bench/retrieve', () => {
  it('reinforces only when the caller opts out of frozen', async () => {
    await bench({ query: 'q' });
    expect((mocks.retrieve.mock.calls[0] as any[])[6]).toMatchObject({ frozen: true, reinforce: false });
    await bench({ query: 'q', frozen: false });
    expect((mocks.retrieve.mock.calls[1] as any[])[6]).toMatchObject({ frozen: false, reinforce: true });
  });
});

describe('scheduled', () => {
  it('skips nightly decay unless NIGHTLY_DECAY is on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await worker.scheduled({} as any, {} as any);
    expect(mocks.updateDecay).not.toHaveBeenCalled();
    await worker.scheduled({} as any, { NIGHTLY_DECAY: 'on' } as any);
    expect(mocks.updateDecay).toHaveBeenCalledTimes(1);
  });
});
