import { describe, expect, it } from 'vitest';
import {
  GRAPH_MOTION_TIMINGS,
  buildSafeTransitionStartViewport,
  interpolateViewport2D,
  type CameraPose2D,
} from '../motionPolicy';

function worldCenter(pose: CameraPose2D, cssWidth: number, cssHeight: number) {
  return {
    cx: (cssWidth / 2 - pose.x) / pose.k,
    cy: (cssHeight / 2 - pose.y) / pose.k,
  };
}

describe('graphMotionPolicy', () => {
  it('defines positive finite graph motion timings', () => {
    expect(Number.isFinite(GRAPH_MOTION_TIMINGS.fitMs)).toBe(true);
    expect(Number.isFinite(GRAPH_MOTION_TIMINGS.modeTransitionMs)).toBe(true);
    expect(GRAPH_MOTION_TIMINGS.fitMs).toBeGreaterThan(0);
    expect(GRAPH_MOTION_TIMINGS.modeTransitionMs).toBeGreaterThanOrEqual(GRAPH_MOTION_TIMINGS.fitMs);
  });

  describe('buildSafeTransitionStartViewport', () => {
    it('preserves world center at cssWidth/2, cssHeight/2 and scales by scaleFactor', () => {
      const target: CameraPose2D = { x: 140, y: -60, k: 1.5 };
      const cssWidth = 1280;
      const cssHeight = 800;

      const defaultStart = buildSafeTransitionStartViewport(target, cssWidth, cssHeight);
      expect(defaultStart.k).toBeCloseTo(target.k * 0.88, 10);
      const targetCenter = worldCenter(target, cssWidth, cssHeight);
      const defaultCenter = worldCenter(defaultStart, cssWidth, cssHeight);
      expect(defaultCenter.cx).toBeCloseTo(targetCenter.cx, 10);
      expect(defaultCenter.cy).toBeCloseTo(targetCenter.cy, 10);

      const customStart = buildSafeTransitionStartViewport(target, cssWidth, cssHeight, 0.75);
      expect(customStart.k).toBeCloseTo(target.k * 0.75, 10);
      const customCenter = worldCenter(customStart, cssWidth, cssHeight);
      expect(customCenter.cx).toBeCloseTo(targetCenter.cx, 10);
      expect(customCenter.cy).toBeCloseTo(targetCenter.cy, 10);
    });

    it('returns target unchanged when dimensions or scale are invalid', () => {
      const target: CameraPose2D = { x: 100, y: 200, k: 1.2 };
      expect(buildSafeTransitionStartViewport(target, 0, 800)).toEqual(target);
      expect(buildSafeTransitionStartViewport(target, 1280, -10)).toEqual(target);
      expect(buildSafeTransitionStartViewport({ x: 100, y: 200, k: 0 }, 1280, 800)).toEqual({
        x: 100,
        y: 200,
        k: 0,
      });
      expect(buildSafeTransitionStartViewport({ x: 100, y: 200, k: Number.NaN }, 1280, 800).k).toBeNaN();
    });
  });

  describe('interpolateViewport2D', () => {
    const from: CameraPose2D = { x: 100, y: 50, k: 0.5 };
    const to: CameraPose2D = { x: -200, y: 300, k: 2.0 };
    const cssWidth = 1000;
    const cssHeight = 600;

    it('returns exact from at t<=0 and exact to at t>=1', () => {
      expect(interpolateViewport2D(from, to, 0, cssWidth, cssHeight)).toEqual(from);
      expect(interpolateViewport2D(from, to, -0.5, cssWidth, cssHeight)).toEqual(from);
      expect(interpolateViewport2D(from, to, 1, cssWidth, cssHeight)).toEqual(to);
      expect(interpolateViewport2D(from, to, 1.5, cssWidth, cssHeight)).toEqual(to);
    });

    it('interpolates logarithmically in k and smoothly in world center', () => {
      const mid = interpolateViewport2D(from, to, 0.5, cssWidth, cssHeight);
      // At t = 0.5, cubic ease-in-out is 0.5: log-scale midpoint is sqrt(0.5 * 2.0) = 1.0 (not linear 1.25).
      expect(mid.k).toBeCloseTo(Math.sqrt(from.k * to.k), 10);

      const fromCenter = worldCenter(from, cssWidth, cssHeight);
      const toCenter = worldCenter(to, cssWidth, cssHeight);
      const midCenter = worldCenter(mid, cssWidth, cssHeight);
      expect(midCenter.cx).toBeCloseTo((fromCenter.cx + toCenter.cx) / 2, 10);
      expect(midCenter.cy).toBeCloseTo((fromCenter.cy + toCenter.cy) / 2, 10);

      const q1 = interpolateViewport2D(from, to, 0.25, cssWidth, cssHeight);
      const q3 = interpolateViewport2D(from, to, 0.75, cssWidth, cssHeight);
      // Cubic ease at 0.25 is 0.0625, at 0.75 is 0.9375.
      expect(q1.k).toBeCloseTo(from.k * Math.pow(to.k / from.k, 0.0625), 10);
      expect(q3.k).toBeCloseTo(from.k * Math.pow(to.k / from.k, 0.9375), 10);
      expect(from.k).toBeLessThan(q1.k);
      expect(q1.k).toBeLessThan(mid.k);
      expect(mid.k).toBeLessThan(q3.k);
      expect(q3.k).toBeLessThan(to.k);
    });

    it('falls back to linear interpolation when viewport dimensions or scales are non-positive', () => {
      const mid = interpolateViewport2D(from, to, 0.5, 0, cssHeight);
      expect(mid).toEqual({
        x: (from.x + to.x) / 2,
        y: (from.y + to.y) / 2,
        k: (from.k + to.k) / 2,
      });
    });
  });
});
