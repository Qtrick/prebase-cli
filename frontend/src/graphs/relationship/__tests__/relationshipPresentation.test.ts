import { describe, expect, it } from 'vitest';
import { deriveRelationshipGraph } from '../deriveRelationshipGraph';
import { computeRelationshipLayout } from '../relationshipLayout';
import { groupRelationshipLayout } from '../relationshipPresentation';
import { limitLiteralLinks, projectLinks } from '../../../utils/graphPresentation';
import type { GraphSnapshot, FileNode, DependencyEdge } from '../../../types/graph';

function fixture(count: number) {
  const nodes: FileNode[] = Array.from({length: count}, (_, i) => ({
    id: `n${i}`, relative_path: `src/folder${i}/index.ts`, filename: 'index.ts',
    language: 'typescript', size_bytes: 100, file_kind: 'Source', analysis_status: 'Analyzed',
    direct_dependency_count: 0, direct_dependent_count: 0,
  }));
  const edges: DependencyEdge[] = nodes.slice(1).map(n => ({
    id: `e${n.id}`, source_file_id: n.id, target_file_id: 'n0', relationship_kind: 'Import',
    resolution_status: 'ResolvedInternal', evidence: [],
  }));
  const snapshot: GraphSnapshot = {schema_version:'1.0.0', repository_id:'test',revision:1,nodes,edges,issues:[],
    coverage:{total_discovered:count,total_analyzed:count,total_excluded:0,total_issues:0,is_complete:true}};
  const layout = computeRelationshipLayout(deriveRelationshipGraph(snapshot,'n0',{depth:1,direction:'both'}),{width:1280,height:800});
  return {layout, edges};
}

