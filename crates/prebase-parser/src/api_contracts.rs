use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use prebase_core::graph::CanonicalGraph;
use prebase_core::model::{
    AnalysisIssue, InterfaceCoverageSummary, InterfaceEvidence, InterfaceRelationCategory,
    ResolutionStatus,
};
use serde_json::Value;

use crate::ast::{ParsedApiEndpoint, ParsedApiMount, ParsedFileFacts};
use crate::resolver::{ImportResolver, ResolvedTarget};
use prebase_core::RepoContentSource;

const MAX_CONTRACT_BYTES: u64 = 512 * 1024;

pub struct InterfaceInputs<'a> {
    pub source: &'a dyn RepoContentSource,
    pub known_files: &'a HashSet<String>,
    pub all_file_facts: &'a BTreeMap<String, (String, ParsedFileFacts)>,
    pub resolver: &'a ImportResolver,
}

#[derive(Debug, Clone)]
struct ResolvedEndpoint {
    declaration_file_id: String,
    handler_file_id: Option<String>,
    http_method: String,
    normalized_path: String,
    handler_symbol: Option<String>,
    line: usize,
}

pub fn normalize_route_path(raw: &str) -> String {
    let without_query = raw.split('?').next().unwrap_or(raw);
    let without_frag = without_query.split('#').next().unwrap_or(without_query);
    let trimmed = without_frag.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return "/".to_string();
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg.starts_with('*') || (seg.starts_with("{*") && seg.ends_with('}')) {
            parts.push("{wildcard}");
        } else if seg.starts_with(':')
            || (seg.starts_with('{') && seg.ends_with('}'))
            || (seg.starts_with("${") && seg.ends_with('}'))
        {
            parts.push("{param}");
        } else {
            parts.push(seg);
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

fn join_route_prefix(prefix: &str, path: &str) -> String {
    let p = prefix.trim().trim_end_matches('/');
    let r = path.trim();
    if p.is_empty() || p == "/" {
        return r.to_string();
    }
    if r.is_empty() || r == "/" {
        return p.to_string();
    }
    if r.starts_with('/') {
        format!("{p}{r}")
    } else {
        format!("{p}/{r}")
    }
}

fn service_root_for_file(file_id: &str) -> String {
    let parts: Vec<&str> = file_id.split('/').collect();
    if parts.len() >= 2 && matches!(parts[0], "crates" | "services" | "apps" | "packages") {
        format!("{}/{}", parts[0], parts[1])
    } else if !parts.is_empty() {
        parts[0].to_string()
    } else {
        String::new()
    }
}

fn read_bounded_text(source: &dyn RepoContentSource, rel_path: &str) -> Option<String> {
    source
        .read_file_to_string(rel_path, MAX_CONTRACT_BYTES)
        .ok()
}

fn resolve_safe_relative_file(
    from_file: &str,
    target_rel: &str,
    known_files: &HashSet<String>,
) -> Option<String> {
    let file_part = target_rel.split('#').next().unwrap_or(target_rel).trim();
    if file_part.is_empty()
        || file_part.starts_with("http://")
        || file_part.starts_with("https://")
        || file_part.starts_with("data:")
    {
        return None;
    }
    let base_dir = Path::new(from_file)
        .parent()
        .unwrap_or_else(|| Path::new(""));
    let joined = if let Some(stripped) = file_part.strip_prefix('/') {
        PathBuf::from(stripped)
    } else {
        base_dir.join(file_part)
    };
    let mut normalized_parts: Vec<String> = Vec::new();
    for comp in joined.components() {
        match comp {
            Component::Normal(s) => normalized_parts.push(s.to_string_lossy().to_string()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized_parts.pop()?;
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    let candidate = normalized_parts.join("/");
    if known_files.contains(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

fn resolve_specifier_to_file(
    origin_file: &str,
    _lang: &str,
    specifier: &str,
    resolver: &ImportResolver,
) -> Option<String> {
    match resolver.resolve(origin_file, specifier) {
        ResolvedTarget::Internal(f) => Some(f),
        _ => None,
    }
}

fn resolve_handler_file_for_endpoint(
    decl_file_id: &str,
    lang: &str,
    ep: &ParsedApiEndpoint,
    facts: &ParsedFileFacts,
    all_file_facts: &BTreeMap<String, (String, ParsedFileFacts)>,
    resolver: &ImportResolver,
) -> Option<String> {
    let handler = ep.handler_symbol.as_deref()?;
    let qualifier = handler.split("::").next().unwrap_or(handler);
    for b in &facts.bindings {
        if b.local_name == qualifier || b.local_name == handler {
            if let Some(target) =
                resolve_specifier_to_file(decl_file_id, lang, &b.specifier, resolver)
            {
                if target != decl_file_id {
                    return Some(target);
                }
            }
        }
    }
    for imp in &facts.imports {
        if imp.specifier.ends_with(&format!("::{qualifier}"))
            || imp.specifier == qualifier
            || imp.specifier.contains(&format!("::{qualifier}::"))
        {
            if let Some(target) =
                resolve_specifier_to_file(decl_file_id, lang, &imp.specifier, resolver)
            {
                if target != decl_file_id {
                    return Some(target);
                }
            }
        }
        if !handler.contains("::") && imp.specifier.ends_with("::*") {
            if let Some(target) =
                resolve_specifier_to_file(decl_file_id, lang, &imp.specifier, resolver)
            {
                if target != decl_file_id {
                    if let Some((_, tfacts)) = all_file_facts.get(&target) {
                        if tfacts.definitions.iter().any(|d| d.name == handler) {
                            return Some(target);
                        }
                    }
                }
            }
        }
    }
    None
}

fn resolve_child_mount_endpoints<'a>(
    mount: &ParsedApiMount,
    parent_file_id: &'a str,
    parent_lang: &'a str,
    parent_facts: &'a ParsedFileFacts,
    all_file_facts: &'a BTreeMap<String, (String, ParsedFileFacts)>,
    resolver: &ImportResolver,
) -> Vec<(String, String, &'a ParsedApiEndpoint)> {
    let target = mount.child_target.as_str();
    let mut results = Vec::new();

    // 1. Same-file router var or function name
    for ep in &parent_facts.api_endpoints {
        if ep.router_var.as_deref() == Some(target) || ep.function_name.as_deref() == Some(target) {
            results.push((parent_file_id.to_string(), parent_lang.to_string(), ep));
        }
    }
    if !results.is_empty() {
        return results;
    }

    // 2. Cross-file binding / module attr (e.g. users.router or create_users_router)
    let mod_prefix = target.split('.').next().unwrap_or(target);
    let mod_attr = target.split('.').nth(1);
    let rust_fn = target.rsplit("::").next().unwrap_or(target);

    let mut candidate_files: Vec<String> = Vec::new();
    for b in &parent_facts.bindings {
        if b.local_name == mod_prefix || b.local_name == rust_fn {
            if let Some(f) =
                resolve_specifier_to_file(parent_file_id, parent_lang, &b.specifier, resolver)
            {
                candidate_files.push(f);
            }
        }
    }
    for imp in &parent_facts.imports {
        if imp.specifier.ends_with(mod_prefix) || imp.specifier.contains(rust_fn) {
            if let Some(f) =
                resolve_specifier_to_file(parent_file_id, parent_lang, &imp.specifier, resolver)
            {
                candidate_files.push(f);
            }
        }
    }

    for cand in candidate_files {
        if let Some((clang, cfacts)) = all_file_facts.get(&cand) {
            for ep in &cfacts.api_endpoints {
                if mod_attr.is_none()
                    || ep.router_var.as_deref() == mod_attr
                    || ep.function_name.as_deref() == Some(rust_fn)
                {
                    results.push((cand.clone(), clang.clone(), ep));
                }
            }
        }
    }
    results
}

pub fn extract_interface_relationships(
    inputs: &InterfaceInputs<'_>,
    graph: &mut CanonicalGraph,
    _issues: &mut Vec<AnalysisIssue>,
) -> InterfaceCoverageSummary {
    let mut summary = InterfaceCoverageSummary::default();
    let mut resolved_endpoints: Vec<ResolvedEndpoint> = Vec::new();
    let mut mounted_endpoint_keys: HashSet<(String, String, usize)> = HashSet::new();

    // 1. Resolve mounted endpoints (.nest / .merge / .include_router)
    for (file_id, (lang, facts)) in inputs.all_file_facts {
        if !facts.api_endpoints.is_empty()
            || !facts.api_mounts.is_empty()
            || !facts.api_calls.is_empty()
        {
            summary.api_files_examined += 1;
        }
        for mount in &facts.api_mounts {
            let children = resolve_child_mount_endpoints(
                mount,
                file_id,
                lang,
                facts,
                inputs.all_file_facts,
                inputs.resolver,
            );
            for (child_file, child_lang, ep) in children {
                let child_facts = inputs
                    .all_file_facts
                    .get(&child_file)
                    .map(|(_, f)| f)
                    .unwrap_or(facts);
                let full_path = join_route_prefix(&mount.prefix, &ep.raw_path);
                let norm = normalize_route_path(&full_path);
                let handler_file = resolve_handler_file_for_endpoint(
                    &child_file,
                    &child_lang,
                    ep,
                    child_facts,
                    inputs.all_file_facts,
                    inputs.resolver,
                );
                if let Some(hf) = &handler_file {
                    graph.add_interface_evidence_or_edge(
                        &child_file,
                        hf,
                        InterfaceEvidence {
                            origin_file_id: child_file.clone(),
                            mechanism: format!("{}_handler_binding", ep.framework),
                            http_method: Some(ep.http_method.clone()),
                            route_or_contract: full_path.clone(),
                            normalized_path: Some(norm.clone()),
                            handler_symbol: ep.handler_symbol.clone(),
                            schema_ref: None,
                            service_association: Some(service_root_for_file(&child_file)),
                            line: Some(ep.line),
                            column: Some(ep.column),
                            status_label: "resolved".to_string(),
                            supporting_witnesses: vec![format!("{}:{}", file_id, mount.line)],
                        },
                        InterfaceRelationCategory::EndpointDeclaration,
                        ResolutionStatus::ResolvedInternal,
                    );
                    summary.endpoint_declaration_links += 1;
                    summary.interface_occurrences += 1;
                }
                mounted_endpoint_keys.insert((child_file.clone(), ep.http_method.clone(), ep.line));
                resolved_endpoints.push(ResolvedEndpoint {
                    declaration_file_id: child_file,
                    handler_file_id: handler_file,
                    http_method: ep.http_method.clone(),
                    normalized_path: norm,
                    handler_symbol: ep.handler_symbol.clone(),
                    line: ep.line,
                });
            }
        }
    }

    // 2. Add unmounted top-level endpoints (not already emitted via a mount)
    for (file_id, (lang, facts)) in inputs.all_file_facts {
        for ep in &facts.api_endpoints {
            if mounted_endpoint_keys.contains(&(file_id.clone(), ep.http_method.clone(), ep.line)) {
                continue;
            }
            let norm = normalize_route_path(&ep.raw_path);
            let handler_file = resolve_handler_file_for_endpoint(
                file_id,
                lang,
                ep,
                facts,
                inputs.all_file_facts,
                inputs.resolver,
            );
            if let Some(hf) = &handler_file {
                graph.add_interface_evidence_or_edge(
                    file_id,
                    hf,
                    InterfaceEvidence {
                        origin_file_id: file_id.clone(),
                        mechanism: format!("{}_handler_binding", ep.framework),
                        http_method: Some(ep.http_method.clone()),
                        route_or_contract: ep.raw_path.clone(),
                        normalized_path: Some(norm.clone()),
                        handler_symbol: ep.handler_symbol.clone(),
                        schema_ref: None,
                        service_association: Some(service_root_for_file(file_id)),
                        line: Some(ep.line),
                        column: Some(ep.column),
                        status_label: "resolved".to_string(),
                        supporting_witnesses: Vec::new(),
                    },
                    InterfaceRelationCategory::EndpointDeclaration,
                    ResolutionStatus::ResolvedInternal,
                );
                summary.endpoint_declaration_links += 1;
                summary.interface_occurrences += 1;
            }
            resolved_endpoints.push(ResolvedEndpoint {
                declaration_file_id: file_id.clone(),
                handler_file_id: handler_file,
                http_method: ep.http_method.clone(),
                normalized_path: norm,
                handler_symbol: ep.handler_symbol.clone(),
                line: ep.line,
            });
        }
    }

    // 3. Explicit Service Association / Vite proxy bridges
    let backend_services: BTreeSet<String> = resolved_endpoints
        .iter()
        .map(|ep| service_root_for_file(&ep.declaration_file_id))
        .filter(|s| !s.is_empty())
        .collect();

    // Map frontend_service_root -> allowed backend_service_roots
    let mut service_bridges: HashMap<String, BTreeSet<String>> = HashMap::new();
    for file_id in inputs.known_files {
        let lower = file_id.to_ascii_lowercase();
        if lower.ends_with("vite.config.ts")
            || lower.ends_with("vite.config.js")
            || lower.ends_with("vite.config.mts")
        {
            if let Some(text) = read_bounded_text(inputs.source, file_id) {
                if text.contains("proxy") && (text.contains("'/api'") || text.contains("\"/api\""))
                {
                    // Only bridge when there is an unambiguous single backend server service or explicit server root
                    let server_candidates: Vec<&ResolvedEndpoint> = resolved_endpoints
                        .iter()
                        .filter(|ep| ep.normalized_path.starts_with("/api"))
                        .collect();
                    let unique_services: BTreeSet<String> = server_candidates
                        .iter()
                        .map(|ep| service_root_for_file(&ep.declaration_file_id))
                        .collect();
                    if unique_services.len() == 1 {
                        let target_ep = server_candidates[0];
                        let fe_svc = service_root_for_file(file_id);
                        let be_svc = service_root_for_file(&target_ep.declaration_file_id);
                        service_bridges
                            .entry(fe_svc.clone())
                            .or_default()
                            .insert(be_svc.clone());
                        graph.add_interface_evidence_or_edge(
                            file_id,
                            &target_ep.declaration_file_id,
                            InterfaceEvidence {
                                origin_file_id: file_id.clone(),
                                mechanism: "vite_api_proxy".to_string(),
                                http_method: None,
                                route_or_contract: "/api".to_string(),
                                normalized_path: Some("/api".to_string()),
                                handler_symbol: None,
                                schema_ref: None,
                                service_association: Some(format!("{fe_svc} -> {be_svc}")),
                                line: Some(1),
                                column: Some(1),
                                status_label: "resolved".to_string(),
                                supporting_witnesses: Vec::new(),
                            },
                            InterfaceRelationCategory::ServiceBridge,
                            ResolutionStatus::ResolvedInternal,
                        );
                        summary.service_bridge_links += 1;
                        summary.interface_occurrences += 1;
                    }
                }
            }
        }
    }

    // Index endpoints by (method, normalized_path)
    let mut ep_index: HashMap<(String, String), Vec<&ResolvedEndpoint>> = HashMap::new();
    for ep in &resolved_endpoints {
        ep_index
            .entry((ep.http_method.clone(), ep.normalized_path.clone()))
            .or_default()
            .push(ep);
    }

    // 4. Match API calls to endpoints with strict ambiguity & dynamic/external guards
    for (caller_file, (_lang, facts)) in inputs.all_file_facts {
        let caller_svc = service_root_for_file(caller_file);
        for call in &facts.api_calls {
            if call.is_dynamic_only {
                summary.unresolved_interface_links += 1;
                continue;
            }
            if call.is_external_url {
                summary.external_interface_links += 1;
                continue;
            }
            let norm_call = normalize_route_path(&call.raw_url);
            let mut matches: Vec<&ResolvedEndpoint> = ep_index
                .get(&(call.http_method.clone(), norm_call.clone()))
                .cloned()
                .unwrap_or_default();
            if matches.is_empty() {
                if let Some(any_matches) = ep_index.get(&("ANY".to_string(), norm_call.clone())) {
                    matches.extend(any_matches.iter().copied());
                }
            }

            if matches.is_empty() {
                if norm_call.starts_with("/api") || norm_call.starts_with("/ai") {
                    summary.unresolved_interface_links += 1;
                }
                continue;
            }

            // Filter by explicit service association if multiple backend services exist
            if backend_services.len() > 1 {
                let bridged = service_bridges.get(&caller_svc);
                let scoped: Vec<&ResolvedEndpoint> = matches
                    .iter()
                    .copied()
                    .filter(|ep| {
                        let ep_svc = service_root_for_file(&ep.declaration_file_id);
                        ep_svc == caller_svc || bridged.is_some_and(|b| b.contains(&ep_svc))
                    })
                    .collect();
                if !scoped.is_empty() {
                    matches = scoped;
                }
            }

            let distinct_targets: BTreeSet<&str> = matches
                .iter()
                .map(|ep| {
                    ep.handler_file_id
                        .as_deref()
                        .unwrap_or(ep.declaration_file_id.as_str())
                })
                .collect();

            if distinct_targets.len() > 1 {
                // Ambiguous multi-service match -> reject without guessing
                summary.ambiguous_interface_links += 1;
                continue;
            }

            let ep = matches[0];
            let target_file = ep
                .handler_file_id
                .as_deref()
                .unwrap_or(ep.declaration_file_id.as_str());
            let mut witnesses = Vec::new();
            if ep.handler_file_id.is_some() {
                witnesses.push(format!("{}:{}", ep.declaration_file_id, ep.line));
            }
            graph.add_interface_evidence_or_edge(
                caller_file,
                target_file,
                InterfaceEvidence {
                    origin_file_id: caller_file.clone(),
                    mechanism: call
                        .wrapper_name
                        .as_ref()
                        .map(|w| format!("{}:{w}", call.framework))
                        .unwrap_or_else(|| call.framework.clone()),
                    http_method: Some(call.http_method.clone()),
                    route_or_contract: call.raw_url.clone(),
                    normalized_path: Some(norm_call),
                    handler_symbol: ep.handler_symbol.clone(),
                    schema_ref: None,
                    service_association: Some(service_root_for_file(target_file)),
                    line: Some(call.line),
                    column: Some(call.column),
                    status_label: "resolved".to_string(),
                    supporting_witnesses: witnesses,
                },
                InterfaceRelationCategory::ApiCall,
                ResolutionStatus::ResolvedInternal,
            );
            summary.api_call_links += 1;
            summary.interface_occurrences += 1;
        }
    }

    // 5. Local JSON Schema $ref & OpenAPI 3.0/3.1 contract links
    for file_id in inputs.known_files {
        let lower = file_id.to_ascii_lowercase();
        if !(lower.ends_with(".json") || lower.ends_with(".yaml") || lower.ends_with(".yml")) {
            continue;
        }
        if lower.ends_with("package-lock.json") || lower.ends_with("tsconfig.json") {
            continue;
        }
        let Some(text) = read_bounded_text(inputs.source, file_id) else {
            continue;
        };
        if lower.ends_with(".json") {
            if let Ok(val) = serde_json::from_str::<Value>(&text) {
                let is_schema_or_openapi = val.get("$schema").is_some()
                    || val.get("openapi").is_some()
                    || text.contains("\"$ref\"");
                if !is_schema_or_openapi {
                    continue;
                }
                summary.contract_files_examined += 1;
                let mut refs = Vec::new();
                collect_json_refs(&val, &mut refs, 0);
                for ref_str in refs {
                    record_contract_ref(file_id, &ref_str, inputs.known_files, graph, &mut summary);
                }
                if let Some(paths) = val.get("paths").and_then(Value::as_object) {
                    for (raw_path, path_obj) in paths {
                        if let Some(ops) = path_obj.as_object() {
                            for method_key in ops.keys() {
                                let method_upper = method_key.to_ascii_uppercase();
                                if matches!(
                                    method_upper.as_str(),
                                    "GET"
                                        | "POST"
                                        | "PUT"
                                        | "PATCH"
                                        | "DELETE"
                                        | "HEAD"
                                        | "OPTIONS"
                                ) {
                                    link_openapi_op(
                                        file_id,
                                        &method_upper,
                                        raw_path,
                                        &ep_index,
                                        graph,
                                        &mut summary,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        } else if text.contains("openapi:") || text.contains("$ref:") {
            summary.contract_files_examined += 1;
            extract_yaml_contract_links(
                file_id,
                &text,
                inputs.known_files,
                &ep_index,
                graph,
                &mut summary,
            );
        }
    }

    summary.interface_pairs = graph.interface_edge_count();
    summary
}

fn collect_json_refs(val: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 32 || out.len() >= 256 {
        return;
    }
    match val {
        Value::Object(map) => {
            if let Some(Value::String(r)) = map.get("$ref") {
                out.push(r.clone());
            }
            for v in map.values() {
                collect_json_refs(v, out, depth + 1);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_json_refs(v, out, depth + 1);
            }
        }
        _ => {}
    }
}

fn record_contract_ref(
    origin_file_id: &str,
    ref_str: &str,
    known_files: &HashSet<String>,
    graph: &mut CanonicalGraph,
    summary: &mut InterfaceCoverageSummary,
) {
    let trimmed = ref_str.trim().trim_matches('"').trim_matches('\'');
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        summary.external_interface_links += 1;
        return;
    }
    if let Some(target_file) = resolve_safe_relative_file(origin_file_id, trimmed, known_files) {
        graph.add_interface_evidence_or_edge(
            origin_file_id,
            &target_file,
            InterfaceEvidence {
                origin_file_id: origin_file_id.to_string(),
                mechanism: "json_schema_ref".to_string(),
                http_method: None,
                route_or_contract: trimmed.to_string(),
                normalized_path: None,
                handler_symbol: None,
                schema_ref: Some(trimmed.to_string()),
                service_association: None,
                line: None,
                column: None,
                status_label: "resolved".to_string(),
                supporting_witnesses: Vec::new(),
            },
            InterfaceRelationCategory::ContractReference,
            ResolutionStatus::ResolvedInternal,
        );
        summary.contract_reference_links += 1;
        summary.interface_occurrences += 1;
    } else {
        summary.unresolved_interface_links += 1;
    }
}

fn link_openapi_op(
    spec_file_id: &str,
    method_upper: &str,
    raw_path: &str,
    ep_index: &HashMap<(String, String), Vec<&ResolvedEndpoint>>,
    graph: &mut CanonicalGraph,
    summary: &mut InterfaceCoverageSummary,
) {
    let norm = normalize_route_path(raw_path);
    if let Some(matches) = ep_index.get(&(method_upper.to_string(), norm.clone())) {
        let targets: BTreeSet<&str> = matches
            .iter()
            .map(|ep| {
                ep.handler_file_id
                    .as_deref()
                    .unwrap_or(ep.declaration_file_id.as_str())
            })
            .collect();
        if targets.len() == 1 {
            let ep = matches[0];
            let target_file = ep
                .handler_file_id
                .as_deref()
                .unwrap_or(ep.declaration_file_id.as_str());
            graph.add_interface_evidence_or_edge(
                spec_file_id,
                target_file,
                InterfaceEvidence {
                    origin_file_id: spec_file_id.to_string(),
                    mechanism: "openapi_operation".to_string(),
                    http_method: Some(method_upper.to_string()),
                    route_or_contract: raw_path.to_string(),
                    normalized_path: Some(norm),
                    handler_symbol: ep.handler_symbol.clone(),
                    schema_ref: None,
                    service_association: Some(service_root_for_file(target_file)),
                    line: None,
                    column: None,
                    status_label: "resolved".to_string(),
                    supporting_witnesses: Vec::new(),
                },
                InterfaceRelationCategory::ContractReference,
                ResolutionStatus::ResolvedInternal,
            );
            summary.contract_reference_links += 1;
            summary.interface_occurrences += 1;
        } else if targets.len() > 1 {
            summary.ambiguous_interface_links += 1;
        }
    }
}

fn extract_yaml_contract_links(
    file_id: &str,
    text: &str,
    known_files: &HashSet<String>,
    ep_index: &HashMap<(String, String), Vec<&ResolvedEndpoint>>,
    graph: &mut CanonicalGraph,
    summary: &mut InterfaceCoverageSummary,
) {
    let mut in_paths = false;
    let mut paths_indent = 0usize;
    let mut current_path: Option<(String, usize)> = None;
    for line in text.lines().take(4096) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if let Some(rest) = trimmed
            .strip_prefix("$ref:")
            .or_else(|| trimmed.strip_prefix("- $ref:"))
        {
            record_contract_ref(file_id, rest, known_files, graph, summary);
            continue;
        }
        if trimmed == "paths:" {
            in_paths = true;
            paths_indent = indent;
            current_path = None;
            continue;
        }
        if in_paths {
            if indent <= paths_indent {
                in_paths = false;
                current_path = None;
                continue;
            }
            if let Some(key) = trimmed.strip_suffix(':') {
                let unquoted = key.trim_matches('"').trim_matches('\'');
                if unquoted.starts_with('/') {
                    current_path = Some((unquoted.to_string(), indent));
                } else if let Some((ref p, p_indent)) = current_path {
                    if indent > p_indent {
                        let method_upper = unquoted.to_ascii_uppercase();
                        if matches!(
                            method_upper.as_str(),
                            "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
                        ) {
                            link_openapi_op(file_id, &method_upper, p, ep_index, graph, summary);
                        }
                    }
                }
            }
        }
    }
}
