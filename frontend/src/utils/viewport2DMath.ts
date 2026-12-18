export interface Bounds2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface ViewportInsets2D {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface Camera2D {
  x: number;
  y: number;
  k: number;
}

export const DEFAULT_MAX_ZOOM_2D = 3.5;
export const ABS_MIN_FIT_ZOOM_2D = 0.02;
export const WHEEL_SENSITIVITY_2D = 0.0007;
export const WHEEL_DELTA_CLAMP_PX = 120;

/**
 * Computes concise, unambiguous area hub titles from canonical area IDs.
 * - '(root)' -> 'Root'
 * - Single unique leaf segment -> leaf segment (e.g. 'frontend/src/components' -> 'components')
 * - Colliding leaf segments -> shortest distinguishing suffix (e.g. 'src/utils' vs 'frontend/src/utils')
 */
export function disambiguateAreaTitles(areaIds: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  const uniqueIds = Array.from(new Set(areaIds));
  const segsById = new Map<string, string[]>();

  for (const id of uniqueIds) {
    if (id === '(root)') {
      result.set(id, 'Root');
      continue;
    }
    const parts = id.split('/').filter(Boolean);
    segsById.set(id, parts.length > 0 ? parts : [id]);
  }

  // Group by trailing depth until every group has size 1 or exhausts segments
  const remaining = Array.from(segsById.keys());
  let depth = 1;
  const unresolved = new Set(remaining);

  while (unresolved.size > 0) {
    const buckets = new Map<string, string[]>();
    for (const id of unresolved) {
      const parts = segsById.get(id)!;
      const candidate =
        depth >= parts.length
          ? parts.join('/')
          : parts.slice(-depth).join('/');
      const list = buckets.get(candidate) ?? [];
      list.push(id);
      buckets.set(candidate, list);
    }

    let progressed = false;
    for (const [label, ids] of buckets.entries()) {
      const allExhausted = ids.every((id) => depth >= segsById.get(id)!.length);
      if (ids.length === 1 || allExhausted) {
        for (const id of ids) {
          result.set(id, label);
          unresolved.delete(id);
          progressed = true;
        }
      }
    }
    if (!progressed && depth > 16) {
      for (const id of unresolved) {
        result.set(id, id);
      }
      break;
    }
    depth += 1;
  }

  return result;
}

/**
 * Strict containment camera fit: ensures the entire world `bounds` (including
 * outer hubs, satellites, and reserved label extents) fits inside the measured
 * CSS canvas viewport minus `insets` and adaptive screen padding.
 * Never enforces a readability floor that would crop the outer graph.
 */
export function fitBoundsToViewport(
  bounds: Bounds2D,
  cssWidth: number,
  cssHeight: number,
  insets: ViewportInsets2D = {},
  maxZoom = 1.25,
  absMinZoom = ABS_MIN_FIT_ZOOM_2D
): Camera2D {
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) {
    return { x: 0, y: 0, k: 1 };
  }

  const top = Math.max(0, insets.top ?? 0);
  const right = Math.max(0, insets.right ?? 0);
  const bottom = Math.max(0, insets.bottom ?? 0);
  const left = Math.max(0, insets.left ?? 0);

  const innerW = Math.max(40, cssWidth - left - right);
  const innerH = Math.max(40, cssHeight - top - bottom);
  const pad = Math.min(36, Math.max(14, Math.min(innerW, innerH) * 0.045));
  const availableW = Math.max(24, innerW - pad * 2);
  const availableH = Math.max(24, innerH - pad * 2);

  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || bounds.width <= 0 || bounds.height <= 0) {
    return {
      x: left + innerW / 2,
      y: top + innerH / 2,
      k: 1,
    };
  }

  const rawK = Math.min(availableW / bounds.width, availableH / bounds.height);
  const k = Math.max(absMinZoom, Math.min(maxZoom, rawK));
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;

  return {
    x: left + innerW / 2 - centerX * k,
    y: top + innerH / 2 - centerY * k,
    k,
  };
}

/**
 * Normalizes WheelEvent deltas across pixel (0), line (1), and page (2) modes
 * and computes a smooth, reversible, pointer-anchored camera transform.
 */
export function computeNormalizedWheelZoom(params: {
  deltaY: number;
  deltaX?: number;
  deltaMode: number;
  viewportHeight: number;
  camera: Camera2D;
  anchorX: number;
  anchorY: number;
  minZoom: number;
  maxZoom?: number;
}): Camera2D | null {
  const {
    deltaY,
    deltaX = 0,
    deltaMode,
    viewportHeight,
    camera,
    anchorX,
    anchorY,
    minZoom,
    maxZoom = DEFAULT_MAX_ZOOM_2D,
  } = params;

  if (!Number.isFinite(deltaY) || deltaY === 0) {
    return null;
  }
  // Ignore predominantly horizontal pan gestures when vertical delta is negligible
  if (Number.isFinite(deltaX) && Math.abs(deltaX) > Math.abs(deltaY) * 2 && Math.abs(deltaY) < 2) {
    return null;
  }

  let deltaPx = deltaY;
  if (deltaMode === 1) {
    deltaPx = deltaY * 16;
  } else if (deltaMode === 2) {
    deltaPx = deltaY * Math.max(240, viewportHeight * 0.85);
  }

  if (!Number.isFinite(deltaPx) || deltaPx === 0) {
    return null;
  }

  const clampedDelta = Math.max(-WHEEL_DELTA_CLAMP_PX, Math.min(WHEEL_DELTA_CLAMP_PX, deltaPx));
  const factor = Math.exp(-clampedDelta * WHEEL_SENSITIVITY_2D);
  const effectiveMin = Math.max(ABS_MIN_FIT_ZOOM_2D * 0.5, minZoom);
  const nextK = Math.max(effectiveMin, Math.min(maxZoom, camera.k * factor));

  const worldX = (anchorX - camera.x) / camera.k;
  const worldY = (anchorY - camera.y) / camera.k;

  return {
    x: anchorX - worldX * nextK,
    y: anchorY - worldY * nextK,
    k: nextK,
  };
}
