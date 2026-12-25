use prebase_core::{architecture::*, *};

fn snapshot(paths: &[&str], edges: &[(&str, &str)]) -> GraphSnapshot {
    let mut graph = CanonicalGraph::new();
    for path in paths {
        graph.add_node(FileNode {
            id: (*path).into(),
            relative_path: (*path).into(),
            filename: path.rsplit('/').next().unwrap().into(),
            language: "typescript".into(),
            size_bytes: 10,
            file_kind: FileKind::Source,
            analysis_status: NodeAnalysisStatus::Analyzed,
            direct_dependency_count: 0,
            direct_dependent_count: 0,
        });
    }
    for (source, target) in edges {
        graph.add_evidence_or_edge(
            source,
            target,
            DependencyEvidence {
                source_file_id: (*source).into(),
                import_specifier: format!("./{target}"),
                line: 1,
                column: 1,
                relationship_kind: RelationshipKind::Import,
                is_type_only: false,
                ..Default::default()
            },
            RelationshipKind::Import,
            ResolutionStatus::ResolvedInternal,
        );
    }
    graph.build_snapshot(
        "test",
        1,
        AnalysisCoverage {
            total_discovered: paths.len(),
            total_analyzed: paths.len(),
            is_complete: true,
            ..Default::default()
        },
    )
}

#[test]
fn direction_and_location_are_not_structural_churn() {
    let b = snapshot(&["a.ts", "b.ts"], &[("a.ts", "b.ts")]);
    let mut t = b.clone();
    t.edges[0].evidence[0].line = 20;
    let d = compare_architecture(Some(&b), &t, &[]);
    assert_eq!(d.relationship_counts.unchanged, 1);
    assert!(d.relationships[0].location_changed);
    t.edges[0].source_file_id = "b.ts".into();
    t.edges[0].target_file_id = "a.ts".into();
    let d = compare_architecture(Some(&b), &t, &[]);
    assert_eq!(d.relationship_counts.added, 1);
    assert_eq!(d.relationship_counts.removed, 1);
    assert!(d.cycles.is_empty(), "a union would create a phantom cycle");
}

#[test]
fn semantic_type_and_multiplicity_changes_preserve_one_relationship() {
    let b = snapshot(&["a.ts", "b.ts"], &[("a.ts", "b.ts")]);
    let mut t = b.clone();
    t.edges[0].evidence[0].is_type_only = true;
    let d = compare_architecture(Some(&b), &t, &[]);
    assert_eq!(d.relationship_counts.changed, 1);
    assert!(d.relationships[0].type_semantics_changed);
    let mut t = b.clone();
    let mut duplicate = t.edges[0].evidence[0].clone();
    duplicate.line = 2;
    t.edges[0].evidence.push(duplicate);
    let d = compare_architecture(Some(&b), &t, &[]);
    assert_eq!(d.relationship_counts.changed, 1);
    assert!(d.relationships[0].evidence_changed);
}

#[test]
fn validated_rename_preserves_edge_and_records_area_move() {
    let b = snapshot(
        &["src/x/a.ts", "src/z/b.ts"],
        &[("src/x/a.ts", "src/z/b.ts")],
    );
    let t = snapshot(
        &["src/y/a.ts", "src/z/b.ts"],
        &[("src/y/a.ts", "src/z/b.ts")],
    );
    let d = compare_architecture(Some(&b), &t, &[("src/x/a.ts".into(), "src/y/a.ts".into())]);
    assert_eq!(d.relationship_counts.unchanged, 1);
    assert!(d.relationships[0].endpoint_renamed);
    assert_eq!(d.files.len(), 2);
    assert_eq!(d.couplings.len(), 2);
    assert!(d.couplings.iter().all(|c| c.changed));
    assert_eq!(
        d.areas
            .iter()
            .find(|a| a.area_id == "src/y")
            .unwrap()
            .members_entered
            .len(),
        1
    );
}

#[test]
fn ambiguous_rename_and_same_path_collisions_do_not_merge_identities() {
    let b = snapshot(&["a.ts", "b.ts"], &[]);
    let t = snapshot(&["b.ts", "c.ts"], &[]);
    let d = compare_architecture(
        Some(&b),
        &t,
        &[
            ("a.ts".into(), "c.ts".into()),
            ("b.ts".into(), "c.ts".into()),
        ],
    );
    assert_eq!(d.rejected_rename_candidates, 2);
    assert_eq!(d.files.len(), 3);
    let d = compare_architecture(Some(&b), &t, &[("a.ts".into(), "b.ts".into())]);
    assert_eq!(d.rejected_rename_candidates, 1);
    assert!(d.files.iter().any(
        |f| f.base_path.as_deref() == Some("b.ts") && f.target_path.as_deref() == Some("b.ts")
    ));
}

