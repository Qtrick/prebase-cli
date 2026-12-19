import { describe, expect, it } from 'vitest';
import {
  deriveAreaRelationshipGraph,
  deriveFocusedRelationshipGraph,
  deriveRelationshipGraph,
} from '../deriveRelationshipGraph';
import {
  computeRelationshipLayout,
  selectEffectiveArrangement,
} from '../relationshipLayout';
import {
  buildSpatialMorphPlan,
  type SpatialSourceFrame,
  type SpatialSourceMark,
} from '../spatialTransition';
import type { DependencyEdge, FileNode, GraphSnapshot, RelationshipKind } from '../../../types/graph';
import { deriveRepositoryStructure } from '../../../utils/repositoryAreas';

function makeNode(id: string, relativePath: string): FileNode {
  return {
    id,
    relative_path: relativePath,
    filename: relativePath.split('/').pop() || relativePath,
    language: 'typescript',
    size_bytes: 120,
    file_kind: 'Source',
    analysis_status: 'Analyzed',
    direct_dependency_count: 0,
    direct_dependent_count: 0,
  };
}

function makeEdge(
  source: string,
  target: string,
  kind: RelationshipKind = 'Import',
  id = `${source}->${target}:${kind}`
): DependencyEdge {
  return {
    id,
    source_file_id: source,
    target_file_id: target,
    relationship_kind: kind,
    resolution_status: 'ResolvedInternal',
    evidence: [],
  };
}

function makeSnapshot(nodes: FileNode[], edges: DependencyEdge[]): GraphSnapshot {
  return {
    schema_version: '1.0.0',
    repository_id: 'campaign17-test',
    revision: 1,
    nodes,
    edges,
    coverage: {
      total_discovered: nodes.length,
      total_analyzed: nodes.length,
      total_excluded: 0,
      total_issues: 0,
      is_complete: true,
    },
    issues: [],
  };
}

