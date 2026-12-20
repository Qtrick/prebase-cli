import { describe, expect, it } from 'vitest';
import { countLaneCrossings, orderLaneSlots, type LanePosition } from '../laneOrdering';

const nodes: LanePosition[] = [
  { id: 'a', x: 0, y: -50, columnIndex: -1, isFocus: false },
  { id: 'b', x: 0, y: 50, columnIndex: -1, isFocus: false },
  { id: 'c', x: 300, y: -50, columnIndex: 1, isFocus: false },
  { id: 'd', x: 300, y: 50, columnIndex: 1, isFocus: false },
  { id: 'root', x: 150, y: 0, columnIndex: 0, isFocus: true },
];
const edges = [{ source: 'a', target: 'd' }, { source: 'b', target: 'c' }];

describe('bounded lane ordering', () => {
  it('removes a crossing while preserving every lane slot and focus position', () => {
    const before = new Map(nodes.map(n => [n.id, n]));
    const after = orderLaneSlots(nodes, edges, false);
    expect(countLaneCrossings(before, edges)).toBe(1);
    expect(countLaneCrossings(after, edges)).toBe(0);
    expect(after.get('root')).toEqual({ x: 150, y: 0 });
    for (const n of nodes) expect(after.get(n.id)?.x).toBe(n.x);
    expect([...after.values()].map(p => `${p.x}:${p.y}`).sort()).toEqual(nodes.map(p => `${p.x}:${p.y}`).sort());
    expect(nodes[0].y).toBe(-50);
  });
  it('is deterministic across input order, preserves isolated nodes and ignores shared endpoints', () => {
    expect(orderLaneSlots(nodes, edges, false)).toEqual(orderLaneSlots([...nodes].reverse(), [...edges].reverse(), false));
    expect(orderLaneSlots(nodes, [], false)).toEqual(new Map(nodes.map(n => [n.id, { x: n.x, y: n.y }])));
    expect(countLaneCrossings(new Map(nodes.map(n => [n.id, n])), [{source:'a',target:'d'}, {source:'a',target:'c'}])).toBe(0);
  });
  it('preserves vertical lane banks and improves their crossing estimate', () => {
    const rotated = nodes.map(n => ({ ...n, x: n.y, y: n.x }));
    const after = orderLaneSlots(rotated, edges, true);
    expect(countLaneCrossings(after, edges)).toBe(0);
    for (const n of rotated) expect(after.get(n.id)?.y).toBe(n.y);
  });
});
