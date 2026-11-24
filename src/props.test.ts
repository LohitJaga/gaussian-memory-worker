import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { sharpenSigma, SIGMA_MAX } from './gaussian';
import { SIGMA_CAP } from './cron';
import { normalizeForExactMatch } from './storage';

const f32 = (min: number, max: number) => fc.float({ min: Math.fround(min), max: Math.fround(max), noNaN: true, noDefaultInfinity: true });
const F = (xs: number[]) => Float32Array.from(xs);

describe('sharpenSigma properties', () => {
  it('widen cap is at least the cron decay cap', () => {
    expect(SIGMA_MAX).toBeGreaterThanOrEqual(SIGMA_CAP);
  });

  it('contradicted=true never lowers any sigma component in (0, SIGMA_CAP]', () => {
    fc.assert(fc.property(fc.array(f32(1e-3, SIGMA_CAP), { minLength: 1, maxLength: 8 }), xs => {
      const out = sharpenSigma(F(xs), 0.85, 0.15, true);
      for (let i = 0; i < xs.length; i++) {
        expect(out[i]).toBeGreaterThanOrEqual(Math.fround(xs[i]));
        expect(out[i]).toBeLessThanOrEqual(SIGMA_MAX);
      }
    }), { numRuns: 1000 });
  });

  it('contradicted=false never raises any sigma component, for any domain size', () => {
    fc.assert(fc.property(fc.array(f32(1e-3, 3), { minLength: 1, maxLength: 8 }), fc.integer({ min: 0, max: 40 }), (xs, dom) => {
      const out = sharpenSigma(F(xs), 0.85, 0.15, false, dom);
      for (let i = 0; i < xs.length; i++) { expect(out[i]).toBeLessThanOrEqual(Math.fround(xs[i])); }
    }), { numRuns: 1000 });
  });
});

describe('normalizeForExactMatch properties', () => {
  it('is idempotent and emits single-spaced tokens of letters/digits/+#./-', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 80 }), s => {
      const n = normalizeForExactMatch(s);
      expect(normalizeForExactMatch(n)).toBe(n);
      expect(n).toMatch(/^([\p{L}\p{M}\p{N}+#./-]+( [\p{L}\p{M}\p{N}+#./-]+)*)?$/u);
    }), { numRuns: 1000 });
  });

  // storeMemory treats equal normalizations as the SAME memory (merges, drops the new text).
  it('only collapses texts that differ in case/punctuation/whitespace', () => {
    const words = fc.constantFrom('Prefers', 'C', 'C++', 'C#', 'F#', 'for', 'systems', 'work', '1.2', '12', 'naïve', 'naive', '日本語', 'メモ', '-', '!');
    fc.assert(fc.property(fc.array(words, { minLength: 1, maxLength: 5 }), fc.array(words, { minLength: 1, maxLength: 5 }), (a, b) => {
      const ta = a.join(' '), tb = b.join(' ');
      if (normalizeForExactMatch(ta) !== normalizeForExactMatch(tb)) { return; }
      const strip = (t: string) => t.toLowerCase().replace(/[\s.,!?;:'"()-]+/g, ' ').trim();
      expect(strip(ta)).toBe(strip(tb));
    }), { numRuns: 2000 });
  });
});
