import { describe, expect, it } from 'vitest';
import {
  buildComparison2DLayout,
  projectComparisonPaint,
  formatLineStatsLabel,
  hitTestComparison2D,
  intersectShapeBoundary,
} from '../comparison2DLayout';
import { ComparisonGraphModel } from '../comparisonGraph';
import { GraphSnapshot } from '../../types/graph';
import { ArchitectureComparison } from '../../types/architecture';

function makeNode(id: string, path: string) {
  const parts = path.split('/');
  return {
    id,
    relative_path: path,
    filename: parts[parts.length - 1],
    language: 'TypeScript',
    file_kind: 'Source' as const,
    size_bytes: 100,
    analysis_status: 'Analyzed' as const,
    direct_dependency_count: 0,
    direct_dependent_count: 0,
  };
}

function makeModel(): ComparisonGraphModel {
  const n1 = makeNode('src/a/index.ts', 'src/a/index.ts');
  const n2 = makeNode('src/b/index.ts', 'src/b/index.ts');
  const n3 = makeNode('src/c/unchanged.ts', 'src/c/unchanged.ts');
  const snapshot: GraphSnapshot = {
    schema_version: '1',
    repository_id: 'repo-1',
    revision: 2,
    nodes: [n1, n2, n3],
    edges: [
      {
        id: 'e1',
        source_file_id: n1.id,
        target_file_id: n2.id,
        relationship_kind: 'Import',
        resolution_status: 'ResolvedInternal',
        evidence: [],
      },
    ],
    coverage: {
      total_discovered: 3,
      total_analyzed: 3,
      total_excluded: 0,
      total_issues: 0,
      is_complete: true,
    },
    issues: [],
  };
  return {
    snapshot,
    nodeStatusMap: new Map([
      [n1.id, 'Added'],
      [n2.id, 'Removed'],
    ]),
    entryByNodeId: new Map([
      [n1.id, { path: n1.relative_path, status: 'Added', is_binary: false, content_changed: true, mode_changed: false }],
      [n2.id, { path: n2.relative_path, status: 'Removed', is_binary: false, content_changed: true, mode_changed: false }],
    ]),
    matchingIds: new Set([n1.id, n2.id]),
    filterActive: false,
    effectiveBaseCommit: 'aaa',
    effectiveTargetCommit: 'bbb',
    files: [],
  };
}

