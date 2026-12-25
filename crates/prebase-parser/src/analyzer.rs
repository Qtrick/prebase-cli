use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tracing::{debug, info, warn};

use prebase_core::graph::CanonicalGraph;
use prebase_core::index::GraphIndex;
use prebase_core::model::{
    AnalysisCoverage, AnalysisIssue, FileNode, GraphSnapshot, NodeAnalysisStatus, ResolutionStatus,
};
use prebase_core::scanner::{DiscoveredFile, RepositoryScanner, ScanOutput, ScannerConfig};
use prebase_core::{RepoContentSource, WorkingTreeSource};

use crate::ast::{ParseLocation, ParsedImport, SourceParser};
use crate::resolver::{ImportResolver, ResolvedTarget, RustCrateInfo, UnresolvedReasonKind};
use crate::tsconfig::TsConfig;

const EXTRACTION_CACHE_VERSION: u32 = 1;
pub const MAX_EXTRACTION_CACHE_ENTRIES: usize = 8192;
pub const MAX_EXTRACTION_CACHE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ExtractionCacheKey {
    version: u32,
    extension: String,
    content_sha256: [u8; 32],
}

#[derive(Debug, Clone)]
struct CachedExtraction {
    imports: Vec<ParsedImport>,
    parse_location: Option<ParseLocation>,
    approx_bytes: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ExtractionStats {
    pub cache_hits: usize,
    pub cache_misses: usize,
    pub files_parsed: usize,
    pub evictions: usize,
    pub cache_entries: usize,
    pub cache_approx_bytes: usize,
}

struct ExtractionCacheInner {
    max_entries: usize,
    max_bytes: usize,
    approx_bytes: usize,
    tick: u64,
    lru_order: BTreeMap<u64, ExtractionCacheKey>,
    entries: HashMap<ExtractionCacheKey, (u64, CachedExtraction)>,
    evictions: usize,
}

/// Bounded content-addressed LRU cache of pure AST extraction facts (`ParsedImport` + `ParseLocation`).
/// Keyed by `(extraction_version, file_extension, content_sha256)` after a safe read succeeds;
/// never caches read errors or path aliases, and always lets `ImportResolver` run over the full repo.
pub struct ExtractionCache {
    inner: Mutex<ExtractionCacheInner>,
}

impl Default for ExtractionCache {
    fn default() -> Self {
        Self::new(MAX_EXTRACTION_CACHE_ENTRIES, MAX_EXTRACTION_CACHE_BYTES)
    }
}

impl ExtractionCache {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(ExtractionCacheInner {
                max_entries: max_entries.max(1),
                max_bytes: max_bytes.max(1024),
                approx_bytes: 0,
                tick: 0,
                lru_order: BTreeMap::new(),
                entries: HashMap::new(),
                evictions: 0,
            }),
        }
    }

    pub fn clear(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.lru_order.clear();
        inner.entries.clear();
        inner.approx_bytes = 0;
    }

    pub fn stats_snapshot(&self) -> (usize, usize, usize) {
        let inner = self.inner.lock().unwrap();
        (inner.entries.len(), inner.approx_bytes, inner.evictions)
    }

    fn get(&self, key: &ExtractionCacheKey) -> Option<(Vec<ParsedImport>, Option<ParseLocation>)> {
        let mut inner = self.inner.lock().unwrap();
        let new_tick = inner.tick.wrapping_add(1);
        inner.tick = new_tick;
        let old_tick = {
            let entry = inner.entries.get_mut(key)?;
            let old = entry.0;
            entry.0 = new_tick;
            old
        };
        inner.lru_order.remove(&old_tick);
        inner.lru_order.insert(new_tick, key.clone());
        let entry = &inner.entries.get(key)?.1;
        Some((entry.imports.clone(), entry.parse_location.clone()))
    }

    fn insert(
        &self,
        key: ExtractionCacheKey,
        imports: Vec<ParsedImport>,
        parse_location: Option<ParseLocation>,
    ) {
        let mut approx_bytes = 128 + key.extension.len();
        for imp in &imports {
            approx_bytes += 64 + imp.specifier.len();
        }
        let mut inner = self.inner.lock().unwrap();
        if approx_bytes > inner.max_bytes {
            return;
        }
        if let Some((old_tick, old_val)) = inner.entries.remove(&key) {
            inner.lru_order.remove(&old_tick);
            inner.approx_bytes = inner.approx_bytes.saturating_sub(old_val.approx_bytes);
        }
        while inner.entries.len() >= inner.max_entries
            || (!inner.entries.is_empty() && inner.approx_bytes + approx_bytes > inner.max_bytes)
        {
            let Some((&oldest_tick, _)) = inner.lru_order.iter().next() else {
                break;
            };
            if let Some(oldest_key) = inner.lru_order.remove(&oldest_tick) {
                if let Some((_, evicted)) = inner.entries.remove(&oldest_key) {
                    inner.approx_bytes = inner.approx_bytes.saturating_sub(evicted.approx_bytes);
                    inner.evictions += 1;
                }
            }
        }
        let tick = inner.tick.wrapping_add(1);
        inner.tick = tick;
        inner.approx_bytes += approx_bytes;
        inner.lru_order.insert(tick, key.clone());
        inner.entries.insert(
            key,
            (
                tick,
                CachedExtraction {
                    imports,
                    parse_location,
                    approx_bytes,
                },
            ),
        );
    }
}

