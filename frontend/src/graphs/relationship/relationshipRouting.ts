import { orderLaneSlots, type LaneLink, type LanePosition } from './laneOrdering';

export interface RoutableBox {
  id: string;
  columnIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isFocus?: boolean;
}

export interface RoutableEdge {
  id: string;
  sourceId: string;
  targetId: string;
  isReciprocal?: boolean;
}

export interface RoutedEdgePath {
  id: string;
  sourceId: string;
  targetId: string;
  points: Array<{ x: number; y: number }>;
  /** Final tangent angle at target endpoint for arrowhead orientation. */
  endAngle: number;
}

/**
 * Reorders grouped nodes within each column using bounded barycentric sweeps
 * so group-level crossings are minimized deterministically.
 */
export function orderGroupedLanePositions<T extends { id: string; role: string; x: number; y: number }>(
  groups: readonly T[],
  links: readonly { sourceId: string; targetId: string }[],
  roleColumnIndex: ReadonlyMap<string, number>
): T[] {
  if (groups.length < 2 || links.length === 0) return [...groups];
  const laneNodes: LanePosition[] = groups.map((g) => ({
    id: g.id,
    x: g.x,
    y: g.y,
    columnIndex: roleColumnIndex.get(g.role) ?? 0,
    role: g.role,
    isFocus: false,
  }));
  const laneEdges: LaneLink[] = links.map((l) => ({ source: l.sourceId, target: l.targetId }));
  const ordered = orderLaneSlots(laneNodes, laneEdges, false);
  return groups.map((g) => {
    const pos = ordered.get(g.id);
    return pos ? { ...g, x: pos.x, y: pos.y } : g;
  });
}

function clampPortY(box: RoutableBox, index: number, total: number): number {
  if (total <= 1) return box.y;
  const usable = Math.max(8, box.height - 12);
  const step = usable / (total + 1);
  return box.y - usable / 2 + step * (index + 1);
}

/**
 * Routes directed edges with explicit west/east ports and dedicated channel/bypass
 * corridors so ordinary, skip-rank, same-rank, reciprocal, and self-loop edges
 * remain traceable and avoid intersecting unrelated card interiors.
 */
