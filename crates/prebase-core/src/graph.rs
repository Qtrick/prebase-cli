use std::collections::{BTreeMap, HashMap};

use crate::model::{
    AnalysisCoverage, AnalysisIssue, DeclaredEdge, DeclaredEvidence, DeclaredRelationCategory,
    DependencyEdge, DependencyEvidence, FileNode, GraphSnapshot, InlineTestFact, InterfaceEdge,
    InterfaceEvidence, InterfaceRelationCategory, OperationalEdge, OperationalEvidence,
    OperationalRelationCategory, PackageScriptFact, RelationshipKind, ResolutionStatus,
    ServiceOrderFact, WorkflowJobFact, WorkspaceMembership, CURRENT_SCHEMA_VERSION,
};

#[derive(Debug, Clone, Default)]
pub struct CanonicalGraph {
    nodes: BTreeMap<String, FileNode>,
    // Collision-free ordered pair key (source_file_id, target_file_id)
    edges: BTreeMap<(String, String), DependencyEdge>,
    declared_edges: BTreeMap<(String, String), DeclaredEdge>,
    interface_edges: BTreeMap<(String, String), InterfaceEdge>,
    operational_edges: BTreeMap<(String, String), OperationalEdge>,
    workspace_memberships: Vec<WorkspaceMembership>,
    workflow_jobs: Vec<WorkflowJobFact>,
    inline_tests: Vec<InlineTestFact>,
    service_orders: Vec<ServiceOrderFact>,
    package_scripts: Vec<PackageScriptFact>,
    issues: Vec<AnalysisIssue>,
}

fn sort_and_dedup_evidence(evidence: &mut Vec<DependencyEvidence>) {
    evidence.sort_by(|a, b| {
        a.line
            .cmp(&b.line)
            .then_with(|| a.column.cmp(&b.column))
            .then_with(|| a.import_specifier.cmp(&b.import_specifier))
            .then_with(|| {
                DependencyEdge::relationship_priority(b.relationship_kind)
                    .cmp(&DependencyEdge::relationship_priority(a.relationship_kind))
            })
            .then_with(|| a.is_type_only.cmp(&b.is_type_only))
            .then_with(|| a.resolution_basis.cmp(&b.resolution_basis))
    });
    evidence.dedup_by(|a, b| {
        a.line == b.line
            && a.column == b.column
            && a.import_specifier == b.import_specifier
            && a.relationship_kind == b.relationship_kind
            && a.is_type_only == b.is_type_only
            && a.resolution_basis == b.resolution_basis
    });
}

impl CanonicalGraph {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    pub fn edge_count(&self) -> usize {
        self.edges.len()
    }

    pub fn source_edges(&self) -> Vec<DependencyEdge> {
        self.edges.values().cloned().collect()
    }

    pub fn add_node(&mut self, mut node: FileNode) {
        node.id = node.relative_path.clone();
        self.nodes.insert(node.id.clone(), node);
    }

    pub fn get_node(&self, id: &str) -> Option<&FileNode> {
        self.nodes.get(id)
    }

    pub fn get_node_mut(&mut self, id: &str) -> Option<&mut FileNode> {
        self.nodes.get_mut(id)
    }

    pub fn has_node(&self, id: &str) -> bool {
        self.nodes.contains_key(id)
    }

