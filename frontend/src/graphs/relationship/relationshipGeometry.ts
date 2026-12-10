import { RelationshipArrangement, RelationshipRole } from './relationshipTypes';

export const NETWORK_CARD_FOCUS_W = 168;
export const NETWORK_CARD_FOCUS_H = 44;
export const NETWORK_CARD_NEIGHBOR_W = 148;
export const NETWORK_CARD_NEIGHBOR_H = 38;

export const DENSE_CARD_FOCUS_W = 250;
export const DENSE_CARD_FOCUS_H = 58;
export const DENSE_CARD_NEIGHBOR_W = 220;
export const DENSE_CARD_NEIGHBOR_H = 48;

export const COMPACT_ROOT_RADIUS = 22;
export const COMPACT_DIRECT_RADIUS = 12;
export const COMPACT_SECOND_HOP_RADIUS = 10;

/** Extra half-extent padding covering selection/focus rings and stroke width. */
export const RING_OUTLINE_PAD = 4;

/** Minimum world-space clearance gap between adjacent reserved card rectangles. */
export const DETAILED_CLEARANCE_GAP = 14;

export interface CardDimensions {
  width: number;
  height: number;
}

export interface ReservedHalfExtents {
  halfW: number;
  halfH: number;
}

export interface ReservedNodeBody {
  id: string;
  kind: 'file' | 'area-anchor';
  role: RelationshipRole | 'area-anchor';
  isFocus: boolean;
  x: number;
  y: number;
  halfW: number;
  halfH: number;
  pinned: boolean;
}

export function getNodeCardDimensions(
  isFocus: boolean,
  arrangement: RelationshipArrangement = 'network'
): CardDimensions {
  if (arrangement === 'dense') {
    return isFocus
      ? { width: DENSE_CARD_FOCUS_W, height: DENSE_CARD_FOCUS_H }
      : { width: DENSE_CARD_NEIGHBOR_W, height: DENSE_CARD_NEIGHBOR_H };
  }
  return isFocus
    ? { width: NETWORK_CARD_FOCUS_W, height: NETWORK_CARD_FOCUS_H }
    : { width: NETWORK_CARD_NEIGHBOR_W, height: NETWORK_CARD_NEIGHBOR_H };
}

export function getReservedHalfExtents(
  isFocus: boolean,
  arrangement: RelationshipArrangement = 'network'
): ReservedHalfExtents {
  const { width, height } = getNodeCardDimensions(isFocus, arrangement);
  return {
    halfW: width / 2 + RING_OUTLINE_PAD,
    halfH: height / 2 + RING_OUTLINE_PAD,
  };
}

export interface AabbOverlap {
  overlapX: number;
  overlapY: number;
  dx: number;
  dy: number;
}

/**
 * Computes axis-aligned bounding-box overlap including `gap` clearance.
 * Returns null if separated along either axis.
 */
export function computeAabbOverlap(
  ax: number,
  ay: number,
  aHalfW: number,
  aHalfH: number,
  bx: number,
  by: number,
  bHalfW: number,
  bHalfH: number,
  gap: number = DETAILED_CLEARANCE_GAP
): AabbOverlap | null {
  const dx = bx - ax;
  const dy = by - ay;
  const overlapX = aHalfW + bHalfW + gap - Math.abs(dx);
  if (overlapX <= 0) return null;
  const overlapY = aHalfH + bHalfH + gap - Math.abs(dy);
  if (overlapY <= 0) return null;
  return { overlapX, overlapY, dx, dy };
}

/**
 * Measures the maximum positive AABB overlap across all pairs in `bodies`.
 */
export function measureMaxAabbOverlap(
  bodies: readonly ReservedNodeBody[],
  gap: number = DETAILED_CLEARANCE_GAP
): number {
  let maxOverlap = 0;
  for (let i = 0; i < bodies.length; i++) {
    const a = bodies[i];
    for (let j = i + 1; j < bodies.length; j++) {
      const b = bodies[j];
      const ov = computeAabbOverlap(a.x, a.y, a.halfW, a.halfH, b.x, b.y, b.halfW, b.halfH, gap);
      if (ov) {
        maxOverlap = Math.max(maxOverlap, Math.min(ov.overlapX, ov.overlapY));
      }
    }
  }
  return maxOverlap;
}

/**
 * Deterministically resolves rectangular AABB overlaps along the least-penetration axis,
 * respecting pinned bodies. Mutates `bodies[i].x` / `.y` in place.
 */
export function resolveRectangularOverlaps(
  bodies: ReservedNodeBody[],
  gap: number = DETAILED_CLEARANCE_GAP,
  maxIterations = 64
): number {
  let maxResidual = 0;
  for (let iter = 0; iter < maxIterations; iter++) {
    maxResidual = 0;
    for (let i = 0; i < bodies.length; i++) {
      const a = bodies[i];
      for (let j = i + 1; j < bodies.length; j++) {
        const b = bodies[j];
        if (a.pinned && b.pinned) continue;
        const ov = computeAabbOverlap(a.x, a.y, a.halfW, a.halfH, b.x, b.y, b.halfW, b.halfH, gap);
        if (!ov) continue;

        const minPen = Math.min(ov.overlapX, ov.overlapY);
        maxResidual = Math.max(maxResidual, minPen);

        let sepX = 0;
        let sepY = 0;
        if (Math.abs(ov.dx) < 1e-6 && Math.abs(ov.dy) < 1e-6) {
          // Deterministic radial tie-breaker for coincident centers
          const angle = ((i * 7 + j * 13) % 360) * (Math.PI / 180);
          sepX = Math.cos(angle) * (a.halfW + b.halfW + gap);
          sepY = Math.sin(angle) * (a.halfH + b.halfH + gap);
        } else if (ov.overlapX <= ov.overlapY) {
          const sign = ov.dx >= 0 ? 1 : -1;
          sepX = sign * (ov.overlapX + 1e-4);
        } else {
          const sign = ov.dy >= 0 ? 1 : -1;
          sepY = sign * (ov.overlapY + 1e-4);
        }

        if (a.pinned) {
          b.x += sepX;
          b.y += sepY;
        } else if (b.pinned) {
          a.x -= sepX;
          a.y -= sepY;
        } else {
          a.x -= sepX * 0.5;
          a.y -= sepY * 0.5;
          b.x += sepX * 0.5;
          b.y += sepY * 0.5;
        }
      }
    }
    if (maxResidual <= 1e-6) {
      return 0;
    }
  }
  return maxResidual;
}
