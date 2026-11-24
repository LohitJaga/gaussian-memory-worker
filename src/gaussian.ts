// Gaussian math — port of gaussian.py

import { dotProduct } from './embed';

export function bhattacharyyaDistance(
  muA: Float32Array, sigmaA: Float32Array,
  muB: Float32Array, sigmaB: Float32Array
): number {
  const dim = muA.length;
  let term1 = 0;
  let term2 = 0;

  const EPS = 1e-7;
  for (let i = 0; i < dim; i++) {
    const sigmaAvg = (sigmaA[i] + sigmaB[i]) / 2 + EPS;
    const diff = muA[i] - muB[i];
    term1 += (diff * diff) / sigmaAvg;
    term2 += Math.log(sigmaAvg / (Math.sqrt(sigmaA[i] * sigmaB[i]) + EPS));
  }

  return 0.125 * term1 + 0.5 * term2;
}

export function kalmanMerge(
  muA: Float32Array, sigmaA: Float32Array,
  muB: Float32Array, sigmaB: Float32Array
): [Float32Array, Float32Array] {
  const dim = muA.length;
  const muNew = new Float32Array(dim);
  const sigmaNew = new Float32Array(dim);

  const EPS = 1e-9; // guard against zero sigma (corrupted row) producing NaN mu
  for (let i = 0; i < dim; i++) {
    const sa = sigmaA[i] > EPS ? sigmaA[i] : EPS;
    const sb = sigmaB[i] > EPS ? sigmaB[i] : EPS;
    sigmaNew[i] = 1.0 / (1.0 / sa + 1.0 / sb);
    muNew[i] = sigmaNew[i] * (muA[i] / sa + muB[i] / sb);
  }

  return [muNew, sigmaNew];
}

export function shouldMerge(
  muA: Float32Array, sigmaA: Float32Array,
  muB: Float32Array, sigmaB: Float32Array,
  threshold = 0.15
): boolean {
  return bhattacharyyaDistance(muA, sigmaA, muB, sigmaB) < threshold;
}

// Upper bound for any sigma component. cron's decay cap (SIGMA_CAP) is this same value, so a
// contradiction widen can never pull an already-decayed sigma back down.
export const SIGMA_MAX = 2.0;

// contradicted=true: memory conflicts with others — increase uncertainty instead of sharpen
// domainSize: sparse domains (low count) get a higher floor, keeping memories fuzzier longer
export function sharpenSigma(
  sigma: Float32Array,
  factor = 0.85,
  floor = 0.15,
  contradicted = false,
  domainSize = 10
): Float32Array {
  if (contradicted) {
    // Widen sigma on contradiction — opposite of sharpening; never lowers a component
    return sigma.map(s => Math.max(s, Math.min(s * 1.2, SIGMA_MAX))) as Float32Array;
  }
  // Sparse domains keep a higher floor so memories don't collapse prematurely
  const adaptiveFloor = domainSize < 5 ? 0.35 : domainSize < 15 ? 0.25 : floor;
  // The floor only stops sharpening; it never raises an already-sharper sigma
  return sigma.map(s => Math.min(s, Math.max(s * factor, adaptiveFloor))) as Float32Array;
}

export function decaySigma(sigma: Float32Array, delta = 0.02): Float32Array {
  return sigma.map(s => s + delta) as Float32Array;
}

export function initialSigma(_domain: string, emotionalIntensity = 0.0, dim: number): Float32Array {
  let base = 0.5;
  if (emotionalIntensity > 0.7) { base *= 0.5; }
  else if (emotionalIntensity > 0.4) { base *= 0.75; }
  return new Float32Array(dim).fill(base);
}

// Delegates to embed.ts's dotProduct — same raw-dot-product math over already-unit-normalized
// vectors, kept as one implementation instead of two independently-maintained copies.
export function cosine(a: Float32Array, b: Float32Array): number {
  return dotProduct(a, b);
}

export function meanSigma(sigma: Float32Array): number {
  return sigma.reduce((a, b) => a + b, 0) / sigma.length;
}

export function serializeSigma(sigma: Float32Array): string {
  const bytes = new Uint8Array(sigma.buffer, sigma.byteOffset, sigma.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) { binary += String.fromCharCode(bytes[i]); }
  return btoa(binary);
}

export function deserializeSigma(b64: string): Float32Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) { bytes[i] = binary.charCodeAt(i); }
  return new Float32Array(bytes.buffer);
}

// Bhattacharyya-based retrieval score in [0,1]. High when query and memory are
// distributionally similar (low cosine distance + matched uncertainty levels).
export function distributionalScore(cosineSim: number, querySigma: number, memorySigma: number): number {
  if (!Number.isFinite(querySigma) || querySigma <= 0 || !Number.isFinite(memorySigma) || memorySigma <= 0) { return 0.5; }
  const muDistSq = 2 * (1 - Math.max(0, cosineSim));
  const sigmaAvg = (querySigma + memorySigma) / 2;
  const term1 = 0.125 * muDistSq / sigmaAvg;
  const term2 = 0.5 * Math.log(sigmaAvg / Math.sqrt(querySigma * memorySigma));
  return Math.exp(-(term1 + term2));
}