    pub fn add_edge(&mut self, mut edge: DependencyEdge) {
        // Enforce both endpoints exist in confirmed internal edges
        if edge.resolution_status == ResolutionStatus::ResolvedInternal
            && (!self.has_node(&edge.source_file_id) || !self.has_node(&edge.target_file_id))
        {
            return;
        }
        // Keep only evidence belonging to this edge's source_file_id when non-empty
        edge.evidence
            .retain(|ev| ev.source_file_id.is_empty() || ev.source_file_id == edge.source_file_id);

        let pair_key = (edge.source_file_id.clone(), edge.target_file_id.clone());
        let edge_id = DependencyEdge::make_edge_id(&edge.source_file_id, &edge.target_file_id);
        if let Some(existing) = self.edges.get_mut(&pair_key) {
            existing.evidence.extend(edge.evidence);
            sort_and_dedup_evidence(&mut existing.evidence);
            existing.relationship_kind =
                DependencyEdge::derive_summary_kind(&existing.evidence, existing.relationship_kind);
        } else {
            sort_and_dedup_evidence(&mut edge.evidence);
            edge.id = edge_id;
            edge.relationship_kind =
                DependencyEdge::derive_summary_kind(&edge.evidence, edge.relationship_kind);
            self.edges.insert(pair_key, edge);
        }
    }

    pub fn add_evidence_or_edge(
        &mut self,
        source_id: &str,
        target_id: &str,
        evidence: DependencyEvidence,
        relationship_kind: RelationshipKind,
        resolution_status: ResolutionStatus,
    ) {
        self.add_edge(DependencyEdge {
            id: DependencyEdge::make_edge_id(source_id, target_id),
            source_file_id: source_id.to_string(),
            target_file_id: target_id.to_string(),
            relationship_kind,
            resolution_status,
            evidence: vec![evidence],
        });
    }

    pub fn add_issue(&mut self, issue: AnalysisIssue) {
        self.issues.push(issue);
    }

    pub fn declared_edge_count(&self) -> usize {
        self.declared_edges.len()
    }

    pub fn interface_edge_count(&self) -> usize {
        self.interface_edges.len()
    }

    pub fn operational_edge_count(&self) -> usize {
        self.operational_edges.len()
    }

    pub fn add_workflow_job(&mut self, job: WorkflowJobFact) {
        self.workflow_jobs.push(job);
    }

    pub fn add_inline_test(&mut self, fact: InlineTestFact) {
        self.inline_tests.push(fact);
    }

    pub fn add_service_order(&mut self, fact: ServiceOrderFact) {
        self.service_orders.push(fact);
    }

    pub fn add_package_script(&mut self, fact: PackageScriptFact) {
        self.package_scripts.push(fact);
    }

    pub fn add_workspace_membership(&mut self, membership: WorkspaceMembership) {
        if !self.has_node(&membership.root_file_id) || !self.has_node(&membership.member_file_id) {
            return;
        }
        if !self.workspace_memberships.iter().any(|m| {
            m.root_file_id == membership.root_file_id
                && m.member_file_id == membership.member_file_id
                && m.ecosystem == membership.ecosystem
        }) {
            self.workspace_memberships.push(membership);
        }
    }

    pub fn add_declared_edge(&mut self, mut edge: DeclaredEdge) {
        if edge.resolution_status == ResolutionStatus::ResolvedInternal
            && (!self.has_node(&edge.source_file_id) || !self.has_node(&edge.target_file_id))
        {
            return;
        }
        let sort_dedup = |evs: &mut Vec<DeclaredEvidence>| {
            evs.sort_by(|a, b| {
                a.origin_file_id
                    .cmp(&b.origin_file_id)
                    .then_with(|| a.mechanism.cmp(&b.mechanism))
                    .then_with(|| a.key_or_specifier.cmp(&b.key_or_specifier))
                    .then_with(|| a.target_literal.cmp(&b.target_literal))
                    .then_with(|| a.line.cmp(&b.line))
                    .then_with(|| a.column.cmp(&b.column))
                    .then_with(|| a.scope_qualifier.cmp(&b.scope_qualifier))
            });
            evs.dedup_by(|a, b| {
                a.origin_file_id == b.origin_file_id
                    && a.mechanism == b.mechanism
                    && a.key_or_specifier == b.key_or_specifier
                    && a.target_literal == b.target_literal
                    && a.line == b.line
                    && a.column == b.column
                    && a.scope_qualifier == b.scope_qualifier
            });
        };

        let pair_key = (edge.source_file_id.clone(), edge.target_file_id.clone());
        let edge_id = DeclaredEdge::make_edge_id(&edge.source_file_id, &edge.target_file_id);
        if let Some(existing) = self.declared_edges.get_mut(&pair_key) {
            existing.evidence.extend(edge.evidence);
            sort_dedup(&mut existing.evidence);
            if edge.category.priority() > existing.category.priority() {
                existing.category = edge.category;
            }
            existing.category =
                DeclaredEdge::derive_summary_category(&existing.evidence, existing.category);
        } else {
            sort_dedup(&mut edge.evidence);
            edge.id = edge_id;
            edge.category = DeclaredEdge::derive_summary_category(&edge.evidence, edge.category);
            self.declared_edges.insert(pair_key, edge);
        }
    }

