import { Bounds2D, disambiguateAreaTitles } from './viewport2DMath';

export interface AreaHubInput {
  areaId: string;
  totalCount: number;
  visibleFileCount: number;
  isFocused?: boolean;
}

export interface AreaHubEdgeInput {
  sourceAreaId: string;
  targetAreaId: string;
  weight: number;
}

export interface PlacedAreaHub {
  id: string;
  areaId: string;
  title: string;
  cx: number;
  cy: number;
  radius: number;
  orbitRadius: number;
  totalCount: number;
  visibleFileCount: number;
  collapsedCount: number;
  isFocused: boolean;
}

export interface PlacedSatelliteSlot {
  cx: number;
  cy: number;
  angle: number;
}

export const AREA_HUB_RADIUS_OVERVIEW = 24;
export const AREA_HUB_RADIUS_FOCUSED = 28;

/**
 * Deterministic, dependency-aware placement of area hubs in 2D world space.
 * Avoids area enclosing boxes: each area is a circular hub whose satellites
 * orbit around `(cx, cy)`. Connected areas are pulled closer together while
 * enforcing non-overlapping collision bounds (including satellite ring + label clearance).
 */
export function placeAreaHubs(params: {
  areas: readonly AreaHubInput[];
  edges: readonly AreaHubEdgeInput[];
  viewportAspect?: number;
}): {
  hubs: PlacedAreaHub[];
  hubMap: Map<string, PlacedAreaHub>;
  bounds: Bounds2D;
} {
  const { areas, edges, viewportAspect = 1.25 } = params;
  if (areas.length === 0) {
    return {
      hubs: [],
      hubMap: new Map(),
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
    };
  }

  const titles = disambiguateAreaTitles(areas.map((a) => a.areaId));
  const sortedAreas = [...areas].sort((a, b) => a.areaId.localeCompare(b.areaId));

  // Compute orbit radius and collision radius per hub from actual visible file count.
  const hubMetrics = sortedAreas.map((a) => {
    const radius = a.isFocused ? AREA_HUB_RADIUS_FOCUSED : AREA_HUB_RADIUS_OVERVIEW;
    const satCount = a.visibleFileCount;
    const satClearance = 82;
    const orbitRadius =
      satCount === 0
        ? 0
        : a.isFocused
          ? Math.max(124, 84 + Math.min(satCount, 10) * 8)
          : Math.max(128, 84 + Math.min(satCount, 8) * 6);
    let outerOrbitRadius = orbitRadius;
    if (satCount > 8) {
      let placed = 0;
      let ringIdx = 0;
      const ringSpacing = 84;
      while (placed < satCount) {
        const ringR = orbitRadius + ringIdx * ringSpacing;
        const cap = Math.max(8, Math.floor((2 * Math.PI * ringR) / 96));
        placed += Math.min(cap, satCount - placed);
        outerOrbitRadius = ringR;
        ringIdx += 1;
      }
    }
    const footprintRadius = satCount === 0 ? radius + 44 : outerOrbitRadius + satClearance;
    return {
      input: a,
      radius,
      orbitRadius,
      footprintRadius,
    };
  });

  const n = hubMetrics.length;
  const posX = new Float64Array(n);
  const posY = new Float64Array(n);
  const indexByAreaId = new Map<string, number>();
  hubMetrics.forEach((m, idx) => indexByAreaId.set(m.input.areaId, idx));

  // Initial deterministic grid/ring seed adapted to viewport aspect
  if (n === 1) {
    posX[0] = 0;
    posY[0] = 0;
  } else {
    const cols = Math.max(2, Math.ceil(Math.sqrt(n * Math.max(0.75, viewportAspect))));
    const avgFootprint =
      hubMetrics.reduce((acc, m) => acc + m.footprintRadius, 0) / Math.max(1, n);
    const spacing = avgFootprint * 1.62;
    const rows = Math.ceil(n / cols);
    for (let i = 0; i < n; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const stagger = row % 2 === 1 ? spacing * 0.28 : 0;
      posX[i] = (col - (cols - 1) / 2) * spacing + stagger;
      posY[i] = (row - (rows - 1) / 2) * spacing * 0.92;
    }

    // Bounded deterministic relaxation: attract connected hubs, repel overlapping footprints
    const adjPairs: Array<{ i: number; j: number; weight: number }> = [];
    for (const e of edges) {
      const i = indexByAreaId.get(e.sourceAreaId);
      const j = indexByAreaId.get(e.targetAreaId);
      if (i !== undefined && j !== undefined && i !== j) {
        adjPairs.push({ i, j, weight: Math.min(4, Math.max(1, e.weight)) });
      }
    }

    const iterations = Math.min(48, 16 + n);
    const dx = new Float64Array(n);
    const dy = new Float64Array(n);

    for (let iter = 0; iter < iterations; iter++) {
      dx.fill(0);
      dy.fill(0);

      // Pairwise non-overlap repulsion
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          let vx = posX[i] - posX[j];
          let vy = posY[i] - posY[j];
          let dist = Math.hypot(vx, vy);
          if (dist < 1e-3) {
            vx = (i % 2 === 0 ? 1 : -1) * 1.0;
            vy = (j % 2 === 0 ? 1 : -1) * 1.0;
            dist = Math.hypot(vx, vy);
          }
          const minDist = hubMetrics[i].footprintRadius + hubMetrics[j].footprintRadius + 28;
          if (dist < minDist) {
            const push = ((minDist - dist) / minDist) * (minDist * 0.35);
            const ux = vx / dist;
            const uy = vy / dist;
            dx[i] += ux * push;
            dy[i] += uy * push;
            dx[j] -= ux * push;
            dy[j] -= uy * push;
          }
        }
      }

      // Gentle attraction along actual inter-area dependency edges
      for (const edge of adjPairs) {
        const vx = posX[edge.j] - posX[edge.i];
        const vy = posY[edge.j] - posY[edge.i];
        const dist = Math.hypot(vx, vy);
        const ideal =
          hubMetrics[edge.i].footprintRadius + hubMetrics[edge.j].footprintRadius + 44;
        if (dist > ideal) {
          const pull = Math.min(28, (dist - ideal) * 0.08 * (1 + Math.log2(edge.weight) * 0.25));
          const ux = vx / dist;
          const uy = vy / dist;
          dx[edge.i] += ux * pull;
          dy[edge.i] += uy * pull;
          dx[edge.j] -= ux * pull;
          dy[edge.j] -= uy * pull;
        }
      }

      // Gentle centering pull to keep disconnected components compact
      for (let i = 0; i < n; i++) {
        dx[i] -= posX[i] * 0.025;
        dy[i] -= posY[i] * 0.025;
      }

      const stepScale = 0.65 * (1 - iter / (iterations * 1.35));
      for (let i = 0; i < n; i++) {
        posX[i] += dx[i] * stepScale;
        posY[i] += dy[i] * stepScale;
      }
    }

    // Final strict non-overlap pass so no two hub footprints ever intersect
    for (let pass = 0; pass < 12; pass++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          let vx = posX[i] - posX[j];
          let vy = posY[i] - posY[j];
          let dist = Math.hypot(vx, vy);
          if (dist < 1e-3) {
            vx = i % 2 === 0 ? 1 : -1;
            vy = j % 2 === 0 ? 1 : -1;
            dist = Math.hypot(vx, vy);
          }
          const minDist = hubMetrics[i].footprintRadius + hubMetrics[j].footprintRadius + 24;
          if (dist < minDist) {
            const half = (minDist - dist) * 0.52;
            const ux = vx / dist;
            const uy = vy / dist;
            posX[i] += ux * half;
            posY[i] += uy * half;
            posX[j] -= ux * half;
            posY[j] -= uy * half;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
  }

  // Re-center around (0, 0)
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += posX[i];
    sumY += posY[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  const hubs: PlacedAreaHub[] = [];
  const hubMap = new Map<string, PlacedAreaHub>();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < n; i++) {
    const m = hubMetrics[i];
    const cx = Math.round(posX[i] - meanX);
    const cy = Math.round(posY[i] - meanY);
    const hub: PlacedAreaHub = {
      id: `hub:${m.input.areaId}`,
      areaId: m.input.areaId,
      title: titles.get(m.input.areaId) ?? m.input.areaId,
      cx,
      cy,
      radius: m.radius,
      orbitRadius: m.orbitRadius,
      totalCount: m.input.totalCount,
      visibleFileCount: m.input.visibleFileCount,
      collapsedCount: Math.max(0, m.input.totalCount - m.input.visibleFileCount),
      isFocused: Boolean(m.input.isFocused),
    };
    hubs.push(hub);
    hubMap.set(hub.areaId, hub);

    const ext = m.footprintRadius;
    minX = Math.min(minX, cx - ext);
    minY = Math.min(minY, cy - ext);
    maxX = Math.max(maxX, cx + ext);
    maxY = Math.max(maxY, cy + ext);
  }

  return {
    hubs,
    hubMap,
    bounds: {
      minX,
      minY,
      maxX,
      maxY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
    },
  };
}

