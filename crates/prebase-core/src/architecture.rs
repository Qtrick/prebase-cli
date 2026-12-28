//! Deterministic comparison of two canonical graphs. Git/HTTP adapters supply only
//! validated rename candidates; presentation unions are never an input authority.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::{compute_area_couplings, detect_cycles, get_area_id_for_path, model::*};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileCorrespondence {
    pub id: usize,
    pub base_path: Option<String>,
    pub target_path: Option<String>,
    pub renamed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeltaStatus {
    Added,
    Removed,
    Changed,
    Unchanged,
}

fn default_source_layer() -> ScopedHopLayer {
    ScopedHopLayer::Source
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelationshipDelta {
    pub id: usize,
    #[serde(default = "default_source_layer")]
    pub layer: ScopedHopLayer,
    pub source: usize,
    pub target: usize,
    pub status: DeltaStatus,
    /// Actual side-specific IDs; use with that side's pinned revision only.
    pub base_edge_id: Option<String>,
    pub target_edge_id: Option<String>,
    pub kind_changed: bool,
    pub type_semantics_changed: bool,
    pub evidence_changed: bool,
    pub location_changed: bool,
    pub endpoint_renamed: bool,
    pub uncertain: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeltaCounts {
    pub added: usize,
    pub removed: usize,
    pub changed: usize,
    pub unchanged: usize,
    /// Subset of the counts above, not a fifth mutually exclusive bucket.
    pub uncertain: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AreaDelta {
    pub area_id: String,
    pub base: Option<AreaCoupling>,
    pub target: Option<AreaCoupling>,
    pub members_entered: Vec<usize>,
    pub members_left: Vec<usize>,
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CouplingDelta {
    pub source_area: String,
    pub target_area: String,
    pub base_relationships: Vec<usize>,
    pub target_relationships: Vec<usize>,
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CycleDelta {
    /// introduced, resolved, changed, split, merged, restructured, retained.
    pub status: String,
    pub base_cycles: Vec<CycleGroup>,
    pub target_cycles: Vec<CycleGroup>,
    pub uncertain: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ArchitectureDelta {
    pub analysis_policy: String,
    #[serde(default)]
    pub scope: RelationshipScope,
    pub base_coverage: AnalysisCoverage,
    pub target_coverage: AnalysisCoverage,
    pub base_diagnostics: DiagnosticsSummary,
    pub target_diagnostics: DiagnosticsSummary,
    pub files: Vec<FileCorrespondence>,
    pub relationships: Vec<RelationshipDelta>,
    pub relationship_counts: DeltaCounts,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub layer_counts: BTreeMap<String, DeltaCounts>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub limitations: Vec<String>,
    pub areas: Vec<AreaDelta>,
    pub couplings: Vec<CouplingDelta>,
    pub cycles: Vec<CycleDelta>,
    pub rejected_rename_candidates: usize,
}

/// `None` is the known empty tree of a root commit, never a failed analysis.
/// Rename candidates must come from Git's rename detection, not user input.
pub fn compare_architecture(
    base: Option<&GraphSnapshot>,
    target: &GraphSnapshot,
    renames: &[(String, String)],
) -> ArchitectureDelta {
    compare_architecture_with_scope(base, target, renames, RelationshipScope::Source)
}

/// Scope-aware exact structural comparison across Source, Declared, API,
/// Operational, or All indexed static layers. Source cycles remain strictly
/// source-only; historical co-change is never mixed into structural deltas.
pub fn compare_architecture_with_scope(
    base: Option<&GraphSnapshot>,
    target: &GraphSnapshot,
    renames: &[(String, String)],
    scope: RelationshipScope,
) -> ArchitectureDelta {
    let base_nodes = base.map_or(&[][..], |s| s.nodes.as_slice());
    let base_edges = base.map_or(&[][..], |s| s.edges.as_slice());
    let empty_coverage = AnalysisCoverage {
        is_complete: true,
        ..Default::default()
    };
    let base_coverage = base.map_or(&empty_coverage, |s| &s.coverage);
    let base_paths: BTreeMap<_, _> = base_nodes
        .iter()
        .map(|n| (n.relative_path.as_str(), n))
        .collect();
    let target_paths: BTreeMap<_, _> = target
        .nodes
        .iter()
        .map(|n| (n.relative_path.as_str(), n))
        .collect();

    // Ambiguous/conflicting candidates are rejected as a group. Exact path
    // identity wins over a rename into a path that already exists on both sides.
    let mut old_counts = HashMap::new();
    let mut new_counts = HashMap::new();
    for (old, new) in renames {
        *old_counts.entry(old.as_str()).or_insert(0usize) += 1;
        *new_counts.entry(new.as_str()).or_insert(0usize) += 1;
    }
    let mut accepted = BTreeMap::new();
    for (old, new) in renames {
        if old != new
            && old_counts[old.as_str()] == 1
            && new_counts[new.as_str()] == 1
            && base_paths.contains_key(old.as_str())
            && target_paths.contains_key(new.as_str())
            && !target_paths.contains_key(old.as_str())
            && !base_paths.contains_key(new.as_str())
        {
            accepted.insert(old.as_str(), new.as_str());
        }
    }
    let mut files = Vec::new();
    let mut used_target = HashSet::new();
    for old in base_paths.keys() {
        let new = if target_paths.contains_key(old) {
            Some(*old)
        } else {
            accepted.get(old).copied()
        };
        if let Some(path) = new {
            used_target.insert(path);
        }
        files.push(FileCorrespondence {
            id: files.len(),
            base_path: Some((*old).into()),
            target_path: new.map(str::to_owned),
            renamed: new.is_some_and(|p| p != *old),
        });
    }
    for path in target_paths.keys().filter(|p| !used_target.contains(**p)) {
        files.push(FileCorrespondence {
            id: files.len(),
            base_path: None,
            target_path: Some((*path).into()),
            renamed: false,
        });
    }
    let mut base_ids = HashMap::new();
    let mut target_ids = HashMap::new();
    for f in &files {
        if let Some(p) = &f.base_path {
            base_ids.insert(base_paths[p.as_str()].id.as_str(), f.id);
        }
        if let Some(p) = &f.target_path {
            target_ids.insert(target_paths[p.as_str()].id.as_str(), f.id);
        }
    }
    let base_map = scoped_edge_map(base, &base_ids, scope);
    let target_map = scoped_edge_map(Some(target), &target_ids, scope);
    let base_incomplete = incomplete_paths(base);
    let target_incomplete = incomplete_paths(Some(target));
    let keys: BTreeSet<_> = base_map.keys().chain(target_map.keys()).cloned().collect();
    let mut counts = DeltaCounts::default();
    let mut layer_counts: BTreeMap<String, DeltaCounts> = BTreeMap::new();
    let relationships: Vec<_> = keys
        .into_iter()
        .enumerate()
        .map(|(id, key @ (layer, source, dest))| {
            let b = base_map.get(&key);
            let t = target_map.get(&key);
            let kind_changed = b.zip(t).is_some_and(|(b, t)| b.kind_key != t.kind_key);
            let type_semantics_changed = b
                .zip(t)
                .is_some_and(|(b, t)| b.type_signature != t.type_signature);
            let evidence_changed = b
                .zip(t)
                .is_some_and(|(b, t)| b.semantic_signature != t.semantic_signature);
            let status = match (b, t) {
                (None, Some(_)) => DeltaStatus::Added,
                (Some(_), None) => DeltaStatus::Removed,
                (Some(_), Some(_)) if kind_changed || evidence_changed => DeltaStatus::Changed,
                _ => DeltaStatus::Unchanged,
            };
            let layer_unavailable_on_base = match layer {
                ScopedHopLayer::Source => false,
                ScopedHopLayer::Declared => {
                    base.is_some_and(|s| s.coverage.declared_coverage.is_none())
                }
                ScopedHopLayer::Api => {
                    base.is_some_and(|s| s.coverage.interface_coverage.is_none())
                }
                ScopedHopLayer::Operational => {
                    base.is_some_and(|s| s.coverage.operational_coverage.is_none())
                }
            };
            let layer_unavailable_on_target = match layer {
                ScopedHopLayer::Source => false,
                ScopedHopLayer::Declared => target.coverage.declared_coverage.is_none(),
                ScopedHopLayer::Api => target.coverage.interface_coverage.is_none(),
                ScopedHopLayer::Operational => target.coverage.operational_coverage.is_none(),
            };
            let uncertain = match status {
                DeltaStatus::Added => {
                    layer_unavailable_on_base
                        || files[source]
                            .base_path
                            .as_ref()
                            .is_some_and(|p| base_incomplete.contains(p.as_str()))
                        || files[dest]
                            .base_path
                            .as_ref()
                            .is_some_and(|p| base_incomplete.contains(p.as_str()))
                }
                DeltaStatus::Removed => {
                    layer_unavailable_on_target
                        || files[source]
                            .target_path
                            .as_ref()
                            .is_some_and(|p| target_incomplete.contains(p.as_str()))
                        || files[dest]
                            .target_path
                            .as_ref()
                            .is_some_and(|p| target_incomplete.contains(p.as_str()))
                }
                _ => false,
            };
            let layer_name = match layer {
                ScopedHopLayer::Source => "source",
                ScopedHopLayer::Declared => "declared",
                ScopedHopLayer::Api => "api",
                ScopedHopLayer::Operational => "operational",
            }
            .to_string();
            let lc = layer_counts.entry(layer_name).or_default();
            match status {
                DeltaStatus::Added => {
                    counts.added += 1;
                    lc.added += 1;
                }
                DeltaStatus::Removed => {
                    counts.removed += 1;
                    lc.removed += 1;
                }
                DeltaStatus::Changed => {
                    counts.changed += 1;
                    lc.changed += 1;
                }
                DeltaStatus::Unchanged => {
                    counts.unchanged += 1;
                    lc.unchanged += 1;
                }
            }
            if uncertain {
                counts.uncertain += 1;
                lc.uncertain += 1;
            }
            RelationshipDelta {
                id,
                layer,
                source,
                target: dest,
                status,
                base_edge_id: b.map(|e| e.edge_id.clone()),
                target_edge_id: t.map(|e| e.edge_id.clone()),
                kind_changed,
                type_semantics_changed,
                evidence_changed,
                location_changed: b.zip(t).is_some_and(|(b, t)| b.locations != t.locations),
                endpoint_renamed: files[source].renamed || files[dest].renamed,
                uncertain,
            }
        })
        .collect();

    let base_areas: BTreeMap<_, _> = compute_area_couplings(base_nodes, base_edges)
        .into_iter()
        .map(|a| (a.area_id.clone(), a))
        .collect();
    let target_areas: BTreeMap<_, _> = compute_area_couplings(&target.nodes, &target.edges)
        .into_iter()
        .map(|a| (a.area_id.clone(), a))
        .collect();
    let mut base_members: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    let mut target_members: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    for f in &files {
        if let Some(p) = &f.base_path {
            base_members
                .entry(get_area_id_for_path(p))
                .or_default()
                .insert(f.id);
        }
        if let Some(p) = &f.target_path {
            target_members
                .entry(get_area_id_for_path(p))
                .or_default()
                .insert(f.id);
        }
    }
    let mut coupling_map: BTreeMap<(String, String), (Vec<usize>, Vec<usize>)> = BTreeMap::new();
    for r in &relationships {
        for is_base in [true, false] {
            if (if is_base {
                &r.base_edge_id
            } else {
                &r.target_edge_id
            })
            .is_none()
            {
                continue;
            }
            let path = |id: usize| {
                if is_base {
                    files[id].base_path.as_ref()
                } else {
                    files[id].target_path.as_ref()
                }
            };
            if let (Some(s), Some(t)) = (path(r.source), path(r.target)) {
                let pair = (get_area_id_for_path(s), get_area_id_for_path(t));
                if pair.0 != pair.1 {
                    let lists = coupling_map.entry(pair).or_default();
                    if is_base {
                        lists.0.push(r.id);
                    } else {
                        lists.1.push(r.id);
                    }
                }
            }
        }
    }
    let couplings: Vec<_> = coupling_map
        .into_iter()
        .map(|((source_area, target_area), (b, t))| {
            let changed = b != t
                || b.iter()
                    .any(|&id| relationships[id].status == DeltaStatus::Changed);
            CouplingDelta {
                source_area,
                target_area,
                base_relationships: b,
                target_relationships: t,
                changed,
            }
        })
        .collect();
    let changed_edge_areas: HashSet<_> = relationships
        .iter()
        .filter(|r| r.status != DeltaStatus::Unchanged)
        .flat_map(|r| [r.source, r.target])
        .flat_map(|id| [&files[id].base_path, &files[id].target_path])
        .filter_map(|p| p.as_deref())
        .map(get_area_id_for_path)
        .collect();
    let changed_coupling_areas: HashSet<_> = couplings
        .iter()
        .filter(|c| c.changed)
        .flat_map(|c| [c.source_area.as_str(), c.target_area.as_str()])
        .collect();
    let area_keys: BTreeSet<_> = base_areas
        .keys()
        .chain(target_areas.keys())
        .cloned()
        .collect();
    let areas = area_keys
        .into_iter()
        .map(|area_id| {
            let b = base_members.get(&area_id).cloned().unwrap_or_default();
            let t = target_members.get(&area_id).cloned().unwrap_or_default();
            let changed = b != t
                || changed_edge_areas.contains(&area_id)
                || base_areas.get(&area_id) != target_areas.get(&area_id)
                || changed_coupling_areas.contains(area_id.as_str());
            AreaDelta {
                base: base_areas.get(&area_id).cloned(),
                target: target_areas.get(&area_id).cloned(),
                members_entered: t.difference(&b).copied().collect(),
                members_left: b.difference(&t).copied().collect(),
                area_id,
                changed,
            }
        })
        .collect();
    let cycles = compare_cycles(base, target, &base_ids, &target_ids, &relationships, scope);
    let mut limitations = Vec::new();
    if scope != RelationshipScope::Source {
        limitations.push("Cycle detection remains strictly source-dependency scoped.".to_string());
    }
    if matches!(scope, RelationshipScope::Declared | RelationshipScope::All)
        && (base.is_some_and(|s| s.coverage.declared_coverage.is_none())
            || target.coverage.declared_coverage.is_none())
    {
        limitations.push(
            "Declared relationship coverage is unavailable on at least one compared side."
                .to_string(),
        );
    }
    if matches!(scope, RelationshipScope::Api | RelationshipScope::All)
        && (base.is_some_and(|s| s.coverage.interface_coverage.is_none())
            || target.coverage.interface_coverage.is_none())
    {
        limitations.push(
            "API & contract coverage is unavailable on at least one compared side.".to_string(),
        );
    }
    if matches!(
        scope,
        RelationshipScope::Operational | RelationshipScope::All
    ) && (base.is_some_and(|s| s.coverage.operational_coverage.is_none())
        || target.coverage.operational_coverage.is_none())
    {
        limitations.push(
            "Operational test/workflow coverage is unavailable on at least one compared side."
                .to_string(),
        );
    }
    ArchitectureDelta {
        analysis_policy: "canonical-static-v1; exact-path+validated-git-renames; evidence-multiset-without-location".into(),
        scope,
        base_coverage:base_coverage.clone(), target_coverage:target.coverage.clone(),
        base_diagnostics: crate::compute_diagnostics_summary(base_nodes, base.map_or(&[], |s| &s.issues), base_coverage),
        target_diagnostics: crate::compute_diagnostics_summary(&target.nodes,&target.issues,&target.coverage),
        files,relationships,relationship_counts:counts,layer_counts,limitations,areas,couplings,cycles,
        rejected_rename_candidates:renames.len()-accepted.len(),
    }
}

struct ScopedEdgeView {
    edge_id: String,
    kind_key: String,
    semantic_signature: Vec<String>,
    type_signature: BTreeSet<bool>,
    locations: Vec<(usize, usize)>,
}

fn scoped_edge_map(
    snapshot: Option<&GraphSnapshot>,
    ids: &HashMap<&str, usize>,
    scope: RelationshipScope,
) -> BTreeMap<(ScopedHopLayer, usize, usize), ScopedEdgeView> {
    let mut map = BTreeMap::new();
    let Some(snap) = snapshot else {
        return map;
    };
    if matches!(scope, RelationshipScope::Source | RelationshipScope::All) {
        for e in &snap.edges {
            if e.resolution_status != ResolutionStatus::ResolvedInternal {
                continue;
            }
            let (Some(&s), Some(&t)) = (
                ids.get(e.source_file_id.as_str()),
                ids.get(e.target_file_id.as_str()),
            ) else {
                continue;
            };
            let mut sem: Vec<String> = e
                .evidence
                .iter()
                .map(|ev| {
                    format!(
                        "{}:{}:{}",
                        ev.import_specifier,
                        kind_key(ev.relationship_kind),
                        ev.is_type_only
                    )
                })
                .collect();
            sem.sort();
            map.insert(
                (ScopedHopLayer::Source, s, t),
                ScopedEdgeView {
                    edge_id: e.id.clone(),
                    kind_key: kind_key(e.relationship_kind).to_string(),
                    semantic_signature: sem,
                    type_signature: type_signature(e),
                    locations: locations(e),
                },
            );
        }
    }
    if matches!(scope, RelationshipScope::Declared | RelationshipScope::All) {
        for e in &snap.declared_edges {
            let (Some(&s), Some(&t)) = (
                ids.get(e.source_file_id.as_str()),
                ids.get(e.target_file_id.as_str()),
            ) else {
                continue;
            };
            let mut sem: Vec<String> = e
                .evidence
                .iter()
                .map(|ev| {
                    format!(
                        "{}:{}:{}",
                        ev.mechanism, ev.key_or_specifier, ev.target_literal
                    )
                })
                .collect();
            sem.sort();
            sem.dedup();
            map.insert(
                (ScopedHopLayer::Declared, s, t),
                ScopedEdgeView {
                    edge_id: e.id.clone(),
                    kind_key: format!("{:?}", e.category),
                    semantic_signature: sem,
                    type_signature: BTreeSet::new(),
                    locations: Vec::new(),
                },
            );
        }
    }
    if matches!(scope, RelationshipScope::Api | RelationshipScope::All) {
        for e in &snap.interface_edges {
            let (Some(&s), Some(&t)) = (
                ids.get(e.source_file_id.as_str()),
                ids.get(e.target_file_id.as_str()),
            ) else {
                continue;
            };
            let mut sem: Vec<String> = e
                .evidence
                .iter()
                .map(|ev| {
                    format!(
                        "{}:{}:{}:{}",
                        ev.mechanism,
                        ev.http_method.as_deref().unwrap_or(""),
                        ev.route_or_contract,
                        ev.handler_symbol.as_deref().unwrap_or("")
                    )
                })
                .collect();
            sem.sort();
            sem.dedup();
            map.insert(
                (ScopedHopLayer::Api, s, t),
                ScopedEdgeView {
                    edge_id: e.id.clone(),
                    kind_key: format!("{:?}", e.category),
                    semantic_signature: sem,
                    type_signature: BTreeSet::new(),
                    locations: Vec::new(),
                },
            );
        }
    }
    if matches!(
        scope,
        RelationshipScope::Operational | RelationshipScope::All
    ) {
        for e in &snap.operational_edges {
            let (Some(&s), Some(&t)) = (
                ids.get(e.source_file_id.as_str()),
                ids.get(e.target_file_id.as_str()),
            ) else {
                continue;
            };
            let mut sem: Vec<String> = e
                .evidence
                .iter()
                .map(|ev| {
                    format!(
                        "{}:{}:{}:{}:{}",
                        ev.mechanism,
                        ev.target_literal,
                        ev.job_id.as_deref().unwrap_or(""),
                        ev.conditional,
                        ev.is_type_only
                    )
                })
                .collect();
            sem.sort();
            sem.dedup();
            let type_sig: BTreeSet<bool> = e.evidence.iter().map(|ev| ev.is_type_only).collect();
            map.insert(
                (ScopedHopLayer::Operational, s, t),
                ScopedEdgeView {
                    edge_id: e.id.clone(),
                    kind_key: format!("{:?}", e.category),
                    semantic_signature: sem,
                    type_signature: type_sig,
                    locations: Vec::new(),
                },
            );
        }
    }
    map
}

fn incomplete_paths(snapshot: Option<&GraphSnapshot>) -> HashSet<&str> {
    let Some(s) = snapshot else {
        return HashSet::new();
    };
    s.nodes
        .iter()
        .filter(|n| n.analysis_status != NodeAnalysisStatus::Analyzed || !s.coverage.is_complete)
        .map(|n| n.relative_path.as_str())
        .chain(s.issues.iter().map(|i| i.file_path.as_str()))
        .collect()
}

fn kind_key(kind: RelationshipKind) -> u8 {
    match kind {
        RelationshipKind::Import => 0,
        RelationshipKind::Export => 1,
        RelationshipKind::DynamicImport => 2,
        RelationshipKind::TypeOnly => 3,
    }
}
fn type_signature(e: &DependencyEdge) -> BTreeSet<bool> {
    e.evidence.iter().map(|e| e.is_type_only).collect()
}
fn locations(e: &DependencyEdge) -> Vec<(usize, usize)> {
    let mut v: Vec<_> = e.evidence.iter().map(|e| (e.line, e.column)).collect();
    v.sort();
    v
}

fn compare_cycles(
    base: Option<&GraphSnapshot>,
    target: &GraphSnapshot,
    base_ids: &HashMap<&str, usize>,
    target_ids: &HashMap<&str, usize>,
    relationships: &[RelationshipDelta],
    scope: RelationshipScope,
) -> Vec<CycleDelta> {
    let b = base.map_or_else(Vec::new, |s| detect_cycles(&s.nodes, &s.edges).0);
    let t = detect_cycles(&target.nodes, &target.edges).0;
    let normalized = |groups: &[CycleGroup], ids: &HashMap<&str, usize>| -> Vec<BTreeSet<usize>> {
        groups
            .iter()
            .map(|g| {
                g.files
                    .iter()
                    .filter_map(|id| ids.get(id.as_str()).copied())
                    .collect()
            })
            .collect()
    };
    let bm = normalized(&b, base_ids);
    let tm = normalized(&t, target_ids);
    let mut member_base = HashMap::new();
    for (i, members) in bm.iter().enumerate() {
        for member in members {
            member_base.insert(*member, i);
        }
    }
    let mut adj = vec![BTreeSet::new(); b.len() + t.len()];
    for (j, members) in tm.iter().enumerate() {
        for member in members {
            if let Some(&i) = member_base.get(member) {
                adj[i].insert(b.len() + j);
                adj[b.len() + j].insert(i);
            }
        }
    }
    let mut member_target = HashMap::new();
    for (i, members) in tm.iter().enumerate() {
        for member in members {
            member_target.insert(*member, i);
        }
    }
    let mut changed_base = HashSet::new();
    let mut changed_target = HashSet::new();
    let mut mark_changed_pair = |source: usize, target: usize| {
        if let (Some(&s), Some(&t)) = (member_base.get(&source), member_base.get(&target)) {
            if s == t {
                changed_base.insert(s);
            }
        }
        if let (Some(&s), Some(&t)) = (member_target.get(&source), member_target.get(&target)) {
            if s == t {
                changed_target.insert(s);
            }
        }
    };
    if matches!(scope, RelationshipScope::Source | RelationshipScope::All) {
        for r in relationships.iter().filter(|r| {
            r.layer == ScopedHopLayer::Source
                && (matches!(r.status, DeltaStatus::Added | DeltaStatus::Removed)
                    || r.kind_changed
                    || r.type_semantics_changed)
        }) {
            mark_changed_pair(r.source, r.target);
        }
    } else {
        let b_src = scoped_edge_map(base, base_ids, RelationshipScope::Source);
        let t_src = scoped_edge_map(Some(target), target_ids, RelationshipScope::Source);
        let keys: BTreeSet<_> = b_src.keys().chain(t_src.keys()).cloned().collect();
        for key @ (_, source, dest) in keys {
            let changed = match (b_src.get(&key), t_src.get(&key)) {
                (Some(b), Some(t)) => {
                    b.kind_key != t.kind_key || b.type_signature != t.type_signature
                }
                _ => true,
            };
            if changed {
                mark_changed_pair(source, dest);
            }
        }
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for start in 0..adj.len() {
        if !seen.insert(start) {
            continue;
        }
        let mut stack = vec![start];
        let mut bi = Vec::new();
        let mut ti = Vec::new();
        while let Some(i) = stack.pop() {
            if i < b.len() {
                bi.push(i);
            } else {
                ti.push(i - b.len());
            }
            for &next in &adj[i] {
                if seen.insert(next) {
                    stack.push(next);
                }
            }
        }
        bi.sort();
        ti.sort();
        let status = match (bi.len(), ti.len()) {
            (0, _) => "introduced",
            (_, 0) => "resolved",
            (1, 1) => {
                let members = &bm[bi[0]];
                let connectivity_changed =
                    changed_base.contains(&bi[0]) || changed_target.contains(&ti[0]);
                if members == &tm[ti[0]]
                    && b[bi[0]].classification == t[ti[0]].classification
                    && !connectivity_changed
                {
                    "retained"
                } else {
                    "changed"
                }
            }
            (1, _) => "split",
            (_, 1) => "merged",
            _ => "restructured",
        };
        let uncertain = match status {
            "introduced" => base.is_some_and(|s| !s.coverage.is_complete),
            "resolved" => !target.coverage.is_complete,
            _ => false,
        };
        result.push(CycleDelta {
            status: status.into(),
            base_cycles: bi.iter().map(|&i| b[i].clone()).collect(),
            target_cycles: ti.iter().map(|&i| t[i].clone()).collect(),
            uncertain,
        });
    }
    result
}