#[derive(Debug)]
pub struct AnalysisResult {
    pub snapshot: GraphSnapshot,
    pub index: GraphIndex,
    pub duration_ms: u128,
    pub extraction_stats: ExtractionStats,
}

pub struct RepositoryAnalyzer {
    scanner_config: ScannerConfig,
    extraction_cache: Option<Arc<ExtractionCache>>,
}

impl Default for RepositoryAnalyzer {
    fn default() -> Self {
        Self::new(ScannerConfig::default())
    }
}

impl RepositoryAnalyzer {
    pub fn new(scanner_config: ScannerConfig) -> Self {
        Self {
            scanner_config,
            extraction_cache: None,
        }
    }

    pub fn with_extraction_cache(
        scanner_config: ScannerConfig,
        extraction_cache: Arc<ExtractionCache>,
    ) -> Self {
        Self {
            scanner_config,
            extraction_cache: Some(extraction_cache),
        }
    }

    pub fn analyze_path(&self, repo_path: &Path) -> Result<AnalysisResult, String> {
        self.analyze_path_cancellable(repo_path, || false)
    }

    pub fn analyze_path_cancellable<F: Fn() -> bool + Send + Sync>(
        &self,
        repo_path: &Path,
        is_cancelled: F,
    ) -> Result<AnalysisResult, String> {
        let start_time = Instant::now();
        if is_cancelled() {
            return Err("Analysis cancelled before starting".to_string());
        }

        let scanner = RepositoryScanner::new(repo_path, self.scanner_config.clone())
            .map_err(|e| format!("Failed to initialize repository scanner: {e}"))?;

        let repo_id = scanner.repository_id();
        let scan_output = scanner.scan_with_cancellation(&is_cancelled);
        if is_cancelled() {
            return Err("Analysis cancelled during scan".to_string());
        }

        info!(
            "Discovered {} candidate files in {} (excluded: {}, traversal errors: {})",
            scan_output.discovered.len(),
            repo_path.display(),
            scan_output.excluded_count,
            scan_output.traversal_errors.len(),
        );

        let (result, extraction_stats) = self.analyze_discovered_with_stats(
            scanner.root(),
            &repo_id,
            scan_output,
            1, // Initial revision
            &is_cancelled,
        )?;

        let duration_ms = start_time.elapsed().as_millis();
        info!("Repository analysis completed in {duration_ms} ms");

        Ok(AnalysisResult {
            snapshot: result.0,
            index: result.1,
            duration_ms,
            extraction_stats,
        })
    }

    pub fn analyze_discovered(
        &self,
        root: &Path,
        repository_id: &str,
        discovered_files: Vec<DiscoveredFile>,
        excluded_count: usize,
        revision: u64,
    ) -> Result<(GraphSnapshot, GraphIndex), String> {
        let (res, _) = self.analyze_discovered_with_stats(
            root,
            repository_id,
            ScanOutput {
                discovered: discovered_files,
                excluded_count,
                traversal_errors: Vec::new(),
            },
            revision,
            &|| false,
        )?;
        Ok(res)
    }

