import type { LayoutBounds } from './relationshipLayout';

export interface Viewport2D {
  panX: number;
  panY: number;
  zoom: number;
}

export interface CanvasSize {
  width: number;
  height: number;
}

export const MIN_FIT_ZOOM = 0.15;
export const MAX_FIT_ZOOM = 1.6;
export const READABLE_ENTRY_MIN_ZOOM = 0.72;
export const HUD_SAFE_TOP_INSET = 48;

const MIN_PADDING = 32;
const MAX_PADDING = 64;
const PADDING_RATIO = 0.06;

export function computeFitPadding(width: number, height: number): number {
  return Math.min(MAX_PADDING, Math.max(MIN_PADDING, Math.min(width, height) * PADDING_RATIO));
}

/**
 * Camera that frames every node and header inside the canvas, with adaptive
 * padding. The returned viewport is always computed against the supplied canvas
 * size, so callers must pass the *measured* container size — never a fallback
 * default, or the framed graph will be offset off-canvas.
 */
export function fitViewportToBounds(
  bounds: LayoutBounds,
  width: number,
  height: number,
  topInset = 0
): Viewport2D {
  if (width <= 0 || height <= 0) {
    return { panX: 0, panY: 0, zoom: 1.0 };
  }

  const safeTop = Math.max(0, Math.min(topInset, Math.max(0, height - 140)));

  if (bounds.width <= 0 || bounds.height <= 0) {
    return { panX: width / 2, panY: (height + safeTop) / 2, zoom: 1.0 };
  }

  const padding = computeFitPadding(width, height);
  const availableW = Math.max(100, width - padding * 2);
  const availableH = Math.max(100, height - padding * 2 - safeTop);

  const zoomX = availableW / bounds.width;
  const zoomY = availableH / bounds.height;
  const zoom = Math.min(MAX_FIT_ZOOM, Math.max(MIN_FIT_ZOOM, Math.min(zoomX, zoomY)));

  return {
    panX: width / 2 - bounds.centerX * zoom,
    panY: (height + safeTop) / 2 - bounds.centerY * zoom,
    zoom,
  };
}

/**
 * Frames the focus neighborhood at a readable scale on initial entry:
 * uses full fit when cards remain >= READABLE_ENTRY_MIN_ZOOM (~11px text),
 * otherwise frames around the focus node at ~0.85 zoom with bias toward the populated side.
 */
export function frameFocusReadable(
  bounds: LayoutBounds,
  focusPos: { x: number; y: number },
  width: number,
  height: number,
  topInset = 0
): Viewport2D {
  const fullFit = fitViewportToBounds(bounds, width, height, topInset);
  if (width <= 0 || height <= 0 || bounds.width <= 0 || bounds.height <= 0) {
    return fullFit;
  }
  if (fullFit.zoom >= READABLE_ENTRY_MIN_ZOOM) {
    return fullFit;
  }
  const safeTop = Math.max(0, Math.min(topInset, Math.max(0, height - 140)));
  const zoom = 0.85;
  const biasX = Math.max(-width * 0.18, Math.min(width * 0.18, (focusPos.x - bounds.centerX) * zoom * 0.35));
  const biasY = Math.max(-height * 0.12, Math.min(height * 0.12, (focusPos.y - bounds.centerY) * zoom * 0.25));
  return {
    panX: width / 2 - focusPos.x * zoom + biasX,
    panY: (height + safeTop) / 2 - focusPos.y * zoom + biasY,
    zoom,
  };
}

/**
 * Keeps the world point that sat under the canvas center under the new center
 * after the container is resized. Used when the user has manually panned or
 * zoomed, so a resize does not throw away their framing.
 */
export function recenterViewportForResize(
  viewport: Viewport2D,
  previous: CanvasSize,
  next: CanvasSize
): Viewport2D {
  return {
    panX: viewport.panX + (next.width - previous.width) / 2,
    panY: viewport.panY + (next.height - previous.height) / 2,
    zoom: viewport.zoom,
  };
}

/** Returns true when the graph bounds fit inside the canvas at this viewport. */
export function isBoundsVisible(
  bounds: LayoutBounds,
  viewport: Viewport2D,
  width: number,
  height: number
): boolean {
  if (bounds.width <= 0 || bounds.height <= 0) return true;
  const left = viewport.panX + bounds.minX * viewport.zoom;
  const right = viewport.panX + bounds.maxX * viewport.zoom;
  const top = viewport.panY + bounds.minY * viewport.zoom;
  const bottom = viewport.panY + bounds.maxY * viewport.zoom;
  const epsilon = 0.5;
  return (
    left >= -epsilon &&
    top >= -epsilon &&
    right <= width + epsilon &&
    bottom <= height + epsilon
  );
}
