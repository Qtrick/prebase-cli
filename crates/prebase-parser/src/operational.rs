use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use prebase_core::graph::CanonicalGraph;
use prebase_core::model::{
    AnalysisIssue, DependencyEdge, InlineTestFact, OperationalCoverageSummary, OperationalEvidence,
    OperationalRelationCategory, PackageScriptFact, ResolutionStatus, ServiceOrderFact,
    WorkflowJobFact,
};
use prebase_core::RepoContentSource;
use serde_json::Value;

use crate::ast::ParsedFileFacts;
use crate::yaml_safe::{parse_yaml_safe, YamlNode};

const MAX_OP_BYTES: u64 = 512 * 1024;
const MAX_STATEMENTS_PER_STEP: usize = 64;

pub struct OperationalInputs<'a> {
    pub source: &'a dyn RepoContentSource,
    pub known_files: &'a HashSet<String>,
    pub package_manifests: &'a BTreeMap<String, Value>,
    pub cargo_manifests: &'a BTreeMap<String, toml::Value>,
    pub all_file_facts: &'a BTreeMap<String, (String, ParsedFileFacts)>,
    pub source_edges: &'a [DependencyEdge],
}

fn read_bounded_op_text(source: &dyn RepoContentSource, rel_path: &str) -> Option<String> {
    source.read_file_to_string(rel_path, MAX_OP_BYTES).ok()
}

fn resolve_repo_path(base_dir: &str, rel: &str, known_files: &HashSet<String>) -> Option<String> {
    let trimmed = rel.trim().trim_matches('"').trim_matches('\'');
    let bytes = trimmed.as_bytes();
    let has_drive_prefix = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || has_drive_prefix
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.contains('$')
        || trimmed.contains('*')
    {
        return None;
    }
    let joined = if base_dir.is_empty() || base_dir == "." {
        PathBuf::from(trimmed)
    } else {
        Path::new(base_dir).join(trimmed)
    };
    let mut parts: Vec<String> = Vec::new();
    for comp in joined.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().to_string()),
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop()?;
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    let candidate = parts.join("/");
    if known_files.contains(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

fn is_conventional_test_path(file_id: &str) -> bool {
    let lower = file_id.to_ascii_lowercase();
    let filename = lower.rsplit('/').next().unwrap_or(&lower);
    lower.contains("/__tests__/")
        || lower.starts_with("__tests__/")
        || lower.contains("/tests/")
        || lower.starts_with("tests/")
        || filename.contains(".test.")
        || filename.contains(".spec.")
        || filename.starts_with("test_")
        || filename.ends_with("_test.py")
        || filename.ends_with("_test.rs")
}

fn split_shell_statements(raw: &str) -> Vec<String> {
    let mut stmts = Vec::new();
    let mut curr = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if stmts.len() >= MAX_STATEMENTS_PER_STEP {
            break;
        }
        match c {
            '\\' if !in_single => {
                if let Some(&next) = chars.peek() {
                    if next == '\n' {
                        chars.next();
                        curr.push(' ');
                        continue;
                    }
                }
                curr.push(c);
            }
            '\'' if !in_double => {
                in_single = !in_single;
                curr.push(c);
            }
            '"' if !in_single => {
                in_double = !in_double;
                curr.push(c);
            }
            '\n' | ';' if !in_single && !in_double => {
                let t = curr.trim();
                if !t.is_empty() {
                    stmts.push(t.to_string());
                }
                curr.clear();
            }
            '&' if !in_single && !in_double && chars.peek() == Some(&'&') => {
                chars.next();
                let t = curr.trim();
                if !t.is_empty() {
                    stmts.push(t.to_string());
                }
                curr.clear();
            }
            '|' if !in_single && !in_double && chars.peek() == Some(&'|') => {
                chars.next();
                let t = curr.trim();
                if !t.is_empty() {
                    stmts.push(t.to_string());
                }
                curr.clear();
            }
            _ => curr.push(c),
        }
    }
    let t = curr.trim();
    if !t.is_empty() && stmts.len() < MAX_STATEMENTS_PER_STEP {
        stmts.push(t.to_string());
    }
    stmts
}

