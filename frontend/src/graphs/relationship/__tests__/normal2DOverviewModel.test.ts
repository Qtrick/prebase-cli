import { describe, expect, it } from 'vitest';
import { buildNormal2DOverviewModel, computeAreaMapLedger } from '../normal2DOverviewModel';
import type { DependencyEdge, FileNode, GraphSnapshot, RelationshipKind } from '../../../types/graph';
import { deriveRepositoryStructure } from '../../../utils/repositoryAreas';

function makeNode(
  id: string,
  relativePath: string,
  options: {
    language?: string;
    analysisStatus?: FileNode['analysis_status'];
    fileKind?: FileNode['file_kind'];
  } = {}
): FileNode {
  return {
    id,
    relative_path: relativePath,
    filename: relativePath.split('/').pop() || relativePath,
    language: options.language ?? 'typescript',
    size_bytes: 256,
    file_kind: options.fileKind ?? 'Source',
    analysis_status: options.analysisStatus ?? 'Analyzed',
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
    repository_id: 'normal-2d-overview-test',
    revision: 1,
    nodes,
    edges,
    coverage: {
      total_discovered: nodes.length,
      total_analyzed: nodes.filter((n) => n.analysis_status === 'Analyzed').length,
      total_excluded: 0,
      total_issues: 0,
      is_complete: true,
    },
    issues: [],
  };
}

function buildLargeFixture(fileCount: number, areaCount: number, edgeCount: number) {
  const nodes: FileNode[] = [];
  for (let i = 0; i < fileCount; i++) {
    const areaIdx = i % areaCount;
    const fileIdx = Math.floor(i / areaCount);
    nodes.push(makeNode(`f-${i}`, `src/area${areaIdx}/file_${fileIdx}.ts`));
  }

  const edges: DependencyEdge[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const srcIdx = i % fileCount;
    const step = 1 + Math.floor(i / fileCount);
    const tgtIdx = (srcIdx + step) % fileCount;
    if (srcIdx !== tgtIdx) {
      edges.push(makeEdge(`f-${srcIdx}`, `f-${tgtIdx}`, 'Import', `e-${i}`));
    }
  }

  const snapshot = makeSnapshot(nodes, edges);
  const structure = deriveRepositoryStructure(nodes, edges);
  return { nodes, edges, snapshot, structure };
}

