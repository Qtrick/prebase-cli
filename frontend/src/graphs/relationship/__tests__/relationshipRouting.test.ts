import { describe, expect, it } from 'vitest';
import {
  doesPathIntersectBox,
  orderGroupedLanePositions,
  routeLayeredEdges,
  type RoutableBox,
  type RoutableEdge,
} from '../relationshipRouting';

function makeGridBoxes(): RoutableBox[] {
  const cols = [-1, 0, 1, 2];
  const ys = [-80, 0, 80];
  const boxes: RoutableBox[] = [];
  for (const c of cols) {
    for (let i = 0; i < ys.length; i++) {
      boxes.push({
        id: `c${c}_r${i}`,
        columnIndex: c,
        x: c * 240,
        y: ys[i],
        width: 140,
        height: 44,
      });
    }
  }
  return boxes;
}

describe('routeLayeredEdges & doesPathIntersectBox', () => {
  it('routes adjacent-column, skip-column, same-column, self-loop, and reciprocal edges without intersecting any unrelated box', () => {
    const boxes = makeGridBoxes();
    const edges: RoutableEdge[] = [
      // Adjacent-column forward
      { id: 'adj-fwd', sourceId: 'c0_r1', targetId: 'c1_r1' },
      // Adjacent-column backward
      { id: 'adj-bwd', sourceId: 'c1_r0', targetId: 'c0_r0' },
      // Reciprocal pair between col 1 and col 2
      { id: 'recip-fwd', sourceId: 'c1_r2', targetId: 'c2_r2', isReciprocal: true },
      { id: 'recip-bwd', sourceId: 'c2_r2', targetId: 'c1_r2', isReciprocal: true },
      // Skip-column top bypass corridor (col -1 -> col 2, skipping col 0 & 1)
      { id: 'skip-top', sourceId: 'c-1_r0', targetId: 'c2_r0' },
      // Skip-column bottom bypass corridor (col -1 -> col 2, skipping col 0 & 1)
      { id: 'skip-bot', sourceId: 'c-1_r2', targetId: 'c2_r2' },
      // Same-column positive (side gutter on right)
      { id: 'same-pos', sourceId: 'c2_r0', targetId: 'c2_r2' },
      // Same-column negative (side gutter on left)
      { id: 'same-neg', sourceId: 'c-1_r0', targetId: 'c-1_r2' },
      // Self-loop
      { id: 'self', sourceId: 'c0_r2', targetId: 'c0_r2' },
    ];

    const routed = routeLayeredEdges(boxes, edges);
    expect(routed).toHaveLength(edges.length);

    const byId = new Map(routed.map((r) => [r.id, r]));
    const boxById = new Map(boxes.map((b) => [b.id, b]));

    // Every routed path must avoid intersecting every unrelated box
    for (const r of routed) {
      expect(r.points.length).toBeGreaterThanOrEqual(4);
      for (const box of boxes) {
        if (box.id === r.sourceId || box.id === r.targetId) continue;
        expect(doesPathIntersectBox(r.points, box)).toBe(false);
      }
    }

    // Adjacent-column angles
    expect(byId.get('adj-fwd')?.endAngle).toBe(0);
    expect(byId.get('adj-bwd')?.endAngle).toBe(Math.PI);

    // Reciprocal edges have distinct midpoints so they do not overlap
    const rFwdPts = byId.get('recip-fwd')!.points;
    const rBwdPts = byId.get('recip-bwd')!.points;
    const rFwdMid = rFwdPts[Math.floor(rFwdPts.length / 2)];
    const rBwdMid = rBwdPts[Math.floor(rBwdPts.length / 2)];
    expect(rFwdMid.x).not.toBeCloseTo(rBwdMid.x, 1);

    // Skip-column top bypass routes above intervening column envelope (-80 - 22 = -102)
    const skipTopPts = byId.get('skip-top')!.points;
    expect(Math.min(...skipTopPts.map((p) => p.y))).toBeLessThan(-102);

    // Skip-column bottom bypass routes below intervening column envelope (80 + 22 = 102)
    const skipBotPts = byId.get('skip-bot')!.points;
    expect(Math.max(...skipBotPts.map((p) => p.y))).toBeGreaterThan(102);

    // Same-column positive routes to the right of column 2
    const c2Box = boxById.get('c2_r0')!;
    const samePosPts = byId.get('same-pos')!.points;
    expect(Math.max(...samePosPts.map((p) => p.x))).toBeGreaterThan(c2Box.x + c2Box.width / 2);
    expect(byId.get('same-pos')?.endAngle).toBe(Math.PI);

    // Same-column negative routes to the left of column -1
    const cNegBox = boxById.get('c-1_r0')!;
    const sameNegPts = byId.get('same-neg')!.points;
    expect(Math.min(...sameNegPts.map((p) => p.x))).toBeLessThan(cNegBox.x - cNegBox.width / 2);
    expect(byId.get('same-neg')?.endAngle).toBe(0);

    // Self-loop routes above top edge of source box
    const selfBox = boxById.get('c0_r2')!;
    const selfRoute = byId.get('self')!;
    expect(selfRoute.endAngle).toBeCloseTo(Math.PI / 2, 5);
    expect(Math.min(...selfRoute.points.map((p) => p.y))).toBeLessThan(
      selfBox.y - selfBox.height / 2
    );
  });

  it('produces deterministic routes under reordered box and edge inputs', () => {
    const boxes = makeGridBoxes();
    // One edge per corridor/gutter track so track counters are order-independent
    const edges: RoutableEdge[] = [
      { id: 'adj', sourceId: 'c0_r1', targetId: 'c1_r1' },
      { id: 'skip-top', sourceId: 'c-1_r0', targetId: 'c2_r0' },
      { id: 'skip-bot', sourceId: 'c-1_r2', targetId: 'c2_r2' },
      { id: 'same', sourceId: 'c2_r0', targetId: 'c2_r2' },
      { id: 'self', sourceId: 'c1_r1', targetId: 'c1_r1' },
    ];

    const baseline = new Map(routeLayeredEdges(boxes, edges).map((r) => [r.id, r]));
    const reordered = new Map(
      routeLayeredEdges([...boxes].reverse(), [...edges].reverse()).map((r) => [r.id, r])
    );

    expect(reordered.size).toBe(baseline.size);
    for (const [id, baseRoute] of baseline.entries()) {
      expect(reordered.get(id)).toEqual(baseRoute);
    }
  });

  it('detects segment-box interior intersections accurately in doesPathIntersectBox', () => {
    const box: RoutableBox = { id: 'b', columnIndex: 0, x: 100, y: 100, width: 80, height: 40 };
    expect(
      doesPathIntersectBox(
        [
          { x: 0, y: 100 },
          { x: 200, y: 100 },
        ],
        box
      )
    ).toBe(true);
    expect(
      doesPathIntersectBox(
        [
          { x: 0, y: 50 },
          { x: 200, y: 50 },
        ],
        box
      )
    ).toBe(false);
    // Tiny box shrunk by 1px has empty interior
    expect(
      doesPathIntersectBox(
        [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
        ],
        { id: 'tiny', columnIndex: 0, x: 5, y: 0, width: 2, height: 2 }
      )
    ).toBe(false);
  });
});

