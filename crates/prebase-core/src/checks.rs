use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet, VecDeque};

use crate::index::GraphIndex;
use crate::model::{InlineTestFact, OperationalRelationCategory, PathDirection, RelationshipScope};

pub const CHECKS_SCHEMA_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChecksQueryMeta {
    pub file: String,
    pub depth: usize,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChecksSnapshotMeta {
    pub kind: String,
    pub revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChecksCoverageMeta {
    pub operational_available: bool,
    pub partial: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectTestReference {
    pub test_file: String,
    pub classification: String,
    pub mechanism: String,
    pub is_type_only: bool,
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PossibleTestImpact {
    pub test_file: String,
    pub classification: String,
    pub depth: usize,
    pub path: Vec<String>,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckInvocationRecord {
    pub owner_file: String,
    pub target_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    pub relationship: String,
    pub conditional: bool,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuggestedCheckCommand {
    pub argv: Vec<String>,
    pub working_directory: String,
    pub classification: String,
    pub reason: String,
    pub evidence_ids: Vec<String>,
    pub executed: bool,
    pub review_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TruncationInfo {
    pub truncated: bool,
    pub total_direct: usize,
    pub total_possible_impact: usize,
    pub total_invocations: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelatedChecksResponse {
    pub schema_version: String,
    pub query: ChecksQueryMeta,
    pub snapshot: ChecksSnapshotMeta,
    pub coverage: ChecksCoverageMeta,
    pub inline_tests: Vec<InlineTestFact>,
    pub direct_references: Vec<DirectTestReference>,
    pub possible_impact: Vec<PossibleTestImpact>,
    pub check_invocations: Vec<CheckInvocationRecord>,
    pub suggested_commands: Vec<SuggestedCheckCommand>,
    pub truncation: TruncationInfo,
    pub limitations: Vec<String>,
}

fn is_test_ref_evidence(ev: &crate::model::OperationalEvidence) -> bool {
    ev.mechanism.contains("test")
        || ev
            .role_or_suite
            .as_deref()
            .is_some_and(|r| r.contains("test"))
}

pub fn query_related_checks(
    index: &GraphIndex,
    snapshot_kind: &str,
    file_id: &str,
    depth: usize,
    limit: usize,
) -> Option<RelatedChecksResponse> {
    let _node = index.get_file(file_id)?;
    let bounded_depth = depth.clamp(1, 6);
    let bounded_limit = limit.clamp(1, 100);

    let inline_tests = index.inline_tests_for_file(file_id);
    let mut direct_references = Vec::new();
    let mut direct_test_files: BTreeSet<String> = BTreeSet::new();

    for oedge in index.get_operational_incoming_edges(file_id) {
        let matching_ev: Vec<_> = oedge
            .evidence
            .iter()
            .filter(|e| is_test_ref_evidence(e))
            .collect();
        if oedge.category == OperationalRelationCategory::TestReference || !matching_ev.is_empty() {
            direct_test_files.insert(oedge.source_file_id.clone());
            let first_ev = matching_ev
                .first()
                .copied()
                .or_else(|| oedge.evidence.first());
            let ev_pool = if matching_ev.is_empty() {
                oedge.evidence.iter().collect::<Vec<_>>()
            } else {
                matching_ev
            };
            let all_type_only = !ev_pool.is_empty() && ev_pool.iter().all(|e| e.is_type_only);
            direct_references.push(DirectTestReference {
                test_file: oedge.source_file_id.clone(),
                classification: if all_type_only {
                    "type_only_test_reference".to_string()
                } else {
                    "static_test_reference".to_string()
                },
                mechanism: first_ev
                    .map(|e| e.mechanism.clone())
                    .unwrap_or_else(|| "test_import".to_string()),
                is_type_only: all_type_only,
                evidence_ids: vec![oedge.id.clone()],
                line: first_ev.and_then(|e| e.line),
                column: first_ev.and_then(|e| e.column),
            });
        }
    }
    direct_references.sort_by(|a, b| a.test_file.cmp(&b.test_file));

    // Bounded reverse BFS over source dependencies to find indirect tests using predecessor map
    const MAX_BFS_VISITED: usize = 2000;
    let mut possible_impact = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();
    let mut predecessor: std::collections::HashMap<String, (String, String)> =
        std::collections::HashMap::new();
    let mut traversal_cap_reached = false;
    visited.insert(file_id.to_string());
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((file_id.to_string(), 0));

    while let Some((curr, d)) = queue.pop_front() {
        if d >= bounded_depth {
            continue;
        }
        if curr != file_id {
            for oedge in index.get_operational_incoming_edges(&curr) {
                let has_test_ref = oedge.category == OperationalRelationCategory::TestReference
                    || oedge.evidence.iter().any(is_test_ref_evidence);
                if has_test_ref && !direct_test_files.contains(&oedge.source_file_id) {
                    // Reconstruct shortest witness path and collect traversed source edge IDs
                    let mut chain_nodes = vec![oedge.source_file_id.clone(), curr.clone()];
                    let mut ev_ids = vec![oedge.id.clone()];
                    let mut cursor = curr.clone();
                    while let Some((prev, edge_id)) = predecessor.get(&cursor) {
                        chain_nodes.push(prev.clone());
                        ev_ids.push(edge_id.clone());
                        if prev == file_id {
                            break;
                        }
                        cursor = prev.clone();
                    }
                    chain_nodes.reverse();
                    ev_ids.reverse();
                    possible_impact.push(PossibleTestImpact {
                        test_file: oedge.source_file_id.clone(),
                        classification: "indirect_reference".to_string(),
                        depth: d + 1,
                        path: chain_nodes,
                        evidence_ids: ev_ids,
                    });
                }
            }
        }
        for hop in index.scoped_neighbors(
            &curr,
            PathDirection::Incoming,
            RelationshipScope::Source,
            true,
        ) {
            if visited.len() >= MAX_BFS_VISITED {
                traversal_cap_reached = true;
                break;
            }
            if visited.insert(hop.source_file_id.clone()) {
                let edge_id = crate::model::DependencyEdge::make_edge_id(
                    &hop.source_file_id,
                    &hop.target_file_id,
                );
                predecessor.insert(hop.source_file_id.clone(), (curr.clone(), edge_id));
                queue.push_back((hop.source_file_id, d + 1));
            }
        }
    }

    possible_impact.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| a.test_file.cmp(&b.test_file))
    });
    let mut seen_impact: HashSet<String> = HashSet::new();
    possible_impact.retain(|p| seen_impact.insert(p.test_file.clone()));

    // Find explicit workflow / script check invocations on the file, its direct/indirect tests, or owning manifests
    let mut relevant_targets: BTreeSet<String> = BTreeSet::new();
    relevant_targets.insert(file_id.to_string());
    for tr in &direct_references {
        relevant_targets.insert(tr.test_file.clone());
    }
    for imp in &possible_impact {
        relevant_targets.insert(imp.test_file.clone());
    }

    // Also include owning Cargo.toml / package.json if file resides under it
    let mut check_invocations = Vec::new();
    let mut suggested_commands = Vec::new();
    let mut seen_cmd_keys: BTreeSet<String> = BTreeSet::new();

    for target in &relevant_targets {
        for oedge in index.get_operational_incoming_edges(target) {
            if matches!(
                oedge.category,
                OperationalRelationCategory::CheckInvocation
                    | OperationalRelationCategory::LocalWorkflowReuse
            ) {
                for ev in &oedge.evidence {
                    check_invocations.push(CheckInvocationRecord {
                        owner_file: oedge.source_file_id.clone(),
                        target_file: oedge.target_file_id.clone(),
                        job_id: ev.job_id.clone(),
                        step_id: ev.step_id.clone(),
                        relationship: format!("{:?}", oedge.category),
                        conditional: ev.conditional,
                        evidence_ids: vec![oedge.id.clone()],
                    });
                    if let Some(cmd) = build_safe_suggested_command(
                        &oedge.source_file_id,
                        &oedge.target_file_id,
                        ev.working_directory.as_deref(),
                        &oedge.id,
                    ) {
                        let key = format!("{}:{}", cmd.working_directory, cmd.argv.join(" "));
                        if seen_cmd_keys.insert(key) {
                            suggested_commands.push(cmd);
                        }
                    }
                }
            }
        }
    }

    // Package-level verification scripts for the owning directory
    let file_dir = file_id.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    for script in index.all_package_scripts() {
        if !script.is_verification {
            continue;
        }
        let manifest_dir = script
            .manifest_file_id
            .rsplit_once('/')
            .map(|(d, _)| d)
            .unwrap_or("");
        if manifest_dir.is_empty()
            || file_dir == manifest_dir
            || file_dir.starts_with(&format!("{manifest_dir}/"))
        {
            if !is_safe_script_name(&script.script_name) {
                continue;
            }
            let argv = if script.script_name == "test" {
                vec!["npm".to_string(), "test".to_string()]
            } else {
                vec![
                    "npm".to_string(),
                    "run".to_string(),
                    script.script_name.clone(),
                ]
            };
            let wd = if manifest_dir.is_empty() {
                ".".to_string()
            } else if is_safe_command_token(manifest_dir) {
                manifest_dir.to_string()
            } else {
                continue;
            };
            let key = format!("{wd}:{}", argv.join(" "));
            if seen_cmd_keys.insert(key) {
                suggested_commands.push(SuggestedCheckCommand {
                    argv,
                    working_directory: wd,
                    classification: "package_suite_candidate".to_string(),
                    reason: format!(
                        "Declared verification script '{}' in {}",
                        script.script_name, script.manifest_file_id
                    ),
                    evidence_ids: vec![script.manifest_file_id.clone()],
                    executed: false,
                    review_required: true,
                });
            }
        }
    }

    let total_direct = direct_references.len();
    let total_possible_impact = possible_impact.len();
    let total_invocations = check_invocations.len();
    let truncated = total_direct > bounded_limit
        || total_possible_impact > bounded_limit
        || total_invocations > bounded_limit
        || suggested_commands.len() > bounded_limit;

    direct_references.truncate(bounded_limit);
    possible_impact.truncate(bounded_limit);
    check_invocations.truncate(bounded_limit);
    suggested_commands.truncate(bounded_limit);

    Some(RelatedChecksResponse {
        schema_version: CHECKS_SCHEMA_VERSION.to_string(),
        query: ChecksQueryMeta {
            file: file_id.to_string(),
            depth: bounded_depth,
            limit: bounded_limit,
        },
        snapshot: ChecksSnapshotMeta {
            kind: snapshot_kind.to_string(),
            revision: index.snapshot_revision(),
        },
        coverage: ChecksCoverageMeta {
            operational_available: index.is_operational_available(),
            partial: truncated || traversal_cap_reached,
        },
        inline_tests,
        direct_references,
        possible_impact,
        check_invocations,
        suggested_commands,
        truncation: TruncationInfo {
            truncated,
            total_direct,
            total_possible_impact,
            total_invocations,
        },
        limitations: {
            let mut lims = vec![
                "Static test and workflow references are not measured runtime coverage or pass/fail outcomes.".to_string(),
                "Review any suggested repository command before running manually.".to_string(),
            ];
            if traversal_cap_reached {
                lims.push("Indirect consumer traversal reached the 2000-file safety cap; possible impact may be partial.".to_string());
            }
            lims
        },
    })
}

fn is_safe_script_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_' | b'.'))
}

fn is_safe_command_token(token: &str) -> bool {
    !token.is_empty()
        && !token.bytes().any(|b| {
            b.is_ascii_control()
                || b.is_ascii_whitespace()
                || matches!(
                    b,
                    b';' | b'&'
                        | b'|'
                        | b'$'
                        | b'`'
                        | b'('
                        | b')'
                        | b'<'
                        | b'>'
                        | b'*'
                        | b'?'
                        | b'{'
                        | b'}'
                        | b'['
                        | b']'
                        | b'!'
                        | b'#'
                        | b'\''
                        | b'"'
                        | b'\\'
                )
        })
}

fn build_safe_suggested_command(
    _owner_file: &str,
    target_file: &str,
    working_directory: Option<&str>,
    edge_id: &str,
) -> Option<SuggestedCheckCommand> {
    if target_file.contains("..")
        || target_file.starts_with('/')
        || !is_safe_command_token(target_file)
    {
        return None;
    }
    let wd = match working_directory {
        Some(w) if !w.is_empty() => {
            if w.contains("..") || w.starts_with('/') || !is_safe_command_token(w) {
                return None;
            }
            w.to_string()
        }
        _ => ".".to_string(),
    };

    if target_file.ends_with(".py") {
        let is_pytest = target_file.contains("test_") || target_file.ends_with("_test.py");
        let argv = if is_pytest {
            vec![
                "python3".to_string(),
                "-m".to_string(),
                "pytest".to_string(),
                target_file.to_string(),
            ]
        } else {
            vec!["python3".to_string(), target_file.to_string()]
        };
        return Some(SuggestedCheckCommand {
            argv,
            working_directory: wd,
            classification: "exact_check_script".to_string(),
            reason: format!("Referenced local Python check '{target_file}'"),
            evidence_ids: vec![edge_id.to_string()],
            executed: false,
            review_required: true,
        });
    }
    if target_file.ends_with(".sh") {
        return Some(SuggestedCheckCommand {
            argv: vec!["bash".to_string(), target_file.to_string()],
            working_directory: wd,
            classification: "exact_check_script".to_string(),
            reason: format!("Referenced local shell script '{target_file}'"),
            evidence_ids: vec![edge_id.to_string()],
            executed: false,
            review_required: true,
        });
    }
    None
}