describe('deriveAreaRelationshipGraph & deriveFocusedRelationshipGraph', () => {
  const buildAreaFixture = () => {
    const nodes = [
      // Target area: src/core
      makeNode('core-a', 'src/core/a.ts'),
      makeNode('core-b', 'src/core/b.ts'),
      // External 1st-hop dependents (outside src/core importing core-a)
      makeNode('ui-1', 'src/ui/view.ts'),
      // External 2nd-hop dependent (importing ui-1)
      makeNode('app-2', 'src/app/main.ts'),
      // External 1st-hop dependency (core-b importing utils)
      makeNode('util-1', 'src/utils/helper.ts'),
      // External 2nd-hop dependency (util-1 importing shared)
      makeNode('shared-2', 'src/shared/const.ts'),
    ];
    const edges = [
      makeEdge('core-a', 'core-b'), // internal edge
      makeEdge('ui-1', 'core-a'), // external incoming
      makeEdge('app-2', 'ui-1'), // 2nd-hop dependent
      makeEdge('core-b', 'util-1'), // external outgoing
      makeEdge('util-1', 'shared-2'), // 2nd-hop dependency
    ];
    const snapshot = makeSnapshot(nodes, edges);
    const repoStructure = deriveRepositoryStructure(nodes, edges);
    return { snapshot, repoStructure, edges };
  };

  it('derives real member files, internal edges, external edges, direction filtering, and depth 1 vs 2 with no synthetic edges', () => {
    const { snapshot, repoStructure, edges } = buildAreaFixture();
    const realEdgeIds = new Set(edges.map((e) => e.id));

    // Depth 1, both directions
    const g1Both = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'src/core' },
      repoStructure,
      { depth: 1, direction: 'both' }
    );
    expect(g1Both.focusKind).toBe('area');
    expect(g1Both.focusNode).toBeNull();
    expect(g1Both.focusArea?.id).toBe('src/core');

    const memberIds = g1Both.nodes.filter((n) => n.role === 'area-member').map((n) => n.node.id);
    expect(memberIds).toEqual(['core-a', 'core-b']);
    expect(g1Both.nodes.filter((n) => n.role === 'dependent-1').map((n) => n.node.id)).toEqual(['ui-1']);
    expect(g1Both.nodes.filter((n) => n.role === 'dependency-1').map((n) => n.node.id)).toEqual(['util-1']);
    expect(g1Both.nodes.some((n) => n.hopDistance === 2)).toBe(false);

    // Includes internal + external 1st-hop edges, all from snapshot.edges (no synthetic edges)
    expect(g1Both.edges.map((e) => e.edge.id).sort()).toEqual([
      'core-a->core-b:Import',
      'core-b->util-1:Import',
      'ui-1->core-a:Import',
    ]);
    for (const relEdge of g1Both.edges) {
      expect(realEdgeIds.has(relEdge.edge.id)).toBe(true);
    }

    // Direction filtering: dependents only
    const g1Dependents = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'src/core' },
      repoStructure,
      { depth: 1, direction: 'dependents' }
    );
    expect(g1Dependents.nodes.map((n) => n.node.id).sort()).toEqual(['core-a', 'core-b', 'ui-1']);
    expect(g1Dependents.columns.map((c) => c.role)).toEqual(['dependent-1', 'area-member']);

    // Direction filtering: dependencies only
    const g1Dependencies = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'src/core' },
      repoStructure,
      { depth: 1, direction: 'dependencies' }
    );
    expect(g1Dependencies.nodes.map((n) => n.node.id).sort()).toEqual(['core-a', 'core-b', 'util-1']);
    expect(g1Dependencies.columns.map((c) => c.role)).toEqual(['area-member', 'dependency-1']);

    // Depth 2, both directions
    const g2Both = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'src/core' },
      repoStructure,
      { depth: 2, direction: 'both' }
    );
    expect(g2Both.nodes.filter((n) => n.role === 'dependent-2').map((n) => n.node.id)).toEqual(['app-2']);
    expect(g2Both.nodes.filter((n) => n.role === 'dependency-2').map((n) => n.node.id)).toEqual(['shared-2']);
    expect(g2Both.edges).toHaveLength(5);
    for (const relEdge of g2Both.edges) {
      expect(realEdgeIds.has(relEdge.edge.id)).toBe(true);
    }
  });

  it('reports truthful omission counts including totalMembers and omittedMembers when capped', () => {
    const nodes = [
      makeNode('m1', 'src/core/m1.ts'),
      makeNode('m2', 'src/core/m2.ts'),
      makeNode('m3', 'src/core/m3.ts'),
      makeNode('m4', 'src/core/m4.ts'),
      makeNode('m5', 'src/core/m5.ts'),
      makeNode('ext1', 'src/ui/ext1.ts'),
      makeNode('ext2', 'src/utils/ext2.ts'),
    ];
    const edges = [
      makeEdge('ext1', 'm1'),
      makeEdge('m1', 'ext2'),
      makeEdge('m1', 'm2'),
    ];
    const snapshot = makeSnapshot(nodes, edges);
    const repoStructure = deriveRepositoryStructure(nodes, edges);
    const area = repoStructure.areaMap.get('src/core')!;

    // maxNodes = 4 reserves 1 slot for area anchor -> 3 member slots kept, 2 omitted
    const capped = deriveAreaRelationshipGraph(snapshot, area, { maxNodes: 4, maxEdges: 1 });
    expect(capped.omission.totalMembers).toBe(5);
    expect(capped.omission.omittedMembers).toBe(2);
    expect(capped.omission.totalDirectDependents).toBe(1);
    expect(capped.omission.omittedDirectDependents).toBe(1);
    expect(capped.omission.totalDirectDependencies).toBe(1);
    expect(capped.omission.omittedDirectDependencies).toBe(1);
    expect(capped.omission.isCapped).toBe(true);
    expect(capped.nodes.filter((n) => n.role === 'area-member')).toHaveLength(3);
  });

  it('keeps members visible with 0 edges when an area has zero supported edges', () => {
    const nodes = [
      makeNode('iso-1', 'src/isolated/one.ts'),
      makeNode('iso-2', 'src/isolated/two.ts'),
      makeNode('other', 'src/other/file.ts'),
    ];
    // Only TypeOnly edge exists, and we filter by Import
    const edges = [makeEdge('iso-1', 'other', 'TypeOnly')];
    const snapshot = makeSnapshot(nodes, edges);
    const repoStructure = deriveRepositoryStructure(nodes, edges);

    const graphData = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'src/isolated' },
      repoStructure,
      { filterKinds: ['Import'] }
    );

    expect(graphData.focusKind).toBe('area');
    expect(graphData.nodes.map((n) => n.node.id)).toEqual(['iso-1', 'iso-2']);
    expect(graphData.edges).toHaveLength(0);
    expect(graphData.omission.totalMembers).toBe(2);
    expect(graphData.omission.omittedMembers).toBe(0);
  });

  it('returns an empty graph when the area ID is missing or unknown', () => {
    const nodes = [makeNode('a', 'src/core/a.ts')];
    const snapshot = makeSnapshot(nodes, []);
    const repoStructure = deriveRepositoryStructure(nodes, []);

    const missing = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'src/does-not-exist' },
      repoStructure
    );

    expect(missing.focusKind).toBeNull();
    expect(missing.focusNode).toBeNull();
    expect(missing.focusArea).toBeNull();
    expect(missing.nodes).toEqual([]);
    expect(missing.edges).toEqual([]);
  });
});

