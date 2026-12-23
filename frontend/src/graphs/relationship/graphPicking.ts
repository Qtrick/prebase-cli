export interface PickableGlyph {
  id: string;
  shape: 'circle' | 'rect';
  /** Screen-space center X (CSS px relative to canvas left) */
  sx: number;
  /** Screen-space center Y (CSS px relative to canvas top) */
  sy: number;
  /** Screen-space radius for circle, or half-width for rect */
  rx: number;
  /** Screen-space radius for circle, or half-height for rect */
  ry: number;
  /** Paint order (higher = drawn later / on top) */
  order: number;
}

export interface PickableEdge {
  id: string;
  points: ReadonlyArray<{ x: number; y: number }>;
}

export function pointToSegmentDistance(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * Deterministic screen-space glyph picking:
 * 1. Exact body hits always beat slop hits; among multiple exact hits, topmost paint order wins.
 * 2. If no exact body hit, bounded CSS slop (+6px, min effective radius 11px for isolated tiny dots)
 *    picks the glyph with the smallest normalized distance to its boundary/center.
 */
export function pickGlyphAtScreenPoint(
  px: number,
  py: number,
  glyphs: ReadonlyArray<PickableGlyph>,
  slopCssPx = 6,
): PickableGlyph | null {
  let exactBest: PickableGlyph | null = null;
  let slopBest: PickableGlyph | null = null;
  let slopBestDist = Infinity;

  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    if (g.shape === 'circle') {
      const dist = Math.hypot(px - g.sx, py - g.sy);
      if (dist <= g.rx) {
        if (!exactBest || g.order > exactBest.order) {
          exactBest = g;
        }
        continue;
      }
      const maxHitR = Math.max(g.rx + slopCssPx, 11);
      if (dist <= maxHitR) {
        const edgeDist = dist - g.rx;
        if (edgeDist < slopBestDist - 1e-6 || (Math.abs(edgeDist - slopBestDist) <= 1e-6 && (!slopBest || g.order > slopBest.order))) {
          slopBestDist = edgeDist;
          slopBest = g;
        }
      }
    } else {
      const dx = Math.max(0, Math.abs(px - g.sx) - g.rx);
      const dy = Math.max(0, Math.abs(py - g.sy) - g.ry);
      const edgeDist = Math.hypot(dx, dy);
      if (edgeDist === 0) {
        if (!exactBest || g.order > exactBest.order) {
          exactBest = g;
        }
        continue;
      }
      if (edgeDist <= slopCssPx) {
        if (edgeDist < slopBestDist - 1e-6 || (Math.abs(edgeDist - slopBestDist) <= 1e-6 && (!slopBest || g.order > slopBest.order))) {
          slopBestDist = edgeDist;
          slopBest = g;
        }
      }
    }
  }

  return exactBest ?? slopBest;
}

/**
 * Deterministic screen-space edge picking against painted polyline points.
 */
export function pickEdgeAtScreenPoint(
  px: number,
  py: number,
  edges: ReadonlyArray<PickableEdge>,
  maxDistCssPx = 7,
): PickableEdge | null {
  let best: PickableEdge | null = null;
  let bestDist = maxDistCssPx;

  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const pts = e.points;
    if (pts.length < 2) continue;
    let minD = Infinity;
    for (let j = 1; j < pts.length; j++) {
      const d = pointToSegmentDistance(px, py, pts[j - 1].x, pts[j - 1].y, pts[j].x, pts[j].y);
      if (d < minD) minD = d;
    }
    if (minD <= bestDist) {
      bestDist = minD;
      best = e;
    }
  }

  return best;
}
