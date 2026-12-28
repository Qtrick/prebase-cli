use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::model::{
    ArchitecturalInsights, DeclaredEdge, DependencyEdge, DependencyPath, DependencyPathResult,
    FileImpactAnalysis, FileNode, FileSymbolFacts, GraphSnapshot, InlineTestFact, InterfaceEdge,
    OperationalEdge, PackageScriptFact, PathDirection, RelationshipScope, ResolutionStatus,
    ScopedDependencyPath, ScopedDependencyPathResult, ScopedHopLayer, ScopedPathHop,
    ServiceOrderFact, WorkflowJobFact, WorkspaceMembership,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileInspection {
    pub file: FileNode,
    pub dependencies: Vec<FileNode>,
    pub dependents: Vec<FileNode>,
    pub outgoing_edges: Vec<DependencyEdge>,
    pub incoming_edges: Vec<DependencyEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub declared_outgoing_edges: Vec<DeclaredEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub declared_incoming_edges: Vec<DeclaredEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub interface_outgoing_edges: Vec<InterfaceEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub interface_incoming_edges: Vec<InterfaceEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub operational_outgoing_edges: Vec<OperationalEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub operational_incoming_edges: Vec<OperationalEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspace_memberships: Vec<WorkspaceMembership>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workflow_jobs: Vec<WorkflowJobFact>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inline_tests: Vec<InlineTestFact>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub service_orders: Vec<ServiceOrderFact>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub package_scripts: Vec<PackageScriptFact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_facts: Option<FileSymbolFacts>,
}

#[derive(Debug, Clone)]
pub struct GraphIndex {
    nodes_by_id: HashMap<String, FileNode>,
    nodes_by_path: HashMap<String, String>, // path -> id
    edges_by_id: HashMap<String, DependencyEdge>,
    outgoing_by_source: HashMap<String, Vec<String>>, // source_id -> [edge_id]
    incoming_by_target: HashMap<String, Vec<String>>, // target_id -> [edge_id]
    declared_edges_by_id: HashMap<String, DeclaredEdge>,
    declared_outgoing_by_source: HashMap<String, Vec<String>>,
    declared_incoming_by_target: HashMap<String, Vec<String>>,
    interface_edges_by_id: HashMap<String, InterfaceEdge>,
    interface_outgoing_by_source: HashMap<String, Vec<String>>,
    interface_incoming_by_target: HashMap<String, Vec<String>>,
    operational_edges_by_id: HashMap<String, OperationalEdge>,
    operational_outgoing_by_source: HashMap<String, Vec<String>>,
    operational_incoming_by_target: HashMap<String, Vec<String>>,
    workspace_memberships: Vec<WorkspaceMembership>,
    workflow_jobs: Vec<WorkflowJobFact>,
    inline_tests: Vec<InlineTestFact>,
    service_orders: Vec<ServiceOrderFact>,
    package_scripts: Vec<PackageScriptFact>,
    operational_available: bool,
    revision: u64,
    all_node_ids: Vec<String>,
    insights: ArchitecturalInsights,
    symbol_facts_by_file: HashMap<String, FileSymbolFacts>,
}

impl GraphIndex {
    pub fn build(snapshot: &GraphSnapshot) -> Self {
        let mut nodes_by_id = HashMap::with_capacity(snapshot.nodes.len());
        let mut nodes_by_path = HashMap::with_capacity(snapshot.nodes.len());
        let mut edges_by_id = HashMap::with_capacity(snapshot.edges.len());
        let mut outgoing_by_source: HashMap<String, Vec<String>> = HashMap::new();
        let mut incoming_by_target: HashMap<String, Vec<String>> = HashMap::new();
        let mut all_node_ids = Vec::with_capacity(snapshot.nodes.len());

        for node in &snapshot.nodes {
            nodes_by_id.insert(node.id.clone(), node.clone());
            nodes_by_path.insert(node.relative_path.clone(), node.id.clone());
            all_node_ids.push(node.id.clone());
        }

        for edge in &snapshot.edges {
            if edge.resolution_status == ResolutionStatus::ResolvedInternal {
                edges_by_id.insert(edge.id.clone(), edge.clone());
                outgoing_by_source
                    .entry(edge.source_file_id.clone())
                    .or_default()
                    .push(edge.id.clone());
                incoming_by_target
                    .entry(edge.target_file_id.clone())
                    .or_default()
                    .push(edge.id.clone());
            }
        }

        let mut declared_edges_by_id = HashMap::with_capacity(snapshot.declared_edges.len());
        let mut declared_outgoing_by_source: HashMap<String, Vec<String>> = HashMap::new();
        let mut declared_incoming_by_target: HashMap<String, Vec<String>> = HashMap::new();

        for dedge in &snapshot.declared_edges {
            if dedge.resolution_status == ResolutionStatus::ResolvedInternal {
                declared_edges_by_id.insert(dedge.id.clone(), dedge.clone());
                declared_outgoing_by_source
                    .entry(dedge.source_file_id.clone())
                    .or_default()
                    .push(dedge.id.clone());
                declared_incoming_by_target
                    .entry(dedge.target_file_id.clone())
                    .or_default()
                    .push(dedge.id.clone());
            }
        }

        let mut interface_edges_by_id = HashMap::with_capacity(snapshot.interface_edges.len());
        let mut interface_outgoing_by_source: HashMap<String, Vec<String>> = HashMap::new();
        let mut interface_incoming_by_target: HashMap<String, Vec<String>> = HashMap::new();

        for iedge in &snapshot.interface_edges {
            if iedge.resolution_status == ResolutionStatus::ResolvedInternal {
                interface_edges_by_id.insert(iedge.id.clone(), iedge.clone());
                interface_outgoing_by_source
                    .entry(iedge.source_file_id.clone())
                    .or_default()
                    .push(iedge.id.clone());
                interface_incoming_by_target
                    .entry(iedge.target_file_id.clone())
                    .or_default()
                    .push(iedge.id.clone());
            }
        }

        let mut operational_edges_by_id = HashMap::with_capacity(snapshot.operational_edges.len());
        let mut operational_outgoing_by_source: HashMap<String, Vec<String>> = HashMap::new();
        let mut operational_incoming_by_target: HashMap<String, Vec<String>> = HashMap::new();

        for oedge in &snapshot.operational_edges {
            if oedge.resolution_status == ResolutionStatus::ResolvedInternal {
                operational_edges_by_id.insert(oedge.id.clone(), oedge.clone());
                operational_outgoing_by_source
                    .entry(oedge.source_file_id.clone())
                    .or_default()
                    .push(oedge.id.clone());
                operational_incoming_by_target
                    .entry(oedge.target_file_id.clone())
                    .or_default()
                    .push(oedge.id.clone());
            }
        }

        let insights = match &snapshot.insights {
            Some(i) => i.clone(),
            None => crate::insights::compute_architectural_insights(
                &snapshot.nodes,
                &snapshot.edges,
                &snapshot.coverage,
                &snapshot.issues,
            ),
        };

        Self {
            nodes_by_id,
            nodes_by_path,
            edges_by_id,
            outgoing_by_source,
            incoming_by_target,
            declared_edges_by_id,
            declared_outgoing_by_source,
            declared_incoming_by_target,
            interface_edges_by_id,
            interface_outgoing_by_source,
            interface_incoming_by_target,
            operational_edges_by_id,
            operational_outgoing_by_source,
            operational_incoming_by_target,
            workspace_memberships: snapshot.workspace_memberships.clone(),
            workflow_jobs: snapshot.workflow_jobs.clone(),
            inline_tests: snapshot.inline_tests.clone(),
            service_orders: snapshot.service_orders.clone(),
            package_scripts: snapshot.package_scripts.clone(),
            operational_available: snapshot.coverage.operational_coverage.is_some(),
            revision: snapshot.revision,
            all_node_ids,
            insights,
            symbol_facts_by_file: HashMap::new(),
        }
    }

    pub fn set_symbol_facts(&mut self, facts: HashMap<String, FileSymbolFacts>) {
        self.symbol_facts_by_file = facts;
    }

    pub fn get_symbol_facts(&self, file_id: &str) -> Option<&FileSymbolFacts> {
        self.symbol_facts_by_file.get(file_id)
    }

    pub fn get_file(&self, id: &str) -> Option<&FileNode> {
        self.nodes_by_id.get(id)
    }

    pub fn get_file_by_path(&self, path: &str) -> Option<&FileNode> {
        self.nodes_by_path
            .get(path)
            .and_then(|id| self.nodes_by_id.get(id))
    }

    pub fn get_edge(&self, edge_id: &str) -> Option<&DependencyEdge> {
        self.edges_by_id.get(edge_id)
    }

    pub fn get_outgoing_edges(&self, source_id: &str) -> Vec<&DependencyEdge> {
        self.outgoing_by_source
            .get(source_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_incoming_edges(&self, target_id: &str) -> Vec<&DependencyEdge> {
        self.incoming_by_target
            .get(target_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_dependencies(&self, source_id: &str) -> Vec<FileNode> {
        self.get_outgoing_edges(source_id)
            .into_iter()
            .filter_map(|e| self.nodes_by_id.get(&e.target_file_id).cloned())
            .collect()
    }

    pub fn get_dependents(&self, target_id: &str) -> Vec<FileNode> {
        self.get_incoming_edges(target_id)
            .into_iter()
            .filter_map(|e| self.nodes_by_id.get(&e.source_file_id).cloned())
            .collect()
    }

    pub fn get_declared_outgoing_edges(&self, source_id: &str) -> Vec<&DeclaredEdge> {
        self.declared_outgoing_by_source
            .get(source_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.declared_edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_declared_incoming_edges(&self, target_id: &str) -> Vec<&DeclaredEdge> {
        self.declared_incoming_by_target
            .get(target_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.declared_edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_declared_edge(&self, edge_id: &str) -> Option<&DeclaredEdge> {
        self.declared_edges_by_id.get(edge_id)
    }

    pub fn get_interface_edge(&self, edge_id: &str) -> Option<&InterfaceEdge> {
        self.interface_edges_by_id.get(edge_id)
    }

    pub fn get_interface_outgoing_edges(&self, source_id: &str) -> Vec<&InterfaceEdge> {
        self.interface_outgoing_by_source
            .get(source_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.interface_edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_interface_incoming_edges(&self, target_id: &str) -> Vec<&InterfaceEdge> {
        self.interface_incoming_by_target
            .get(target_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.interface_edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_operational_edge(&self, edge_id: &str) -> Option<&OperationalEdge> {
        self.operational_edges_by_id.get(edge_id)
    }

    pub fn get_operational_outgoing_edges(&self, source_id: &str) -> Vec<&OperationalEdge> {
        self.operational_outgoing_by_source
            .get(source_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.operational_edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn get_operational_incoming_edges(&self, target_id: &str) -> Vec<&OperationalEdge> {
        self.operational_incoming_by_target
            .get(target_id)
            .map(|edge_ids| {
                edge_ids
                    .iter()
                    .filter_map(|eid| self.operational_edges_by_id.get(eid))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn workflow_jobs_for_file(&self, file_id: &str) -> Vec<WorkflowJobFact> {
        self.workflow_jobs
            .iter()
            .filter(|j| j.file_id == file_id)
            .cloned()
            .collect()
    }

    pub fn inline_tests_for_file(&self, file_id: &str) -> Vec<InlineTestFact> {
        self.inline_tests
            .iter()
            .filter(|t| t.file_id == file_id)
            .cloned()
            .collect()
    }

    pub fn service_orders_for_file(&self, file_id: &str) -> Vec<ServiceOrderFact> {
        self.service_orders
            .iter()
            .filter(|s| s.file_id == file_id)
            .cloned()
            .collect()
    }

    pub fn package_scripts_for_file(&self, file_id: &str) -> Vec<PackageScriptFact> {
        self.package_scripts
            .iter()
            .filter(|p| p.manifest_file_id == file_id)
            .cloned()
            .collect()
    }

    pub fn all_package_scripts(&self) -> &[PackageScriptFact] {
        &self.package_scripts
    }

    pub fn is_operational_available(&self) -> bool {
        self.operational_available
    }

    pub fn snapshot_revision(&self) -> u64 {
        self.revision
    }

    pub fn resolve_exact_or_unique_file(&self, query: &str) -> Result<String, Vec<String>> {
        let norm = query.replace('\\', "/");
        if self.nodes_by_id.contains_key(&norm) {
            return Ok(norm);
        }
        if let Some(id) = self.nodes_by_path.get(&norm) {
            return Ok(id.clone());
        }
        let suffix = format!("/{norm}");
        let mut matches: Vec<String> = self
            .all_node_ids
            .iter()
            .filter(|id| id.ends_with(&suffix) || id.as_str() == norm)
            .cloned()
            .collect();
        matches.sort();
        if matches.len() == 1 {
            Ok(matches.into_iter().next().unwrap())
        } else {
            Err(matches)
        }
    }

    pub fn scoped_neighbors(
        &self,
        file_id: &str,
        direction: PathDirection,
        scope: RelationshipScope,
        include_types: bool,
    ) -> Vec<ScopedPathHop> {
        let mut hops = Vec::new();
        if scope == RelationshipScope::Source || scope == RelationshipScope::All {
            let eids = match direction {
                PathDirection::Outgoing => self.outgoing_by_source.get(file_id),
                PathDirection::Incoming => self.incoming_by_target.get(file_id),
            };
            if let Some(ids) = eids {
                for eid in ids {
                    if let Some(e) = self.edges_by_id.get(eid) {
                        if e.resolution_status == ResolutionStatus::ResolvedInternal
                            && (include_types || !e.is_type_only())
                        {
                            hops.push(ScopedPathHop {
                                source_file_id: e.source_file_id.clone(),
                                target_file_id: e.target_file_id.clone(),
                                layer: ScopedHopLayer::Source,
                                label: format!("{:?}", e.relationship_kind),
                            });
                        }
                    }
                }
            }
        }
        if scope == RelationshipScope::Declared || scope == RelationshipScope::All {
            let dids = match direction {
                PathDirection::Outgoing => self.declared_outgoing_by_source.get(file_id),
                PathDirection::Incoming => self.declared_incoming_by_target.get(file_id),
            };
            if let Some(ids) = dids {
                for did in ids {
                    if let Some(de) = self.declared_edges_by_id.get(did) {
                        if de.resolution_status == ResolutionStatus::ResolvedInternal {
                            hops.push(ScopedPathHop {
                                source_file_id: de.source_file_id.clone(),
                                target_file_id: de.target_file_id.clone(),
                                layer: ScopedHopLayer::Declared,
                                label: format!("{:?}", de.category),
                            });
                        }
                    }
                }
            }
        }
        if scope == RelationshipScope::Api || scope == RelationshipScope::All {
            let iids = match direction {
                PathDirection::Outgoing => self.interface_outgoing_by_source.get(file_id),
                PathDirection::Incoming => self.interface_incoming_by_target.get(file_id),
            };
            if let Some(ids) = iids {
                for iid in ids {
                    if let Some(ie) = self.interface_edges_by_id.get(iid) {
                        if ie.resolution_status == ResolutionStatus::ResolvedInternal {
                            hops.push(ScopedPathHop {
                                source_file_id: ie.source_file_id.clone(),
                                target_file_id: ie.target_file_id.clone(),
                                layer: ScopedHopLayer::Api,
                                label: format!("{:?}", ie.category),
                            });
                        }
                    }
                }
            }
        }
        if scope == RelationshipScope::Operational || scope == RelationshipScope::All {
            let oids = match direction {
                PathDirection::Outgoing => self.operational_outgoing_by_source.get(file_id),
                PathDirection::Incoming => self.operational_incoming_by_target.get(file_id),
            };
            if let Some(ids) = oids {
                for oid in ids {
                    if let Some(oe) = self.operational_edges_by_id.get(oid) {
                        if oe.resolution_status == ResolutionStatus::ResolvedInternal {
                            hops.push(ScopedPathHop {
                                source_file_id: oe.source_file_id.clone(),
                                target_file_id: oe.target_file_id.clone(),
                                layer: ScopedHopLayer::Operational,
                                label: format!("{:?}", oe.category),
                            });
                        }
                    }
                }
            }
        }
        hops
    }

    pub fn inspect_file(&self, id: &str) -> Option<FileInspection> {
        let file = self.get_file(id)?.clone();
        let dependencies = self.get_dependencies(id);
        let dependents = self.get_dependents(id);
        let outgoing_edges = self.get_outgoing_edges(id).into_iter().cloned().collect();
        let incoming_edges = self.get_incoming_edges(id).into_iter().cloned().collect();
        let declared_outgoing_edges = self
            .get_declared_outgoing_edges(id)
            .into_iter()
            .cloned()
            .collect();
        let declared_incoming_edges = self
            .get_declared_incoming_edges(id)
            .into_iter()
            .cloned()
            .collect();
        let interface_outgoing_edges = self
            .get_interface_outgoing_edges(id)
            .into_iter()
            .cloned()
            .collect();
        let interface_incoming_edges = self
            .get_interface_incoming_edges(id)
            .into_iter()
            .cloned()
            .collect();
        let operational_outgoing_edges = self
            .get_operational_outgoing_edges(id)
            .into_iter()
            .cloned()
            .collect();
        let operational_incoming_edges = self
            .get_operational_incoming_edges(id)
            .into_iter()
            .cloned()
            .collect();
        let workspace_memberships = self
            .workspace_memberships
            .iter()
            .filter(|m| m.root_file_id == id || m.member_file_id == id)
            .cloned()
            .collect();
        let workflow_jobs = self.workflow_jobs_for_file(id);
        let inline_tests = self.inline_tests_for_file(id);
        let service_orders = self.service_orders_for_file(id);
        let package_scripts = self.package_scripts_for_file(id);
        let symbol_facts = self.symbol_facts_by_file.get(id).cloned();

        Some(FileInspection {
            file,
            dependencies,
            dependents,
            outgoing_edges,
            incoming_edges,
            declared_outgoing_edges,
            declared_incoming_edges,
            interface_outgoing_edges,
            interface_incoming_edges,
            operational_outgoing_edges,
            operational_incoming_edges,
            workspace_memberships,
            workflow_jobs,
            inline_tests,
            service_orders,
            package_scripts,
            symbol_facts,
        })
    }

    pub fn search_files(&self, query: &str, limit: usize) -> Vec<FileNode> {
        let q = query.trim().to_lowercase();
        if q.is_empty() {
            return self
                .all_node_ids
                .iter()
                .take(limit)
                .filter_map(|id| self.nodes_by_id.get(id).cloned())
                .collect();
        }

        // Rank by exact match, prefix match on filename, prefix match on path, then substring
        let mut scored: Vec<(u32, &FileNode)> = self
            .nodes_by_id
            .values()
            .filter_map(|node| {
                let fname_lower = node.filename.to_lowercase();
                let path_lower = node.relative_path.to_lowercase();

                let score = if fname_lower == q {
                    100
                } else if fname_lower.starts_with(&q) {
                    80
                } else if path_lower.starts_with(&q) {
                    60
                } else if fname_lower.contains(&q) {
                    40
                } else if path_lower.contains(&q) {
                    20
                } else {
                    return None;
                };

                Some((score, node))
            })
            .collect();

        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));

        scored
            .into_iter()
            .take(limit)
            .map(|(_, node)| node.clone())
            .collect()
    }

    pub fn get_insights(&self) -> &ArchitecturalInsights {
        &self.insights
    }

    pub fn analyze_impact(&self, file_id: &str, max_depth: usize) -> Option<FileImpactAnalysis> {
        let max_files = 100;
        let target_exists = self.nodes_by_id.contains_key(file_id);
        if !target_exists {
            return None;
        }

        let get_rel_path = |id: &str| self.nodes_by_id.get(id).map(|n| n.relative_path.clone());
        let get_deps = |u: &str| -> Vec<(String, bool)> {
            let mut deps_map: HashMap<String, bool> = HashMap::new();
            if let Some(edge_ids) = self.incoming_by_target.get(u) {
                for eid in edge_ids {
                    if let Some(edge) = self.edges_by_id.get(eid) {
                        if edge.resolution_status == ResolutionStatus::ResolvedInternal {
                            let src = &edge.source_file_id;
                            if src != u {
                                let is_type = edge.is_type_only();
                                deps_map
                                    .entry(src.clone())
                                    .and_modify(|t| *t = *t && is_type)
                                    .or_insert(is_type);
                            }
                        }
                    }
                }
            }
            let mut list: Vec<(String, bool)> = deps_map.into_iter().collect();
            list.sort_by(|a, b| a.0.cmp(&b.0));
            list
        };

        crate::insights::compute_impact_authoritative(
            file_id,
            max_depth,
            max_files,
            &self.insights.cycle_groups,
            target_exists,
            get_rel_path,
            get_deps,
        )
    }

    /// Finds the shortest dependency path between two files using BFS.
    ///
    /// Supports both `Outgoing` ("depends on") and `Incoming` ("used by") directions,
    /// with optional filtering of type-only dependencies.
    pub fn find_path(
        &self,
        from_id: &str,
        to_id: &str,
        direction: PathDirection,
        include_types: bool,
    ) -> DependencyPathResult {
        let from_resolved = self
            .nodes_by_id
            .get(from_id)
            .map(|n| n.id.as_str())
            .or_else(|| self.nodes_by_path.get(from_id).map(|s| s.as_str()));
        let to_resolved = self
            .nodes_by_id
            .get(to_id)
            .map(|n| n.id.as_str())
            .or_else(|| self.nodes_by_path.get(to_id).map(|s| s.as_str()));

        let from_id = match from_resolved {
            Some(id) => id,
            None => return DependencyPathResult::MissingEndpoint(from_id.to_string()),
        };
        let to_id = match to_resolved {
            Some(id) => id,
            None => return DependencyPathResult::MissingEndpoint(to_id.to_string()),
        };
        if from_id == to_id {
            return DependencyPathResult::SameFile {
                file_id: from_id.to_string(),
                hops: 0,
            };
        }

        let max_hops = 100;
        let max_visited = 10_000;

        let mut queue = std::collections::VecDeque::new();
        let mut visited = std::collections::HashSet::new();
        visited.insert(from_id.to_string());
        queue.push_back((from_id.to_string(), vec![from_id.to_string()], Vec::new()));

        while let Some((curr, path_nodes, path_edges)) = queue.pop_front() {
            if path_edges.len() >= max_hops || visited.len() >= max_visited {
                continue;
            }
            let edge_ids = match direction {
                PathDirection::Outgoing => self.outgoing_by_source.get(&curr),
                PathDirection::Incoming => self.incoming_by_target.get(&curr),
            };
            let Some(edge_ids) = edge_ids else {
                continue;
            };
            for eid in edge_ids {
                let Some(edge) = self.edges_by_id.get(eid) else {
                    continue;
                };
                if edge.resolution_status != ResolutionStatus::ResolvedInternal {
                    continue;
                }
                if !include_types && edge.is_type_only() {
                    continue;
                }

                let next_id = match direction {
                    PathDirection::Outgoing => &edge.target_file_id,
                    PathDirection::Incoming => &edge.source_file_id,
                };
                if next_id == to_id {
                    let mut final_nodes = path_nodes.clone();
                    final_nodes.push(next_id.clone());
                    let mut final_edges = path_edges.clone();
                    final_edges.push(edge.clone());
                    if direction == PathDirection::Incoming {
                        // "Direction 'incoming' (used by): D is used by A -> returns [A, B, C, D]"
                        final_nodes.reverse();
                        final_edges.reverse();
                    }
                    let hops = final_edges.len();
                    let path_is_type = final_edges.iter().all(DependencyEdge::is_type_only);
                    return DependencyPathResult::Found(DependencyPath {
                        nodes: final_nodes,
                        edges: final_edges,
                        hops,
                        is_type_only: path_is_type,
                    });
                }

                if visited.insert(next_id.clone()) {
                    let mut next_nodes = path_nodes.clone();
                    next_nodes.push(next_id.clone());
                    let mut next_edges = path_edges.clone();
                    next_edges.push(edge.clone());
                    queue.push_back((next_id.clone(), next_nodes, next_edges));
                }
            }
        }

        DependencyPathResult::NotFound
    }

    pub fn find_path_with_scope(
        &self,
        from_id: &str,
        to_id: &str,
        direction: PathDirection,
        include_types: bool,
        scope: RelationshipScope,
    ) -> ScopedDependencyPathResult {
        if scope == RelationshipScope::Source {
            return match self.find_path(from_id, to_id, direction, include_types) {
                DependencyPathResult::Found(p) => {
                    let hops_detail = p
                        .edges
                        .iter()
                        .map(|e| ScopedPathHop {
                            source_file_id: e.source_file_id.clone(),
                            target_file_id: e.target_file_id.clone(),
                            layer: ScopedHopLayer::Source,
                            label: format!("{:?}", e.relationship_kind),
                        })
                        .collect();
                    ScopedDependencyPathResult::Found {
                        path: ScopedDependencyPath {
                            scope,
                            nodes: p.nodes,
                            hops_detail,
                            hops: p.hops,
                            is_type_only: p.is_type_only,
                            includes_declared: false,
                            includes_api: false,
                            includes_operational: false,
                        },
                    }
                }
                DependencyPathResult::SameFile { file_id, hops } => {
                    ScopedDependencyPathResult::SameFile { file_id, hops }
                }
                DependencyPathResult::MissingEndpoint(missing_file_id) => {
                    ScopedDependencyPathResult::MissingEndpoint { missing_file_id }
                }
                DependencyPathResult::NotFound => ScopedDependencyPathResult::NotFound,
            };
        }

        let from_resolved = self
            .nodes_by_id
            .get(from_id)
            .map(|n| n.id.as_str())
            .or_else(|| self.nodes_by_path.get(from_id).map(|s| s.as_str()));
        let to_resolved = self
            .nodes_by_id
            .get(to_id)
            .map(|n| n.id.as_str())
            .or_else(|| self.nodes_by_path.get(to_id).map(|s| s.as_str()));

        let from_id = match from_resolved {
            Some(id) => id,
            None => {
                return ScopedDependencyPathResult::MissingEndpoint {
                    missing_file_id: from_id.to_string(),
                }
            }
        };
        let to_id = match to_resolved {
            Some(id) => id,
            None => {
                return ScopedDependencyPathResult::MissingEndpoint {
                    missing_file_id: to_id.to_string(),
                }
            }
        };
        if from_id == to_id {
            return ScopedDependencyPathResult::SameFile {
                file_id: from_id.to_string(),
                hops: 0,
            };
        }

        let mut queue = std::collections::VecDeque::new();
        let mut visited = std::collections::HashSet::new();
        visited.insert(from_id.to_string());
        queue.push_back((from_id.to_string(), vec![from_id.to_string()], Vec::new()));

        while let Some((curr, path_nodes, path_hops)) = queue.pop_front() {
            if path_hops.len() >= 100 || visited.len() >= 10_000 {
                continue;
            }
            let mut candidates: Vec<(String, ScopedPathHop)> = Vec::new();
            if scope == RelationshipScope::All {
                let src_ids = match direction {
                    PathDirection::Outgoing => self.outgoing_by_source.get(&curr),
                    PathDirection::Incoming => self.incoming_by_target.get(&curr),
                };
                if let Some(eids) = src_ids {
                    for eid in eids {
                        if let Some(edge) = self.edges_by_id.get(eid) {
                            if edge.resolution_status == ResolutionStatus::ResolvedInternal
                                && (include_types || !edge.is_type_only())
                            {
                                let next = match direction {
                                    PathDirection::Outgoing => &edge.target_file_id,
                                    PathDirection::Incoming => &edge.source_file_id,
                                };
                                candidates.push((
                                    next.clone(),
                                    ScopedPathHop {
                                        source_file_id: edge.source_file_id.clone(),
                                        target_file_id: edge.target_file_id.clone(),
                                        layer: ScopedHopLayer::Source,
                                        label: format!("{:?}", edge.relationship_kind),
                                    },
                                ));
                            }
                        }
                    }
                }
            }

            if scope == RelationshipScope::Declared || scope == RelationshipScope::All {
                let dec_ids = match direction {
                    PathDirection::Outgoing => self.declared_outgoing_by_source.get(&curr),
                    PathDirection::Incoming => self.declared_incoming_by_target.get(&curr),
                };
                if let Some(dids) = dec_ids {
                    for did in dids {
                        if let Some(dedge) = self.declared_edges_by_id.get(did) {
                            if dedge.resolution_status == ResolutionStatus::ResolvedInternal {
                                let next = match direction {
                                    PathDirection::Outgoing => &dedge.target_file_id,
                                    PathDirection::Incoming => &dedge.source_file_id,
                                };
                                candidates.push((
                                    next.clone(),
                                    ScopedPathHop {
                                        source_file_id: dedge.source_file_id.clone(),
                                        target_file_id: dedge.target_file_id.clone(),
                                        layer: ScopedHopLayer::Declared,
                                        label: format!("{:?}", dedge.category),
                                    },
                                ));
                            }
                        }
                    }
                }
            }

            if scope == RelationshipScope::Api || scope == RelationshipScope::All {
                let iface_ids = match direction {
                    PathDirection::Outgoing => self.interface_outgoing_by_source.get(&curr),
                    PathDirection::Incoming => self.interface_incoming_by_target.get(&curr),
                };
                if let Some(iids) = iface_ids {
                    for iid in iids {
                        if let Some(iedge) = self.interface_edges_by_id.get(iid) {
                            if iedge.resolution_status == ResolutionStatus::ResolvedInternal {
                                let next = match direction {
                                    PathDirection::Outgoing => &iedge.target_file_id,
                                    PathDirection::Incoming => &iedge.source_file_id,
                                };
                                candidates.push((
                                    next.clone(),
                                    ScopedPathHop {
                                        source_file_id: iedge.source_file_id.clone(),
                                        target_file_id: iedge.target_file_id.clone(),
                                        layer: ScopedHopLayer::Api,
                                        label: format!("{:?}", iedge.category),
                                    },
                                ));
                            }
                        }
                    }
                }
            }

            if scope == RelationshipScope::Operational || scope == RelationshipScope::All {
                let op_ids = match direction {
                    PathDirection::Outgoing => self.operational_outgoing_by_source.get(&curr),
                    PathDirection::Incoming => self.operational_incoming_by_target.get(&curr),
                };
                if let Some(oids) = op_ids {
                    for oid in oids {
                        if let Some(oedge) = self.operational_edges_by_id.get(oid) {
                            if oedge.resolution_status == ResolutionStatus::ResolvedInternal {
                                let next = match direction {
                                    PathDirection::Outgoing => &oedge.target_file_id,
                                    PathDirection::Incoming => &oedge.source_file_id,
                                };
                                candidates.push((
                                    next.clone(),
                                    ScopedPathHop {
                                        source_file_id: oedge.source_file_id.clone(),
                                        target_file_id: oedge.target_file_id.clone(),
                                        layer: ScopedHopLayer::Operational,
                                        label: format!("{:?}", oedge.category),
                                    },
                                ));
                            }
                        }
                    }
                }
            }

            for (next_id, hop) in candidates {
                if next_id == to_id {
                    let mut final_nodes = path_nodes.clone();
                    final_nodes.push(next_id.clone());
                    let mut final_hops = path_hops.clone();
                    final_hops.push(hop);
                    if direction == PathDirection::Incoming {
                        final_nodes.reverse();
                        final_hops.reverse();
                    }
                    let includes_declared = final_hops
                        .iter()
                        .any(|h| h.layer == ScopedHopLayer::Declared);
                    let includes_api = final_hops.iter().any(|h| h.layer == ScopedHopLayer::Api);
                    let includes_operational = final_hops
                        .iter()
                        .any(|h| h.layer == ScopedHopLayer::Operational);
                    let hops = final_hops.len();
                    return ScopedDependencyPathResult::Found {
                        path: ScopedDependencyPath {
                            scope,
                            nodes: final_nodes,
                            hops_detail: final_hops,
                            hops,
                            is_type_only: false,
                            includes_declared,
                            includes_api,
                            includes_operational,
                        },
                    };
                }
                if visited.insert(next_id.clone()) {
                    let mut next_nodes = path_nodes.clone();
                    next_nodes.push(next_id.clone());
                    let mut next_hops = path_hops.clone();
                    next_hops.push(hop);
                    queue.push_back((next_id, next_nodes, next_hops));
                }
            }
        }

        ScopedDependencyPathResult::NotFound
    }
}
