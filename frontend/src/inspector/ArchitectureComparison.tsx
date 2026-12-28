import { useEffect, useRef, useState } from 'react';
import { ArchitectureComparison as ComparisonData, ArchitectureLens, ArchitectureSelection, RelationshipDelta } from '../types/architecture';
import { DeclaredEdge, DependencyEdge, InterfaceEdge, OperationalEdge, RelationshipScope } from '../types/graph';
import { ActiveComparisonState } from '../utils/comparisonGraph';
import { architectureMatchesPair, architectureQuery, canonicalComparisonSnapshots } from '../utils/architectureComparison';
import './ArchitectureComparison.css';

interface Props {
  comparison: ActiveComparisonState;
  data?: ComparisonData | null;
  lens?: ArchitectureLens;
  selection?: ArchitectureSelection;
  showUnchanged?: boolean;
  onData?: (data: ComparisonData | null) => void;
  onLensChange?: (lens: ArchitectureLens) => void;
  onSelectionChange?: (selection: ArchitectureSelection) => void;
  onShowUnchangedChange?: (show: boolean) => void;
  onOpenRevision: (commit: string, label: string) => void;
}

export function ArchitectureComparison({ comparison, data: externalData, lens = 'files', selection: externalSelection, showUnchanged, onData, onLensChange, onSelectionChange, onShowUnchangedChange, onOpenRevision }: Props) {
  const [loaded, setLoaded] = useState<ComparisonData | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [scope, setScope] = useState<RelationshipScope>('source');
  const [localSelection, setLocalSelection] = useState<ArchitectureSelection>(null);
  const [localShowRetained, setLocalShowRetained] = useState(false);
  const showRetained = showUnchanged ?? localShowRetained;
  const setShowRetained = (show: boolean) => {setLocalShowRetained(show);onShowUnchangedChange?.(show);};
  const callback = useRef(onData);callback.current = onData;
  const query = architectureQuery(comparison, scope);
  const pairRef = useRef(comparison);pairRef.current = comparison;
  useEffect(() => {
    const controller = new AbortController();
    setLoaded(null);setError('');setLocalSelection(null);callback.current?.(null);
    void fetch(`/api/v1/git/compare/architecture?${query}`,{credentials:'same-origin',signal:controller.signal,cache:'no-store'})
      .then(async response => {
        if (!response.ok) throw new Error(response.status===422 ? 'This comparison exceeds the local detail limit. Inspect the individual revisions instead.' : 'Architectural analysis is unavailable. Retry or inspect either revision.');
        const data:ComparisonData = await response.json();
        if (!architectureMatchesPair(data,pairRef.current,scope)) throw new Error('Architectural analysis belongs to a different revision pair.');
        if (!Array.isArray(data.delta?.relationships) || !Array.isArray(data.delta?.files)) throw new Error('Architectural analysis returned an invalid response.');
        if (!controller.signal.aborted) { setLoaded(data);callback.current?.(data); }
      }).catch(error => { if(!controller.signal.aborted)setError(error instanceof Error ? error.message : 'Architectural analysis failed.'); });
    return () => controller.abort();
  }, [query,attempt,scope]);
  const data = externalData && architectureMatchesPair(externalData,comparison,scope) ? externalData : loaded && architectureMatchesPair(loaded,comparison,scope) ? loaded : null;
  const selection = externalSelection === undefined ? localSelection : externalSelection;
  const select = (next:ArchitectureSelection) => {setLocalSelection(next);onSelectionChange?.(next);};
  if (error) return <section className="architecture-section" aria-label="Architectural comparison"><h4>Architecture</h4><p role="alert">{error}</p><button type="button" className="comp-mini-btn" onClick={()=>setAttempt(a=>a+1)}>Retry analysis</button></section>;
  if (!data) return <section className="architecture-section" aria-label="Architectural comparison"><h4>Architecture</h4><p role="status">Analyzing the pinned revisions…</p></section>;
  let snapshots: ReturnType<typeof canonicalComparisonSnapshots>;
  try { snapshots = canonicalComparisonSnapshots(comparison); }
  catch { return <section className="architecture-section"><h4>Architecture</h4><p role="alert">The selected revision graph is unavailable. Reload the comparison.</p></section>; }
  const d = data.delta;
  const counts = d.relationship_counts;
  const cyclesChanged = d.cycles.filter(c=>c.status!=='retained');
  const path = (id:number,side:'base'|'target'='target') => {
    const f = d.files.find(f=>f.id===id);
    return side==='base' ? f?.base_path ?? f?.target_path ?? '' : f?.target_path ?? f?.base_path ?? '';
  };
  const relationships = d.relationships.filter(r=>showRetained || r.status!=='unchanged');
  const selectedRelationship = selection?.kind==='relationship' ? d.relationships.find(r=>r.id===selection.id) : undefined;
  const selectedArea = selection?.kind==='area' ? d.areas.find(a=>a.area_id===selection.id) : undefined;
  const selectedCoupling = selection?.kind==='coupling' ? d.couplings.find(c=>c.source_area===selection.source && c.target_area===selection.target) : undefined;
  const selectedCycle = selection?.kind==='cycle' ? d.cycles[selection.index] : undefined;
  type ScopedComparisonEdge = DependencyEdge | DeclaredEdge | InterfaceEdge | OperationalEdge;
  const edge = (r:RelationshipDelta,side:'base'|'target'): ScopedComparisonEdge | undefined => {
    const snap = side==='base'?snapshots.base:snapshots.target;
    const edgeId = side==='base'?r.base_edge_id:r.target_edge_id;
    if (!snap || !edgeId) return undefined;
    switch (r.layer ?? 'source') {
      case 'declared': return snap.declared_edges?.find(e=>e.id===edgeId);
      case 'api': return snap.interface_edges?.find(e=>e.id===edgeId);
      case 'operational': return snap.operational_edges?.find(e=>e.id===edgeId);
      default: return snap.edges.find(e=>e.id===edgeId);
    }
  };
  const sideRevision = (side:'base'|'target') => side==='base'?data.effective_base_commit:data.effective_target_commit;
  const openSide = (side:'base'|'target') => {const rev=sideRevision(side);if(rev)onOpenRevision(rev,`${side==='base'?'Base':'Target'} ${rev.slice(0,7)}`);};
  const evidence = (e:ScopedComparisonEdge|undefined,side:'base'|'target') => {
    const kindLabel = e && ('relationship_kind' in e ? e.relationship_kind : e.category);
    return <div className="architecture-side" key={side}>
      <div className="architecture-side-head"><strong>{side==='base'?'Base':'Target'} · {sideRevision(side)?.slice(0,7) ?? 'Empty tree'}</strong>{e && <button type="button" className="comp-mini-btn" onClick={()=>openSide(side)}>Open revision</button>}</div>
      {!e ? <p>No relationship in this side.</p> : <><p className="mono">{e.source_file_id} → {e.target_file_id}</p><p>{kindLabel} · {e.evidence.length} evidence {e.evidence.length===1?'record':'records'}</p><ul>{e.evidence.slice(0,40).map((ev,i)=>{
        if ('import_specifier' in ev) {
          return <li key={i}><code>{ev.import_specifier}</code><span>Line {ev.line}:{ev.column} · {ev.is_type_only?'Type-only':ev.relationship_kind}</span></li>;
        }
        if ('key_or_specifier' in ev) {
          return <li key={i}><code>{ev.key_or_specifier || ev.target_literal}</code><span>{ev.mechanism}{ev.line?` · Line ${ev.line}`:''}</span></li>;
        }
        if ('route_or_contract' in ev) {
          return <li key={i}><code>{ev.http_method?`${ev.http_method} `:''}{ev.route_or_contract}</code><span>{ev.mechanism}{ev.line?` · Line ${ev.line}`:''}</span></li>;
        }
        return <li key={i}><code>{ev.target_literal || ev.job_id || ev.mechanism}</code><span>{ev.mechanism}{ev.line?` · Line ${ev.line}`:''}</span></li>;
      })}</ul>{e.evidence.length>40 && <p>{e.evidence.length-40} more records are available in this revision's relationship inspector.</p>}</>}
    </div>;
  };
  const relationshipRows = (ids:number[]) => <ul className="architecture-list">{ids.slice(0,80).map(id=>{const r=d.relationships.find(r=>r.id===id);return r?<li key={id}><button type="button" onClick={()=>select({kind:'relationship',id})}><span className={`architecture-status ${r.status}`}>{r.status}</span>{r.layer && r.layer!=='source' && <span className="type-badge small">{r.layer}</span>}<span>{path(r.source)} → {path(r.target)}</span></button></li>:null;})}</ul>;
  const cycleSide = (groups:typeof d.cycles[number]['base_cycles'],side:'base'|'target') => <div className="architecture-side" key={side}><div className="architecture-side-head"><strong>{side==='base'?'Base':'Target'}</strong>{groups.length>0 && <button type="button" className="comp-mini-btn" onClick={()=>openSide(side)}>Open revision</button>}</div>{groups.length===0?<p>No cycle group in this side.</p>:groups.map(g=><div key={g.id}><p>{g.classification} · {g.files.length} members · {g.edge_count} edges</p><p className="mono">Witness: {g.example_cycle.join(' → ')}</p><details><summary>All members</summary><ul>{g.files.map(p=><li key={p}>{p}</li>)}</ul></details></div>)}</div>;
  return <section className="architecture-section" aria-label="Architectural comparison">
    <div className="architecture-heading"><h4>Architecture</h4><span className="architecture-provenance mono">{data.effective_base_commit?.slice(0,7) ?? 'Empty'} → {data.effective_target_commit.slice(0,7)}</span></div>
    <p className="architecture-summary"><span className="architecture-status added">+{counts.added}</span> added · <span className="architecture-status removed">−{counts.removed}</span> removed · <span className="architecture-status changed">{counts.changed}</span> changed relationships</p>
    <p>{d.areas.filter(a=>a.changed).length} areas changed · {cyclesChanged.length} cycle changes</p>
    {!counts.added && !counts.removed && !counts.changed && <p>No observed static relationship changes.</p>}
    {(!d.base_coverage.is_complete || !d.target_coverage.is_complete || counts.uncertain>0) && <p className="architecture-caveat">Analysis has coverage limitations. {counts.uncertain} relationship differences are uncertain; an absent static edge does not prove a runtime dependency was removed.</p>}
    <details className="architecture-coverage"><summary>Analysis scope</summary><p>Base: {d.base_diagnostics.total_analyzed}/{d.base_diagnostics.total_discovered} analyzed · Target: {d.target_diagnostics.total_analyzed}/{d.target_diagnostics.total_discovered} analyzed. Only resolved internal static relationships are compared. External packages are excluded.</p><p>{d.rejected_rename_candidates>0?`${d.rejected_rename_candidates} ambiguous rename mappings were rejected. `:''}File continuity uses exact paths and validated Git rename detection. Evidence locations do not count as structural changes.</p></details>
    {onLensChange && <div className="architecture-lenses" role="group" aria-label="Comparison graph lens">{(['files','relationships','areas','cycles'] as const).map(value=><button key={value} type="button" className={`comp-mini-btn ${lens===value?'active':''}`} aria-pressed={lens===value} onClick={()=>onLensChange(value)}>{value[0].toUpperCase()+value.slice(1)}</button>)}</div>}
    {lens !== 'cycles' ? (
      <div className="architecture-lenses" role="group" aria-label="Architectural layer scope" style={{ marginTop: '4px' }}>
        {([
          ['source', 'Source'],
          ['declared', 'Declared'],
          ['api', 'API'],
          ['operational', 'Checks'],
          ['all', 'All'],
        ] as const).map(([val, lbl]) => (
          <button
            key={val}
            type="button"
            className={`comp-mini-btn ${scope === val ? 'active' : ''}`}
            aria-pressed={scope === val}
            onClick={() => setScope(val)}
          >
            {lbl}
          </button>
        ))}
      </div>
    ) : (
      <p className="architecture-caveat" style={{ marginTop: '4px' }}>
        Cycle detection is strictly source-dependency scoped.
      </p>
    )}
    {(d.limitations?.length ?? 0) > 0 && (
      <p className="architecture-caveat">{d.limitations!.join(' ')}</p>
    )}
    {selection && <div className="architecture-detail"><button className="comp-mini-btn" type="button" onClick={()=>select(null)}>Back to architecture overview</button>
      {selectedRelationship && <><h5><span className={`architecture-status ${selectedRelationship.status}`}>{selectedRelationship.status}</span> relationship</h5><p>{path(selectedRelationship.source)} → {path(selectedRelationship.target)}</p><p>{[selectedRelationship.kind_changed&&'Kind changed',selectedRelationship.type_semantics_changed&&'Type semantics changed',selectedRelationship.evidence_changed&&'Evidence changed',selectedRelationship.endpoint_renamed&&'Endpoint renamed',selectedRelationship.location_changed&&'Evidence relocated'].filter(Boolean).join(' · ')}</p>{selectedRelationship.uncertain&&<p className="architecture-caveat">Observed difference; incomplete analysis prevents a definite absence claim.</p>}{evidence(edge(selectedRelationship,'base'),'base')}{evidence(edge(selectedRelationship,'target'),'target')}</>}
      {selectedArea && <><h5>{selectedArea.area_id}</h5><p>Files {selectedArea.base?.file_count??0} → {selectedArea.target?.file_count??0} · Internal relationships {selectedArea.base?.internal_edge_count??0} → {selectedArea.target?.internal_edge_count??0}</p><p>Incoming {selectedArea.base?.inbound_edge_count??0} → {selectedArea.target?.inbound_edge_count??0} · Outgoing {selectedArea.base?.outbound_edge_count??0} → {selectedArea.target?.outbound_edge_count??0}</p><h5>Members entering</h5><ul>{selectedArea.members_entered.slice(0,80).map(id=><li key={id}>{path(id,'base')} → {path(id)}</li>)}</ul><h5>Members leaving</h5><ul>{selectedArea.members_left.slice(0,80).map(id=><li key={id}>{path(id,'base')} → {path(id)}</li>)}</ul></>}
      {selectedCoupling && <><h5>{selectedCoupling.source_area} → {selectedCoupling.target_area}</h5><p>{selectedCoupling.base_relationships.length} → {selectedCoupling.target_relationships.length} directed file relationships. Membership moves can reclassify coupling without adding an import.</p>{relationshipRows([...new Set([...selectedCoupling.base_relationships,...selectedCoupling.target_relationships])])}</>}
      {selectedCycle && <><h5>{selectedCycle.status} static cycle group</h5>{selectedCycle.uncertain&&<p className="architecture-caveat">Incomplete coverage limits this observation.</p>}{cycleSide(selectedCycle.base_cycles,'base')}{cycleSide(selectedCycle.target_cycles,'target')}</>}
    </div>}
    <details open={lens==='relationships'}><summary>Relationships · {counts.added+counts.removed+counts.changed} changed</summary><label className="architecture-checkbox"><input type="checkbox" checked={showRetained} onChange={e=>setShowRetained(e.target.checked)}/> Show unchanged relationships ({counts.unchanged})</label>{relationships.length===0?<p>No relationship changes.</p>:relationshipRows(relationships.map(r=>r.id))}{relationships.length>80&&<p>Showing the first 80 of {relationships.length}; use the graph to inspect other relationships.</p>}</details>
    <details open={lens==='areas'}><summary>Areas and membership</summary><ul className="architecture-list">{d.areas.filter(a=>a.changed).slice(0,80).map(a=><li key={a.area_id}><button type="button" onClick={()=>select({kind:'area',id:a.area_id})}><span>{a.area_id}</span><small>{a.base?.file_count??0} → {a.target?.file_count??0} files · +{a.members_entered.length}/−{a.members_left.length} members</small></button></li>)}</ul></details>
    <details open={lens==='areas'}><summary>Directional area coupling</summary><ul className="architecture-list">{d.couplings.filter(c=>c.changed).slice(0,80).map(c=><li key={JSON.stringify([c.source_area,c.target_area])}><button type="button" onClick={()=>select({kind:'coupling',source:c.source_area,target:c.target_area})}><span>{c.source_area} → {c.target_area}</span><small>{c.base_relationships.length} → {c.target_relationships.length} relationships{c.base_relationships.length===c.target_relationships.length?' · Composition changed':''}</small></button></li>)}</ul></details>
    <details open={lens==='cycles'}><summary>Cycle changes · {cyclesChanged.length}</summary>{cyclesChanged.length===0?<p>No observed cycle changes.</p>:<ul className="architecture-list">{d.cycles.map((c,index)=>c.status==='retained'?null:<li key={index}><button type="button" onClick={()=>select({kind:'cycle',index})}><span>{c.status} · {c.base_cycles.length} → {c.target_cycles.length} groups</span><small>{[...c.target_cycles,...c.base_cycles][0]?.files.slice(0,3).join(', ')}{c.uncertain?' · Incomplete coverage':''}</small></button></li>)}</ul>}<p>Static strongly connected groups are compared separately per revision; this is not a runtime failure diagnosis.</p></details>
  </section>;
}