    pub fn add_declared_evidence_or_edge(
        &mut self,
        source_id: &str,
        target_id: &str,
        evidence: DeclaredEvidence,
        category: DeclaredRelationCategory,
        resolution_status: ResolutionStatus,
    ) {
        self.add_declared_edge(DeclaredEdge {
            id: DeclaredEdge::make_edge_id(source_id, target_id),
            source_file_id: source_id.to_string(),
            target_file_id: target_id.to_string(),
            category,
            resolution_status,
            evidence: vec![evidence],
        });
    }

    pub fn add_interface_edge(&mut self, mut edge: InterfaceEdge) {
        if !self.nodes.contains_key(&edge.source_file_id)
            || !self.nodes.contains_key(&edge.target_file_id)
        {
            return;
        }
        if edge.source_file_id == edge.target_file_id {
            return;
        }

        let pair_key = (edge.source_file_id.clone(), edge.target_file_id.clone());
        let edge_id = InterfaceEdge::make_edge_id(&edge.source_file_id, &edge.target_file_id);
        if let Some(existing) = self.interface_edges.get_mut(&pair_key) {
            existing.evidence.extend(edge.evidence);
            existing.evidence.sort();
            existing.evidence.dedup();
            if edge.category.priority() > existing.category.priority() {
                existing.category = edge.category;
            }
            existing.category =
                InterfaceEdge::derive_summary_category(&existing.evidence, existing.category);
        } else {
            edge.evidence.sort();
            edge.evidence.dedup();
            edge.id = edge_id;
            edge.category = InterfaceEdge::derive_summary_category(&edge.evidence, edge.category);
            self.interface_edges.insert(pair_key, edge);
        }
    }

    pub fn add_interface_evidence_or_edge(
        &mut self,
        source_id: &str,
        target_id: &str,
        evidence: InterfaceEvidence,
        category: InterfaceRelationCategory,
        resolution_status: ResolutionStatus,
    ) {
        self.add_interface_edge(InterfaceEdge {
            id: InterfaceEdge::make_edge_id(source_id, target_id),
            source_file_id: source_id.to_string(),
            target_file_id: target_id.to_string(),
            category,
            resolution_status,
            evidence: vec![evidence],
        });
    }

    pub fn add_operational_edge(&mut self, mut edge: OperationalEdge) {
        if !self.nodes.contains_key(&edge.source_file_id)
            || !self.nodes.contains_key(&edge.target_file_id)
        {
            return;
        }
        if edge.source_file_id == edge.target_file_id {
            return;
        }

        let pair_key = (edge.source_file_id.clone(), edge.target_file_id.clone());
        let edge_id = OperationalEdge::make_edge_id(&edge.source_file_id, &edge.target_file_id);
        if let Some(existing) = self.operational_edges.get_mut(&pair_key) {
            existing.evidence.extend(edge.evidence);
            existing.evidence.sort();
            existing.evidence.dedup();
            if edge.category.priority() > existing.category.priority() {
                existing.category = edge.category;
            }
            existing.category =
                OperationalEdge::derive_summary_category(&existing.evidence, existing.category);
        } else {
            edge.evidence.sort();
            edge.evidence.dedup();
            edge.id = edge_id;
            edge.category = OperationalEdge::derive_summary_category(&edge.evidence, edge.category);
            self.operational_edges.insert(pair_key, edge);
        }
    }