    fn analyze_discovered_with_stats(
        &self,
        root: &Path,
        repository_id: &str,
        scan_output: ScanOutput,
        revision: u64,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<((GraphSnapshot, GraphIndex), ExtractionStats), String> {
        let source = WorkingTreeSource::new(root.to_path_buf());
        self.analyze_with_source_stats(&source, repository_id, scan_output, revision, is_cancelled)
    }

    pub fn analyze_with_source(
        &self,
        source: &dyn RepoContentSource,
        repository_id: &str,
        scan_output: ScanOutput,
        revision: u64,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<(GraphSnapshot, GraphIndex), String> {
        let (res, _) = self.analyze_with_source_stats(
            source,
            repository_id,
            scan_output,
            revision,
            is_cancelled,
        )?;
        Ok(res)
    }

    pub fn analyze_with_source_stats(
        &self,
        source: &dyn RepoContentSource,
        repository_id: &str,
        scan_output: ScanOutput,
        revision: u64,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<((GraphSnapshot, GraphIndex), ExtractionStats), String> {
        let mut graph = CanonicalGraph::new();
        let discovered_files = scan_output.discovered;
        let excluded_count = scan_output.excluded_count;
        let traversal_errors = scan_output.traversal_errors;
        let mut known_files = HashSet::with_capacity(discovered_files.len());

        for file in &discovered_files {
            known_files.insert(file.relative_path.clone());
            graph.add_node(FileNode {
                id: file.relative_path.clone(),
                relative_path: file.relative_path.clone(),
                filename: file.filename.clone(),
                language: Self::infer_language(&file.extension),
                size_bytes: file.size_bytes,
                file_kind: file.file_kind,
                analysis_status: if file.is_supported_language {
                    NodeAnalysisStatus::Pending
                } else {
                    NodeAnalysisStatus::Unsupported
                },
                direct_dependency_count: 0,
                direct_dependent_count: 0,
            });
        }

        let mut configs = Vec::new();
        if let Some(root_cfg) = TsConfig::load_from_source(source, "tsconfig.json") {
            configs.push(root_cfg);
        }

        for file in &discovered_files {
            if file.filename == "tsconfig.json"
                && !file.relative_path.is_empty()
                && file.relative_path != "tsconfig.json"
            {
                if let Some(pkg_cfg) = TsConfig::load_from_source(source, &file.relative_path) {
                    configs.push(pkg_cfg);
                }
            }
        }

        // Discover workspace package.json manifests and index package names to entry files
        let mut workspace_packages = std::collections::HashMap::new();

        for file in &discovered_files {
            if file.filename == "package.json" {
                if let Ok(content) = source.read_file_to_string(&file.relative_path, 256 * 1024) {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
                        if let Some(pkg_name) = v.get("name").and_then(|n| n.as_str()) {
                            let pkg_dir = Path::new(&file.relative_path)
                                .parent()
                                .unwrap_or_else(|| Path::new(""));

                            let mut entry_candidate: Option<String> = None;
                            if let Some(main_val) = v.get("main").and_then(|m| m.as_str()) {
                                let target = pkg_dir.join(main_val.trim_start_matches("./"));
                                if let Some(norm) = ImportResolver::normalize_path(&target) {
                                    entry_candidate = Some(norm);
                                }
                            } else if let Some(types_val) = v.get("types").and_then(|t| t.as_str())
                            {
                                let target = pkg_dir.join(types_val.trim_start_matches("./"));
                                if let Some(norm) = ImportResolver::normalize_path(&target) {
                                    entry_candidate = Some(norm);
                                }
                            }

                            if entry_candidate.is_none() {
                                for candidate in &[
                                    "src/index.ts",
                                    "src/index.tsx",
                                    "src/index.js",
                                    "index.ts",
                                    "index.js",
                                ] {
                                    let target = pkg_dir.join(candidate);
                                    if let Some(norm) = ImportResolver::normalize_path(&target) {
                                        if known_files.contains(&norm) {
                                            entry_candidate = Some(norm);
                                            break;
                                        }
                                    }
                                }
                            }

                            if let Some(entry) = entry_candidate {
                                workspace_packages.insert(pkg_name.to_string(), entry);
                            }
                        }
                    }
                }
            }
        }

        // Discover Cargo.toml manifests and index Rust crate names and source directories
        let mut rust_crates = std::collections::HashMap::new();

        for file in &discovered_files {
            if file.filename == "Cargo.toml" {
                if let Ok(content) = source.read_file_to_string(&file.relative_path, 256 * 1024) {
                    if let Ok(toml_val) = toml::from_str::<toml::Value>(&content) {
                        let crate_dir = Path::new(&file.relative_path)
                            .parent()
                            .unwrap_or_else(|| Path::new(""))
                            .to_string_lossy()
                            .replace('\\', "/");

                        if let Some(pkg) = toml_val.get("package") {
                            if let Some(name) = pkg.get("name").and_then(|n| n.as_str()) {
                                let norm_name = name.replace('-', "_");
                                let src_dir = if crate_dir.is_empty() {
                                    "src".to_string()
                                } else {
                                    format!("{crate_dir}/src")
                                };

                                let lib_cand = format!("{src_dir}/lib.rs");
                                let lib_entry = if known_files.contains(&lib_cand) {
                                    Some(lib_cand)
                                } else {
                                    None
                                };

                                let main_cand = format!("{src_dir}/main.rs");
                                let main_entry = if known_files.contains(&main_cand) {
                                    Some(main_cand)
                                } else {
                                    None
                                };

                                rust_crates.insert(
                                    norm_name.clone(),
                                    RustCrateInfo {
                                        name: name.to_string(),
                                        normalized_name: norm_name,
                                        crate_dir,
                                        src_dir,
                                        lib_entry,
                                        main_entry,
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }

        let resolver =
            ImportResolver::with_all(known_files, configs, workspace_packages, rust_crates);
        let mut parser = SourceParser::new();

        let analyzed_counter = AtomicUsize::new(0);
        let mut issues = Vec::new();

        for err_msg in traversal_errors {
            issues.push(AnalysisIssue {
                file_path: ".".to_string(),
                issue_kind: "TraversalError".to_string(),
                message: err_msg,
                line: None,
                column: None,
            });
        }

        let mut stats = ExtractionStats::default();

        let mut external_ref_count = 0usize;
        let mut unresolved_ref_count = 0usize;
        let unsupported_file_count = discovered_files
            .iter()
            .filter(|f| !f.is_supported_language)
            .count();

        for file in &discovered_files {
            if is_cancelled() {
                return Err("Analysis cancelled during AST parsing".to_string());
            }
            if !file.is_supported_language {
                continue;
            }

            let content = match source.read_file_to_string(&file.relative_path, 2 * 1024 * 1024) {
                Ok(c) => c,
                Err(e) => {
                    warn!("Could not read file {}: {e}", file.relative_path);
                    if let Some(node) = graph.get_node_mut(&file.relative_path) {
                        node.analysis_status = NodeAnalysisStatus::Failed;
                    }
                    issues.push(AnalysisIssue {
                        file_path: file.relative_path.clone(),
                        issue_kind: "FileReadError".to_string(),
                        message: format!("Failed to read file: {e}"),
                        line: None,
                        column: None,
                    });
                    continue;
                }
            };

            let cache_key = self.extraction_cache.as_ref().map(|_| {
                let mut hasher = Sha256::new();
                hasher.update(content.as_bytes());
                let digest: [u8; 32] = hasher.finalize().into();
                ExtractionCacheKey {
                    version: EXTRACTION_CACHE_VERSION,
                    extension: file.extension.clone(),
                    content_sha256: digest,
                }
            });

            let cached = cache_key
                .as_ref()
                .and_then(|key| self.extraction_cache.as_ref().and_then(|c| c.get(key)));

            let (parsed_imports, parse_location) = if let Some(hit) = cached {
                stats.cache_hits += 1;
                hit
            } else {
                stats.cache_misses += 1;
                stats.files_parsed += 1;
                match parser.parse_file_with_location(&file.extension, &content) {
                    Ok(res) => {
                        if let (Some(cache), Some(key)) = (&self.extraction_cache, cache_key) {
                            cache.insert(key, res.0.clone(), res.1.clone());
                        }
                        res
                    }
                    Err(e) => {
                        warn!("Parser error in {}: {e}", file.relative_path);
                        if let Some(node) = graph.get_node_mut(&file.relative_path) {
                            node.analysis_status = NodeAnalysisStatus::Failed;
                        }
                        issues.push(AnalysisIssue {
                            file_path: file.relative_path.clone(),
                            issue_kind: "ParseError".to_string(),
                            message: e,
                            line: None,
                            column: None,
                        });
                        continue;
                    }
                }
            };

            if let Some(location) = parse_location {
                issues.push(AnalysisIssue {
                    file_path: file.relative_path.clone(),
                    issue_kind: "SyntaxWarning".to_string(),
                    message: format!("Parser could not fully parse this source (recovery span {}:{}–{}:{}); partial AST analyzed. This may indicate invalid syntax or a grammar limitation; compiler validity is not determined by this analysis.", location.line, location.column, location.end_line, location.end_column),
                    line: Some(location.line),
                    column: Some(location.column),
                });
                if let Some(node) = graph.get_node_mut(&file.relative_path) {
                    node.analysis_status = NodeAnalysisStatus::PartiallyAnalyzed;
                }
            } else if let Some(node) = graph.get_node_mut(&file.relative_path) {
                node.analysis_status = NodeAnalysisStatus::Analyzed;
            }
            analyzed_counter.fetch_add(1, Ordering::Relaxed);

            for imp in parsed_imports {
                let (resolved, resolution_basis) =
                    resolver.resolve_with_basis(&file.relative_path, &imp.specifier);
                let is_type_only = imp.is_type_only || file.extension == ".pyi";
                let evidence = prebase_core::model::DependencyEvidence {
                    source_file_id: file.relative_path.clone(),
                    import_specifier: imp.specifier.clone(),
                    line: imp.line,
                    column: imp.column,
                    relationship_kind: imp.relationship_kind,
                    is_type_only,
                    resolution_basis,
                };

                match resolved {
                    ResolvedTarget::Internal(target_rel_path) => {
                        if !graph.has_node(&target_rel_path) {
                            unresolved_ref_count += 1;
                            issues.push(AnalysisIssue {
                                file_path: file.relative_path.clone(),
                                issue_kind: "UnresolvedInternalTarget".to_string(),
                                message: format!(
                                    "Import '{}' resolved to '{}', but target file is not indexed in repository",
                                    imp.specifier, target_rel_path
                                ),
                                line: Some(imp.line),
                                column: Some(imp.column),
                            });
                        } else {
                            graph.add_evidence_or_edge(
                                &file.relative_path,
                                &target_rel_path,
                                evidence,
                                imp.relationship_kind,
                                ResolutionStatus::ResolvedInternal,
                            );
                        }
                    }
                    ResolvedTarget::Unresolved(unresolved_kind, reason) => {
                        unresolved_ref_count += 1;
                        debug!("Unresolved import in {}: {reason}", file.relative_path);
                        let issue_kind = match unresolved_kind {
                            UnresolvedReasonKind::MissingInternalTarget
                            | UnresolvedReasonKind::MissingWorkspaceTarget
                            | UnresolvedReasonKind::MissingAliasTarget => {
                                "UnresolvedInternalTarget".to_string()
                            }
                            _ => "UnresolvedImport".to_string(),
                        };
                        issues.push(AnalysisIssue {
                            file_path: file.relative_path.clone(),
                            issue_kind,
                            message: reason
                                .chars()
                                .filter(|c| !c.is_control())
                                .take(512)
                                .collect(),
                            line: Some(imp.line),
                            column: Some(imp.column),
                        });
                    }
                    ResolvedTarget::External(_) => {
                        external_ref_count += 1;
                    }
                    ResolvedTarget::Unsupported(reason) => {
                        unresolved_ref_count += 1;
                        issues.push(AnalysisIssue {
                            file_path: file.relative_path.clone(),
                            issue_kind: "UnsupportedImport".to_string(),
                            message: reason
                                .chars()
                                .filter(|c| !c.is_control())
                                .take(512)
                                .collect(),
                            line: Some(imp.line),
                            column: Some(imp.column),
                        });
                    }
                }
            }
        }

        for issue in &issues {
            graph.add_issue(issue.clone());
        }

        let total_analyzed = analyzed_counter.load(Ordering::Relaxed);
        let supported_count = discovered_files
            .iter()
            .filter(|f| f.is_supported_language)
            .count();

        let coverage = AnalysisCoverage {
            total_discovered: discovered_files.len(),
            total_analyzed,
            total_excluded: excluded_count,
            total_issues: issues.len(),
            is_complete: issues.is_empty() && total_analyzed == supported_count,
            total_external_references: external_ref_count,
            total_unresolved_references: unresolved_ref_count,
            total_unsupported_files: unsupported_file_count,
        };

        let snapshot = graph.build_snapshot(repository_id, revision, coverage);
        let index = GraphIndex::build(&snapshot);

        if let Some(cache) = &self.extraction_cache {
            let (entries, bytes, evictions) = cache.stats_snapshot();
            stats.cache_entries = entries;
            stats.cache_approx_bytes = bytes;
            stats.evictions = evictions;
        }

        Ok(((snapshot, index), stats))
    }

    fn infer_language(extension: &str) -> String {
        match extension {
            ".ts" | ".mts" | ".cts" => "typescript".to_string(),
            ".tsx" => "tsx".to_string(),
            ".js" | ".mjs" | ".cjs" => "javascript".to_string(),
            ".jsx" => "jsx".to_string(),
            ".rs" => "rust".to_string(),
            ".py" | ".pyi" => "python".to_string(),
            ".json" => "json".to_string(),
            ".toml" => "toml".to_string(),
            ".css" | ".scss" | ".less" => "css".to_string(),
            ".html" => "html".to_string(),
            ".md" | ".mdx" => "markdown".to_string(),
            _ => "other".to_string(),
        }
    }
}
