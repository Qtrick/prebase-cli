use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use prebase_core::graph::CanonicalGraph;
use prebase_core::model::{
    AnalysisIssue, DeclaredCoverageSummary, DeclaredEvidence, DeclaredRelationCategory,
    ResolutionStatus, WorkspaceMembership,
};
use prebase_core::safe_reader::is_safe_relative_path;
use prebase_core::scanner::RepositoryScanner;

use crate::ast::{ParsedArtifactSignalKind, ParsedFileFacts};
use crate::resolver::ImportResolver;
use crate::tsconfig::clean_jsonc;

const MAX_CONFIG_FILE_BYTES: usize = 256 * 1024;
const MAX_WORKSPACE_MEMBERS_PER_ROOT: usize = 256;
const MAX_TSCONFIG_FILES_ENTRIES: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeclaredPathOutcome {
    Resolved(String),
    Missing(String),
    ExcludedOrGenerated(String),
    External(String),
    Unsafe(String),
}

pub fn normalize_repo_path(raw: &str) -> Option<String> {
    let replaced = raw.trim().replace('\\', "/");
    if replaced.is_empty() || replaced.contains('\0') {
        return None;
    }
    if replaced.starts_with('/')
        || replaced.starts_with("//")
        || replaced.contains("://")
        || replaced.contains("%2e%2e")
        || replaced.contains("%2E%2E")
    {
        return None;
    }
    // Reject Windows drive letter (e.g. C:...)
    if replaced.len() >= 2
        && replaced.as_bytes()[0].is_ascii_alphabetic()
        && replaced.as_bytes()[1] == b':'
    {
        return None;
    }

    let mut stack: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            s => {
                if !is_valid_segment(s) {
                    return None;
                }
                stack.push(s);
            }
        }
    }
    Some(stack.join("/"))
}

fn is_valid_segment(seg: &str) -> bool {
    if seg.is_empty() || seg.chars().any(char::is_control) {
        return false;
    }
    let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn resolve_dir_relative_literal(
    base_dir: &str,
    raw_literal: &str,
) -> Result<String, DeclaredPathOutcome> {
    let trimmed = raw_literal.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed.starts_with("data:")
        || trimmed.starts_with("blob:")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with("tel:")
        || trimmed.starts_with("javascript:")
        || trimmed.contains("${")
    {
        return Err(DeclaredPathOutcome::External(trimmed.to_string()));
    }
    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("//")
    {
        return Err(DeclaredPathOutcome::External(trimmed.to_string()));
    }
    if trimmed.starts_with('/')
        || trimmed.contains("://")
        || trimmed.contains('\0')
        || trimmed.contains("%2e%2e")
        || trimmed.contains("%2E%2E")
        || (trimmed.len() >= 2
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':')
    {
        return Err(DeclaredPathOutcome::Unsafe(trimmed.to_string()));
    }

    let cleaned = trimmed.replace('\\', "/");
    let combined = if base_dir.is_empty() {
        cleaned
    } else {
        format!("{base_dir}/{cleaned}")
    };
    let normalized = normalize_repo_path(&combined)
        .ok_or_else(|| DeclaredPathOutcome::Unsafe(trimmed.to_string()))?;
    if !normalized.is_empty() && !is_safe_relative_path(&normalized) {
        return Err(DeclaredPathOutcome::Unsafe(trimmed.to_string()));
    }
    Ok(normalized)
}

pub fn resolve_repo_relative_path(
    origin_file: &str,
    raw_literal: &str,
    known_files: &HashSet<String>,
) -> DeclaredPathOutcome {
    let base_dir = Path::new(origin_file)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();

    // Strip Vite query suffixes like ?url, ?raw, ?worker only after checking safety
    let no_query = raw_literal
        .split('?')
        .next()
        .unwrap_or(raw_literal)
        .split('#')
        .next()
        .unwrap_or(raw_literal);

    let normalized = match resolve_dir_relative_literal(&base_dir, no_query) {
        Ok(n) => n,
        Err(outcome) => return outcome,
    };

    if RepositoryScanner::is_excluded_relative_path(&normalized) {
        return DeclaredPathOutcome::ExcludedOrGenerated(normalized);
    }
    if known_files.contains(&normalized) {
        DeclaredPathOutcome::Resolved(normalized)
    } else {
        DeclaredPathOutcome::Missing(normalized)
    }
}

fn dir_of(path: &str) -> String {
    Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

fn join_dir(dir: &str, child: &str) -> String {
    if dir.is_empty() {
        child.to_string()
    } else {
        format!("{dir}/{child}")
    }
}

fn sanitize_bounded(s: &str, max_len: usize) -> String {
    s.chars()
        .filter(|c| !c.is_control())
        .take(max_len)
        .collect()
}

fn match_bounded_workspace_pattern(
    root_dir: &str,
    pattern: &str,
    manifest_name: &str,
    known_files: &HashSet<String>,
) -> Vec<String> {
    let clean = pattern.trim().trim_start_matches("./").replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') || clean.contains("..") {
        return Vec::new();
    }
    let full_pat = join_dir(root_dir, &clean);
    let mut out = Vec::new();
    if let Some(prefix) = full_pat.strip_suffix("/*") {
        let prefix_slash = if prefix.is_empty() {
            String::new()
        } else {
            format!("{prefix}/")
        };
        for kf in known_files {
            if let Some(rest) = kf.strip_prefix(&prefix_slash) {
                if let Some((_dir, file)) = rest.split_once('/') {
                    if file == manifest_name && !_dir.contains('/') {
                        out.push(kf.clone());
                    }
                }
            }
        }
    } else if let Some(prefix) = full_pat.strip_suffix("/**") {
        let prefix_slash = if prefix.is_empty() {
            String::new()
        } else {
            format!("{prefix}/")
        };
        for kf in known_files {
            if kf.starts_with(&prefix_slash) && kf.ends_with(&format!("/{manifest_name}")) {
                out.push(kf.clone());
            }
        }
    } else {
        let cand = join_dir(&full_pat, manifest_name);
        if known_files.contains(&cand) {
            out.push(cand);
        }
    }
    out.sort();
    out.truncate(MAX_WORKSPACE_MEMBERS_PER_ROOT);
    out
}

pub struct DeclaredInputs<'a> {
    pub known_files: &'a HashSet<String>,
    pub cargo_manifests: &'a BTreeMap<String, toml::Value>,
    pub package_manifests: &'a BTreeMap<String, serde_json::Value>,
    pub tsconfig_files: &'a BTreeMap<String, String>,
    pub pyproject_manifests: &'a BTreeMap<String, toml::Value>,
    pub requirements_files: &'a BTreeMap<String, String>,
    pub html_css_files: &'a BTreeMap<String, (String, String)>, // path -> (ext, content)
    pub all_file_facts: &'a BTreeMap<String, (String, ParsedFileFacts)>,
    pub resolver: &'a ImportResolver,
}

pub fn extract_declared_relationships(
    inputs: &DeclaredInputs<'_>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
) -> DeclaredCoverageSummary {
    let mut summary = DeclaredCoverageSummary::default();

    process_cargo_manifests(inputs, graph, issues, &mut summary);
    process_package_manifests(inputs, graph, issues, &mut summary);
    process_tsconfig_files(inputs, graph, issues, &mut summary);
    process_python_packaging(inputs, graph, issues, &mut summary);
    process_html_css_resources(inputs, graph, issues, &mut summary);
    process_ast_resources_and_bridge(inputs, graph, issues, &mut summary);

    summary.declared_pairs = graph.declared_edge_count();
    summary
}

