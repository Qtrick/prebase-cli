/** Bounded barycentric ordering inside existing lane slots; never changes roles or extents. */
export interface LanePosition {
  id: string;
  x: number;
  y: number;
  columnIndex: number;
  role?: string;
  laneIndex?: number;
  isFocus: boolean;
}
export interface LaneLink { source: string; target: string }

/** Straight center-segment estimate, excluding shared endpoints and collinear links. */
export function countLaneCrossings(positions: ReadonlyMap<string, { x: number; y: number }>, edges: readonly LaneLink[]): number {
  let count = 0;
  const side = (a: {x: number; y: number}, b: {x: number; y: number}, c: {x: number; y: number}) =>
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i], a = positions.get(e.source), b = positions.get(e.target);
    if (!a || !b) continue;
    for (let j = i + 1; j < edges.length; j++) {
      const f = edges[j];
      if (e.source === f.source || e.source === f.target || e.target === f.source || e.target === f.target) continue;
      const c = positions.get(f.source), d = positions.get(f.target);
      if (c && d && side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) count++;
    }
  }
  return count;
}

export function orderLaneSlots(nodes: readonly LanePosition[], edges: readonly LaneLink[], vertical: boolean): Map<string, { x: number; y: number }> {
  let positions = new Map(nodes.map(n => [n.id, { x: n.x, y: n.y }]));
  // Scope safety bound: this optimization is optional, never a reason to drop graph data.
  if (edges.length > 512 || nodes.length > 256) return positions;
  const neighbors = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    for (const [a, b] of [[edge.source, edge.target], [edge.target, edge.source]]) {
      const list = neighbors.get(a) ?? [];
      list.push(b);
      neighbors.set(a, list);
    }
  }
  const lanes = new Map<string, LanePosition[]>();
  for (const n of nodes) {
    if (n.isFocus) continue;
    const key = `${n.columnIndex}:${n.laneIndex ?? 0}:${n.role ?? ''}`;
    const lane = lanes.get(key) ?? [];
    lane.push(n);
    lanes.set(key, lane);
  }
  const axis = (p: {x: number; y: number}) => vertical ? p.x : p.y;
  const orderedLanes = [...lanes.values()].sort((a, b) => a[0].columnIndex - b[0].columnIndex || (a[0].laneIndex ?? 0) - (b[0].laneIndex ?? 0));
  let best = countLaneCrossings(positions, edges);
  for (let sweep = 0; sweep < 4; sweep++) {
    const traversal = sweep % 2 ? [...orderedLanes].reverse() : orderedLanes;
    for (const lane of traversal) {
      if (lane.length < 2) continue;
      const slots = lane.map(n => positions.get(n.id)!).sort((a, b) => axis(a) - axis(b));
      const score = (n: LanePosition) => {
        const adjacent = (neighbors.get(n.id) ?? []).map(id => positions.get(id)).filter((p): p is { x: number; y: number } => !!p);
        return adjacent.length ? adjacent.reduce((sum, p) => sum + axis(p), 0) / adjacent.length : axis(positions.get(n.id)!);
      };
      const ordered = [...lane].sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id));
      const candidate = new Map(positions);
      ordered.forEach((n, i) => candidate.set(n.id, slots[i]));
      const crossings = countLaneCrossings(candidate, edges);
      // Retain existing order on ties: stable isolated nodes and no cosmetic churn.
      if (crossings < best) { positions = candidate; best = crossings; }
    }
  }
  return positions;
}