describe('selectEffectiveArrangement', () => {
  const buildFileGraphWithCounts = (
    directDependents: number,
    directDependencies = 0,
    secondHopDependents = 0
  ) => {
    const focus = makeNode('focus', 'src/focus.ts');
    const nodes: FileNode[] = [focus];
    const edges: DependencyEdge[] = [];

    for (let i = 0; i < directDependents; i++) {
      const id = `dep-${i}`;
      nodes.push(makeNode(id, `src/deps/${id}.ts`));
      edges.push(makeEdge(id, 'focus'));
    }
    for (let i = 0; i < directDependencies; i++) {
      const id = `use-${i}`;
      nodes.push(makeNode(id, `src/uses/${id}.ts`));
      edges.push(makeEdge('focus', id));
    }
    for (let i = 0; i < secondHopDependents; i++) {
      const id = `hop2-${i}`;
      nodes.push(makeNode(id, `src/hop2/${id}.ts`));
      edges.push(makeEdge(id, 'dep-0'));
    }

    const snapshot = makeSnapshot(nodes, edges);
    return deriveRelationshipGraph(snapshot, 'focus', {
      depth: secondHopDependents > 0 ? 2 : 1,
      direction: 'both',
    });
  };

  const desktopViewport = { width: 1200, height: 800 };

  it('selects network for 0, 4, and 24 neighbors', () => {
    expect(selectEffectiveArrangement(buildFileGraphWithCounts(0), desktopViewport)).toBe('network');
    expect(selectEffectiveArrangement(buildFileGraphWithCounts(4), desktopViewport)).toBe('network');
    expect(selectEffectiveArrangement(buildFileGraphWithCounts(24), desktopViewport)).toBe('network');
  });

  it('selects dense for 72 direct dependents', () => {
    expect(selectEffectiveArrangement(buildFileGraphWithCounts(72), desktopViewport)).toBe('dense');
  });

  it('applies hysteresis: stays dense at 32 direct dependents and exits to network at <= 28 direct & <= 36 total', () => {
    const graph32 = buildFileGraphWithCounts(32);
    expect(selectEffectiveArrangement(graph32, desktopViewport, 'dense')).toBe('dense');

    const graph28 = buildFileGraphWithCounts(28);
    expect(graph28.nodes.length).toBe(29); // 1 focus + 28 direct <= 36
    expect(selectEffectiveArrangement(graph28, desktopViewport, 'dense')).toBe('network');
  });

  it('selects dense on tight viewport (<520px) when visible > 28 and direct >= 25', () => {
    const tightViewport = { width: 480, height: 720 };
    const graph = buildFileGraphWithCounts(25, 0, 4); // 1 + 25 + 4 = 30 visible (>28), 25 direct (>=25)
    expect(graph.nodes.length).toBe(30);
    expect(selectEffectiveArrangement(graph, tightViewport)).toBe('dense');
    expect(selectEffectiveArrangement(graph, desktopViewport)).toBe('network');
  });

  it('selects dense for congested mixed in/out area neighborhoods while keeping sparse areas in network', () => {
    const sparseNodes = [makeNode('m1', 'docs/README.md'), makeNode('x1', 'src/app.ts')];
    const sparseStruct = deriveRepositoryStructure(sparseNodes, []);
    const sparseAreaId = sparseStruct.fileToAreaId.get('m1')!;
    const sparseGraph = deriveFocusedRelationshipGraph(
      makeSnapshot(sparseNodes, []),
      { kind: 'area', areaId: sparseAreaId },
      sparseStruct,
      { depth: 1, direction: 'both' }
    );
    expect(selectEffectiveArrangement(sparseGraph, desktopViewport)).toBe('network');

    const parserMembers = Array.from({ length: 10 }, (_, i) => makeNode(`p${i}`, `crates/parser/f${i}.ts`));
    const extDepsIn = Array.from({ length: 8 }, (_, i) => makeNode(`in${i}`, `crates/cli/c${i}.ts`));
    const extDepsOut = Array.from({ length: 8 }, (_, i) => makeNode(`out${i}`, `crates/core/k${i}.ts`));
    const congestedEdges = [
      ...extDepsIn.map((d, i) => makeEdge(d.id, parserMembers[i % 10].id)),
      ...extDepsOut.map((d, i) => makeEdge(parserMembers[i % 10].id, d.id)),
      ...parserMembers.slice(1).map((m, i) => makeEdge(parserMembers[i].id, m.id)),
    ];
    const congestedNodes = [...parserMembers, ...extDepsIn, ...extDepsOut];
    const congestedStruct = deriveRepositoryStructure(congestedNodes, congestedEdges);
    const parserAreaId = congestedStruct.fileToAreaId.get('p0')!;
    const congestedGraph = deriveFocusedRelationshipGraph(
      makeSnapshot(congestedNodes, congestedEdges),
      { kind: 'area', areaId: parserAreaId },
      congestedStruct,
      { depth: 1, direction: 'both' }
    );
    expect(selectEffectiveArrangement(congestedGraph, desktopViewport)).toBe('dense');
    expect(selectEffectiveArrangement(congestedGraph, desktopViewport, 'dense')).toBe('dense');
  });
});