// ============================================================================
// 1. Cargo Manifests & Workspaces
// ============================================================================

#[derive(Debug, Clone)]
struct CargoWorkspaceDepSpec {
    root_manifest: String,
    path: Option<String>,
    package_rename: Option<String>,
}

fn process_cargo_manifests(
    inputs: &DeclaredInputs<'_>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    // Index package names per Cargo.toml
    let mut pkg_name_by_manifest: HashMap<String, String> = HashMap::new();
    let mut workspace_deps_by_root: HashMap<String, HashMap<String, CargoWorkspaceDepSpec>> =
        HashMap::new();
    let mut workspace_roots: Vec<(String, String, Vec<String>)> = Vec::new(); // (root_manifest, root_dir, members)

    for (manifest_path, val) in inputs.cargo_manifests {
        summary.manifests_examined += 1;
        if let Some(pkg_name) = val
            .get("package")
            .and_then(|p| p.get("name"))
            .and_then(|n| n.as_str())
        {
            pkg_name_by_manifest.insert(manifest_path.clone(), pkg_name.to_string());
        }

        if let Some(ws) = val.get("workspace") {
            let root_dir = dir_of(manifest_path);
            let mut excludes: HashSet<String> = HashSet::new();
            if let Some(exc_arr) = ws.get("exclude").and_then(|e| e.as_array()) {
                for item in exc_arr {
                    if let Some(pat) = item.as_str() {
                        for m in match_bounded_workspace_pattern(
                            &root_dir,
                            pat,
                            "Cargo.toml",
                            inputs.known_files,
                        ) {
                            excludes.insert(m);
                        }
                    }
                }
            }
            let mut members = Vec::new();
            if let Some(mem_arr) = ws.get("members").and_then(|m| m.as_array()) {
                for item in mem_arr {
                    if let Some(pat) = item.as_str() {
                        for m in match_bounded_workspace_pattern(
                            &root_dir,
                            pat,
                            "Cargo.toml",
                            inputs.known_files,
                        ) {
                            if !excludes.contains(&m) {
                                graph.add_workspace_membership(WorkspaceMembership {
                                    root_file_id: manifest_path.clone(),
                                    member_file_id: m.clone(),
                                    ecosystem: "cargo".to_string(),
                                    label: format!("workspace.members ({pat})"),
                                });
                                summary.workspace_memberships += 1;
                                members.push(m);
                            }
                        }
                    }
                }
            }
            workspace_roots.push((manifest_path.clone(), root_dir.clone(), members));

            if let Some(ws_deps) = ws.get("dependencies").and_then(|d| d.as_table()) {
                let mut dep_map = HashMap::new();
                for (dep_key, dep_val) in ws_deps {
                    let path = dep_val
                        .get("path")
                        .and_then(|p| p.as_str())
                        .map(|s| s.to_string());
                    let package_rename = dep_val
                        .get("package")
                        .and_then(|p| p.as_str())
                        .map(|s| s.to_string());
                    dep_map.insert(
                        dep_key.clone(),
                        CargoWorkspaceDepSpec {
                            root_manifest: manifest_path.clone(),
                            path,
                            package_rename,
                        },
                    );
                }
                workspace_deps_by_root.insert(manifest_path.clone(), dep_map);
            }
        }
    }

    let find_enclosing_ws_root = |manifest_path: &str| -> Option<String> {
        // Explicit membership match first, then longest enclosing root dir
        for (root_m, _dir, members) in &workspace_roots {
            if members.iter().any(|m| m == manifest_path) {
                return Some(root_m.clone());
            }
        }
        let m_dir = dir_of(manifest_path);
        workspace_roots
            .iter()
            .filter(|(root_m, r_dir, _)| {
                root_m != manifest_path
                    && (r_dir.is_empty()
                        || m_dir == *r_dir
                        || m_dir.starts_with(&format!("{r_dir}/")))
            })
            .max_by_key(|(_, r_dir, _)| r_dir.len())
            .map(|(root_m, _, _)| root_m.clone())
    };

    for (manifest_path, val) in inputs.cargo_manifests {
        let m_dir = dir_of(manifest_path);

        // Package build / lib / bin targets
        if let Some(pkg) = val.get("package") {
            match pkg.get("build") {
                Some(toml::Value::Boolean(false)) => {}
                Some(toml::Value::String(bpath)) => {
                    record_declared_file_target(
                        manifest_path,
                        bpath,
                        "cargo_package_build",
                        "package.build",
                        DeclaredRelationCategory::BuildInput,
                        "declared",
                        None,
                        Vec::new(),
                        inputs.known_files,
                        graph,
                        issues,
                        summary,
                    );
                }
                _ => {
                    let conv = join_dir(&m_dir, "build.rs");
                    if inputs.known_files.contains(&conv) {
                        graph.add_declared_evidence_or_edge(
                            manifest_path,
                            &conv,
                            DeclaredEvidence {
                                origin_file_id: manifest_path.clone(),
                                mechanism: "cargo_build_convention".to_string(),
                                key_or_specifier: "package.build".to_string(),
                                target_literal: "build.rs".to_string(),
                                line: None,
                                column: None,
                                scope_qualifier: None,
                                status_label: "convention".to_string(),
                                supporting_witnesses: Vec::new(),
                            },
                            DeclaredRelationCategory::BuildInput,
                            ResolutionStatus::ResolvedInternal,
                        );
                        summary.declared_occurrences += 1;
                    }
                }
            }
        }

        if let Some(lib_path) = val
            .get("lib")
            .and_then(|l| l.get("path"))
            .and_then(|p| p.as_str())
        {
            record_declared_file_target(
                manifest_path,
                lib_path,
                "cargo_lib_target",
                "lib.path",
                DeclaredRelationCategory::BuildInput,
                "declared",
                None,
                Vec::new(),
                inputs.known_files,
                graph,
                issues,
                summary,
            );
        }

        if let Some(bins) = val.get("bin").and_then(|b| b.as_array()) {
            for (idx, bin) in bins.iter().enumerate() {
                if let Some(bin_path) = bin.get("path").and_then(|p| p.as_str()) {
                    record_declared_file_target(
                        manifest_path,
                        bin_path,
                        "cargo_bin_target",
                        &format!("bin[{idx}].path"),
                        DeclaredRelationCategory::BuildInput,
                        "declared",
                        None,
                        Vec::new(),
                        inputs.known_files,
                        graph,
                        issues,
                        summary,
                    );
                }
            }
        }

        // Dependency tables
        let mut dep_tables: Vec<(String, String, &toml::map::Map<String, toml::Value>)> =
            Vec::new();
        for (sec, scope) in [
            ("dependencies", "normal"),
            ("dev-dependencies", "dev"),
            ("build-dependencies", "build"),
        ] {
            if let Some(tbl) = val.get(sec).and_then(|v| v.as_table()) {
                dep_tables.push((sec.to_string(), scope.to_string(), tbl));
            }
        }
        if let Some(targets) = val.get("target").and_then(|t| t.as_table()) {
            for (cfg_key, cfg_val) in targets {
                for (sec, scope) in [
                    ("dependencies", "normal"),
                    ("dev-dependencies", "dev"),
                    ("build-dependencies", "build"),
                ] {
                    if let Some(tbl) = cfg_val.get(sec).and_then(|v| v.as_table()) {
                        dep_tables.push((
                            format!("target.{cfg_key}.{sec}"),
                            format!("{scope};target={cfg_key}"),
                            tbl,
                        ));
                    }
                }
            }
        }

        let enclosing_ws = find_enclosing_ws_root(manifest_path);

        for (sec_key, scope_qual, tbl) in dep_tables {
            for (dep_key, dep_val) in tbl {
                let mut rel_path: Option<String> = dep_val
                    .get("path")
                    .and_then(|p| p.as_str())
                    .map(|s| s.to_string());
                let mut anchor_manifest = manifest_path.clone();
                let mut pkg_rename = dep_val
                    .get("package")
                    .and_then(|p| p.as_str())
                    .map(|s| s.to_string());
                let mut witnesses = Vec::new();
                let mut mechanism = "cargo_path".to_string();

                let is_ws = dep_val
                    .get("workspace")
                    .and_then(|w| w.as_bool())
                    .unwrap_or(false);
                if rel_path.is_none() && is_ws {
                    if let Some(ref ws_root) = enclosing_ws {
                        if let Some(ws_dep) = workspace_deps_by_root
                            .get(ws_root)
                            .and_then(|m| m.get(dep_key))
                        {
                            anchor_manifest = ws_dep.root_manifest.clone();
                            rel_path = ws_dep.path.clone();
                            if pkg_rename.is_none() {
                                pkg_rename = ws_dep.package_rename.clone();
                            }
                            mechanism = "cargo_workspace_inherit".to_string();
                            witnesses.push(format!("{ws_root}#workspace.dependencies.{dep_key}"));
                        } else {
                            summary.unresolved_declarations += 1;
                            issues.push(AnalysisIssue {
                                file_path: manifest_path.clone(),
                                issue_kind: "UnresolvedDeclaredTarget".to_string(),
                                message: format!(
                                    "Workspace dependency '{dep_key}' at '{sec_key}.{dep_key}' not found in enclosing workspace root '{ws_root}'"
                                ),
                                line: None,
                                column: None,
                            });
                            continue;
                        }
                    } else if rel_path.is_none() {
                        summary.unresolved_declarations += 1;
                        continue;
                    }
                }

                let Some(path_str) = rel_path else {
                    summary.external_declarations += 1;
                    continue;
                };

                let optional = dep_val
                    .get("optional")
                    .and_then(|o| o.as_bool())
                    .unwrap_or(false);
                let qual_str = if optional {
                    format!("{scope_qual};optional")
                } else {
                    scope_qual.clone()
                };

                let anchor_dir = dir_of(&anchor_manifest);
                let target_dir = match resolve_dir_relative_literal(&anchor_dir, &path_str) {
                    Ok(d) => d,
                    Err(DeclaredPathOutcome::Unsafe(u)) | Err(DeclaredPathOutcome::External(u)) => {
                        summary.unresolved_declarations += 1;
                        issues.push(AnalysisIssue {
                            file_path: manifest_path.clone(),
                            issue_kind: "UnresolvedDeclaredTarget".to_string(),
                            message: format!(
                                "Unsafe or external Cargo path '{u}' at '{sec_key}.{dep_key}'"
                            ),
                            line: None,
                            column: None,
                        });
                        continue;
                    }
                    Err(DeclaredPathOutcome::Missing(m))
                    | Err(DeclaredPathOutcome::ExcludedOrGenerated(m)) => {
                        summary.unresolved_declarations += 1;
                        issues.push(AnalysisIssue {
                            file_path: manifest_path.clone(),
                            issue_kind: "UnresolvedDeclaredTarget".to_string(),
                            message: format!(
                                "Missing Cargo path target '{m}' declared at '{sec_key}.{dep_key}'"
                            ),
                            line: None,
                            column: None,
                        });
                        continue;
                    }
                    Err(DeclaredPathOutcome::Resolved(_)) => unreachable!(),
                };

                let target_manifest = join_dir(&target_dir, "Cargo.toml");
                if RepositoryScanner::is_excluded_relative_path(&target_manifest)
                    || !inputs.known_files.contains(&target_manifest)
                {
                    summary.unresolved_declarations += 1;
                    issues.push(AnalysisIssue {
                        file_path: manifest_path.clone(),
                        issue_kind: "UnresolvedDeclaredTarget".to_string(),
                        message: format!(
                            "Cargo path dependency '{sec_key}.{dep_key}' points to '{target_manifest}', which is not an indexed manifest"
                        ),
                        line: None,
                        column: None,
                    });
                    continue;
                }

                let expected_pkg = pkg_rename.as_deref().unwrap_or(dep_key.as_str());
                if let Some(actual_pkg) = pkg_name_by_manifest.get(&target_manifest) {
                    if actual_pkg != expected_pkg {
                        summary.ambiguous_declarations += 1;
                        issues.push(AnalysisIssue {
                            file_path: manifest_path.clone(),
                            issue_kind: "AmbiguousDeclaredTarget".to_string(),
                            message: format!(
                                "Cargo dependency '{sec_key}.{dep_key}' expects package '{expected_pkg}', but '{target_manifest}' declares '{actual_pkg}'"
                            ),
                            line: None,
                            column: None,
                        });
                        continue;
                    }
                }

                graph.add_declared_evidence_or_edge(
                    manifest_path,
                    &target_manifest,
                    DeclaredEvidence {
                        origin_file_id: manifest_path.clone(),
                        mechanism,
                        key_or_specifier: format!("{sec_key}.{dep_key}"),
                        target_literal: sanitize_bounded(&path_str, 256),
                        line: None,
                        column: None,
                        scope_qualifier: Some(qual_str),
                        status_label: "declared".to_string(),
                        supporting_witnesses: witnesses,
                    },
                    DeclaredRelationCategory::PackageDependency,
                    ResolutionStatus::ResolvedInternal,
                );
                summary.declared_occurrences += 1;
            }
        }
    }
}

