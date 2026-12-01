import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ArchitectureComparison as ArchitecturePanel } from '../../inspector/ArchitectureComparison';
import { ArchitectureComparison } from '../../types/architecture';
import { DependencyEdge, GraphSnapshot } from '../../types/graph';
import { ActiveComparisonState } from '../comparisonGraph';
import { architectureMatchesPair, architectureQuery, buildArchitecturePresentation, canonicalComparisonSnapshots } from '../architectureComparison';

const coverage = {total_discovered:2,total_analyzed:2,total_excluded:0,total_issues:0,is_complete:true};
const diagnostics = {total_discovered:2,total_analyzed:2,total_fully_analyzed:2,total_partially_analyzed:0,total_unsupported:0,total_failed:0,total_unresolved_imports:0,total_issues:0};
const edge:DependencyEdge = {id:'a.ts->b.ts',source_file_id:'a.ts',target_file_id:'b.ts',relationship_kind:'Import',resolution_status:'ResolvedInternal',evidence:[{source_file_id:'a.ts',import_specifier:'./b',line:3,column:1,relationship_kind:'Import',is_type_only:false}]};
function snapshot(paths:string[],edges:DependencyEdge[]=[]):GraphSnapshot {
  return {schema_version:'1',repository_id:'repo',revision:1,nodes:paths.map(p=>({id:p,relative_path:p,filename:p,language:'typescript',size_bytes:10,file_kind:'Source',analysis_status:'Analyzed',direct_dependency_count:0,direct_dependent_count:0})),edges,coverage,issues:[]};
}
const data:ArchitectureComparison = {
  repository_id:'repo',effective_base_commit:'a'.repeat(40),effective_target_commit:'b'.repeat(40),semantics:'tip',selected_parent:null,computation_ms:1,
  delta:{analysis_policy:'test',base_coverage:coverage,target_coverage:coverage,base_diagnostics:diagnostics,target_diagnostics:diagnostics,
    files:[{id:0,base_path:'a.ts',target_path:'a.ts',renamed:false},{id:1,base_path:'b.ts',target_path:'b.ts',renamed:false}],
    relationships:[{id:0,source:0,target:1,status:'removed',base_edge_id:edge.id,target_edge_id:null,kind_changed:false,type_semantics_changed:false,evidence_changed:false,location_changed:false,endpoint_renamed:false,uncertain:false}],
    relationship_counts:{added:0,removed:1,changed:0,unchanged:0,uncertain:0},areas:[],couplings:[],cycles:[],rejected_rename_candidates:0}
};
const comp:ActiveComparisonState = {baseRef:'main',baseName:'main',baseCommitId:'a'.repeat(40),targetRef:'topic',targetName:'topic',targetCommitId:'b'.repeat(40),mode:'tip',selectedMergeBase:null,selectedCommit:null,selectedCommitSummary:null,baseSnapshot:snapshot(['a.ts','b.ts'],[edge]),targetSnapshot:snapshot(['a.ts','b.ts']),result:{base_commit:'a'.repeat(40),target_commit:'b'.repeat(40),effective_base_commit:'a'.repeat(40),effective_target_commit:'b'.repeat(40),mode:'tip',merge_bases:[],same_commit:false,same_tree:false,unique_to_base_count:0,unique_to_target_count:1,summary:{added_files:0,removed_files:0,modified_files:1,renamed_files:0,mode_changed_files:0,type_changed_files:0,binary_files:0,total_additions:0,total_deletions:1,excluded_files_count:0},files:[]}};

describe('canonical architectural comparison presentation',()=>{
  it('shows removed relationships even when both endpoints still exist in target',()=>{
    const view=buildArchitecturePresentation(data,comp.baseSnapshot,comp.targetSnapshot,'relationships');
    expect(view.snapshot.edges).toHaveLength(1);
    expect(view.snapshot.edges[0].id).toBe('architecture:0');
    expect(view.edgeStatus.get('architecture:0')).toBe('removed');
    expect(view.deltaByEdgeId.get('architecture:0')).toBe(0);
    expect(comp.targetSnapshot.edges).toHaveLength(0);
    expect(comp.baseSnapshot.edges[0].id).toBe(edge.id);
  });
  it('maps rename geometry to the target while retaining original base evidence',()=>{
    const renamed:ArchitectureComparison=structuredClone(data);
    renamed.delta.files[1].target_path='renamed.ts';renamed.delta.files[1].renamed=true;
    const view=buildArchitecturePresentation(renamed,comp.baseSnapshot,snapshot(['a.ts','renamed.ts']),'relationships',{kind:'relationship',id:0});
    expect(view.snapshot.nodes.map(n=>n.id)).toEqual(['a.ts','renamed.ts']);
    expect(view.snapshot.edges[0].target_file_id).toBe('renamed.ts');
    expect(view.snapshot.edges[0].evidence[0].import_specifier).toBe('./b');
    expect(view.highlightedNodeIds.has('renamed.ts')).toBe(true);
  });
  it('pins queries to original immutable branch commits and validates exact effective pair',()=>{
    expect(architectureQuery(comp)).toContain('base='+comp.result.base_commit);
    expect(architectureQuery(comp)).not.toContain('main');
    expect(architectureMatchesPair(data,comp)).toBe(true);
    expect(architectureMatchesPair({...data,effective_target_commit:'c'.repeat(40)},comp)).toBe(false);
    expect(architectureMatchesPair({...data,repository_id:'other-repo'},comp)).toBe(false);
  });
  it('uses empty root and refuses missing nonroot canonical analyses',()=>{
    const root:ActiveComparisonState={...comp,selectedCommit:{commit_hash:'b'.repeat(40),short_hash:'bbbbbbb',parents:[],is_root_commit:true,summary:comp.result.summary,files:[]},commitTargetSnapshot:comp.targetSnapshot,commitBaseSnapshot:null};
    expect(canonicalComparisonSnapshots(root).base).toBeNull();
    expect(architectureQuery(root)).toContain('commit='+root.selectedCommit!.commit_hash);
    expect(()=>canonicalComparisonSnapshots({...root,selectedCommit:{...root.selectedCommit!,is_root_commit:false,selected_parent_hash:'a'.repeat(40)}})).toThrow('parent graph is unavailable');
  });
  it('renders base-only evidence with exact side provenance and no invented target relationship',()=>{
    const html=renderToStaticMarkup(<ArchitecturePanel comparison={comp} data={data} selection={{kind:'relationship',id:0}} onOpenRevision={()=>{}}/>);
    expect(html).toContain('Base · aaaaaaa');
    expect(html).toContain('Target · bbbbbbb');
    expect(html).toContain('./b');expect(html).toContain('Line 3:1');
    expect(html).toContain('No relationship in this side.');
    expect(html).toContain('removed');
  });
});