describe('comparison2DLayout', () => {
  it('disambiguates duplicate basenames, omits unchanged by default, and produces deterministic bounds (E08, E16, E20)', () => {
    const model = makeModel();
    const l1 = buildComparison2DLayout({ model, appearance: 'detailed', showUnchanged: false });
    const l2 = buildComparison2DLayout({ model, appearance: 'detailed', showUnchanged: false });
    expect(l1).toEqual(l2);
    expect(l1.counts.visibleNodes).toBe(2);
    expect(l1.counts.hiddenUnchanged).toBe(1);
    expect(l1.counts.edgeDeltaAvailable).toBe(false);
    // Duplicate index.ts basenames must be disambiguated
    const labels = l1.nodes.map((n) => n.label);
    expect(labels[0]).not.toBe(labels[1]);
    expect(labels.some((l) => l.includes('a/index.ts'))).toBe(true);
    expect(labels.some((l) => l.includes('b/index.ts'))).toBe(true);

    // Hit test center of first node
    const first = l1.nodes[0];
    const hit = hitTestComparison2D(l1, first.x + first.width / 2, first.y + first.height / 2);
    expect(hit?.kind).toBe('node');
    if (hit?.kind === 'node') {
      expect(hit.node.id).toBe(first.id);
    }
  });

  it('uses canonical architecture relationship deltas and uncertain flag when available (E09-E12)', () => {
    const model = makeModel();
    const arch: ArchitectureComparison = {
      repository_id: 'repo-1',
      effective_base_commit: 'aaa',
      effective_target_commit: 'bbb',
      semantics: 'tip',
      selected_parent: null,
      computation_ms: 12,
      delta: {
        analysis_policy: 'default',
        base_coverage: { total_discovered: 2, total_analyzed: 2, total_excluded: 0, total_issues: 0, is_complete: true },
        target_coverage: { total_discovered: 2, total_analyzed: 2, total_excluded: 0, total_issues: 0, is_complete: true },
        base_diagnostics: { total_discovered: 2, total_analyzed: 2, total_partially_analyzed: 0, total_failed: 0, total_unsupported: 0, total_unresolved_imports: 0, total_issues: 0 },
        target_diagnostics: { total_discovered: 2, total_analyzed: 2, total_partially_analyzed: 0, total_failed: 0, total_unsupported: 0, total_unresolved_imports: 0, total_issues: 0 },
        files: [
          { id: 1, base_path: 'src/a/index.ts', target_path: 'src/a/index.ts', renamed: false },
          { id: 2, base_path: 'src/b/index.ts', target_path: 'src/b/index.ts', renamed: false },
        ],
        relationships: [
          {
            id: 1,
            source: 1,
            target: 2,
            status: 'removed',
            base_edge_id: 'be1',
            target_edge_id: null,
            kind_changed: false,
            type_semantics_changed: false,
            evidence_changed: false,
            location_changed: false,
            endpoint_renamed: false,
            uncertain: true,
          },
        ],
        relationship_counts: {
          added: 0,
          removed: 1,
          changed: 0,
          unchanged: 0,
          uncertain: 1,
        },
        areas: [],
        couplings: [],
        cycles: [],
        rejected_rename_candidates: 0,
      },
    };
    const layout = buildComparison2DLayout({ model, appearance: 'detailed', architectureData: arch, showUnchanged: true });
    expect(layout.counts.visibleNodes).toBe(3);
    expect(layout.counts.edgeDeltaAvailable).toBe(true);
    const depEdges = layout.edges.filter((e) => e.kind === 'file');
    const spokeEdges = layout.edges.filter((e) => e.kind === 'membership');
    expect(spokeEdges).toHaveLength(3);
    expect(depEdges).toHaveLength(1);
    expect(depEdges[0].status).toBe('removed');
    expect(depEdges[0].uncertain).toBe(true);
  });

  it('keeps Compact hub-only (0 file nodes) and Detailed full-membership across area focus & hit targets', () => {
    const model = makeModel();
    const compact = buildComparison2DLayout({
      model,
      appearance: 'compact',
      focusedAreaId: 'src/a',
    });
    const detailed = buildComparison2DLayout({
      model,
      appearance: 'detailed',
      focusedAreaId: 'src/a',
    });
    expect(compact.nodes).toHaveLength(0);
    expect(compact.areas.length).toBeGreaterThanOrEqual(1);
    expect(detailed.nodes).toHaveLength(2);

    // Overview area hit target is disjoint from node hit target
    const overview = buildComparison2DLayout({ model, appearance: 'compact' });
    const area0 = overview.areas[0];
    const areaHit = hitTestComparison2D(overview, area0.cx, area0.cy);
    expect(areaHit?.kind).toBe('area');
  });

  it('formats line stats truthfully for counts, zero, null/unknown, and binary', () => {
    expect(
      formatLineStatsLabel({
        path: 'a.ts',
        status: 'Modified',
        is_binary: false,
        content_changed: true,
        mode_changed: false,
        additions: 12,
        deletions: 3,
      })
    ).toEqual({ kind: 'counts', additions: 12, deletions: 3, text: '+12 −3' });

    expect(
      formatLineStatsLabel({
        path: 'b.ts',
        status: 'Renamed',
        is_binary: false,
        content_changed: false,
        mode_changed: false,
        additions: 0,
        deletions: 0,
      })
    ).toEqual({ kind: 'counts', additions: 0, deletions: 0, text: '+0 −0' });

    expect(
      formatLineStatsLabel({
        path: 'c.ts',
        status: 'Modified',
        is_binary: false,
        content_changed: true,
        mode_changed: false,
        additions: null,
        deletions: null,
      })
    ).toEqual({ kind: 'unavailable', additions: null, deletions: null, text: '—' });

    expect(
      formatLineStatsLabel({
        path: 'logo.png',
        status: 'Added',
        is_binary: true,
        content_changed: true,
        mode_changed: false,
        additions: null,
        deletions: null,
      })
    ).toEqual({ kind: 'binary', additions: null, deletions: null, text: 'Binary' });

    expect(formatLineStatsLabel(null)).toEqual({
      kind: 'none',
      additions: null,
      deletions: null,
      text: '',
    });
  });

  it('computes exact boundary intersections for circles and rectangles', () => {
    const cPt = intersectShapeBoundary(100, 100, 200, 100, { kind: 'circle', radius: 13 });
    expect(cPt.x).toBeCloseTo(113, 4);
    expect(cPt.y).toBeCloseTo(100, 4);

    const rPt = intersectShapeBoundary(100, 100, 100, 200, {
      kind: 'rect',
      width: 166,
      height: 44,
    });
    expect(rPt.x).toBeCloseTo(100, 4);
    expect(rPt.y).toBeCloseTo(122, 4);
  });
});