// ============================================================================
// 2. JS/TS Package Manifests & Workspaces
// ============================================================================

fn process_package_manifests(
    inputs: &DeclaredInputs<'_>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    let mut pkg_name_by_manifest: HashMap<String, String> = HashMap::new();
    let mut ws_members_by_root: HashMap<String, Vec<String>> = HashMap::new();

    for (manifest_path, val) in inputs.package_manifests {
        summary.manifests_examined += 1;
        if let Some(name) = val.get("name").and_then(|n| n.as_str()) {
            pkg_name_by_manifest.insert(manifest_path.clone(), name.to_string());
        }
        let ws_patterns: Vec<&str> =
            if let Some(arr) = val.get("workspaces").and_then(|w| w.as_array()) {
                arr.iter().filter_map(|v| v.as_str()).collect()
            } else if let Some(arr) = val
                .get("workspaces")
                .and_then(|w| w.get("packages"))
                .and_then(|p| p.as_array())
            {
                arr.iter().filter_map(|v| v.as_str()).collect()
            } else {
                Vec::new()
            };

        if !ws_patterns.is_empty() {
            let root_dir = dir_of(manifest_path);
            let mut members = Vec::new();
            for pat in ws_patterns {
                for m in match_bounded_workspace_pattern(
                    &root_dir,
                    pat,
                    "package.json",
                    inputs.known_files,
                ) {
                    graph.add_workspace_membership(WorkspaceMembership {
                        root_file_id: manifest_path.clone(),
                        member_file_id: m.clone(),
                        ecosystem: "npm".to_string(),
                        label: format!("workspaces ({pat})"),
                    });
                    summary.workspace_memberships += 1;
                    members.push(m);
                }
            }
            ws_members_by_root.insert(manifest_path.clone(), members);
        }
    }

    for (manifest_path, val) in inputs.package_manifests {
        // Explicit entry points (main, module, types, typings)
        for key in ["main", "module", "types", "typings"] {
            if let Some(entry_str) = val.get(key).and_then(|v| v.as_str()) {
                let outcome =
                    resolve_repo_relative_path(manifest_path, entry_str, inputs.known_files);
                match outcome {
                    DeclaredPathOutcome::Resolved(target) => {
                        graph.add_declared_evidence_or_edge(
                            manifest_path,
                            &target,
                            DeclaredEvidence {
                                origin_file_id: manifest_path.clone(),
                                mechanism: "package_json_entry".to_string(),
                                key_or_specifier: key.to_string(),
                                target_literal: sanitize_bounded(entry_str, 256),
                                line: None,
                                column: None,
                                scope_qualifier: None,
                                status_label: "declared".to_string(),
                                supporting_witnesses: Vec::new(),
                            },
                            DeclaredRelationCategory::BuildInput,
                            ResolutionStatus::ResolvedInternal,
                        );
                        summary.declared_occurrences += 1;
                    }
                    DeclaredPathOutcome::ExcludedOrGenerated(_) => {
                        summary.unsupported_declarations += 1;
                    }
                    _ => {}
                }
            }
        }

        // Bounded scripts command literals
        if let Some(scripts) = val.get("scripts").and_then(|s| s.as_object()) {
            for (script_name, cmd_val) in scripts {
                if let Some(cmd) = cmd_val.as_str() {
                    for token in cmd.split_whitespace() {
                        if (token.starts_with("./") || token.starts_with("../"))
                            && !token.contains('$')
                            && !token.contains('*')
                        {
                            if let DeclaredPathOutcome::Resolved(target) =
                                resolve_repo_relative_path(manifest_path, token, inputs.known_files)
                            {
                                graph.add_declared_evidence_or_edge(
                                    manifest_path,
                                    &target,
                                    DeclaredEvidence {
                                        origin_file_id: manifest_path.clone(),
                                        mechanism: "package_json_script_path".to_string(),
                                        key_or_specifier: format!("scripts.{script_name}"),
                                        target_literal: sanitize_bounded(token, 256),
                                        line: None,
                                        column: None,
                                        scope_qualifier: None,
                                        status_label: "declared".to_string(),
                                        supporting_witnesses: Vec::new(),
                                    },
                                    DeclaredRelationCategory::BuildInput,
                                    ResolutionStatus::ResolvedInternal,
                                );
                                summary.declared_occurrences += 1;
                            }
                        }
                    }
                }
            }
        }

        // Find enclosing npm workspace root if any
        let enclosing_members: Option<&Vec<String>> = ws_members_by_root
            .values()
            .find(|members| members.iter().any(|m| m == manifest_path));

        for (sec_key, scope_qual) in [
            ("dependencies", "normal"),
            ("devDependencies", "dev"),
            ("peerDependencies", "peer"),
            ("optionalDependencies", "optional"),
        ] {
            let Some(deps_obj) = val.get(sec_key).and_then(|d| d.as_object()) else {
                continue;
            };
            for (dep_name, ver_val) in deps_obj {
                let Some(ver_spec) = ver_val.as_str() else {
                    continue;
                };
                if let Some(local_dir) = ver_spec
                    .strip_prefix("file:")
                    .or_else(|| ver_spec.strip_prefix("link:"))
                {
                    let m_dir = dir_of(manifest_path);
                    match resolve_dir_relative_literal(&m_dir, local_dir) {
                        Ok(target_dir) => {
                            let target_manifest = join_dir(&target_dir, "package.json");
                            if inputs.known_files.contains(&target_manifest) {
                                graph.add_declared_evidence_or_edge(
                                    manifest_path,
                                    &target_manifest,
                                    DeclaredEvidence {
                                        origin_file_id: manifest_path.clone(),
                                        mechanism: "npm_local_path".to_string(),
                                        key_or_specifier: format!("{sec_key}.{dep_name}"),
                                        target_literal: sanitize_bounded(ver_spec, 256),
                                        line: None,
                                        column: None,
                                        scope_qualifier: Some(scope_qual.to_string()),
                                        status_label: "declared".to_string(),
                                        supporting_witnesses: Vec::new(),
                                    },
                                    DeclaredRelationCategory::PackageDependency,
                                    ResolutionStatus::ResolvedInternal,
                                );
                                summary.declared_occurrences += 1;
                            } else {
                                summary.unresolved_declarations += 1;
                                issues.push(AnalysisIssue {
                                    file_path: manifest_path.clone(),
                                    issue_kind: "UnresolvedDeclaredTarget".to_string(),
                                    message: format!(
                                        "Local dependency '{sec_key}.{dep_name}' ('{ver_spec}') points to missing '{target_manifest}'"
                                    ),
                                    line: None,
                                    column: None,
                                });
                            }
                        }
                        Err(_) => {
                            summary.unresolved_declarations += 1;
                            issues.push(AnalysisIssue {
                                file_path: manifest_path.clone(),
                                issue_kind: "UnresolvedDeclaredTarget".to_string(),
                                message: format!(
                                    "Invalid local dependency path '{ver_spec}' at '{sec_key}.{dep_name}'"
                                ),
                                line: None,
                                column: None,
                            });
                        }
                    }
                } else if ver_spec.starts_with("workspace:") {
                    if let Some(members) = enclosing_members {
                        let matches: Vec<&String> = members
                            .iter()
                            .filter(|m| {
                                pkg_name_by_manifest.get(*m).map(String::as_str)
                                    == Some(dep_name.as_str())
                            })
                            .collect();
                        if matches.len() == 1 {
                            graph.add_declared_evidence_or_edge(
                                manifest_path,
                                matches[0],
                                DeclaredEvidence {
                                    origin_file_id: manifest_path.clone(),
                                    mechanism: "npm_workspace_protocol".to_string(),
                                    key_or_specifier: format!("{sec_key}.{dep_name}"),
                                    target_literal: sanitize_bounded(ver_spec, 256),
                                    line: None,
                                    column: None,
                                    scope_qualifier: Some(scope_qual.to_string()),
                                    status_label: "declared".to_string(),
                                    supporting_witnesses: Vec::new(),
                                },
                                DeclaredRelationCategory::PackageDependency,
                                ResolutionStatus::ResolvedInternal,
                            );
                            summary.declared_occurrences += 1;
                        } else if matches.len() > 1 {
                            summary.ambiguous_declarations += 1;
                            issues.push(AnalysisIssue {
                                file_path: manifest_path.clone(),
                                issue_kind: "AmbiguousDeclaredTarget".to_string(),
                                message: format!(
                                    "Workspace dependency '{dep_name}' matches {} workspace manifests",
                                    matches.len()
                                ),
                                line: None,
                                column: None,
                            });
                        } else {
                            summary.unresolved_declarations += 1;
                        }
                    } else {
                        summary.unresolved_declarations += 1;
                    }
                } else {
                    summary.external_declarations += 1;
                }
            }
        }
    }
}

