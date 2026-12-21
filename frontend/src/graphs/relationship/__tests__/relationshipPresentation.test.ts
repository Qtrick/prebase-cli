import { describe, expect, it } from 'vitest';
import { deriveRelationshipGraph } from '../deriveRelationshipGraph';
import { computeRelationshipLayout } from '../relationshipLayout';
import { groupRelationshipLayout } from '../relationshipPresentation';
import { projectLinks } from '../../../utils/graphPresentation';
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
});