#[test]
fn absent_edge_under_partial_analysis_is_explicitly_uncertain() {
    let b = snapshot(&["a.ts", "b.ts"], &[("a.ts", "b.ts")]);
    let mut t = snapshot(&["a.ts", "b.ts"], &[]);
    t.nodes[0].analysis_status = NodeAnalysisStatus::PartiallyAnalyzed;
    let d = compare_architecture(Some(&b), &t, &[]);
    assert_eq!(d.relationship_counts.removed, 1);
    assert_eq!(d.relationship_counts.uncertain, 1);
    let t = snapshot(&["b.ts"], &[]);
    let d = compare_architecture(Some(&b), &t, &[]);
    assert_eq!(d.relationship_counts.uncertain, 0, "tree deletion is known");
}

#[test]
fn equal_count_changed_area_composition_is_detected() {
    let b = snapshot(
        &["src/a/a.ts", "src/b/b.ts", "src/b/c.ts"],
        &[("src/a/a.ts", "src/b/b.ts")],
    );
    let t = snapshot(
        &["src/a/a.ts", "src/b/b.ts", "src/b/c.ts"],
        &[("src/a/a.ts", "src/b/c.ts")],
    );
    let d = compare_architecture(Some(&b), &t, &[]);
    assert!(d.couplings[0].changed);
    assert_eq!(d.couplings[0].base_relationships.len(), 1);
    assert_eq!(d.couplings[0].target_relationships.len(), 1);
    assert!(d.areas.iter().all(|a| a.changed));
}

#[test]
fn cycles_split_merge_change_and_root_empty_are_separate_per_side() {
    let paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
    let b = snapshot(
        &paths,
        &[
            ("a.ts", "b.ts"),
            ("b.ts", "a.ts"),
            ("c.ts", "d.ts"),
            ("d.ts", "c.ts"),
            ("b.ts", "c.ts"),
            ("d.ts", "a.ts"),
        ],
    );
    let t = snapshot(
        &paths,
        &[
            ("a.ts", "b.ts"),
            ("b.ts", "a.ts"),
            ("c.ts", "d.ts"),
            ("d.ts", "c.ts"),
        ],
    );
    assert_eq!(
        compare_architecture(Some(&b), &t, &[]).cycles[0].status,
        "split"
    );
    assert_eq!(
        compare_architecture(Some(&t), &b, &[]).cycles[0].status,
        "merged"
    );
    let d = compare_architecture(None, &b, &[]);
    assert_eq!(d.cycles[0].status, "introduced");
    assert!(d.cycles[0].base_cycles.is_empty());
    assert_eq!(d.relationship_counts.added, 6);
    assert_eq!(d.base_coverage.total_discovered, 0);
    let d = compare_architecture(Some(&b), &b, &[]);
    assert_eq!(d.relationship_counts.unchanged, 6);
    assert_eq!(d.cycles[0].status, "retained");
    assert!(d.areas.iter().all(|a| !a.changed));
}

#[test]
fn output_deterministic_under_input_reordering() {
    let b = snapshot(
        &["a.ts", "b.ts", "c.ts"],
        &[("a.ts", "b.ts"), ("b.ts", "a.ts")],
    );
    let t = snapshot(
        &["a.ts", "b.ts", "c.ts"],
        &[("a.ts", "b.ts"), ("a.ts", "c.ts")],
    );
    let expected = compare_architecture(Some(&b), &t, &[]);
    let mut b = b;
    let mut t = t;
    b.nodes.reverse();
    b.edges.reverse();
    t.nodes.reverse();
    t.edges.reverse();
    assert_eq!(expected, compare_architecture(Some(&b), &t, &[]));
}

#[test]
fn cycle_continuity_uses_connectivity_not_specifier_or_line_churn() {
    let b = snapshot(&["a.ts", "b.ts"], &[("a.ts", "b.ts"), ("b.ts", "a.ts")]);
    let mut t = b.clone();
    t.edges[0].evidence[0].import_specifier = "@alias/b".into();
    let d = compare_architecture(Some(&b), &t, &[]);
    assert_eq!(d.relationship_counts.changed, 1);
    assert!(!d.relationships[0].location_changed);
    assert_eq!(d.cycles[0].status, "retained");
}