// ============================================================================
// 3. TypeScript Configs (extends, references, files)
// ============================================================================

fn process_tsconfig_files(
    inputs: &DeclaredInputs<'_>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    for (cfg_path, raw_text) in inputs.tsconfig_files {
        summary.configs_examined += 1;
        let cleaned = clean_jsonc(raw_text);
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&cleaned) else {
            issues.push(AnalysisIssue {
                file_path: cfg_path.clone(),
                issue_kind: "SyntaxWarning".to_string(),
                message: "Could not parse TS/JS config JSONC".to_string(),
                line: None,
                column: None,
            });
            continue;
        };

        // extends (string or array)
        let extends_list: Vec<&str> = match val.get("extends") {
            Some(serde_json::Value::String(s)) => vec![s.as_str()],
            Some(serde_json::Value::Array(arr)) => arr.iter().filter_map(|v| v.as_str()).collect(),
            _ => Vec::new(),
        };
        for (idx, ext_spec) in extends_list.iter().enumerate() {
            let trimmed = ext_spec.trim();
            if !trimmed.starts_with("./") && !trimmed.starts_with("../") {
                summary.unsupported_declarations += 1;
                continue;
            }
            let candidates = if trimmed.ends_with(".json") {
                vec![trimmed.to_string()]
            } else {
                vec![format!("{trimmed}.json"), trimmed.to_string()]
            };
            let mut resolved_target = None;
            let mut missing_cand = None;
            for c in &candidates {
                match resolve_repo_relative_path(cfg_path, c, inputs.known_files) {
                    DeclaredPathOutcome::Resolved(t) => {
                        resolved_target = Some(t);
                        break;
                    }
                    DeclaredPathOutcome::Missing(m) => {
                        if missing_cand.is_none() {
                            missing_cand = Some(m);
                        }
                    }
                    DeclaredPathOutcome::ExcludedOrGenerated(m)
                    | DeclaredPathOutcome::Unsafe(m) => {
                        missing_cand = Some(m);
                        break;
                    }
                    DeclaredPathOutcome::External(_) => {}
                }
            }
            if let Some(target) = resolved_target {
                graph.add_declared_evidence_or_edge(
                    cfg_path,
                    &target,
                    DeclaredEvidence {
                        origin_file_id: cfg_path.clone(),
                        mechanism: "ts_extends".to_string(),
                        key_or_specifier: if extends_list.len() > 1 {
                            format!("extends[{idx}]")
                        } else {
                            "extends".to_string()
                        },
                        target_literal: sanitize_bounded(trimmed, 256),
                        line: None,
                        column: None,
                        scope_qualifier: None,
                        status_label: "declared".to_string(),
                        supporting_witnesses: Vec::new(),
                    },
                    DeclaredRelationCategory::ConfigReference,
                    ResolutionStatus::ResolvedInternal,
                );
                summary.declared_occurrences += 1;
            } else {
                summary.unresolved_declarations += 1;
                issues.push(AnalysisIssue {
                    file_path: cfg_path.clone(),
                    issue_kind: "UnresolvedDeclaredTarget".to_string(),
                    message: format!(
                        "TS config 'extends' target '{}' could not be resolved (candidate '{}')",
                        sanitize_bounded(trimmed, 128),
                        missing_cand.unwrap_or_default()
                    ),
                    line: None,
                    column: None,
                });
            }
        }

        // references: [{ path: "..." }]
        if let Some(refs) = val.get("references").and_then(|r| r.as_array()) {
            for (idx, r) in refs.iter().enumerate() {
                if let Some(r_path) = r.get("path").and_then(|p| p.as_str()) {
                    let trimmed = r_path.trim();
                    let base_dir = dir_of(cfg_path);
                    match resolve_dir_relative_literal(&base_dir, trimmed) {
                        Ok(norm) => {
                            let target = if inputs.known_files.contains(&norm) {
                                Some(norm.clone())
                            } else {
                                let sub = join_dir(&norm, "tsconfig.json");
                                if inputs.known_files.contains(&sub) {
                                    Some(sub)
                                } else {
                                    None
                                }
                            };
                            if let Some(t) = target {
                                graph.add_declared_evidence_or_edge(
                                    cfg_path,
                                    &t,
                                    DeclaredEvidence {
                                        origin_file_id: cfg_path.clone(),
                                        mechanism: "ts_project_reference".to_string(),
                                        key_or_specifier: format!("references[{idx}].path"),
                                        target_literal: sanitize_bounded(trimmed, 256),
                                        line: None,
                                        column: None,
                                        scope_qualifier: None,
                                        status_label: "declared".to_string(),
                                        supporting_witnesses: Vec::new(),
                                    },
                                    DeclaredRelationCategory::ConfigReference,
                                    ResolutionStatus::ResolvedInternal,
                                );
                                summary.declared_occurrences += 1;
                            } else {
                                summary.unresolved_declarations += 1;
                                issues.push(AnalysisIssue {
                                    file_path: cfg_path.clone(),
                                    issue_kind: "UnresolvedDeclaredTarget".to_string(),
                                    message: format!(
                                        "TS config 'references[{idx}].path' target '{trimmed}' not found in indexed repository"
                                    ),
                                    line: None,
                                    column: None,
                                });
                            }
                        }
                        Err(_) => {
                            summary.unresolved_declarations += 1;
                        }
                    }
                }
            }
        }

        // files: [...] (explicit allowlist, bounded)
        if let Some(files_arr) = val.get("files").and_then(|f| f.as_array()) {
            for (idx, f_val) in files_arr
                .iter()
                .take(MAX_TSCONFIG_FILES_ENTRIES)
                .enumerate()
            {
                if let Some(f_str) = f_val.as_str() {
                    record_declared_file_target(
                        cfg_path,
                        f_str,
                        "ts_files_entry",
                        &format!("files[{idx}]"),
                        DeclaredRelationCategory::BuildInput,
                        "declared",
                        None,
                        Vec::new(),
                        inputs.known_files,
                        graph,
                        issues,
                        summary,
                    );
                }
            }
        }
    }
}

