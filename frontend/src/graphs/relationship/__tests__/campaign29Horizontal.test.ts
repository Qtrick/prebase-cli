import { describe, expect, it } from 'vitest';
import { deriveFocusedRelationshipGraph, deriveRelationshipGraph } from '../deriveRelationshipGraph';
import { computeRelationshipLayout, selectEffectiveArrangement } from '../relationshipLayout';
import { deriveRepositoryStructure } from '../../../utils/repositoryAreas';
import type { FileNode, DependencyEdge, GraphSnapshot } from '../../../types/graph';

const node = (id: string, path = `src/${id}.ts`): FileNode => ({
  id, relative_path: path, filename: path.split('/').pop()!, language: 'typescript',
  size_bytes: 100, file_kind: 'Source', analysis_status: 'Analyzed',
  direct_dependency_count: 0, direct_dependent_count: 0,
});
const edge = (source: string, target: string): DependencyEdge => ({
  id: `${source}->${target}`, source_file_id: source, target_file_id: target,
  relationship_kind: 'Import', resolution_status: 'ResolvedInternal', evidence: [],
});
const snapshot = (nodes: FileNode[], edges: DependencyEdge[]): GraphSnapshot => ({
  schema_version: '1.0.0', repository_id: 'campaign29', revision: 1, nodes, edges, issues: [],
  coverage: { total_discovered: nodes.length, total_analyzed: nodes.length,
    total_excluded: 0, total_issues: 0, is_complete: true },
});

describe('Campaign 29 horizontal Relationships contract', () => {
  it('uses directed banks for the outbound-only 15 member, 19 dependency area', () => {
    const members = Array.from({ length: 15 }, (_, i) => node(`m${i}`, `crates/prebase-cli/m${i}.ts`));
    const dependencies = Array.from({ length: 19 }, (_, i) => node(`d${i}`, `crates/prebase-core/d${i}.ts`));
    const edges = dependencies.map((n, i) => edge(members[i % members.length].id, n.id));
    const data = snapshot([...members, ...dependencies], edges);
    const graph = deriveFocusedRelationshipGraph(data, { kind: 'area', areaId: 'crates/prebase-cli' },
      deriveRepositoryStructure(data.nodes, edges), { depth: 1, direction: 'both' });
    expect(graph.omission.totalMembers).toBe(15);
    expect(graph.omission.totalDirectDependencies).toBe(19);
    expect(graph.omission.totalDirectDependents).toBe(0);
    expect(selectEffectiveArrangement(graph, { width: 1100, height: 700 })).toBe('dense');
  });

  it.each([480, 1100])('keeps outer hops horizontally ordered at width %i and routes real importer arrows', (width) => {
    const ids = ['incoming2', 'incoming', 'focus', 'outgoing', 'outgoing2'];
    const edges = ids.slice(1).map((id, i) => edge(ids[i], id));
    const graph = deriveRelationshipGraph(snapshot(ids.map(id => node(id)), edges), 'focus', { depth: 2 });
    expect(selectEffectiveArrangement(graph, { width, height: 700 })).toBe('dense');
    const layout = computeRelationshipLayout(graph, { width, height: 700 });
    expect(layout.isVertical).toBe(false);
    const ordered = ids.map(id => layout.nodes.find(n => n.id === id)!);
    ordered.slice(1).forEach((n, i) => expect(n.x).toBeGreaterThan(ordered[i].x));
    expect(layout.edges).toHaveLength(edges.length);
    for (const original of edges) {
      const painted = layout.edges.find(e => e.id === original.id)!;
      expect(painted.sourceId).toBe(original.source_file_id);
      expect(painted.targetId).toBe(original.target_file_id);
      expect(painted.startX).toBeLessThan(painted.endX);
    }
  });
});
