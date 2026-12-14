import { TemporalTextLayoutResult } from './temporalTextLayout';

export interface VerticalSpanNode {
  y: number;
  height?: number;
}

export interface VerticalSpanEdge {
  fromY: number;
  toY: number;
}

/**
 * Binary-searches sorted top-to-bottom nodes (newest at top, increasing `y`)
 * to return the inclusive `[startIdx, endIdx]` range intersecting `[viewMinY - overscanPx, viewMaxY + overscanPx]`.
 * Returns `{ startIdx: 0, endIdx: -1 }` when empty or no rows intersect.
 */
export function findVisibleNodeRange(
  nodes: ReadonlyArray<VerticalSpanNode>,
  viewMinY: number,
  viewMaxY: number,
  defaultRowHeight = 56,
  overscanPx = defaultRowHeight * 2
): { startIdx: number; endIdx: number } {
  const n = nodes.length;
  if (n === 0 || viewMaxY < viewMinY) {
    return { startIdx: 0, endIdx: -1 };
  }

  const minY = viewMinY - overscanPx;
  const maxY = viewMaxY + overscanPx;
  const maxHalf = defaultRowHeight; // generous bound for variable-height rows

  // Lower bound: first index where node.y + half >= minY
  let lo = 0;
  let hi = n - 1;
  let startIdx = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const node = nodes[mid];
    const half = (node.height ?? defaultRowHeight) * 0.5;
    if (node.y + Math.max(half, maxHalf) >= minY) {
      startIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (startIdx >= n) {
    return { startIdx: 0, endIdx: -1 };
  }

  // Refine startIdx forward past nodes whose actual bottom is still < minY
  while (startIdx < n) {
    const node = nodes[startIdx];
    const half = (node.height ?? defaultRowHeight) * 0.5;
    if (node.y + half >= minY) break;
    startIdx += 1;
  }
  if (startIdx >= n) {
    return { startIdx: 0, endIdx: -1 };
  }

  // Upper bound: last index where node.y - half <= maxY
  lo = startIdx;
  hi = n - 1;
  let endIdx = startIdx - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const node = nodes[mid];
    const half = (node.height ?? defaultRowHeight) * 0.5;
    if (node.y - Math.max(half, maxHalf) <= maxY) {
      endIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  while (endIdx >= startIdx) {
    const node = nodes[endIdx];
    const half = (node.height ?? defaultRowHeight) * 0.5;
    if (node.y - half <= maxY) break;
    endIdx -= 1;
  }

  return { startIdx, endIdx };
}

/**
 * Retains any edge whose vertical span `[min(fromY, toY), max(fromY, toY)]`
 * intersects `[viewMinY - padding, viewMaxY + padding]`, including edges whose
 * both endpoints lie offscreen above and below the viewport.
 */
export function filterCrossingEdges<T extends VerticalSpanEdge>(
  edges: ReadonlyArray<T>,
  viewMinY: number,
  viewMaxY: number,
  padding = 16
): T[] {
  const minY = viewMinY - padding;
  const maxY = viewMaxY + padding;
  const visible: T[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const edgeMin = e.fromY <= e.toY ? e.fromY : e.toY;
    const edgeMax = e.fromY >= e.toY ? e.fromY : e.toY;
    if (edgeMax >= minY && edgeMin <= maxY) {
      visible.push(e);
    }
  }
  return visible;
}

/**
 * Indexed O(log N) hit-test over top-to-bottom sorted row nodes.
 * Matches exact circle radius (`<= 14px`) and row label band `[node.x - 10, node.x + 800]`.
 */
export function hitTestIndexedNodes<T extends { x: number; y: number; height?: number }>(
  nodes: ReadonlyArray<T>,
  worldX: number,
  worldY: number,
  defaultRowHeight = 56
): T | null {
  const { startIdx, endIdx } = findVisibleNodeRange(nodes, worldY - 14, worldY + 14, defaultRowHeight, 0);
  for (let i = startIdx; i <= endIdx; i++) {
    const node = nodes[i];
    const dist = Math.hypot(node.x - worldX, node.y - worldY);
    if (dist <= 14) return node;

    const half = (node.height ?? defaultRowHeight) * 0.5;
    if (
      worldX >= node.x - 10 &&
      worldX <= node.x + 800 &&
      worldY >= node.y - half &&
      worldY <= node.y + half
    ) {
      return node;
    }
  }
  return null;
}

/**
 * Bounded LRU cache for measured `TemporalTextLayoutResult` entries.
 */
export class BoundedTextLayoutCache {
  private map = new Map<string, TemporalTextLayoutResult>();
  public hits = 0;
  public misses = 0;

  constructor(private readonly maxEntries = 600) {}

  get(key: string): TemporalTextLayoutResult | undefined {
    const found = this.map.get(key);
    if (found !== undefined) {
      this.hits += 1;
      this.map.delete(key);
      this.map.set(key, found);
      return found;
    }
    this.misses += 1;
    return undefined;
  }

  set(key: string, value: TemporalTextLayoutResult): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}
