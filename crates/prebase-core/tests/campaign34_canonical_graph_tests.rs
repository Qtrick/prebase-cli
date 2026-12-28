use prebase_core::insights::detect_cycles;
use prebase_core::model::{
    AnalysisCoverage, CycleClassification, DependencyEdge, DependencyEvidence,
    DependencyPathResult, FileKind, FileNode, GraphSnapshot, NodeAnalysisStatus, PathDirection,
    RelationshipKind, ResolutionBasis, ResolutionStatus, CURRENT_SCHEMA_VERSION,
};
use prebase_core::safe_reader::is_safe_relative_path;
use prebase_core::{CanonicalGraph, GraphIndex};

fn make_node(path: &str) -> FileNode {
    let filename = path.rsplit('/').next().unwrap_or(path).to_string();
    FileNode {
        id: path.to_string(),
        relative_path: path.to_string(),
        filename,
        language: "typescript".to_string(),
        size_bytes: 128,
        file_kind: FileKind::Source,
        analysis_status: NodeAnalysisStatus::Analyzed,
        direct_dependency_count: 0,
        direct_dependent_count: 0,
    }
}

fn make_evidence(
    source_file_id: &str,
    specifier: &str,
    line: usize,
    column: usize,
    kind: RelationshipKind,
    is_type_only: bool,
) -> DependencyEvidence {
    DependencyEvidence {
        source_file_id: source_file_id.to_string(),
        import_specifier: specifier.to_string(),
        line,
        column,
        relationship_kind: kind,
        is_type_only,
        resolution_basis: ResolutionBasis::ExactFile,
    }
}

#[test]
fn test_collision_free_edge_ids_and_pair_storage() {
    // Pairs containing `->`, `%`, Unicode, and spaces must never collide.
    let id1 = DependencyEdge::make_edge_id("a->b", "c");
    let id2 = DependencyEdge::make_edge_id("a", "b->c");
    assert_ne!(
        id1, id2,
        "('a->b', 'c') must not collide with ('a', 'b->c')"
    );

    let id3 = DependencyEdge::make_edge_id("a%2D%3Eb", "c");
    assert_ne!(
        id1, id3,
        "percent-encoded sequence must not collide with '->'"
    );

    let id4 = DependencyEdge::make_edge_id("src/üñîçødé/a->b.ts", "src/my folder/c d.ts");
    let id5 = DependencyEdge::make_edge_id("src/üñîçødé/a", "b.ts->src/my folder/c d.ts");
    assert_ne!(id4, id5);

    let mut graph = CanonicalGraph::new();
    let p_ab = "src/a->b.ts";
    let p_c = "src/c.ts";
    let p_a = "src/a.ts";
    let p_bc = "src/b->c.ts";
    let p_uni = "src/üñîçødé/file name.ts";
    let p_pct = "src/100%25_ok.ts";

    for p in [p_ab, p_c, p_a, p_bc, p_uni, p_pct] {
        graph.add_node(make_node(p));
    }

    graph.add_evidence_or_edge(
        p_ab,
        p_c,
        make_evidence(p_ab, "./c", 1, 1, RelationshipKind::Import, false),
        RelationshipKind::Import,
        ResolutionStatus::ResolvedInternal,
    );
    graph.add_evidence_or_edge(
        p_a,
        p_bc,
        make_evidence(p_a, "./b->c", 2, 1, RelationshipKind::Import, false),
        RelationshipKind::Import,
        ResolutionStatus::ResolvedInternal,
    );
    graph.add_evidence_or_edge(
        p_uni,
        p_pct,
        make_evidence(p_uni, "../100%25_ok", 3, 1, RelationshipKind::Import, false),
        RelationshipKind::Import,
        ResolutionStatus::ResolvedInternal,
    );

    assert_eq!(graph.edge_count(), 3);
    let snap = graph.build_snapshot("repo-1", 1, AnalysisCoverage::default());
    assert_eq!(snap.edges.len(), 3);

    let ids: std::collections::HashSet<&str> = snap.edges.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids.len(), 3, "all edge IDs in snapshot must be unique");
}

