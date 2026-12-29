export interface CanvasFrameMetrics {
  cssWidth: number;
  cssHeight: number;
  backingWidth: number;
  backingHeight: number;
  dpr: number;
  valid: boolean;
}

const MAX_BACKING_DIM = 8192;

/**
 * Measures the live CSS content box and integer backing-store dimensions for a canvas
 * container, preferring `devicePixelContentBoxSize` when available and falling back to
 * rounded `cssSize * dpr`.
 */
export function measureCanvasFrameMetrics(
  container: HTMLElement,
  entry?: ResizeObserverEntry,
  maxDpr = 2.5
): CanvasFrameMetrics {
  const rect = container.getBoundingClientRect();
  const cssWidth = entry?.contentRect?.width && entry.contentRect.width > 0
    ? entry.contentRect.width
    : rect.width || container.clientWidth;
  const cssHeight = entry?.contentRect?.height && entry.contentRect.height > 0
    ? entry.contentRect.height
    : rect.height || container.clientHeight;

  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) {
    return { cssWidth: 0, cssHeight: 0, backingWidth: 0, backingHeight: 0, dpr: 1, valid: false };
  }

  const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const maxSafeDpr = Math.min(maxDpr, MAX_BACKING_DIM / cssWidth, MAX_BACKING_DIM / cssHeight);
  const dpr = Math.min(Math.max(0.5, rawDpr), maxSafeDpr);

  const dpBox = (entry as ResizeObserverEntry & {
    devicePixelContentBoxSize?: ReadonlyArray<{ inlineSize: number; blockSize: number }>;
  })?.devicePixelContentBoxSize?.[0];

  let rawBackingW = dpBox && dpBox.inlineSize > 0
    ? Math.round(dpBox.inlineSize)
    : Math.round(cssWidth * dpr);
  let rawBackingH = dpBox && dpBox.blockSize > 0
    ? Math.round(dpBox.blockSize)
    : Math.round(cssHeight * dpr);

  if (rawBackingW > MAX_BACKING_DIM || rawBackingH > MAX_BACKING_DIM || (dpBox && rawDpr > maxDpr)) {
    rawBackingW = Math.round(cssWidth * dpr);
    rawBackingH = Math.round(cssHeight * dpr);
  }

  const backingWidth = Math.max(1, Math.min(MAX_BACKING_DIM, rawBackingW));
  const backingHeight = Math.max(1, Math.min(MAX_BACKING_DIM, rawBackingH));

  return { cssWidth, cssHeight, backingWidth, backingHeight, dpr, valid: true };
}

/**
 * Synchronizes the HTMLCanvasElement backing-store dimensions only when integers change,
 * resets the 2D context transform so logical CSS coordinates map 1:1 without distortion,
 * and clears the full logical viewport.
 */
export function syncCanvasBackingStore(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  metrics: CanvasFrameMetrics
): boolean {
  if (!metrics.valid) return false;

  if (canvas.width !== metrics.backingWidth || canvas.height !== metrics.backingHeight) {
    canvas.width = metrics.backingWidth;
    canvas.height = metrics.backingHeight;
  }

  const scaleX = metrics.backingWidth / metrics.cssWidth;
  const scaleY = metrics.backingHeight / metrics.cssHeight;
  ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
  ctx.clearRect(0, 0, metrics.cssWidth, metrics.cssHeight);
  return true;
}

/**
 * Subscribes to `devicePixelRatio` changes (browser zoom / display move) without polling.
 */
export function subscribeDprChange(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  let mql: MediaQueryList | null = null;
  let disposed = false;

  const listen = () => {
    if (disposed) return;
    if (mql) {
      mql.removeEventListener?.('change', handleChange);
    }
    try {
      mql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mql.addEventListener?.('change', handleChange);
    } catch {
      mql = null;
    }
  };

  const handleChange = () => {
    onChange();
    listen();
  };

  listen();
  return () => {
    disposed = true;
    mql?.removeEventListener?.('change', handleChange);
  };
}