// ============================================================================
// 4. Python Packaging (pyproject.toml, requirements*.txt)
// ============================================================================

fn process_python_packaging(
    inputs: &DeclaredInputs<'_>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    for (py_path, val) in inputs.pyproject_manifests {
        summary.manifests_examined += 1;
        if let Some(deps) = val
            .get("project")
            .and_then(|p| p.get("dependencies"))
            .and_then(|d| d.as_array())
        {
            summary.external_declarations += deps.len();
        }
        if let Some(opt_deps) = val
            .get("project")
            .and_then(|p| p.get("optional-dependencies"))
            .and_then(|d| d.as_table())
        {
            for arr in opt_deps.values().filter_map(|v| v.as_array()) {
                summary.external_declarations += arr.len();
            }
        }
        if let Some(bs) = val
            .get("build-system")
            .and_then(|b| b.get("requires"))
            .and_then(|r| r.as_array())
        {
            summary.external_declarations += bs.len();
        }

        // Poetry explicit local path dependencies: [tool.poetry.dependencies] foo = { path = "../pkg" }
        if let Some(poetry_deps) = val
            .get("tool")
            .and_then(|t| t.get("poetry"))
            .and_then(|p| p.get("dependencies"))
            .and_then(|d| d.as_table())
        {
            let p_dir = dir_of(py_path);
            for (dep_name, dep_val) in poetry_deps {
                if let Some(path_str) = dep_val.get("path").and_then(|p| p.as_str()) {
                    match resolve_dir_relative_literal(&p_dir, path_str) {
                        Ok(target_dir) => {
                            let target_py = join_dir(&target_dir, "pyproject.toml");
                            if inputs.known_files.contains(&target_py) {
                                graph.add_declared_evidence_or_edge(
                                    py_path,
                                    &target_py,
                                    DeclaredEvidence {
                                        origin_file_id: py_path.clone(),
                                        mechanism: "poetry_local_path".to_string(),
                                        key_or_specifier: format!(
                                            "tool.poetry.dependencies.{dep_name}"
                                        ),
                                        target_literal: sanitize_bounded(path_str, 256),
                                        line: None,
                                        column: None,
                                        scope_qualifier: None,
                                        status_label: "declared".to_string(),
                                        supporting_witnesses: Vec::new(),
                                    },
                                    DeclaredRelationCategory::PackageDependency,
                                    ResolutionStatus::ResolvedInternal,
                                );
                                summary.declared_occurrences += 1;
                            } else {
                                summary.unresolved_declarations += 1;
                                issues.push(AnalysisIssue {
                                    file_path: py_path.clone(),
                                    issue_kind: "UnresolvedDeclaredTarget".to_string(),
                                    message: format!(
                                        "Poetry path dependency '{dep_name}' targets missing '{target_py}'"
                                    ),
                                    line: None,
                                    column: None,
                                });
                            }
                        }
                        Err(_) => summary.unresolved_declarations += 1,
                    }
                } else {
                    summary.external_declarations += 1;
                }
            }
        }
    }

    for (req_path, content) in inputs.requirements_files {
        summary.configs_examined += 1;
        for (line_idx, raw_line) in content.lines().enumerate() {
            let line = raw_line.split('#').next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            if let Some(inc) = line
                .strip_prefix("-r ")
                .or_else(|| line.strip_prefix("--requirement "))
                .or_else(|| line.strip_prefix("-c "))
                .or_else(|| line.strip_prefix("--constraint "))
            {
                let mech = if line.starts_with("-c") || line.starts_with("--constraint") {
                    "requirements_constraint"
                } else {
                    "requirements_include"
                };
                record_declared_file_target(
                    req_path,
                    inc.trim(),
                    mech,
                    line,
                    DeclaredRelationCategory::ConfigReference,
                    "declared",
                    Some((line_idx + 1, 1)),
                    Vec::new(),
                    inputs.known_files,
                    graph,
                    issues,
                    summary,
                );
            } else if let Some(ed) = line
                .strip_prefix("-e ")
                .or_else(|| line.strip_prefix("--editable "))
            {
                let trimmed = ed.trim();
                let r_dir = dir_of(req_path);
                if let Ok(target_dir) = resolve_dir_relative_literal(&r_dir, trimmed) {
                    let cand = join_dir(&target_dir, "pyproject.toml");
                    if inputs.known_files.contains(&cand) {
                        graph.add_declared_evidence_or_edge(
                            req_path,
                            &cand,
                            DeclaredEvidence {
                                origin_file_id: req_path.clone(),
                                mechanism: "requirements_editable".to_string(),
                                key_or_specifier: sanitize_bounded(line, 128),
                                target_literal: sanitize_bounded(trimmed, 256),
                                line: Some(line_idx + 1),
                                column: Some(1),
                                scope_qualifier: Some("editable".to_string()),
                                status_label: "declared".to_string(),
                                supporting_witnesses: Vec::new(),
                            },
                            DeclaredRelationCategory::PackageDependency,
                            ResolutionStatus::ResolvedInternal,
                        );
                        summary.declared_occurrences += 1;
                    } else {
                        summary.unresolved_declarations += 1;
                    }
                } else {
                    summary.unresolved_declarations += 1;
                }
            } else {
                summary.external_declarations += 1;
            }
        }
    }
}