describe('computeRelationshipLayout with area focus', () => {
  it('produces non-empty centered member nodes and valid bounds for area focus', () => {
    const nodes = [
      makeNode('c1', 'src/core/c1.ts'),
      makeNode('c2', 'src/core/c2.ts'),
      makeNode('d1', 'src/ui/d1.ts'),
      makeNode('u1', 'src/utils/u1.ts'),
    ];
    const edges = [makeEdge('d1', 'c1'), makeEdge('c2', 'u1'), makeEdge('c1', 'c2')];
    const snapshot = makeSnapshot(nodes, edges);
    const repoStructure = deriveRepositoryStructure(nodes, edges);
    const graphData = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'src/core' },
      repoStructure
    );

    const layout = computeRelationshipLayout(graphData, { width: 1200, height: 800 });

    expect(layout.nodes.length).toBe(4);
    const memberNodes = layout.nodes.filter((n) => n.role === 'area-member');
    expect(memberNodes).toHaveLength(2);
    for (const m of memberNodes) {
      expect(m.x).toBe(0);
      expect(Number.isFinite(m.y)).toBe(true);
    }
    expect(layout.bounds.width).toBeGreaterThan(0);
    expect(layout.bounds.height).toBeGreaterThan(0);
    expect(layout.bounds.minX).toBeLessThan(layout.bounds.maxX);
    expect(layout.bounds.minY).toBeLessThan(layout.bounds.maxY);
  });
});