#[test]
fn test_mixed_directed_pair_aggregates_deterministically() {
    let a = "src/a.ts";
    let b = "src/b.ts";

    let ev_import = make_evidence(a, "./b", 1, 1, RelationshipKind::Import, false);
    let ev_type = make_evidence(a, "./b", 2, 1, RelationshipKind::TypeOnly, true);
    let ev_export = make_evidence(a, "./b", 3, 1, RelationshipKind::Export, false);
    let ev_dyn = make_evidence(a, "./b", 4, 1, RelationshipKind::DynamicImport, false);

    let build_with_order = |order: [DependencyEvidence; 4]| {
        let mut g = CanonicalGraph::new();
        g.add_node(make_node(a));
        g.add_node(make_node(b));
        for ev in order {
            let kind = ev.relationship_kind;
            g.add_evidence_or_edge(a, b, ev, kind, ResolutionStatus::ResolvedInternal);
        }
        g.build_snapshot("repo-mixed", 1, AnalysisCoverage::default())
    };

    let snap_fwd = build_with_order([
        ev_import.clone(),
        ev_type.clone(),
        ev_export.clone(),
        ev_dyn.clone(),
    ]);
    let snap_rev = build_with_order([ev_dyn, ev_export, ev_type, ev_import]);

    assert_eq!(snap_fwd.edges.len(), 1);
    assert_eq!(
        snap_fwd.edges, snap_rev.edges,
        "evidence ordering must be deterministic"
    );

    let edge = &snap_fwd.edges[0];
    assert_eq!(edge.evidence.len(), 4);
    assert!(!edge.is_type_only());
    assert!(edge.has_runtime_relevant());
    assert!(edge.is_mixed_kinds());
    assert_eq!(edge.relationship_kind, RelationshipKind::Import);

    let kinds = edge.distinct_kinds();
    assert_eq!(kinds.len(), 4);
    assert!(kinds.contains(&RelationshipKind::Import));
    assert!(kinds.contains(&RelationshipKind::Export));
    assert!(kinds.contains(&RelationshipKind::DynamicImport));
    assert!(kinds.contains(&RelationshipKind::TypeOnly));
}

#[test]
fn test_type_only_pair_path_filtering_and_cycle_classification() {
    let a = "src/a.ts";
    let b = "src/b.ts";

    let mut graph = CanonicalGraph::new();
    graph.add_node(make_node(a));
    graph.add_node(make_node(b));

    graph.add_evidence_or_edge(
        a,
        b,
        make_evidence(a, "./b", 1, 1, RelationshipKind::Export, true),
        RelationshipKind::Export,
        ResolutionStatus::ResolvedInternal,
    );
    graph.add_evidence_or_edge(
        a,
        b,
        make_evidence(a, "./b", 2, 1, RelationshipKind::TypeOnly, true),
        RelationshipKind::TypeOnly,
        ResolutionStatus::ResolvedInternal,
    );

    let snap_one_way = graph.build_snapshot("repo-types", 1, AnalysisCoverage::default());
    assert_eq!(snap_one_way.edges.len(), 1);
    let ab_edge = &snap_one_way.edges[0];
    assert!(ab_edge.is_type_only());
    assert!(!ab_edge.has_runtime_relevant());
    assert_eq!(
        DependencyEdge::derive_summary_kind(&ab_edge.evidence, RelationshipKind::Import),
        RelationshipKind::TypeOnly
    );
    assert_eq!(ab_edge.relationship_kind, RelationshipKind::TypeOnly);

    // Path filtering: excluded when include_types = false, included when include_types = true.
    let index = GraphIndex::build(&snap_one_way);
    assert_eq!(
        index.find_path(a, b, PathDirection::Outgoing, false),
        DependencyPathResult::NotFound
    );
    assert!(matches!(
        index.find_path(a, b, PathDirection::Outgoing, true),
        DependencyPathResult::Found(_)
    ));

    // Cycle classification: TypeOnly when all cycle edges are type-only.
    let mut type_cycle_graph = graph.clone();
    type_cycle_graph.add_evidence_or_edge(
        b,
        a,
        make_evidence(b, "./a", 1, 1, RelationshipKind::TypeOnly, true),
        RelationshipKind::TypeOnly,
        ResolutionStatus::ResolvedInternal,
    );
    let snap_type_cycle =
        type_cycle_graph.build_snapshot("repo-tc", 1, AnalysisCoverage::default());
    let (type_cycles, _) = detect_cycles(&snap_type_cycle.nodes, &snap_type_cycle.edges);
    assert_eq!(type_cycles.len(), 1);
    assert!(type_cycles[0].is_type_only);
    assert_eq!(type_cycles[0].classification, CycleClassification::TypeOnly);

    // Cycle classification: MixedStructural when one edge is type-only and the return edge is runtime.
    let mut mixed_cycle_graph = graph;
    mixed_cycle_graph.add_evidence_or_edge(
        b,
        a,
        make_evidence(b, "./a", 1, 1, RelationshipKind::Import, false),
        RelationshipKind::Import,
        ResolutionStatus::ResolvedInternal,
    );
    let snap_mixed_cycle =
        mixed_cycle_graph.build_snapshot("repo-mc", 1, AnalysisCoverage::default());
    let (mixed_cycles, _) = detect_cycles(&snap_mixed_cycle.nodes, &snap_mixed_cycle.edges);
    assert_eq!(mixed_cycles.len(), 1);
    assert!(!mixed_cycles[0].is_type_only);
    assert_eq!(
        mixed_cycles[0].classification,
        CycleClassification::MixedStructural
    );
}