// ============================================================================
// 5. HTML & CSS Static Resources
// ============================================================================

fn process_html_css_resources(
    inputs: &DeclaredInputs<'_>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    // Identify Vite/project roots (dirs containing vite.config.* or index.html alongside package.json)
    let mut project_roots: Vec<String> = Vec::new();
    for kf in inputs.known_files {
        let fname = Path::new(kf)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("");
        if matches!(
            fname,
            "vite.config.ts" | "vite.config.js" | "vite.config.mts" | "package.json"
        ) {
            let d = dir_of(kf);
            if !project_roots.contains(&d) {
                project_roots.push(d);
            }
        }
    }
    project_roots.sort_by_key(|d| std::cmp::Reverse(d.len()));

    for (file_path, (ext, content)) in inputs.html_css_files {
        if content.len() > MAX_CONFIG_FILE_BYTES {
            continue;
        }
        summary.resource_files_examined += 1;
        let project_root = project_roots
            .iter()
            .find(|r| r.is_empty() || file_path == *r || file_path.starts_with(&format!("{r}/")))
            .cloned();

        if ext == ".html" || ext == ".htm" {
            for (tag, attr, rel_val, val, line) in extract_html_asset_refs(content) {
                if tag == "link"
                    && !matches!(
                        rel_val.as_deref(),
                        Some("stylesheet")
                            | Some("icon")
                            | Some("shortcut icon")
                            | Some("modulepreload")
                    )
                {
                    continue;
                }
                let mech = match tag.as_str() {
                    "script" => "html_script_src",
                    "link" => "html_link_href",
                    "img" => "html_img_src",
                    _ => "html_source_src",
                };
                resolve_and_record_web_asset(
                    file_path,
                    &val,
                    mech,
                    &format!("<{tag} {attr}>"),
                    line,
                    project_root.as_deref(),
                    inputs.known_files,
                    graph,
                    issues,
                    summary,
                );
            }
        } else if ext == ".css" {
            for (mech, val, line) in extract_css_refs(content) {
                resolve_and_record_web_asset(
                    file_path,
                    &val,
                    mech,
                    "@import/url",
                    line,
                    project_root.as_deref(),
                    inputs.known_files,
                    graph,
                    issues,
                    summary,
                );
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn resolve_and_record_web_asset(
    origin_file: &str,
    raw_val: &str,
    mechanism: &str,
    key_spec: &str,
    line: usize,
    project_root: Option<&str>,
    known_files: &HashSet<String>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    let trimmed = raw_val.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("//")
        || trimmed.starts_with("data:")
        || trimmed.starts_with('#')
        || trimmed.contains("${")
    {
        return;
    }

    if let Some(root_rel) = trimmed.strip_prefix('/') {
        let Some(proj_dir) = project_root else {
            summary.unresolved_declarations += 1;
            return;
        };
        let no_query = root_rel.split('?').next().unwrap_or(root_rel);
        let Ok(clean_rel) = resolve_dir_relative_literal("", no_query) else {
            summary.unresolved_declarations += 1;
            return;
        };
        let cand_direct = join_dir(proj_dir, &clean_rel);
        let cand_public = join_dir(&join_dir(proj_dir, "public"), &clean_rel);
        let target = if known_files.contains(&cand_direct) {
            Some(cand_direct)
        } else if known_files.contains(&cand_public) {
            Some(cand_public)
        } else {
            None
        };
        if let Some(t) = target {
            graph.add_declared_evidence_or_edge(
                origin_file,
                &t,
                DeclaredEvidence {
                    origin_file_id: origin_file.to_string(),
                    mechanism: mechanism.to_string(),
                    key_or_specifier: key_spec.to_string(),
                    target_literal: sanitize_bounded(trimmed, 256),
                    line: Some(line),
                    column: Some(1),
                    scope_qualifier: None,
                    status_label: "static_literal".to_string(),
                    supporting_witnesses: Vec::new(),
                },
                DeclaredRelationCategory::ResourceReference,
                ResolutionStatus::ResolvedInternal,
            );
            summary.declared_occurrences += 1;
        } else {
            summary.unresolved_declarations += 1;
            issues.push(AnalysisIssue {
                file_path: origin_file.to_string(),
                issue_kind: "UnresolvedDeclaredTarget".to_string(),
                message: format!("Cannot resolve site-root asset '{trimmed}' from '{origin_file}'"),
                line: Some(line),
                column: Some(1),
            });
        }
        return;
    }

    record_declared_file_target(
        origin_file,
        trimmed,
        mechanism,
        key_spec,
        DeclaredRelationCategory::ResourceReference,
        "static_literal",
        Some((line, 1)),
        Vec::new(),
        known_files,
        graph,
        issues,
        summary,
    );
}

fn extract_html_asset_refs(html: &str) -> Vec<(String, String, Option<String>, String, usize)> {
    let mut out = Vec::new();
    let bytes = html.as_bytes();
    let mut i = 0usize;
    let mut line = 1usize;

    while i < bytes.len() && out.len() < 128 {
        if !html.is_char_boundary(i) {
            i += 1;
            continue;
        }
        if bytes[i] == b'\n' {
            line += 1;
            i += 1;
            continue;
        }
        if html[i..].starts_with("<!--") {
            if let Some(end) = html[i + 4..].find("-->") {
                line += html[i..i + 4 + end + 3].matches('\n').count();
                i += 4 + end + 3;
                continue;
            }
            break;
        }
        if bytes[i] == b'<' {
            let tag_line = line;
            if let Some(gt_rel) = html[i + 1..].find('>') {
                let tag_body = &html[i + 1..i + 1 + gt_rel];
                line += tag_body.matches('\n').count();
                i += 1 + gt_rel + 1;

                let trimmed = tag_body.trim();
                if trimmed.starts_with('/') || trimmed.starts_with('!') {
                    continue;
                }
                let tag_name = trimmed
                    .split(|c: char| c.is_whitespace() || c == '/')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();

                if matches!(tag_name.as_str(), "script" | "link" | "img" | "source") {
                    let attrs = parse_html_attrs(&trimmed[tag_name.len()..]);
                    let rel_val = attrs
                        .iter()
                        .find(|(k, _)| k == "rel")
                        .map(|(_, v)| v.to_ascii_lowercase());
                    if tag_name == "link" {
                        if let Some((_, href)) = attrs.iter().find(|(k, _)| k == "href") {
                            out.push((
                                tag_name.clone(),
                                "href".to_string(),
                                rel_val,
                                href.clone(),
                                tag_line,
                            ));
                        }
                    } else if let Some((_, src)) = attrs.iter().find(|(k, _)| k == "src") {
                        out.push((
                            tag_name.clone(),
                            "src".to_string(),
                            rel_val,
                            src.clone(),
                            tag_line,
                        ));
                    }
                }

                // Skip raw text inside <script>...</script> and <style>...</style>
                if !trimmed.ends_with('/') && (tag_name == "script" || tag_name == "style") {
                    let close_tag = format!("</{tag_name}>");
                    if let Some(close_pos) = html[i..].to_ascii_lowercase().find(&close_tag) {
                        line += html[i..i + close_pos + close_tag.len()]
                            .matches('\n')
                            .count();
                        i += close_pos + close_tag.len();
                    }
                }
                continue;
            }
        }
        i += 1;
    }
    out
}

fn parse_html_attrs(s: &str) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let mut chars = s.char_indices().peekable();
    while let Some(&(idx, ch)) = chars.peek() {
        if ch.is_whitespace() || ch == '/' {
            chars.next();
            continue;
        }
        let name_start = idx;
        while let Some(&(_, c)) = chars.peek() {
            if c.is_whitespace() || c == '=' || c == '/' {
                break;
            }
            chars.next();
        }
        let name_end = chars.peek().map(|&(i, _)| i).unwrap_or(s.len());
        let name = s[name_start..name_end].to_ascii_lowercase();
        while let Some(&(_, c)) = chars.peek() {
            if !c.is_whitespace() {
                break;
            }
            chars.next();
        }
        if chars.peek().is_some_and(|&(_, c)| c == '=') {
            chars.next();
            while let Some(&(_, c)) = chars.peek() {
                if !c.is_whitespace() {
                    break;
                }
                chars.next();
            }
            if let Some(&(q_idx, q)) = chars.peek() {
                if q == '"' || q == '\'' {
                    chars.next();
                    let val_start = q_idx + 1;
                    let mut val_end = s.len();
                    for (vi, vc) in chars.by_ref() {
                        if vc == q {
                            val_end = vi;
                            break;
                        }
                    }
                    attrs.push((name, s[val_start..val_end].to_string()));
                } else {
                    let val_start = q_idx;
                    while let Some(&(_, c)) = chars.peek() {
                        if c.is_whitespace() {
                            break;
                        }
                        chars.next();
                    }
                    let val_end = chars.peek().map(|&(i, _)| i).unwrap_or(s.len());
                    attrs.push((name, s[val_start..val_end].to_string()));
                }
            }
        }
    }
    attrs
}

fn extract_css_refs(css: &str) -> Vec<(&'static str, String, usize)> {
    let mut out = Vec::new();
    let bytes = css.as_bytes();
    let mut i = 0usize;
    let mut line = 1usize;

    while i < bytes.len() && out.len() < 128 {
        if !css.is_char_boundary(i) {
            i += 1;
            continue;
        }
        if bytes[i] == b'\n' {
            line += 1;
            i += 1;
            continue;
        }
        if css[i..].starts_with("/*") {
            if let Some(end) = css[i + 2..].find("*/") {
                line += css[i..i + 2 + end + 2].matches('\n').count();
                i += 2 + end + 2;
                continue;
            }
            break;
        }
        if css[i..].starts_with("@import") {
            let rest = css[i + 7..].trim_start();
            if rest.starts_with('"') || rest.starts_with('\'') {
                let q = rest.chars().next().unwrap();
                if let Some(end) = rest[1..].find(q) {
                    out.push(("css_import", rest[1..1 + end].to_string(), line));
                    i += 7 + (css[i + 7..].len() - rest.len()) + 1 + end + 1;
                    continue;
                }
            }
        }
        if css[i..].starts_with("url(") {
            if let Some(close) = css[i + 4..].find(')') {
                let inner = css[i + 4..i + 4 + close].trim();
                let unquoted = inner
                    .strip_prefix('"')
                    .and_then(|s| s.strip_suffix('"'))
                    .or_else(|| inner.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
                    .unwrap_or(inner)
                    .trim();
                if !unquoted.is_empty() && !unquoted.starts_with("var(") {
                    out.push(("css_url", unquoted.to_string(), line));
                }
                line += css[i..i + 4 + close + 1].matches('\n').count();
                i += 4 + close + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

// ============================================================================
// 6. AST Resource Literals & Vite -> rust-embed Bridge
// ============================================================================

fn process_ast_resources_and_bridge(
    inputs: &DeclaredInputs<'_>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    // Collect Vite outDir producers: normalized_out_dir -> Vec<(vite_config_path, literal, line)>
    let mut producers_by_dir: HashMap<String, Vec<(String, String, usize)>> = HashMap::new();
    let mut embed_consumers: Vec<(String, String, String, usize)> = Vec::new(); // (file_path, normalized_folder, literal, line)

    for (file_path, (ext, facts)) in inputs.all_file_facts {
        for rl in &facts.resource_literals {
            let cat = if rl.mechanism == "cargo_rerun_if_changed" {
                DeclaredRelationCategory::BuildInput
            } else {
                DeclaredRelationCategory::ResourceReference
            };
            // Rust include! / include_str! / include_bytes! and JS new URL() resolve relative to file dir
            // cargo:rerun-if-changed= resolves relative to crate manifest dir
            if rl.mechanism == "cargo_rerun_if_changed" {
                if let Some(crate_info) = inputs.resolver.find_enclosing_crate(file_path) {
                    let cand = join_dir(&crate_info.crate_dir, rl.literal.trim_start_matches("./"));
                    if let Ok(norm) = resolve_dir_relative_literal("", &cand) {
                        if inputs.known_files.contains(&norm) {
                            graph.add_declared_evidence_or_edge(
                                file_path,
                                &norm,
                                DeclaredEvidence {
                                    origin_file_id: file_path.clone(),
                                    mechanism: rl.mechanism.clone(),
                                    key_or_specifier: format!(
                                        "println!(\"{}\")",
                                        sanitize_bounded(&rl.literal, 128)
                                    ),
                                    target_literal: sanitize_bounded(&rl.literal, 256),
                                    line: Some(rl.line),
                                    column: Some(rl.column),
                                    scope_qualifier: None,
                                    status_label: "static_literal".to_string(),
                                    supporting_witnesses: Vec::new(),
                                },
                                cat,
                                ResolutionStatus::ResolvedInternal,
                            );
                            summary.declared_occurrences += 1;
                        } else {
                            summary.unresolved_declarations += 1;
                        }
                    } else {
                        summary.unresolved_declarations += 1;
                    }
                }
            } else {
                record_declared_file_target(
                    file_path,
                    &rl.literal,
                    &rl.mechanism,
                    &rl.mechanism,
                    cat,
                    "static_literal",
                    Some((rl.line, rl.column)),
                    Vec::new(),
                    inputs.known_files,
                    graph,
                    issues,
                    summary,
                );
            }
        }

        for sig in &facts.artifact_signals {
            match sig.kind {
                ParsedArtifactSignalKind::UnsupportedMacro => {
                    summary.unsupported_declarations += 1;
                    issues.push(AnalysisIssue {
                        file_path: file_path.clone(),
                        issue_kind: "UnsupportedDeclaredTarget".to_string(),
                        message: format!(
                            "Dynamic macro path '{}' cannot be resolved statically",
                            sanitize_bounded(&sig.literal, 128)
                        ),
                        line: Some(sig.line),
                        column: Some(sig.column),
                    });
                }
                ParsedArtifactSignalKind::ViteOutDir => {
                    let fname = Path::new(file_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("");
                    if fname.starts_with("vite.config") {
                        let base = dir_of(file_path);
                        if let Ok(norm_out) = resolve_dir_relative_literal(&base, &sig.literal) {
                            producers_by_dir.entry(norm_out).or_default().push((
                                file_path.clone(),
                                sig.literal.clone(),
                                sig.line,
                            ));
                        }
                    }
                }
                ParsedArtifactSignalKind::RustEmbedFolder if ext == ".rs" => {
                    let crate_dir = inputs
                        .resolver
                        .find_enclosing_crate(file_path)
                        .map(|c| c.crate_dir.clone())
                        .unwrap_or_else(|| dir_of(file_path));
                    if let Ok(norm_folder) = resolve_dir_relative_literal(&crate_dir, &sig.literal)
                    {
                        embed_consumers.push((
                            file_path.clone(),
                            norm_folder,
                            sig.literal.clone(),
                            sig.line,
                        ));
                    }
                }
                ParsedArtifactSignalKind::RustEmbedFolder => {}
            }
        }
    }

    for (consumer_file, norm_folder, folder_lit, c_line) in embed_consumers {
        if let Some(producers) = producers_by_dir.get(&norm_folder) {
            if producers.len() == 1 {
                let (producer_file, out_lit, p_line) = &producers[0];
                graph.add_declared_evidence_or_edge(
                    &consumer_file,
                    producer_file,
                    DeclaredEvidence {
                        origin_file_id: consumer_file.clone(),
                        mechanism: "rust_embed_vite_bridge".to_string(),
                        key_or_specifier: format!("#[folder = \"{folder_lit}\"]"),
                        target_literal: sanitize_bounded(&norm_folder, 256),
                        line: Some(c_line),
                        column: Some(1),
                        scope_qualifier: Some("static_config_default".to_string()),
                        status_label: "declared".to_string(),
                        supporting_witnesses: vec![format!(
                            "{producer_file}:{p_line}#build.outDir ({out_lit})"
                        )],
                    },
                    DeclaredRelationCategory::ArtifactBridge,
                    ResolutionStatus::ResolvedInternal,
                );
                summary.declared_occurrences += 1;
            } else if producers.len() > 1 {
                summary.ambiguous_declarations += 1;
                issues.push(AnalysisIssue {
                    file_path: consumer_file,
                    issue_kind: "AmbiguousDeclaredTarget".to_string(),
                    message: format!(
                        "Artifact folder '{}' matches {} Vite producers",
                        norm_folder,
                        producers.len()
                    ),
                    line: Some(c_line),
                    column: Some(1),
                });
            }
        } else {
            summary.unresolved_declarations += 1;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn record_declared_file_target(
    origin_file: &str,
    raw_literal: &str,
    mechanism: &str,
    key_or_specifier: &str,
    category: DeclaredRelationCategory,
    status_label: &str,
    span: Option<(usize, usize)>,
    supporting_witnesses: Vec<String>,
    known_files: &HashSet<String>,
    graph: &mut CanonicalGraph,
    issues: &mut Vec<AnalysisIssue>,
    summary: &mut DeclaredCoverageSummary,
) {
    match resolve_repo_relative_path(origin_file, raw_literal, known_files) {
        DeclaredPathOutcome::Resolved(target) => {
            graph.add_declared_evidence_or_edge(
                origin_file,
                &target,
                DeclaredEvidence {
                    origin_file_id: origin_file.to_string(),
                    mechanism: mechanism.to_string(),
                    key_or_specifier: sanitize_bounded(key_or_specifier, 256),
                    target_literal: sanitize_bounded(raw_literal, 256),
                    line: span.map(|s| s.0),
                    column: span.map(|s| s.1),
                    scope_qualifier: None,
                    status_label: status_label.to_string(),
                    supporting_witnesses,
                },
                category,
                ResolutionStatus::ResolvedInternal,
            );
            summary.declared_occurrences += 1;
        }
        DeclaredPathOutcome::Missing(m) => {
            summary.unresolved_declarations += 1;
            issues.push(AnalysisIssue {
                file_path: origin_file.to_string(),
                issue_kind: "UnresolvedDeclaredTarget".to_string(),
                message: format!(
                    "Missing target '{m}' declared by {mechanism} at '{key_or_specifier}'"
                ),
                line: span.map(|s| s.0),
                column: span.map(|s| s.1),
            });
        }
        DeclaredPathOutcome::ExcludedOrGenerated(m) => {
            summary.unsupported_declarations += 1;
            issues.push(AnalysisIssue {
                file_path: origin_file.to_string(),
                issue_kind: "ExcludedOrGeneratedTarget".to_string(),
                message: format!("Target '{m}' declared by {mechanism} is excluded or generated"),
                line: span.map(|s| s.0),
                column: span.map(|s| s.1),
            });
        }
        DeclaredPathOutcome::Unsafe(u) => {
            summary.unresolved_declarations += 1;
            issues.push(AnalysisIssue {
                file_path: origin_file.to_string(),
                issue_kind: "UnresolvedDeclaredTarget".to_string(),
                message: format!(
                    "Unsafe path '{}' declared by {mechanism}",
                    sanitize_bounded(&u, 128)
                ),
                line: span.map(|s| s.0),
                column: span.map(|s| s.1),
            });
        }
        DeclaredPathOutcome::External(_) => {
            summary.external_declarations += 1;
        }
    }
}