/**
 * Places `count` file satellites deterministically in angular slots/rings around a hub.
 */
export function placeSatellitesAroundHub(
  hubCx: number,
  hubCy: number,
  baseOrbitRadius: number,
  count: number,
  detailedRingSpacing = 76
): PlacedSatelliteSlot[] {
  if (count <= 0) return [];
  const slots: PlacedSatelliteSlot[] = [];
  const maxPerInnerRing = 8;

  if (count <= maxPerInnerRing) {
    // Fan slots across the upper arc (strictly above hubCy) so the hub title below remains unobstructed.
    const startAngle = count === 1 ? -Math.PI / 2 : -Math.PI * 0.92;
    const arcSpan = count === 1 ? 0 : Math.PI * 0.84;
    for (let i = 0; i < count; i++) {
      const angle = count === 1 ? startAngle : startAngle + (i * arcSpan) / (count - 1);
      slots.push({
        cx: Math.round(hubCx + Math.cos(angle) * baseOrbitRadius),
        cy: Math.round(hubCy + Math.sin(angle) * baseOrbitRadius),
        angle,
      });
    }
    return slots;
  }

  // Concentric rings for focused areas with many files, keeping the inner-bottom label zone clear.
  let placed = 0;
  let ringIndex = 0;
  while (placed < count) {
    const ringRadius = baseOrbitRadius + ringIndex * detailedRingSpacing;
    const capacity = Math.max(8, Math.floor((2 * Math.PI * ringRadius) / 96));
    const angleOffset = -Math.PI / 2 + (ringIndex % 2) * (Math.PI / capacity);
    for (let i = 0; i < capacity && placed < count; i++) {
      const angle = angleOffset + (i * Math.PI * 2) / capacity;
      const sx = Math.round(hubCx + Math.cos(angle) * ringRadius);
      const sy = Math.round(hubCy + Math.sin(angle) * ringRadius);
      if (ringIndex === 0 && Math.abs(sx - hubCx) < 96 && sy > hubCy + 16) {
        continue;
      }
      slots.push({ cx: sx, cy: sy, angle });
      placed += 1;
    }
    ringIndex += 1;
  }
  return slots;
}
