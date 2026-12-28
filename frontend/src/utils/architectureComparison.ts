import { DependencyEdge, GraphSnapshot, RelationshipScope } from '../types/graph';
import { ArchitectureComparison, ArchitectureLens, ArchitectureSelection, ArchitectureStatus } from '../types/architecture';
import { ActiveComparisonState } from './comparisonGraph';
import { getAreaIdForPath } from './repositoryAreas';

export function architectureQuery(comparison: ActiveComparisonState, scope: RelationshipScope = 'source'): string {
  const q = comparison.selectedCommit
    ? new URLSearchParams({ commit: comparison.selectedCommit.commit_hash, parent: String(comparison.selectedCommit.selected_parent_index ?? 0) })
    : new URLSearchParams({ base: comparison.result.base_commit, target: comparison.result.target_commit, mode: comparison.result.mode });
  if (!comparison.selectedCommit && comparison.result.selected_merge_base) q.set('merge_base', comparison.result.selected_merge_base);
  if (scope !== 'source') q.set('scope', scope);
  return q.toString();
}

export function canonicalComparisonSnapshots(comparison: ActiveComparisonState) {
  if (!comparison.selectedCommit) return {base: comparison.baseSnapshot, target: comparison.targetSnapshot};
  const target = comparison.commitTargetSnapshot;
  if (!target) throw new Error('The selected commit graph is unavailable.');
  if (!comparison.selectedCommit.is_root_commit && !comparison.commitBaseSnapshot) throw new Error('The selected parent graph is unavailable.');
  return {base: comparison.commitBaseSnapshot ?? null, target};
}

export function architectureMatchesPair(data: ArchitectureComparison, comparison: ActiveComparisonState, scope?: RelationshipScope): boolean {
  const base = comparison.selectedCommit ? comparison.selectedCommit.selected_parent_hash ?? null : comparison.result.effective_base_commit;
  const target = comparison.selectedCommit ? comparison.selectedCommit.commit_hash : comparison.result.effective_target_commit;
  const semantics = comparison.selectedCommit ? 'parent_to_commit' : comparison.result.mode;
  const parent = comparison.selectedCommit?.selected_parent_index ?? null;
  const scopeOk = scope === undefined || (data.delta.scope ?? 'source') === scope;
  return scopeOk && data.repository_id === comparison.targetSnapshot.repository_id && data.effective_base_commit === base && data.effective_target_commit === target && data.semantics === semantics && data.selected_parent === parent;
}

/** Display-only overlay. Never send its edge IDs or snapshot to canonical APIs. */
export function buildArchitecturePresentation(
  data: ArchitectureComparison,
  base: GraphSnapshot | null,
  target: GraphSnapshot,
  lens: ArchitectureLens,
  selection: ArchitectureSelection = null,
  showUnchanged = false
) {
  const files = new Map(data.delta.files.map(f => [f.id,f]));
  const fileByBasePath = new Map(data.delta.files.filter(f=>f.base_path).map(f=>[f.base_path,f]));
  const baseNodes = new Map(base?.nodes.map(n=>[n.relative_path,n]) ?? []);
  const targetNodes = new Map(target.nodes.map(n=>[n.relative_path,n]));
  const baseEdges = new Map(base?.edges.map(e=>[e.id,e]) ?? []);
  const targetEdges = new Map(target.edges.map(e=>[e.id,e]));
  const visiblePath = (id: number) => files.get(id)?.target_path ?? files.get(id)?.base_path ?? '';
  const edgeStatus = new Map<string, ArchitectureStatus>();
  const deltaByEdgeId = new Map<string, number>();
  const highlightedNodeIds = new Set<string>();
  const highlightedEdgeIds = new Set<string>();
  const selectedRelationshipIds = new Set<number>();
  if (selection?.kind === 'relationship') selectedRelationshipIds.add(selection.id);
  if (selection?.kind === 'coupling') {
    const c = data.delta.couplings.find(c=>c.source_area===selection.source && c.target_area===selection.target);
    c?.base_relationships.forEach(id=>selectedRelationshipIds.add(id));
    c?.target_relationships.forEach(id=>selectedRelationshipIds.add(id));
  }
  if (selection?.kind === 'area') {
    const areaFiles = new Set(data.delta.areas.find(a=>a.area_id===selection.id)?.members_entered ?? []);
    // Area highlights use authoritative side area membership from coupling and
    // the canonical helper below; membership moves retain their target position.
    for (const f of files.values()) {
      if (areaFiles.has(f.id) || (f.base_path && getAreaIdForPath(f.base_path) === selection.id) || (f.target_path && getAreaIdForPath(f.target_path) === selection.id)) highlightedNodeIds.add(visiblePath(f.id));
    }
  }
  const cyclePaths = new Set<string>();
  const cycles = selection?.kind === 'cycle' ? [data.delta.cycles[selection.index]].filter(Boolean) : lens === 'cycles' ? data.delta.cycles.filter(c=>c.status!=='retained') : [];
  for (const c of cycles) {
    for (const g of c.base_cycles) for (const p of g.files) {
      const file = fileByBasePath.get(p); if(file)cyclePaths.add(visiblePath(file.id));
    }
    for (const g of c.target_cycles) g.files.forEach(p=>cyclePaths.add(p));
  }
  cyclePaths.forEach(p=>highlightedNodeIds.add(p));
  const edges: DependencyEdge[] = [];
  for (const r of data.delta.relationships) {
    const source = visiblePath(r.source); const dest = visiblePath(r.target);
    const chosen = (r.target_edge_id ? targetEdges.get(r.target_edge_id) : undefined) ?? (r.base_edge_id ? baseEdges.get(r.base_edge_id) : undefined);
    if (!chosen) continue;
    const id = `architecture:${r.id}`;
    const selected = selectedRelationshipIds.has(r.id);
    const cycleMatch = cyclePaths.has(source) && cyclePaths.has(dest);
    if (r.status === 'unchanged' && !showUnchanged && !selected && !cycleMatch && lens !== 'areas') continue;
    if (lens === 'cycles' && !cycleMatch) continue;
    edges.push({...chosen,id,source_file_id:source,target_file_id:dest});
    edgeStatus.set(id,r.status);deltaByEdgeId.set(id,r.id);
    if (selected || cycleMatch || (selection?.kind==='area' && (highlightedNodeIds.has(source)||highlightedNodeIds.has(dest)))) {
      highlightedEdgeIds.add(id);highlightedNodeIds.add(source);highlightedNodeIds.add(dest);
    }
  }
  const nodes = data.delta.files.flatMap(f=> {
    const node = (f.target_path ? targetNodes.get(f.target_path):undefined) ?? (f.base_path ? baseNodes.get(f.base_path):undefined);
    return node ? [{...node,id:visiblePath(f.id),relative_path:visiblePath(f.id)}] : [];
  });
  return {snapshot:{...target,nodes,edges},edgeStatus,deltaByEdgeId,highlightedNodeIds,highlightedEdgeIds};
}

