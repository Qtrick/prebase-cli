import { describe, it, expect } from 'vitest';
import { computeClassicalMds2D } from '../branchSimilarityMds';

function dist2D(a: { x: number; y: number }, b: { x: number; y: number }) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

describe('branchSimilarityMds', () => {
  it('handles 2-node exact distance', () => {
    const res = computeClassicalMds2D([
      [0, 0.8],
      [0.8, 0],
    ]);
    expect(res.method).toBe('classical-mds');
    expect(res.stress).toBeLessThan(1e-9);
    expect(dist2D(res.points[0], res.points[1])).toBeCloseTo(0.8, 6);
  });

  it('embeds equilateral triangle with near-zero stress', () => {
    const d = 0.6;
    const res = computeClassicalMds2D([
      [0, d, d],
      [d, 0, d],
      [d, d, 0],
    ]);
    expect(res.method).toBe('classical-mds');
    expect(res.stress).toBeLessThan(1e-6);
    expect(dist2D(res.points[0], res.points[1])).toBeCloseTo(d, 5);
    expect(dist2D(res.points[1], res.points[2])).toBeCloseTo(d, 5);
    expect(dist2D(res.points[0], res.points[2])).toBeCloseTo(d, 5);
  });

  it('embeds collinear points cleanly with zero NaN', () => {
    const res = computeClassicalMds2D([
      [0, 0.3, 0.9],
      [0.3, 0, 0.6],
      [0.9, 0.6, 0],
    ]);
    expect(res.method).toBe('classical-mds');
    expect(res.stress).toBeLessThan(1e-6);
    for (const pt of res.points) {
      expect(Number.isFinite(pt.x)).toBe(true);
      expect(Number.isFinite(pt.y)).toBe(true);
    }
  });

  it('handles coincident zero-distance points without NaN', () => {
    const res = computeClassicalMds2D([
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(res.stress).toBe(0);
    for (const pt of res.points) {
      expect(Number.isFinite(pt.x)).toBe(true);
      expect(Number.isFinite(pt.y)).toBe(true);
    }
  });

  it('falls back to reference-radial when stress exceeds 0.25 on non-Euclidean distances', () => {
    // 4 points where 0->1,2,3 are distance 0.2, but 1,2,3 are mutually 1.0 apart (violates 2D Euclidean embeddability)
    const res = computeClassicalMds2D(
      [
        [0, 0.2, 0.2, 0.2],
        [0.2, 0, 1.0, 1.0],
        [0.2, 1.0, 0, 1.0],
        [0.2, 1.0, 1.0, 0],
      ],
      0
    );
    expect(res.method).toBe('reference-radial');
    expect(dist2D(res.points[0], res.points[1])).toBeCloseTo(0.2, 6);
    for (const pt of res.points) {
      expect(Number.isFinite(pt.x)).toBe(true);
      expect(Number.isFinite(pt.y)).toBe(true);
    }
  });
});
