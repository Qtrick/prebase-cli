import { describe, it, expect, vi, afterEach } from 'vitest';
import { measureCanvasFrameMetrics, syncCanvasBackingStore } from '../canvasFrameMetrics';

function makeContainer(width: number, height: number): HTMLElement {
  return {
    getBoundingClientRect: () => ({ width, height } as DOMRect),
    clientWidth: width,
    clientHeight: height,
  } as unknown as HTMLElement;
}

describe('canvasFrameMetrics DPR clamping and uniform scaling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('handles 1x, fractional (1.25x, 1.5x), and Retina 2x DPR accurately', () => {
    for (const dpr of [1, 1.25, 1.5, 2]) {
      vi.stubGlobal('window', { devicePixelRatio: dpr });
      const m = measureCanvasFrameMetrics(makeContainer(1000, 600));
      expect(m.valid).toBe(true);
      expect(m.dpr).toBe(dpr);
      expect(m.backingWidth).toBe(Math.round(1000 * dpr));
      expect(m.backingHeight).toBe(Math.round(600 * dpr));
    }
  });

  it('clamps abnormal DPR and large viewports uniformly without aspect distortion', () => {
    vi.stubGlobal('window', { devicePixelRatio: 4 });
    const m = measureCanvasFrameMetrics(makeContainer(5000, 3000));
    expect(m.valid).toBe(true);
    // MAX_BACKING_DIM is 8192 -> maxSafeDpr = 8192 / 5000 = 1.6384
    expect(m.backingWidth).toBeLessThanOrEqual(8192);
    expect(m.backingHeight).toBeLessThanOrEqual(8192);
    const scaleX = m.backingWidth / m.cssWidth;
    const scaleY = m.backingHeight / m.cssHeight;
    expect(Math.abs(scaleX - scaleY)).toBeLessThan(0.01);
  });

  it('clamps devicePixelContentBoxSize when exceeding MAX_BACKING_DIM', () => {
    vi.stubGlobal('window', { devicePixelRatio: 3 });
    const entry = {
      contentRect: { width: 4500, height: 3000 },
      devicePixelContentBoxSize: [{ inlineSize: 13500, blockSize: 9000 }],
    } as unknown as ResizeObserverEntry;
    const m = measureCanvasFrameMetrics(makeContainer(4500, 3000), entry);
    expect(m.valid).toBe(true);
    expect(m.backingWidth).toBeLessThanOrEqual(8192);
    expect(m.backingHeight).toBeLessThanOrEqual(8192);
    expect(Math.abs(m.backingWidth / m.cssWidth - m.backingHeight / m.cssHeight)).toBeLessThan(0.01);
  });

  it('returns invalid for zero/collapsed dimensions and sets uniform transform in syncCanvasBackingStore', () => {
    expect(measureCanvasFrameMetrics(makeContainer(0, 500)).valid).toBe(false);
    expect(measureCanvasFrameMetrics(makeContainer(500, 0)).valid).toBe(false);

    vi.stubGlobal('window', { devicePixelRatio: 2 });
    const metrics = measureCanvasFrameMetrics(makeContainer(640, 480));
    const canvas = { width: 0, height: 0 } as unknown as HTMLCanvasElement;
    const setTransform = vi.fn();
    const clearRect = vi.fn();
    const ctx = { setTransform, clearRect } as unknown as CanvasRenderingContext2D;

    expect(syncCanvasBackingStore(canvas, ctx, metrics)).toBe(true);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(960);
    expect(setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    expect(clearRect).toHaveBeenCalledWith(0, 0, 640, 480);
  });
});