describe('buildNormal2DOverviewModel', () => {
  it('models 419 files (>5 per area) and >320 edges without artificial 160/320 caps in detailed mode, and 0 file nodes in compact mode', () => {
    const { nodes, edges, snapshot, structure } = buildLargeFixture(419, 5, 360);

    const compact = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: null,
      nodeAppearance: 'compact',
      languageFilter: 'all',
    });

    expect(compact.totalAreaCount).toBe(5);
    expect(compact.eligibleFileCount).toBe(419);
    expect(compact.nodes).toHaveLength(0);
    expect(compact.edges.length).toBeGreaterThan(0);
    expect(compact.edges.every((e) => e.kind === 'area_aggregate')).toBe(true);
    for (const hub of compact.hubs) {
      expect(hub.visibleCount).toBe(0);
      expect(hub.collapsedCount).toBe(hub.totalCount);
    }

    const compactLedger = computeAreaMapLedger({
      edges: compact.edges,
      visibleEdges: compact.edges,
      nodeAppearance: 'compact',
      linksPolicy: 'all',
    });
    expect(compactLedger.aggregate).toBe(compact.edges.length);
    expect(compactLedger.individual).toBe(0);

    const detailed = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: null,
      nodeAppearance: 'detailed',
      languageFilter: 'all',
    });

    expect(detailed.eligibleFileCount).toBe(419);
    expect(detailed.nodes).toHaveLength(419);
    const modeledIds = new Set(detailed.nodes.map((n) => n.id));
    expect(modeledIds.size).toBe(419);
    for (const n of nodes) {
      expect(modeledIds.has(n.id)).toBe(true);
    }

    const membershipEdges = detailed.edges.filter((e) => e.kind === 'membership');
    const fileEdges = detailed.edges.filter((e) => e.kind === 'file');
    const aggregateEdges = detailed.edges.filter((e) => e.kind === 'area_aggregate');

    expect(membershipEdges).toHaveLength(419);
    expect(fileEdges).toHaveLength(edges.length);
    expect(fileEdges.length).toBeGreaterThan(320);
    expect(aggregateEdges.length).toBeGreaterThan(0);

    for (const e of detailed.edges) {
      expect(Number.isFinite(e.sourceX)).toBe(true);
      expect(Number.isFinite(e.sourceY)).toBe(true);
      expect(Number.isFinite(e.targetX)).toBe(true);
      expect(Number.isFinite(e.targetY)).toBe(true);
    }

    const detailedLedger = computeAreaMapLedger({
      edges: detailed.edges,
      visibleEdges: detailed.edges,
      nodeAppearance: 'detailed',
      linksPolicy: 'all',
    });
    expect(detailedLedger.individual).toBe(edges.length);
    expect(detailedLedger.aggregate).toBe(0);
  });

  it('models 1000 files cleanly in both compact and detailed modes', () => {
    const { nodes, edges, snapshot, structure } = buildLargeFixture(1000, 10, 450);

    const compact = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: null,
      nodeAppearance: 'compact',
      languageFilter: 'all',
    });
    expect(compact.nodes).toHaveLength(0);
    expect(compact.eligibleFileCount).toBe(1000);
    expect(compact.edges.every((e) => e.kind === 'area_aggregate')).toBe(true);

    const detailed = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: null,
      nodeAppearance: 'detailed',
      languageFilter: 'all',
    });
    expect(detailed.nodes).toHaveLength(1000);
    expect(new Set(detailed.nodes.map((n) => n.id)).size).toBe(nodes.length);
    expect(detailed.edges.filter((e) => e.kind === 'membership')).toHaveLength(1000);
    expect(detailed.edges.filter((e) => e.kind === 'file')).toHaveLength(edges.length);
  });

  it('scopes detailed mode to focused area + direct neighbor hubs and models all their eligible files', () => {
    const nodes: FileNode[] = [];
    // Focused area: 8 files (>5)
    for (let i = 0; i < 8; i++) nodes.push(makeNode(`core-${i}`, `src/core/c${i}.ts`));
    // Direct incoming neighbor: 7 files (>5)
    for (let i = 0; i < 7; i++) nodes.push(makeNode(`ui-${i}`, `src/ui/u${i}.ts`));
    // Direct outgoing neighbor: 6 files (>5)
    for (let i = 0; i < 6; i++) nodes.push(makeNode(`util-${i}`, `src/util/t${i}.ts`));
    // Unrelated 2-hop area: 6 files (should be excluded when focused on src/core)
    for (let i = 0; i < 6; i++) nodes.push(makeNode(`far-${i}`, `src/far/f${i}.ts`));

    const edges: DependencyEdge[] = [
      makeEdge('core-0', 'core-1'),
      makeEdge('ui-0', 'core-0'),
      makeEdge('core-2', 'util-0'),
      makeEdge('util-1', 'far-0'),
    ];
    const snapshot = makeSnapshot(nodes, edges);
    const structure = deriveRepositoryStructure(nodes, edges);

    const focusedDetailed = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: 'src/core',
      nodeAppearance: 'detailed',
      languageFilter: 'all',
    });

    const hubAreaIds = new Set(focusedDetailed.hubs.map((h) => h.areaId));
    expect(hubAreaIds).toEqual(new Set(['src/core', 'src/ui', 'src/util']));
    expect(focusedDetailed.hubs.find((h) => h.areaId === 'src/core')?.isFocused).toBe(true);
    expect(focusedDetailed.hubs.find((h) => h.areaId === 'src/core')?.isExternalContext).toBe(false);
    expect(focusedDetailed.hubs.find((h) => h.areaId === 'src/ui')?.isExternalContext).toBe(true);
    expect(focusedDetailed.hubs.find((h) => h.areaId === 'src/util')?.isExternalContext).toBe(true);

    // All 8 + 7 + 6 = 21 files in displayed areas are modeled exactly once
    expect(focusedDetailed.nodes).toHaveLength(21);
    expect(new Set(focusedDetailed.nodes.map((n) => n.id)).size).toBe(21);
    expect(focusedDetailed.nodes.some((n) => n.areaId === 'src/far')).toBe(false);

    // Membership spokes match modeled files; file edges exclude edges touching src/far
    expect(focusedDetailed.edges.filter((e) => e.kind === 'membership')).toHaveLength(21);
    const fileEdgeIds = new Set(
      focusedDetailed.edges.filter((e) => e.kind === 'file').map((e) => e.id)
    );
    expect(fileEdgeIds).toEqual(
      new Set(['core-0->core-1:Import', 'ui-0->core-0:Import', 'core-2->util-0:Import'])
    );

    // Compact focused mode still produces 0 file nodes and only incident area_aggregate edges
    const focusedCompact = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: 'src/core',
      nodeAppearance: 'compact',
      languageFilter: 'all',
    });
    expect(focusedCompact.nodes).toHaveLength(0);
    expect(focusedCompact.edges.every((e) => e.kind === 'area_aggregate')).toBe(true);
    expect(
      focusedCompact.edges.every(
        (e) => e.sourceAreaId === 'src/core' || e.targetAreaId === 'src/core'
      )
    ).toBe(true);
  });

  it('handles unsupported/isolated files under languageFilter and disambiguates duplicate basenames', () => {
    const nodes: FileNode[] = [
      makeNode('dup-a', 'src/alpha/index.ts'),
      makeNode('dup-b', 'src/beta/index.ts'),
      makeNode('dup-c', 'src/alpha/nested/index.ts'),
      makeNode('iso-ts', 'src/alpha/isolated.ts'),
      makeNode('unsup-md', 'src/alpha/README.md', {
        language: 'markdown',
        analysisStatus: 'Unsupported',
        fileKind: 'Config',
      }),
      makeNode('rust-rs', 'src/beta/lib.rs', { language: 'rust' }),
    ];
    const edges: DependencyEdge[] = [makeEdge('dup-a', 'dup-b')];
    const snapshot = makeSnapshot(nodes, edges);
    const structure = deriveRepositoryStructure(nodes, edges);

    // With 'all' filter: all 6 files (including unsupported & isolated) are modeled
    const allModel = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: null,
      nodeAppearance: 'detailed',
      languageFilter: 'all',
    });
    expect(allModel.eligibleFileCount).toBe(6);
    expect(allModel.nodes).toHaveLength(6);

    // Duplicate basenames get distinct disambiguated labels
    const dupLabels = ['dup-a', 'dup-b', 'dup-c'].map(
      (id) => allModel.nodes.find((n) => n.id === id)?.label
    );
    expect(new Set(dupLabels).size).toBe(3);

    // With 'typescript' filter: unsupported .md and .rs are excluded, isolated .ts is kept
    const tsModel = buildNormal2DOverviewModel({
      snapshot,
      structure,
      focusedAreaId: null,
      nodeAppearance: 'detailed',
      languageFilter: 'typescript',
    });
    expect(tsModel.eligibleFileCount).toBe(4);
    const tsIds = new Set(tsModel.nodes.map((n) => n.id));
    expect(tsIds).toEqual(new Set(['dup-a', 'dup-b', 'dup-c', 'iso-ts']));
  });
});