describe('orderGroupedLanePositions', () => {
  it('reduces crossings deterministically under reordered groups and links', () => {
    const groups = [
      { id: 'g-left-top', role: 'dependents', x: 0, y: -60 },
      { id: 'g-left-bot', role: 'dependents', x: 0, y: 60 },
      { id: 'g-right-top', role: 'dependencies', x: 300, y: -60 },
      { id: 'g-right-bot', role: 'dependencies', x: 300, y: 60 },
    ];
    const links = [
      { sourceId: 'g-left-top', targetId: 'g-right-bot' },
      { sourceId: 'g-left-bot', targetId: 'g-right-top' },
    ];
    const roleColumnIndex = new Map([
      ['dependents', -1],
      ['dependencies', 1],
    ]);

    const ordered = orderGroupedLanePositions(groups, links, roleColumnIndex);
    const reordered = orderGroupedLanePositions(
      [...groups].reverse(),
      [...links].reverse(),
      roleColumnIndex
    );

    const posMap = (list: typeof groups) =>
      new Map(list.map((g) => [g.id, { x: g.x, y: g.y }]));

    expect(posMap(reordered)).toEqual(posMap(ordered));

    // Crossing should be resolved: linked pairs sit on the same horizontal side
    const byId = posMap(ordered);
    expect(byId.get('g-left-top')!.y).toBe(byId.get('g-right-bot')!.y);
    expect(byId.get('g-left-bot')!.y).toBe(byId.get('g-right-top')!.y);
  });
});
