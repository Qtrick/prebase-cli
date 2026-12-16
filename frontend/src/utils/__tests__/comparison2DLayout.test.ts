import { describe, expect, it } from 'vitest';
import { buildComparison2DLayout, hitTestComparison2D } from '../comparison2DLayout';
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
    const l1 = buildComparison2DLayout({ model, showUnchanged: false });
    const l2 = buildComparison2DLayout({ model, showUnchanged: false });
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
    const layout = buildComparison2DLayout({ model, architectureData: arch, showUnchanged: true });
    expect(layout.counts.visibleNodes).toBe(3);
    expect(layout.counts.edgeDeltaAvailable).toBe(true);
    expect(layout.edges).toHaveLength(1);
    expect(layout.edges[0].status).toBe('removed');
    expect(layout.edges[0].uncertain).toBe(true);
  });
});