describe('comparison paint disclosure', () => {
  it('retains all in-viewport Detailed file marks even at overview zoom without changing canonical status counts', () => {
    const layout = buildComparison2DLayout({model:makeModel(),appearance:'detailed'});
    const projected = projectComparisonPaint(layout,{x:400,y:300,k:0.4},800,600,false);
    expect(projected.nodes).toHaveLength(2);
    expect(projected.counts).toBe(layout.counts);
  });

  it('fits the shared readable footprint in Compact (hubs) and Detailed (nodes) for a small focused area', () => {
    const compact = buildComparison2DLayout({model: makeModel(), appearance: 'compact', focusedAreaId: 'src/a'});
    const compactPainted = projectComparisonPaint(compact, {k: 1, x: 260, y: 180}, 527, 368, false);
    expect(compactPainted.areas.length).toBeGreaterThan(0);
    expect(compactPainted.nodes).toHaveLength(0);

    const layout = buildComparison2DLayout({model: makeModel(), appearance: 'detailed', focusedAreaId: 'src/a'});
    const width = 527, height = 368;
    const k = Math.min(1.35, (width - 64) / layout.bounds.width, (height - 64) / layout.bounds.height);
    const viewport = {k, x: width / 2 - (layout.bounds.minX + layout.bounds.maxX) * k / 2,
      y: height / 2 - (layout.bounds.minY + layout.bounds.maxY) * k / 2};
    const painted = projectComparisonPaint(layout, viewport, width, height, true);
    expect(painted.nodes.length).toBeGreaterThan(0);
    expect(painted.nodes[0].entry).toBe(layout.nodes[0].entry);
  });

  it('preserves all in-viewport Detailed nodes deterministically and culls only offscreen nodes', () => {
    const layout = buildComparison2DLayout({model:makeModel(),appearance:'detailed'});
    const prototype = layout.nodes[0];
    const nodes = [
      {...prototype,id:'0',cx:200,cy:200,x:126,y:181},
      {...prototype,id:'1',cx:240,cy:200,x:166,y:181},
      {...prototype,id:'offscreen',cx:5000,cy:200,x:4926,y:181},
    ];
    const fixture = {...layout,areas:[],nodes,edges:[]};
    const projected = projectComparisonPaint(fixture,{x:0,y:0,k:1.2},900,600,true);
    expect(projected.nodes).toHaveLength(2);
    expect(projected.nodes.map(n => n.id)).toEqual(['0', '1']);
    expect(projected.nodes[0].entry).toBe(prototype.entry);
    expect(projectComparisonPaint(fixture,{x:0,y:0,k:1.2},900,600,true)).toEqual(projected);
  });
});