describe('relationship presentation provenance', () => {
  it('retains exact file membership and distinct traversal roles when folder count collapses', () => {
    const {layout, edges} = fixture(65);
    const before = JSON.stringify(layout);
    const grouped = groupRelationshipLayout(layout);
    expect(grouped.groups.length).toBe(2);
    expect(grouped.groups.every(g => !g.id.startsWith('role:'))).toBe(true);
    expect(grouped.groups.some(g => g.title === 'src')).toBe(true);
    expect(grouped.groups.flatMap(g => g.nodes.map(n => n.id)).sort()).toEqual(layout.nodes.map(n=>n.id).sort());
    for (const g of grouped.groups) {
      expect(new Set(g.nodes.map(n=>n.role)).size).toBe(1);
      for (const n of g.nodes) expect(grouped.groupByFile.get(n.id)).toBe(g.id);
    }
    expect(JSON.stringify(layout)).toBe(before);
    const projection = projectLinks(edges,grouped.groupByFile,'auto',new Set(),true);
    expect(projection.ledger.represented).toBe(edges.length);
    expect(projection.links.flatMap(l=>l.contributors.map(e=>e.id)).sort()).toEqual(edges.map(e=>e.id).sort());
  });
  it('keeps literal file identities and centers at modest density after iteration reorder', () => {
    const {layout} = fixture(6);
    const a = groupRelationshipLayout(layout);
    const b = groupRelationshipLayout({...layout,nodes:[...layout.nodes].reverse()});
    expect(a.groups.map(g=>({id:g.id,x:g.x,y:g.y}))).toEqual(b.groups.map(g=>({id:g.id,x:g.x,y:g.y})));
    expect(a.groups.length).toBe(6);
  });
  it('All literal projection has canonical file endpoints and complete unique coverage', () => {
    const {layout, edges} = fixture(25);
    const projection = projectLinks(edges,new Map(layout.nodes.map(n=>[n.id,n.id])),'all',new Set(),false);
    expect(projection.links.length).toBe(edges.length);
    for (const l of projection.links) {
      expect(l.sourceId).toBe(l.contributors[0].source_file_id);
      expect(l.targetId).toBe(l.contributors[0].target_file_id);
    }
    expect(projection.ledger).toEqual({eligible:24,individual:24,aggregate:0,represented:24,deferred:0,omitted:0});
  });

  it('groupRelationshipLayout detailed mode always returns isLiteral true with 1:1 file IDs even for 65+ nodes', () => {
    for (const count of [4, 68]) {
      const { layout } = fixture(count);
      const grouped = groupRelationshipLayout(layout, 'detailed');
      expect(grouped.isLiteral).toBe(true);
      expect(grouped.groups.length).toBe(layout.nodes.length);
      for (const g of grouped.groups) {
        expect(g.nodes.length).toBe(1);
        expect(g.id).toBe(g.nodes[0].id);
        expect(grouped.groupByFile.get(g.id)).toBe(g.id);
        expect(g.title).toBe(g.nodes[0].node.filename);
        expect(g.subtitle).toBe(g.nodes[0].node.relative_path);
        expect(g.x).toBe(g.nodes[0].x);
        expect(g.y).toBe(g.nodes[0].y);
      }
    }
  });

  it('groupRelationshipLayout compact mode always returns folder+role groups and singletons regardless of node count', () => {
    const small = fixture(5).layout;
    const smallGrouped = groupRelationshipLayout(small, 'compact');
    expect(smallGrouped.isLiteral).toBe(false);
    expect(smallGrouped.groups.length).toBe(5);
    for (const g of smallGrouped.groups) {
      expect(g.nodes.length).toBe(1);
      expect(g.id).toBe(JSON.stringify([g.role, `src/folder${g.nodes[0].id.slice(1)}`]));
      expect(g.title).toBe(g.nodes[0].node.filename);
      expect(smallGrouped.groupByFile.get(g.nodes[0].id)).toBe(g.id);
    }

    const large = fixture(68).layout;
    const largeGrouped = groupRelationshipLayout(large, 'compact');
    expect(largeGrouped.isLiteral).toBe(false);
    expect(largeGrouped.groups.length).toBe(2);
    const focusGroup = largeGrouped.groups.find(g => g.role === 'focus');
    const depGroup = largeGrouped.groups.find(g => g.role === 'dependent-1');
    expect(focusGroup?.nodes.length).toBe(1);
    expect(focusGroup?.title).toBe('index.ts');
    expect(depGroup?.nodes.length).toBe(67);
    expect(depGroup?.title).toBe('src');
    for (const n of large.nodes) {
      const gid = largeGrouped.groupByFile.get(n.id);
      expect(gid).toBeDefined();
      expect(gid?.startsWith('[')).toBe(true);
    }
  });

  it('limitLiteralLinks prioritizes selectedEdgeId and priorityNodeIds while preserving ledger conservation', () => {
    const { layout, edges } = fixture(12);
    const literalIds = new Map(layout.nodes.map(n => [n.id, n.id]));
    const rawProjection = projectLinks(edges, literalIds, 'all', new Set(), false, 3);

    // Within budget: returns projection unchanged.
    const withinBudget = limitLiteralLinks(rawProjection, rawProjection.links.length, 'en5', new Set(['n2']));
    expect(withinBudget).toBe(rawProjection);

    // Over budget: selectedEdgeId first, then priorityNodeIds, preserving represented + deferred + omitted === eligible.
    const priorityNodeIds = new Set(['n9', 'n3']);
    const limited = limitLiteralLinks(rawProjection, 3, 'en11', priorityNodeIds);
    expect(limited.links.map(l => l.id)).toEqual(['en11', 'en3', 'en9']);
    expect(limited.ledger.represented).toBe(3);
    expect(limited.ledger.omitted).toBe(3);
    expect(limited.ledger.represented + limited.ledger.deferred + limited.ledger.omitted).toBe(
      limited.ledger.eligible
    );

    // Zero budget: defers all eligible non-omitted edges while preserving conservation.
    const zeroBudget = limitLiteralLinks(rawProjection, 0, 'en11', priorityNodeIds);
    expect(zeroBudget.links).toEqual([]);
    expect(zeroBudget.ledger.represented).toBe(0);
    expect(zeroBudget.ledger.deferred).toBe(edges.length);
    expect(zeroBudget.ledger.represented + zeroBudget.ledger.deferred + zeroBudget.ledger.omitted).toBe(
      zeroBudget.ledger.eligible
    );
  });
});