#[test]
fn test_negative_missing_endpoints_and_mismatched_evidence_filtered() {
    let mut graph = CanonicalGraph::new();
    graph.add_node(make_node("src/a.ts"));

    // ResolvedInternal with missing target must be rejected.
    graph.add_edge(DependencyEdge {
        id: DependencyEdge::make_edge_id("src/a.ts", "src/missing.ts"),
        source_file_id: "src/a.ts".to_string(),
        target_file_id: "src/missing.ts".to_string(),
        relationship_kind: RelationshipKind::Import,
        resolution_status: ResolutionStatus::ResolvedInternal,
        evidence: vec![make_evidence(
            "src/a.ts",
            "./missing",
            1,
            1,
            RelationshipKind::Import,
            false,
        )],
    });
    assert_eq!(graph.edge_count(), 0);

    // ResolvedInternal with missing source must be rejected.
    graph.add_edge(DependencyEdge {
        id: DependencyEdge::make_edge_id("src/ghost.ts", "src/a.ts"),
        source_file_id: "src/ghost.ts".to_string(),
        target_file_id: "src/a.ts".to_string(),
        relationship_kind: RelationshipKind::Import,
        resolution_status: ResolutionStatus::ResolvedInternal,
        evidence: vec![make_evidence(
            "src/ghost.ts",
            "./a",
            1,
            1,
            RelationshipKind::Import,
            false,
        )],
    });
    assert_eq!(graph.edge_count(), 0);

    // Evidence with mismatched source_file_id must be filtered out while matching evidence is kept.
    graph.add_node(make_node("src/b.ts"));
    graph.add_edge(DependencyEdge {
        id: DependencyEdge::make_edge_id("src/a.ts", "src/b.ts"),
        source_file_id: "src/a.ts".to_string(),
        target_file_id: "src/b.ts".to_string(),
        relationship_kind: RelationshipKind::Import,
        resolution_status: ResolutionStatus::ResolvedInternal,
        evidence: vec![
            make_evidence("src/other.ts", "./b", 1, 1, RelationshipKind::Import, false),
            make_evidence("src/a.ts", "./b", 2, 1, RelationshipKind::Import, false),
        ],
    });
    assert_eq!(graph.edge_count(), 1);
    let snap = graph.build_snapshot("repo-neg", 1, AnalysisCoverage::default());
    assert_eq!(snap.edges[0].evidence.len(), 1);
    assert_eq!(snap.edges[0].evidence[0].source_file_id, "src/a.ts");
    assert_eq!(snap.edges[0].evidence[0].line, 2);
}