fn tokenize_simple_command(stmt: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut curr = String::new();
    let mut in_single = false;
    let mut in_double = false;
    for c in stmt.chars() {
        match c {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            c if c.is_whitespace() && !in_single && !in_double => {
                if !curr.is_empty() {
                    tokens.push(std::mem::take(&mut curr));
                }
            }
            _ => curr.push(c),
        }
    }
    if !curr.is_empty() {
        tokens.push(curr);
    }
    tokens
}

fn is_unsafe_or_dynamic_token(tok: &str) -> bool {
    tok.contains('$') || tok.contains('`') || tok.contains("${{")
}

#[allow(clippy::too_many_arguments)]
fn analyze_literal_command(
    owner_file: &str,
    stmt: &str,
    base_dir: &str,
    job_id: Option<&str>,
    step_id: Option<&str>,
    conditional: bool,
    line: Option<usize>,
    known_files: &HashSet<String>,
    cargo_crate_map: &HashMap<String, String>,
    graph: &mut CanonicalGraph,
    summary: &mut OperationalCoverageSummary,
) {
    let trimmed = stmt.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return;
    }
    let tokens = tokenize_simple_command(trimmed);
    if tokens.is_empty() {
        return;
    }
    // Strip leading env assignments like PREBASE_BIN=...
    let mut idx = 0usize;
    while idx < tokens.len()
        && tokens[idx].contains('=')
        && !tokens[idx].starts_with('-')
        && tokens[idx].split('=').next().is_some_and(|k| {
            !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
    {
        idx += 1;
    }
    if idx >= tokens.len() {
        return;
    }
    let cmd = tokens[idx].as_str();
    let args = &tokens[idx + 1..];
    if matches!(
        cmd,
        "echo" | "printf" | "cd" | "export" | "set" | "if" | "fi" | "for" | "done" | "exit"
    ) {
        return;
    }
    if is_unsafe_or_dynamic_token(cmd) {
        summary.unresolved_operational_links += 1;
        return;
    }

    let wd_opt = if base_dir.is_empty() {
        None
    } else {
        Some(base_dir.to_string())
    };

    // 1. Direct local shell script: ./scripts/check.sh or bash/sh scripts/check.sh
    if cmd.starts_with("./") || cmd.ends_with(".sh") {
        if let Some(target) = resolve_repo_path(base_dir, cmd, known_files) {
            graph.add_operational_evidence_or_edge(
                owner_file,
                &target,
                OperationalEvidence {
                    origin_file_id: owner_file.to_string(),
                    mechanism: "literal_script_invocation".to_string(),
                    role_or_suite: Some("script".to_string()),
                    job_id: job_id.map(str::to_string),
                    step_id: step_id.map(str::to_string),
                    target_literal: cmd.to_string(),
                    working_directory: wd_opt,
                    conditional,
                    is_type_only: false,
                    line,
                    column: None,
                    status_label: "resolved".to_string(),
                    supporting_witnesses: Vec::new(),
                },
                OperationalRelationCategory::CheckInvocation,
                ResolutionStatus::ResolvedInternal,
            );
            summary.check_invocation_links += 1;
            summary.operational_occurrences += 1;
        }
        return;
    }
    if matches!(cmd, "bash" | "sh") {
        if let Some(script_arg) = args.iter().find(|a| !a.starts_with('-')) {
            if let Some(target) = resolve_repo_path(base_dir, script_arg, known_files) {
                graph.add_operational_evidence_or_edge(
                    owner_file,
                    &target,
                    OperationalEvidence {
                        origin_file_id: owner_file.to_string(),
                        mechanism: "shell_script_invocation".to_string(),
                        role_or_suite: Some("script".to_string()),
                        job_id: job_id.map(str::to_string),
                        step_id: step_id.map(str::to_string),
                        target_literal: format!("{cmd} {script_arg}"),
                        working_directory: wd_opt,
                        conditional,
                        is_type_only: false,
                        line,
                        column: None,
                        status_label: "resolved".to_string(),
                        supporting_witnesses: Vec::new(),
                    },
                    OperationalRelationCategory::CheckInvocation,
                    ResolutionStatus::ResolvedInternal,
                );
                summary.check_invocation_links += 1;
                summary.operational_occurrences += 1;
            }
        }
        return;
    }

    // 2. Python script or pytest: python3 scripts/foo.py or python -m pytest tests/test_a.py
    if matches!(cmd, "python" | "python3") {
        if args.iter().any(|a| a == "-c") {
            return;
        }
        let mut i = 0usize;
        while i < args.len() {
            let a = args[i].as_str();
            if a == "-m" {
                i += 2; // skip module name
                continue;
            }
            if !a.starts_with('-') && !is_unsafe_or_dynamic_token(a) {
                if let Some(target) = resolve_repo_path(base_dir, a, known_files) {
                    graph.add_operational_evidence_or_edge(
                        owner_file,
                        &target,
                        OperationalEvidence {
                            origin_file_id: owner_file.to_string(),
                            mechanism: "python_check_invocation".to_string(),
                            role_or_suite: Some("python_verifier".to_string()),
                            job_id: job_id.map(str::to_string),
                            step_id: step_id.map(str::to_string),
                            target_literal: format!("{cmd} {a}"),
                            working_directory: wd_opt.clone(),
                            conditional,
                            is_type_only: false,
                            line,
                            column: None,
                            status_label: "resolved".to_string(),
                            supporting_witnesses: Vec::new(),
                        },
                        OperationalRelationCategory::CheckInvocation,
                        ResolutionStatus::ResolvedInternal,
                    );
                    summary.check_invocation_links += 1;
                    summary.operational_occurrences += 1;
                }
                break;
            }
            i += 1;
        }
        return;
    }

    // 3. npm [--prefix dir] test | run <script>
    if cmd == "npm" {
        let mut prefix_dir = base_dir.to_string();
        let mut subcmd: Option<&str> = None;
        let mut script_name: Option<&str> = None;
        let mut i = 0usize;
        while i < args.len() {
            let a = args[i].as_str();
            if a == "--prefix" && i + 1 < args.len() {
                prefix_dir = if base_dir.is_empty() {
                    args[i + 1].clone()
                } else {
                    format!("{base_dir}/{}", args[i + 1])
                };
                i += 2;
                continue;
            }
            if !a.starts_with('-') {
                if subcmd.is_none() {
                    subcmd = Some(a);
                } else if subcmd == Some("run") && script_name.is_none() {
                    script_name = Some(a);
                }
            }
            i += 1;
        }
        if matches!(subcmd, Some("test" | "run")) {
            let pkg_rel = if prefix_dir.is_empty() || prefix_dir == "." {
                "package.json".to_string()
            } else {
                format!("{}/package.json", prefix_dir.trim_end_matches('/'))
            };
            if let Some(target) = resolve_repo_path("", &pkg_rel, known_files) {
                let label = script_name
                    .map(|s| format!("npm run {s}"))
                    .unwrap_or_else(|| "npm test".to_string());
                graph.add_operational_evidence_or_edge(
                    owner_file,
                    &target,
                    OperationalEvidence {
                        origin_file_id: owner_file.to_string(),
                        mechanism: "npm_script_invocation".to_string(),
                        role_or_suite: Some("package_script".to_string()),
                        job_id: job_id.map(str::to_string),
                        step_id: step_id.map(str::to_string),
                        target_literal: label,
                        working_directory: Some(if prefix_dir.is_empty() {
                            ".".to_string()
                        } else {
                            prefix_dir
                        }),
                        conditional,
                        is_type_only: false,
                        line,
                        column: None,
                        status_label: "resolved".to_string(),
                        supporting_witnesses: Vec::new(),
                    },
                    OperationalRelationCategory::CheckInvocation,
                    ResolutionStatus::ResolvedInternal,
                );
                summary.check_invocation_links += 1;
                summary.operational_occurrences += 1;
            }
        }
        return;
    }

    // 4. cargo test | clippy | fmt | check | build [-p crate]
    if cmd == "cargo" {
        if let Some(sub) = args.first().map(String::as_str) {
            if matches!(sub, "test" | "clippy" | "fmt" | "check" | "build") {
                let mut pkg_name: Option<&str> = None;
                let mut i = 1usize;
                while i < args.len() {
                    if (args[i] == "-p" || args[i] == "--package") && i + 1 < args.len() {
                        pkg_name = Some(args[i + 1].as_str());
                        break;
                    }
                    i += 1;
                }
                let target_manifest = pkg_name
                    .and_then(|p| cargo_crate_map.get(p).cloned())
                    .or_else(|| resolve_repo_path(base_dir, "Cargo.toml", known_files));
                if let Some(target) = target_manifest {
                    graph.add_operational_evidence_or_edge(
                        owner_file,
                        &target,
                        OperationalEvidence {
                            origin_file_id: owner_file.to_string(),
                            mechanism: "cargo_command_invocation".to_string(),
                            role_or_suite: Some(format!("cargo_{sub}")),
                            job_id: job_id.map(str::to_string),
                            step_id: step_id.map(str::to_string),
                            target_literal: format!("cargo {sub}"),
                            working_directory: wd_opt,
                            conditional,
                            is_type_only: false,
                            line,
                            column: None,
                            status_label: "broad_suite".to_string(),
                            supporting_witnesses: Vec::new(),
                        },
                        OperationalRelationCategory::CheckInvocation,
                        ResolutionStatus::ResolvedInternal,
                    );
                    summary.check_invocation_links += 1;
                    summary.operational_occurrences += 1;
                }
            }
        }
    }
}

pub fn extract_operational_relationships(
    inputs: &OperationalInputs<'_>,
    graph: &mut CanonicalGraph,
    _issues: &mut Vec<AnalysisIssue>,
) -> OperationalCoverageSummary {
    let mut summary = OperationalCoverageSummary::default();

    // Build package name -> Cargo.toml map for `-p <pkg>` resolution
    let mut cargo_crate_map: HashMap<String, String> = HashMap::new();
    for (manifest, val) in inputs.cargo_manifests {
        if let Some(pkg) = val.get("package").and_then(|p| p.as_table()) {
            if let Some(name) = pkg.get("name").and_then(|n| n.as_str()) {
                cargo_crate_map.insert(name.to_string(), manifest.clone());
            }
        }
    }

    // 1. Inline tests and TestReference edges from verified test contexts
    let mut verified_test_files: HashMap<String, String> = HashMap::new();
    for (file_id, (lang, facts)) in inputs.all_file_facts {
        for it in &facts.inline_tests {
            graph.add_inline_test(InlineTestFact {
                file_id: file_id.clone(),
                name: it.name.clone(),
                kind: it.kind.clone(),
                line: it.line,
                column: it.column,
            });
            summary.inline_test_facts += 1;
        }
        let is_test_ctx = is_conventional_test_path(file_id)
            && (facts.has_test_framework_import
                || !facts.inline_tests.is_empty()
                || lang == "rust"
                || lang == "python");
        if is_test_ctx {
            summary.test_files_examined += 1;
            verified_test_files.insert(file_id.clone(), lang.clone());
        }
    }

    for edge in inputs.source_edges {
        if edge.resolution_status != ResolutionStatus::ResolvedInternal {
            continue;
        }
        if let Some(lang) = verified_test_files.get(&edge.source_file_id) {
            let mech = format!("{lang}_test_import");
            for ev in &edge.evidence {
                graph.add_operational_evidence_or_edge(
                    &edge.source_file_id,
                    &edge.target_file_id,
                    OperationalEvidence {
                        origin_file_id: edge.source_file_id.clone(),
                        mechanism: mech.clone(),
                        role_or_suite: Some("static_test_reference".to_string()),
                        job_id: None,
                        step_id: None,
                        target_literal: ev.import_specifier.clone(),
                        working_directory: None,
                        conditional: false,
                        is_type_only: ev.is_type_only,
                        line: Some(ev.line),
                        column: Some(ev.column),
                        status_label: "resolved".to_string(),
                        supporting_witnesses: Vec::new(),
                    },
                    OperationalRelationCategory::TestReference,
                    ResolutionStatus::ResolvedInternal,
                );
                summary.test_reference_links += 1;
                summary.operational_occurrences += 1;
            }
        }
    }

    // 2. Package scripts (package.json)
    for (pkg_path, val) in inputs.package_manifests {
        if let Some(scripts) = val.get("scripts").and_then(Value::as_object) {
            let pkg_dir = pkg_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
            for (name, cmd_val) in scripts {
                let Some(cmd_str) = cmd_val.as_str() else {
                    continue;
                };
                let is_verif = matches!(
                    name.as_str(),
                    "test" | "typecheck" | "lint" | "check" | "verify"
                ) || name.starts_with("test:");
                let family = cmd_str
                    .split_whitespace()
                    .next()
                    .unwrap_or("script")
                    .to_string();
                let mut targets = Vec::new();
                for stmt in split_shell_statements(cmd_str) {
                    let toks = tokenize_simple_command(&stmt);
                    for t in toks.iter().skip(1) {
                        if !t.starts_with('-') && !is_unsafe_or_dynamic_token(t) {
                            if let Some(res) = resolve_repo_path(pkg_dir, t, inputs.known_files) {
                                targets.push(res.clone());
                                graph.add_operational_evidence_or_edge(
                                    pkg_path,
                                    &res,
                                    OperationalEvidence {
                                        origin_file_id: pkg_path.clone(),
                                        mechanism: "package_script_target".to_string(),
                                        role_or_suite: Some(name.clone()),
                                        job_id: None,
                                        step_id: None,
                                        target_literal: t.clone(),
                                        working_directory: Some(if pkg_dir.is_empty() {
                                            ".".to_string()
                                        } else {
                                            pkg_dir.to_string()
                                        }),
                                        conditional: false,
                                        is_type_only: false,
                                        line: None,
                                        column: None,
                                        status_label: "resolved".to_string(),
                                        supporting_witnesses: Vec::new(),
                                    },
                                    OperationalRelationCategory::CheckInvocation,
                                    ResolutionStatus::ResolvedInternal,
                                );
                                summary.check_invocation_links += 1;
                                summary.operational_occurrences += 1;
                            }
                        }
                    }
                }
                graph.add_package_script(PackageScriptFact {
                    manifest_file_id: pkg_path.clone(),
                    script_name: name.clone(),
                    command_family: family,
                    invoked_targets: targets,
                    is_verification: is_verif,
                });
                summary.package_script_facts += 1;
            }
        }
    }

    // 3. GitHub Actions workflows & local actions + Docker Compose + local shell scripts
    for file_id in inputs.known_files {
        let lower = file_id.to_ascii_lowercase();
        if (lower.starts_with(".github/workflows/")
            && (lower.ends_with(".yml") || lower.ends_with(".yaml")))
            || lower.ends_with("/action.yml")
            || lower.ends_with("/action.yaml")
            || lower == "action.yml"
            || lower == "action.yaml"
        {
            if let Some(text) = read_bounded_op_text(inputs.source, file_id) {
                if let Ok(doc) = parse_yaml_safe(&text) {
                    summary.workflow_files_examined += 1;
                    extract_github_actions_doc(
                        file_id,
                        &doc,
                        inputs.known_files,
                        &cargo_crate_map,
                        graph,
                        &mut summary,
                    );
                }
            }
        } else if (lower.starts_with("docker-compose")
            || lower.starts_with("compose")
            || lower.contains("/docker-compose")
            || lower.contains("/compose"))
            && (lower.ends_with(".yml") || lower.ends_with(".yaml"))
        {
            if let Some(text) = read_bounded_op_text(inputs.source, file_id) {
                if let Ok(doc) = parse_yaml_safe(&text) {
                    summary.operational_configs_examined += 1;
                    extract_compose_doc(file_id, &doc, inputs.known_files, graph, &mut summary);
                }
            }
        } else if lower.ends_with(".sh") {
            if let Some(text) = read_bounded_op_text(inputs.source, file_id) {
                summary.operational_configs_examined += 1;
                for (lidx, line) in text.lines().take(512).enumerate() {
                    for stmt in split_shell_statements(line) {
                        analyze_literal_command(
                            file_id,
                            &stmt,
                            "",
                            None,
                            None,
                            false,
                            Some(lidx + 1),
                            inputs.known_files,
                            &cargo_crate_map,
                            graph,
                            &mut summary,
                        );
                    }
                }
            }
        }
    }

    summary.operational_pairs = graph.operational_edge_count();
    summary
}

fn extract_github_actions_doc(
    file_id: &str,
    doc: &YamlNode,
    known_files: &HashSet<String>,
    cargo_crate_map: &HashMap<String, String>,
    graph: &mut CanonicalGraph,
    summary: &mut OperationalCoverageSummary,
) {
    let wf_default_wd = doc
        .get("defaults")
        .and_then(|d| d.get("run"))
        .and_then(|r| r.get("working-directory"))
        .and_then(YamlNode::as_str)
        .unwrap_or("");

    // Composite action support (`runs.using: composite` + `runs.steps`)
    if let Some(runs_steps) = doc
        .get("runs")
        .and_then(|r| r.get("steps"))
        .and_then(YamlNode::as_seq)
    {
        let action_dir = file_id.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        for (sidx, step) in runs_steps.iter().enumerate() {
            let step_id = step
                .get("id")
                .and_then(YamlNode::as_str)
                .map(str::to_string);
            let step_cond = step.get("if").is_some();
            if let Some((uloc, uses_val)) = step.get_entry("uses") {
                if let Some(u) = uses_val.as_str() {
                    record_gha_uses(
                        file_id,
                        u,
                        None,
                        step_id.as_deref(),
                        step_cond,
                        uloc.line,
                        known_files,
                        graph,
                        summary,
                    );
                }
            }
            if let Some((rloc, run_val)) = step.get_entry("run") {
                if let Some(run_str) = run_val.as_str() {
                    let wd = step
                        .get("working-directory")
                        .and_then(YamlNode::as_str)
                        .unwrap_or(action_dir);
                    for stmt in split_shell_statements(run_str) {
                        analyze_literal_command(
                            file_id,
                            &stmt,
                            wd,
                            None,
                            step_id.as_deref().or(Some(&format!("step_{}", sidx + 1))),
                            step_cond,
                            Some(rloc.line),
                            known_files,
                            cargo_crate_map,
                            graph,
                            summary,
                        );
                    }
                }
            }
        }
        return;
    }

    let Some(jobs_map) = doc.get("jobs").and_then(YamlNode::as_map) else {
        return;
    };

    for (job_id, job_loc, job_node) in jobs_map {
        let display_name = job_node
            .get("name")
            .and_then(YamlNode::as_str)
            .map(str::to_string);
        let mut needs = Vec::new();
        if let Some(n_node) = job_node.get("needs") {
            if let Some(s) = n_node.as_str() {
                needs.push(s.to_string());
            } else if let Some(seq) = n_node.as_seq() {
                for item in seq {
                    if let Some(s) = item.as_str() {
                        needs.push(s.to_string());
                    }
                }
            }
        }
        let runs_on = job_node
            .get("runs-on")
            .and_then(YamlNode::as_str)
            .map(str::to_string);
        let has_matrix = job_node
            .get("strategy")
            .and_then(|s| s.get("matrix"))
            .is_some();
        let job_cond = job_node.get("if").is_some();
        let job_wd = job_node
            .get("defaults")
            .and_then(|d| d.get("run"))
            .and_then(|r| r.get("working-directory"))
            .and_then(YamlNode::as_str)
            .unwrap_or(wf_default_wd);

        let mut local_uses: Option<String> = None;
        let mut external_uses_count = 0usize;

        if let Some((uloc, uses_val)) = job_node.get_entry("uses") {
            if let Some(u) = uses_val.as_str() {
                if u.starts_with("./") {
                    local_uses = Some(u.to_string());
                } else {
                    external_uses_count += 1;
                }
                record_gha_uses(
                    file_id,
                    u,
                    Some(job_id.as_str()),
                    None,
                    job_cond,
                    uloc.line,
                    known_files,
                    graph,
                    summary,
                );
            }
        }

        let steps = job_node
            .get("steps")
            .and_then(YamlNode::as_seq)
            .unwrap_or(&[]);
        for step in steps {
            let step_id = step.get("id").and_then(YamlNode::as_str);
            let step_cond = job_cond || step.get("if").is_some();
            if let Some((uloc, uses_val)) = step.get_entry("uses") {
                if let Some(u) = uses_val.as_str() {
                    if !u.starts_with("./") {
                        external_uses_count += 1;
                    }
                    record_gha_uses(
                        file_id,
                        u,
                        Some(job_id.as_str()),
                        step_id,
                        step_cond,
                        uloc.line,
                        known_files,
                        graph,
                        summary,
                    );
                }
            }
            if let Some((rloc, run_val)) = step.get_entry("run") {
                if let Some(run_str) = run_val.as_str() {
                    let wd = step
                        .get("working-directory")
                        .and_then(YamlNode::as_str)
                        .unwrap_or(job_wd);
                    for stmt in split_shell_statements(run_str) {
                        analyze_literal_command(
                            file_id,
                            &stmt,
                            wd,
                            Some(job_id.as_str()),
                            step_id,
                            step_cond,
                            Some(rloc.line),
                            known_files,
                            cargo_crate_map,
                            graph,
                            summary,
                        );
                    }
                }
            }
        }

        graph.add_workflow_job(WorkflowJobFact {
            file_id: file_id.to_string(),
            job_id: job_id.clone(),
            display_name,
            needs,
            runs_on,
            has_matrix,
            is_conditional: job_cond,
            local_uses,
            external_uses_count,
            step_count: steps.len(),
            line: Some(job_loc.line),
        });
        summary.workflow_job_facts += 1;
    }
}

#[allow(clippy::too_many_arguments)]
fn record_gha_uses(
    owner_file: &str,
    uses_literal: &str,
    job_id: Option<&str>,
    step_id: Option<&str>,
    conditional: bool,
    line: usize,
    known_files: &HashSet<String>,
    graph: &mut CanonicalGraph,
    summary: &mut OperationalCoverageSummary,
) {
    let trimmed = uses_literal.trim();
    if !trimmed.starts_with("./") {
        summary.external_actions_or_images += 1;
        return;
    }
    let resolved = resolve_repo_path("", trimmed, known_files).or_else(|| {
        let base = trimmed.trim_end_matches('/');
        resolve_repo_path("", &format!("{base}/action.yml"), known_files)
            .or_else(|| resolve_repo_path("", &format!("{base}/action.yaml"), known_files))
    });
    if let Some(target) = resolved {
        graph.add_operational_evidence_or_edge(
            owner_file,
            &target,
            OperationalEvidence {
                origin_file_id: owner_file.to_string(),
                mechanism: if step_id.is_none() && target.contains("/workflows/") {
                    "gha_reusable_workflow".to_string()
                } else {
                    "gha_local_action".to_string()
                },
                role_or_suite: Some("workflow_reuse".to_string()),
                job_id: job_id.map(str::to_string),
                step_id: step_id.map(str::to_string),
                target_literal: trimmed.to_string(),
                working_directory: None,
                conditional,
                is_type_only: false,
                line: Some(line),
                column: None,
                status_label: "resolved".to_string(),
                supporting_witnesses: Vec::new(),
            },
            OperationalRelationCategory::LocalWorkflowReuse,
            ResolutionStatus::ResolvedInternal,
        );
        summary.local_workflow_reuse_links += 1;
        summary.operational_occurrences += 1;
    } else {
        summary.unresolved_operational_links += 1;
    }
}

fn extract_compose_doc(
    file_id: &str,
    doc: &YamlNode,
    known_files: &HashSet<String>,
    graph: &mut CanonicalGraph,
    summary: &mut OperationalCoverageSummary,
) {
    let Some(services) = doc.get("services").and_then(YamlNode::as_map) else {
        return;
    };
    let compose_dir = file_id.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    for (svc_name, svc_loc, svc_node) in services {
        let mut depends_on = Vec::new();
        if let Some(dep_node) = svc_node.get("depends_on") {
            if let Some(seq) = dep_node.as_seq() {
                for item in seq {
                    if let Some(s) = item.as_str() {
                        depends_on.push(s.to_string());
                    }
                }
            } else if let Some(map) = dep_node.as_map() {
                for (k, _, _) in map {
                    depends_on.push(k.clone());
                }
            }
        }
        if svc_node.get("image").is_some() {
            summary.external_actions_or_images += 1;
        }
        let mut build_context: Option<String> = None;
        let mut dockerfile: Option<String> = None;
        if let Some(build_node) = svc_node.get("build") {
            if let Some(ctx_str) = build_node.as_str() {
                build_context = Some(ctx_str.to_string());
                let df_rel = format!("{}/Dockerfile", ctx_str.trim_end_matches('/'));
                if let Some(target) = resolve_repo_path(compose_dir, &df_rel, known_files) {
                    dockerfile = Some(target.clone());
                    graph.add_operational_evidence_or_edge(
                        file_id,
                        &target,
                        OperationalEvidence {
                            origin_file_id: file_id.to_string(),
                            mechanism: "compose_build_dockerfile".to_string(),
                            role_or_suite: Some(svc_name.clone()),
                            job_id: None,
                            step_id: None,
                            target_literal: df_rel,
                            working_directory: None,
                            conditional: false,
                            is_type_only: false,
                            line: Some(svc_loc.line),
                            column: None,
                            status_label: "resolved".to_string(),
                            supporting_witnesses: Vec::new(),
                        },
                        OperationalRelationCategory::LocalOperationalReference,
                        ResolutionStatus::ResolvedInternal,
                    );
                    summary.local_operational_links += 1;
                    summary.operational_occurrences += 1;
                }
            } else if build_node.as_map().is_some() {
                let ctx_str = build_node
                    .get("context")
                    .and_then(YamlNode::as_str)
                    .unwrap_or(".");
                build_context = Some(ctx_str.to_string());
                let df_name = build_node
                    .get("dockerfile")
                    .and_then(YamlNode::as_str)
                    .unwrap_or("Dockerfile");
                let combined_df = if ctx_str == "." {
                    df_name.to_string()
                } else {
                    format!("{}/{}", ctx_str.trim_end_matches('/'), df_name)
                };
                if let Some(target) = resolve_repo_path(compose_dir, &combined_df, known_files) {
                    dockerfile = Some(target.clone());
                    graph.add_operational_evidence_or_edge(
                        file_id,
                        &target,
                        OperationalEvidence {
                            origin_file_id: file_id.to_string(),
                            mechanism: "compose_build_dockerfile".to_string(),
                            role_or_suite: Some(svc_name.clone()),
                            job_id: None,
                            step_id: None,
                            target_literal: combined_df,
                            working_directory: None,
                            conditional: false,
                            is_type_only: false,
                            line: Some(svc_loc.line),
                            column: None,
                            status_label: "resolved".to_string(),
                            supporting_witnesses: Vec::new(),
                        },
                        OperationalRelationCategory::LocalOperationalReference,
                        ResolutionStatus::ResolvedInternal,
                    );
                    summary.local_operational_links += 1;
                    summary.operational_occurrences += 1;
                }
            }
        }
        graph.add_service_order(ServiceOrderFact {
            file_id: file_id.to_string(),
            service_name: svc_name.clone(),
            depends_on,
            build_context,
            dockerfile,
            line: Some(svc_loc.line),
        });
        summary.service_order_facts += 1;
    }
}