describe('buildSpatialMorphPlan', () => {
  const buildMorphFixture = () => {
    const nodes = [
      makeNode('c1', 'src/core/c1.ts'),
      makeNode('c2', 'src/core/c2.ts'),
      makeNode('d1', 'src/ui/d1.ts'),
      makeNode('u1', 'src/utils/u1.ts'),
    ];
    const edges = [makeEdge('d1', 'c1'), makeEdge('c2', 'u1'), makeEdge('c1', 'c2')];
    const snapshot = makeSnapshot(nodes, edges);
    const repoStructure = deriveRepositoryStructure(nodes, edges);

    const marksById = new Map<string, SpatialSourceMark>([
      ['c1', { id: 'c1', kind: 'file', screenX: 400, screenY: 300, radius: 12, alpha: 1 }],
      ['c2', { id: 'c2', kind: 'file', screenX: 430, screenY: 320, radius: 12, alpha: 1 }],
      ['d1', { id: 'd1', kind: 'file', screenX: 250, screenY: 280, radius: 10, alpha: 1 }],
      ['u1', { id: 'u1', kind: 'file', screenX: 550, screenY: 340, radius: 10, alpha: 1 }],
      ['src/core', { id: 'src/core', kind: 'area', screenX: 415, screenY: 310, radius: 28, alpha: 1 }],
    ]);

    const sourceFrame: SpatialSourceFrame = {
      revisionKey: 'rev-1',
      frameGeneration: 1,
      stageWidth: 1200,
      stageHeight: 800,
      marksById,
    };

    return { nodes, snapshot, repoStructure, sourceFrame };
  };

  it('computes valid target screen coordinates and matches source marks by ID for file drill-down', () => {
    const { nodes, snapshot, repoStructure, sourceFrame } = buildMorphFixture();
    const plan = buildSpatialMorphPlan(
      { target: { kind: 'file', node: nodes[0] }, sourceFrame },
      snapshot,
      repoStructure,
      'balanced',
      'compact'
    );

    expect(plan).not.toBeNull();
    expect(plan!.focusKey).toBe('file:c1');
    expect(plan!.focusId).toBe('c1');
    expect(plan!.arrangement).toBe('network');
    expect(plan!.viewport.zoom).toBeGreaterThan(0);
    expect(plan!.marks.length).toBeGreaterThanOrEqual(3);

    for (const mark of plan!.marks) {
      expect(Number.isFinite(mark.targetX)).toBe(true);
      expect(Number.isFinite(mark.targetY)).toBe(true);
      expect(mark.targetRadius).toBeGreaterThan(0);
      expect(sourceFrame.marksById.has(mark.id)).toBe(true);
    }
    expect(plan!.marks.find((m) => m.id === 'c1')?.isFocus).toBe(true);
  });

  it('computes valid target screen coordinates and matches source marks by ID for area drill-down', () => {
    const { snapshot, repoStructure, sourceFrame } = buildMorphFixture();
    const plan = buildSpatialMorphPlan(
      { target: { kind: 'area', areaId: 'src/core', areaName: 'core' }, sourceFrame },
      snapshot,
      repoStructure,
      'balanced',
      'compact'
    );

    expect(plan).not.toBeNull();
    expect(plan!.focusKey).toBe('area:src/core');
    expect(plan!.focusId).toBe('__area_focus__:src/core');
    expect(plan!.viewport.zoom).toBeGreaterThan(0);

    const areaMark = plan!.marks.find((m) => m.id === 'src/core');
    expect(areaMark).toBeDefined();
    expect(areaMark!.kind).toBe('area');
    expect(areaMark!.isFocus).toBe(true);

    for (const mark of plan!.marks) {
      expect(Number.isFinite(mark.targetX)).toBe(true);
      expect(Number.isFinite(mark.targetY)).toBe(true);
      expect(mark.targetRadius).toBeGreaterThan(0);
      expect(sourceFrame.marksById.has(mark.id)).toBe(true);
    }
  });
});