    pub fn add_operational_evidence_or_edge(
        &mut self,
        source_id: &str,
        target_id: &str,
        evidence: OperationalEvidence,
        category: OperationalRelationCategory,
        resolution_status: ResolutionStatus,
    ) {
        self.add_operational_edge(OperationalEdge {
            id: OperationalEdge::make_edge_id(source_id, target_id),
            source_file_id: source_id.to_string(),
            target_file_id: target_id.to_string(),
            category,
            resolution_status,
            evidence: vec![evidence],
        });
    }

    pub fn build_snapshot(
        &self,
        repository_id: &str,
        revision: u64,
        coverage: AnalysisCoverage,
    ) -> GraphSnapshot {
        // Compute degree metrics
        let mut dep_counts: HashMap<String, usize> = HashMap::new();
        let mut dependent_counts: HashMap<String, usize> = HashMap::new();

        for edge in self.edges.values() {
            if edge.resolution_status == ResolutionStatus::ResolvedInternal {
                *dep_counts.entry(edge.source_file_id.clone()).or_default() += 1;
                *dependent_counts
                    .entry(edge.target_file_id.clone())
                    .or_default() += 1;
            }
        }

        let mut nodes: Vec<FileNode> = self
            .nodes
            .values()
            .cloned()
            .map(|mut n| {
                n.direct_dependency_count = dep_counts.get(&n.id).copied().unwrap_or(0);
                n.direct_dependent_count = dependent_counts.get(&n.id).copied().unwrap_or(0);
                n
            })
            .collect();

        // Deterministic sorting
        nodes.sort_by(|a, b| a.id.cmp(&b.id));

        let mut edges: Vec<DependencyEdge> = self.edges.values().cloned().collect();
        edges.sort_by(|a, b| a.id.cmp(&b.id));

        let mut declared_edges: Vec<DeclaredEdge> = self.declared_edges.values().cloned().collect();
        declared_edges.sort_by(|a, b| a.id.cmp(&b.id));

        let mut interface_edges: Vec<InterfaceEdge> =
            self.interface_edges.values().cloned().collect();
        interface_edges.sort_by(|a, b| a.id.cmp(&b.id));

        let mut operational_edges: Vec<OperationalEdge> =
            self.operational_edges.values().cloned().collect();
        operational_edges.sort_by(|a, b| a.id.cmp(&b.id));

        let mut workflow_jobs = self.workflow_jobs.clone();
        workflow_jobs.sort();
        workflow_jobs.dedup();

        let mut inline_tests = self.inline_tests.clone();
        inline_tests.sort();
        inline_tests.dedup();

        let mut service_orders = self.service_orders.clone();
        service_orders.sort();
        service_orders.dedup();

        let mut package_scripts = self.package_scripts.clone();
        package_scripts.sort();
        package_scripts.dedup();

        let mut workspace_memberships = self.workspace_memberships.clone();
        workspace_memberships.sort_by(|a, b| {
            a.root_file_id
                .cmp(&b.root_file_id)
                .then_with(|| a.member_file_id.cmp(&b.member_file_id))
                .then_with(|| a.ecosystem.cmp(&b.ecosystem))
        });

        let insights = crate::insights::compute_architectural_insights(
            &nodes,
            &edges,
            &coverage,
            &self.issues,
        );

        GraphSnapshot {
            schema_version: CURRENT_SCHEMA_VERSION.to_string(),
            repository_id: repository_id.to_string(),
            revision,
            nodes,
            edges,
            declared_edges,
            interface_edges,
            operational_edges,
            workspace_memberships,
            workflow_jobs,
            inline_tests,
            service_orders,
            package_scripts,
            coverage,
            issues: self.issues.clone(),
            insights: Some(insights),
        }
    }
}
