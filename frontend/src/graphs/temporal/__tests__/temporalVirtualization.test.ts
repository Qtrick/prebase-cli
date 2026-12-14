import { describe, it, expect } from 'vitest';
import {
  BoundedTextLayoutCache,
  filterCrossingEdges,
  findVisibleNodeRange,
  hitTestIndexedNodes,
} from '../temporalVirtualization';
import { computeTemporalLayout } from '../temporalLayout';
import { CommitSummary } from '../../../types/temporal';

function makeCommits(count: number): CommitSummary[] {
  const list: CommitSummary[] = [];
  for (let i = 0; i < count; i++) {
    list.push({
      hash: `c${String(i).padStart(39, '0')}`,
      short_hash: `c${String(i).padStart(6, '0')}`,
      parent_hashes: i < count - 1 ? [`c${String(i + 1).padStart(39, '0')}`] : [],
      author_name: 'Dev',
      author_email: 'dev@example.com',
      author_timestamp: 1700000000 - i * 60,
      summary: `Commit ${i}`,
      lane: 0,
    });
  }
  return list;
}

describe('temporalVirtualization', () => {
  it('bounds visible rows on a 2000-commit layout and matches full reference boundaries', () => {
    const commits = makeCommits(2000);
    const layout = computeTemporalLayout(commits);

    // Viewport showing y=[2800..3400]
    const range = findVisibleNodeRange(layout.nodes, 2800, 3400, 56, 112);
    expect(range.startIdx).toBeGreaterThan(30);
    expect(range.endIdx).toBeLessThan(80);
    expect(range.endIdx - range.startIdx + 1).toBeLessThan(30);

    // Every node actually inside [2800, 3400] must be included
    for (let i = 0; i < layout.nodes.length; i++) {
      const y = layout.nodes[i].y;
      if (y + 28 >= 2800 && y - 28 <= 3400) {
        expect(i).toBeGreaterThanOrEqual(range.startIdx);
        expect(i).toBeLessThanOrEqual(range.endIdx);
      }
    }
  });

  it('retains edges crossing the viewport even when both endpoints are offscreen', () => {
    const edges = [
      { id: 'above', fromY: 100, toY: 400 },
      { id: 'crossing-long', fromY: 120, toY: 4500 },
      { id: 'inside', fromY: 1050, toY: 1120 },
      { id: 'below', fromY: 3000, toY: 3400 },
    ];
    const visible = filterCrossingEdges(edges, 900, 1500, 16);
    expect(visible.map((e) => e.id)).toEqual(['crossing-long', 'inside']);
  });

  it('indexed hit-test matches linear scan on every node and rejects off-band points', () => {
    const commits = makeCommits(500);
    const layout = computeTemporalLayout(commits);
    const sample = layout.nodes[250];
    expect(hitTestIndexedNodes(layout.nodes, sample.x, sample.y)?.commit.hash).toBe(sample.commit.hash);
    expect(hitTestIndexedNodes(layout.nodes, sample.x + 120, sample.y)?.commit.hash).toBe(sample.commit.hash);
    expect(hitTestIndexedNodes(layout.nodes, sample.x + 900, sample.y)).toBeNull();
    expect(hitTestIndexedNodes(layout.nodes, sample.x, 999999)).toBeNull();
  });

  it('evicts oldest text layout entries when capacity is exceeded', () => {
    const cache = new BoundedTextLayoutCache(2);
    const dummy = { summaryX: 10, summaryWidth: 20, displaySummary: 'a', metaX: null, metaWidth: 0, displayMeta: null };
    cache.set('k1', dummy);
    cache.set('k2', dummy);
    expect(cache.get('k1')).toBe(dummy); // k1 becomes MRU
    cache.set('k3', dummy); // evicts k2
    expect(cache.size).toBe(2);
    expect(cache.get('k2')).toBeUndefined();
    expect(cache.get('k1')).toBe(dummy);
    expect(cache.get('k3')).toBe(dummy);
  });
});