#[test]
fn test_windows_reserved_device_names_rejected() {
    for reserved in ["CON", "AUX.ts", "nul.json", "COM1.rs", "LPT9"] {
        assert!(
            !is_safe_relative_path(reserved),
            "Windows-reserved device name '{reserved}' must be rejected"
        );
    }

    for valid in ["src/console.ts", "src/auxiliary.rs", "src/null_check.json"] {
        assert!(
            is_safe_relative_path(valid),
            "Normal path '{valid}' must be accepted"
        );
    }
}

#[test]
fn test_schema_v1_1_0_and_legacy_v1_0_0_deserialization() {
    let legacy_v1_0_json = r#"{
        "schema_version": "1.0.0",
        "repository_id": "legacy-repo",
        "revision": 42,
        "nodes": [
            {
                "id": "src/a.ts",
                "relative_path": "src/a.ts",
                "filename": "a.ts",
                "language": "typescript",
                "size_bytes": 100,
                "file_kind": "Source",
                "analysis_status": "Analyzed",
                "direct_dependency_count": 1,
                "direct_dependent_count": 0
            },
            {
                "id": "src/b.ts",
                "relative_path": "src/b.ts",
                "filename": "b.ts",
                "language": "typescript",
                "size_bytes": 50,
                "file_kind": "Source",
                "analysis_status": "Analyzed",
                "direct_dependency_count": 0,
                "direct_dependent_count": 1
            }
        ],
        "edges": [
            {
                "id": "src/a.ts->src/b.ts",
                "source_file_id": "src/a.ts",
                "target_file_id": "src/b.ts",
                "relationship_kind": "Import",
                "resolution_status": "ResolvedInternal",
                "evidence": [
                    {
                        "source_file_id": "src/a.ts",
                        "import_specifier": "./b",
                        "line": 1,
                        "column": 1,
                        "relationship_kind": "Import",
                        "is_type_only": false
                    }
                ]
            }
        ],
        "coverage": {
            "total_discovered": 2,
            "total_analyzed": 2,
            "total_excluded": 0,
            "total_issues": 0,
            "is_complete": true
        },
        "issues": []
    }"#;

    let legacy_snap: GraphSnapshot =
        serde_json::from_str(legacy_v1_0_json).expect("legacy 1.0.0 snapshot must deserialize");
    assert_eq!(legacy_snap.schema_version, "1.0.0");
    assert_eq!(
        legacy_snap.edges[0].evidence[0].resolution_basis,
        ResolutionBasis::LegacyUnknown
    );
    assert_eq!(legacy_snap.coverage.total_external_references, 0);
    assert_eq!(legacy_snap.coverage.total_unresolved_references, 0);
    assert_eq!(legacy_snap.coverage.total_unsupported_files, 0);

    // Current 1.1.0 round-trip
    let mut graph = CanonicalGraph::new();
    graph.add_node(make_node("src/a.ts"));
    graph.add_node(make_node("src/b.ts"));
    graph.add_evidence_or_edge(
        "src/a.ts",
        "src/b.ts",
        make_evidence("src/a.ts", "./b", 1, 1, RelationshipKind::Import, false),
        RelationshipKind::Import,
        ResolutionStatus::ResolvedInternal,
    );
    let current_snap = graph.build_snapshot(
        "current-repo",
        1,
        AnalysisCoverage {
            total_discovered: 2,
            total_analyzed: 2,
            total_excluded: 0,
            total_issues: 0,
            is_complete: true,
            total_external_references: 3,
            total_unresolved_references: 1,
            total_unsupported_files: 2,
            declared_coverage: None,
            interface_coverage: None,
            operational_coverage: None,
        },
    );
    assert_eq!(current_snap.schema_version, CURRENT_SCHEMA_VERSION);
    let json = serde_json::to_string(&current_snap).expect("serialize current schema");
    let decoded: GraphSnapshot = serde_json::from_str(&json).expect("deserialize current schema");
    assert_eq!(decoded.schema_version, CURRENT_SCHEMA_VERSION);
    assert_eq!(
        decoded.edges[0].evidence[0].resolution_basis,
        ResolutionBasis::ExactFile
    );
    assert_eq!(decoded.coverage.total_external_references, 3);
    assert_eq!(decoded.coverage.total_unresolved_references, 1);
    assert_eq!(decoded.coverage.total_unsupported_files, 2);
}