export function routeLayeredEdges(
  boxes: readonly RoutableBox[],
  edges: readonly RoutableEdge[]
): RoutedEdgePath[] {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  if (boxes.length === 0 || edges.length === 0) return [];

  // Precompute column vertical envelopes for skip-rank bypass corridors.
  const colBounds = new Map<number, { minY: number; maxY: number; minX: number; maxX: number }>();
  let globalMinY = Infinity;
  let globalMaxY = -Infinity;
  for (const b of boxes) {
    const top = b.y - b.height / 2;
    const bot = b.y + b.height / 2;
    const left = b.x - b.width / 2;
    const right = b.x + b.width / 2;
    globalMinY = Math.min(globalMinY, top);
    globalMaxY = Math.max(globalMaxY, bot);
    const cur = colBounds.get(b.columnIndex);
    if (!cur) {
      colBounds.set(b.columnIndex, { minY: top, maxY: bot, minX: left, maxX: right });
    } else {
      cur.minY = Math.min(cur.minY, top);
      cur.maxY = Math.max(cur.maxY, bot);
      cur.minX = Math.min(cur.minX, left);
      cur.maxX = Math.max(cur.maxX, right);
    }
  }

  // Group outgoing/incoming edges per box side so ports are ordered by neighbor Y.
  const eastOut = new Map<string, RoutableEdge[]>();
  const westIn = new Map<string, RoutableEdge[]>();
  const westOut = new Map<string, RoutableEdge[]>();
  const eastIn = new Map<string, RoutableEdge[]>();

  const pushPort = (map: Map<string, RoutableEdge[]>, key: string, edge: RoutableEdge) => {
    const list = map.get(key) ?? [];
    list.push(edge);
    map.set(key, list);
  };

  for (const e of edges) {
    const src = byId.get(e.sourceId);
    const tgt = byId.get(e.targetId);
    if (!src || !tgt || src.id === tgt.id) continue;
    if (src.columnIndex <= tgt.columnIndex) {
      pushPort(eastOut, src.id, e);
      pushPort(westIn, tgt.id, e);
    } else {
      pushPort(westOut, src.id, e);
      pushPort(eastIn, tgt.id, e);
    }
  }

  const sortPorts = (map: Map<string, RoutableEdge[]>, isSource: boolean) => {
    for (const [boxId, list] of map.entries()) {
      list.sort((a, b) => {
        const oa = byId.get(isSource ? a.targetId : a.sourceId);
        const ob = byId.get(isSource ? b.targetId : b.sourceId);
        const dy = (oa?.y ?? 0) - (ob?.y ?? 0);
        if (Math.abs(dy) > 0.5) return dy;
        return a.id.localeCompare(b.id);
      });
      map.set(boxId, list);
    }
  };
  sortPorts(eastOut, true);
  sortPorts(westIn, false);
  sortPorts(westOut, true);
  sortPorts(eastIn, false);

  const portY = (map: Map<string, RoutableEdge[]>, box: RoutableBox, edgeId: string): number => {
    const list = map.get(box.id);
    if (!list || list.length === 0) return box.y;
    const idx = list.findIndex((e) => e.id === edgeId);
    return clampPortY(box, Math.max(0, idx), list.length);
  };

  let topTrack = 0;
  let botTrack = 0;
  let sameColTrack = 0;
  const results: RoutedEdgePath[] = [];

  for (const e of edges) {
    const src = byId.get(e.sourceId);
    const tgt = byId.get(e.targetId);
    if (!src || !tgt) continue;

    // 1. Self-loop: compact rounded loop above top-right corner
    if (src.id === tgt.id) {
      const sx = src.x + src.width * 0.2;
      const sy = src.y - src.height / 2;
      const tx = src.x + src.width * 0.42;
      const ty = src.y - src.height / 2;
      const loopH = Math.max(22, src.height * 0.6);
      const pts = [
        { x: sx, y: sy },
        { x: sx, y: sy - loopH },
        { x: tx + 10, y: sy - loopH },
        { x: tx, y: ty },
      ];
      results.push({ id: e.id, sourceId: src.id, targetId: tgt.id, points: pts, endAngle: Math.PI / 2 });
      continue;
    }

    const colDiff = tgt.columnIndex - src.columnIndex;

    // 2. Same-column edge: route through side gutter outside the column
    if (colDiff === 0) {
      const useRight = src.columnIndex >= 0;
      const trackOffset = 18 + (sameColTrack++ % 5) * 8;
      const gutterX = useRight
        ? Math.max(src.x + src.width / 2, tgt.x + tgt.width / 2) + trackOffset
        : Math.min(src.x - src.width / 2, tgt.x - tgt.width / 2) - trackOffset;
      const sy = src.y + (src.y < tgt.y ? 4 : -4);
      const ty = tgt.y + (src.y < tgt.y ? -4 : 4);
      const sx = useRight ? src.x + src.width / 2 : src.x - src.width / 2;
      const tx = useRight ? tgt.x + tgt.width / 2 : tgt.x - tgt.width / 2;
      const pts = [
        { x: sx, y: sy },
        { x: gutterX, y: sy },
        { x: gutterX, y: ty },
        { x: tx, y: ty },
      ];
      results.push({
        id: e.id,
        sourceId: src.id,
        targetId: tgt.id,
        points: pts,
        endAngle: useRight ? Math.PI : 0,
      });
      continue;
    }

    const forward = colDiff > 0;
    const sx = forward ? src.x + src.width / 2 : src.x - src.width / 2;
    const tx = forward ? tgt.x - tgt.width / 2 : tgt.x + tgt.width / 2;
    const sy = portY(forward ? eastOut : westOut, src, e.id);
    const ty = portY(forward ? westIn : eastIn, tgt, e.id);

    // 3. Adjacent-column edge: smooth cubic S-curve in the inter-column gutter
    if (Math.abs(colDiff) === 1) {
      const recipOffset = e.isReciprocal ? (forward ? -6 : 6) : 0;
      const midX = (sx + tx) / 2 + recipOffset;
      const pts: Array<{ x: number; y: number }> = [];
      const steps = 16;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        const px = u * u * u * sx + 3 * u * u * t * midX + 3 * u * t * t * midX + t * t * t * tx;
        const py = u * u * u * sy + 3 * u * u * t * sy + 3 * u * t * t * ty + t * t * t * ty;
        pts.push({ x: px, y: py });
      }
      results.push({
        id: e.id,
        sourceId: src.id,
        targetId: tgt.id,
        points: pts,
        endAngle: forward ? 0 : Math.PI,
      });
      continue;
    }

    // 4. Skip-column edge: route through top or bottom bypass corridor above/below intervening columns
    const minCol = Math.min(src.columnIndex, tgt.columnIndex);
    const maxCol = Math.max(src.columnIndex, tgt.columnIndex);
    let corridorMinY = globalMinY;
    let corridorMaxY = globalMaxY;
    for (let c = minCol + 1; c < maxCol; c++) {
      const cb = colBounds.get(c);
      if (cb) {
        corridorMinY = Math.min(corridorMinY, cb.minY);
        corridorMaxY = Math.max(corridorMaxY, cb.maxY);
      }
    }
    const avgY = (sy + ty) / 2;
    const midEnv = (corridorMinY + corridorMaxY) / 2;
    const useTop = avgY <= midEnv;
    const laneY = useTop
      ? corridorMinY - 22 - (topTrack++ % 6) * 8
      : corridorMaxY + 22 + (botTrack++ % 6) * 8;
    const leadOut = forward ? 18 : -18;
    const leadIn = forward ? -18 : 18;
    const pts = [
      { x: sx, y: sy },
      { x: sx + leadOut, y: sy },
      { x: sx + leadOut, y: laneY },
      { x: tx + leadIn, y: laneY },
      { x: tx + leadIn, y: ty },
      { x: tx, y: ty },
    ];
    results.push({
      id: e.id,
      sourceId: src.id,
      targetId: tgt.id,
      points: pts,
      endAngle: forward ? 0 : Math.PI,
    });
  }

  return results;
}

/** Returns true if polyline segment (p1, p2) intersects the interior of rect (shrunk by 1px). */
export function doesPathIntersectBox(
  points: readonly { x: number; y: number }[],
  box: RoutableBox
): boolean {
  const left = box.x - box.width / 2 + 1;
  const right = box.x + box.width / 2 - 1;
  const top = box.y - box.height / 2 + 1;
  const bottom = box.y + box.height / 2 - 1;
  if (left >= right || top >= bottom) return false;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    // Liang-Barsky segment-rect intersection
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let t0 = 0;
    let t1 = 1;
    const p = [-dx, dx, -dy, dy];
    const q = [a.x - left, right - a.x, a.y - top, bottom - a.y];
    let hit = true;
    for (let k = 0; k < 4; k++) {
      if (Math.abs(p[k]) < 1e-9) {
        if (q[k] < 0) {
          hit = false;
          break;
        }
      } else {
        const r = q[k] / p[k];
        if (p[k] < 0) {
          if (r > t1) {
            hit = false;
            break;
          }
          if (r > t0) t0 = r;
        } else {
          if (r < t0) {
            hit = false;
            break;
          }
          if (r < t1) t1 = r;
        }
      }
    }
    if (hit && t0 < t1 - 1e-4) return true;
  }
  return false;
}
