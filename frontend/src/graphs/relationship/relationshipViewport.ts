import type { LayoutBounds, LayoutColumnHeader } from './relationshipLayout';
import { conciseRoleHeaderTitle, type RelationshipGroup } from './relationshipPresentation';
import { fitTextMiddle } from '../../utils/textFitting';

export const GROUPED_HEADER_FONT = '600 12px system-ui, -apple-system, sans-serif';
export const GROUPED_HEADER_HEIGHT = 14;

export interface GroupedHeaderMetric {
  role: string;
  title: string;
  fullTitle: string;
  x: number;
  y: number;
  width: number;
  height: number;
  topOffset: number;
  bottomOffset: number;
}

let sharedMeasureCtx: CanvasRenderingContext2D | null | undefined;

/** Measures text width in CSS pixels using an offscreen 2D canvas with deterministic fallback. */
export function measureCanvasTextWidth(font: string, text: string): number {
  if (typeof document !== 'undefined') {
    if (sharedMeasureCtx === undefined) {
      const c = document.createElement('canvas');
      sharedMeasureCtx = c.getContext('2d');
    }
    if (sharedMeasureCtx) {
      sharedMeasureCtx.font = font;
      return sharedMeasureCtx.measureText(text).width;
    }
  }
  return text.length * 7.2;
}

export function groupedCardScreenSize(zoom: number): { width: number; height: number } {
  return {
    width: Math.max(80, Math.min(218, 218 * zoom)),
    height: Math.max(30, Math.min(48, 48 * zoom)),
  };
}

/** Computes screen-clamped grouped role header metrics shared by fit, paint, and debug output. */
export function computeGroupedHeaderMetrics(
  groups: readonly RelationshipGroup[],
  headers: readonly LayoutColumnHeader[],
  canvasWidth: number,
  zoom: number,
  measureWidth: (font: string, text: string) => number = measureCanvasTextWidth
): GroupedHeaderMetric[] {
  const activeBands = headers
    .map((header) => ({ header, band: groups.filter((g) => g.role === header.role) }))
    .filter(({ band }) => band.length > 0);
  if (!activeBands.length) return [];

  const maxHeaderW = Math.min(
    240,
    Math.max(72, (Math.max(240, canvasWidth) - 32) / activeBands.length - 12)
  );
  const { height: cardH } = groupedCardScreenSize(zoom);
  const bottomOffset = Math.max(48, cardH / 2 + 18);
  const topOffset = bottomOffset + GROUPED_HEADER_HEIGHT;

  return activeBands.map(({ header, band }) => {
    const x = (Math.min(...band.map((g) => g.x)) + Math.max(...band.map((g) => g.x))) / 2;
    const y = Math.min(...band.map((g) => g.y));
    const conciseTitle = conciseRoleHeaderTitle(header.role, header.title);
    const title = fitTextMiddle(
      conciseTitle,
      maxHeaderW,
      (t) => measureWidth(GROUPED_HEADER_FONT, t),
      GROUPED_HEADER_FONT
    );
    const width = measureWidth(GROUPED_HEADER_FONT, title);
    return {
      role: header.role,
      title,
      fullTitle: header.title,
      x,
      y,
      width,
      height: GROUPED_HEADER_HEIGHT,
      topOffset,
      bottomOffset,
    };
  });
}

/**
 * Bounded screen-space fit solve for grouped horizontal layouts where card and header
 * extents are CSS-clamped rather than purely world-scaled.
 */
export function fitGroupedLayoutToViewport(
  groups: readonly RelationshipGroup[],
  headers: readonly LayoutColumnHeader[],
  width: number,
  height: number,
  topInset = 0,
  measureWidth: (font: string, text: string) => number = measureCanvasTextWidth
): Viewport2D {
  if (width <= 0 || height <= 0 || !groups.length) {
    return { panX: Math.max(0, width / 2), panY: Math.max(0, height / 2), zoom: 1.0 };
  }

  const safeTop = Math.max(16, Math.min(topInset + 16, Math.max(16, height - 140)));
  const padX = Math.max(20, Math.min(computeFitPadding(width, height), 40));
  const padBottom = Math.max(20, Math.min(computeFitPadding(width, height), 36));
  const safeLeft = Math.max(16, padX);
  const safeRight = Math.max(safeLeft + 40, width - padX);
  const safeBottom = Math.max(safeTop + 40, height - padBottom);
  const availableW = safeRight - safeLeft;
  const availableH = safeBottom - safeTop;

  const evalExtents = (zoom: number) => {
    const { width: cardW, height: cardH } = groupedCardScreenSize(zoom);
    const headerMetrics = computeGroupedHeaderMetrics(groups, headers, width, zoom, measureWidth);
    let minSX = Infinity;
    let maxSX = -Infinity;
    let minSY = Infinity;
    let maxSY = -Infinity;
    for (const g of groups) {
      minSX = Math.min(minSX, g.x * zoom - cardW / 2);
      maxSX = Math.max(maxSX, g.x * zoom + cardW / 2);
      minSY = Math.min(minSY, g.y * zoom - cardH / 2);
      maxSY = Math.max(maxSY, g.y * zoom + cardH / 2);
    }
    for (const h of headerMetrics) {
      minSX = Math.min(minSX, h.x * zoom - h.width / 2 - 2);
      maxSX = Math.max(maxSX, h.x * zoom + h.width / 2 + 2);
      minSY = Math.min(minSY, h.y * zoom - h.topOffset);
      maxSY = Math.max(maxSY, h.y * zoom - h.bottomOffset);
    }
    return { minSX, maxSX, minSY, maxSY, reqW: maxSX - minSX, reqH: maxSY - minSY };
  };

  let lo = MIN_FIT_ZOOM;
  let hi = MAX_FIT_ZOOM;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    const ext = evalExtents(mid);
    if (ext.reqW <= availableW && ext.reqH <= availableH) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const finalExt = evalExtents(lo);
  return {
    panX: safeLeft + (availableW - finalExt.reqW) / 2 - finalExt.minSX,
    panY: safeTop + (availableH - finalExt.reqH) / 2 - finalExt.minSY,
    zoom: lo,
  };
}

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
export const HUD_SAFE_TOP_INSET = 96;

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
