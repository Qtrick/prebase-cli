use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use prebase_core::index::GraphIndex;
use prebase_core::model::{FileKind, GraphSnapshot};
use prebase_core::scanner::{DiscoveredFile, RepositoryScanner, ScanOutput};
use prebase_core::{is_safe_relative_path, RepoContentSource, SafeReadError};
use prebase_git::{
    is_valid_commit_hash, BranchComparisonResult, GitEngine, GitTreeEntry, GitTreeEntryKind,
};
use prebase_parser::{ExtractionCache, RepositoryAnalyzer};

pub const MAX_CACHED_REVISIONS: usize = 8;
pub const MAX_CACHED_COMPARISONS: usize = 8;
pub const MAX_CACHED_REVISION_BYTES: usize = 64 * 1024 * 1024;
const MAX_BLOB_BYTES: u64 = 2 * 1024 * 1024; // 2MB
const BLOB_BATCH_CHUNK_SIZE: usize = 400;
const BLOB_BATCH_MAX_BYTES: u64 = 6 * 1024 * 1024; // Keep well under GitEngine's 10MB output cap

#[derive(Clone)]
pub struct CachedRevisionAnalysis {
    pub commit_id: String,
    pub tree_id: String,
    pub snapshot: Arc<GraphSnapshot>,
    pub index: Arc<GraphIndex>,
    pub tree_entries: Arc<HashMap<String, GitTreeEntry>>,
    pub analysis_duration_ms: u64,
    pub approx_bytes: usize,
}

pub fn estimate_revision_bytes(
    snapshot: &GraphSnapshot,
    tree_entries: &HashMap<String, GitTreeEntry>,
) -> usize {
    let mut bytes = 512usize;
    for node in &snapshot.nodes {
        // Account for GraphSnapshot node plus GraphIndex node/adjacency overhead
        bytes += 192 + node.id.len() + node.relative_path.len() + node.filename.len();
    }
    for edge in &snapshot.edges {
        bytes += 176 + edge.id.len() + edge.source_file_id.len() + edge.target_file_id.len();
        bytes += edge.evidence.len() * 96;
    }
    for dedge in &snapshot.declared_edges {
        bytes += 176 + dedge.id.len() + dedge.source_file_id.len() + dedge.target_file_id.len();
        bytes += dedge.evidence.len() * 128;
    }
    for iedge in &snapshot.interface_edges {
        bytes += 176 + iedge.id.len() + iedge.source_file_id.len() + iedge.target_file_id.len();
        bytes += iedge.evidence.len() * 160;
    }
    for oedge in &snapshot.operational_edges {
        bytes += 176 + oedge.id.len() + oedge.source_file_id.len() + oedge.target_file_id.len();
        bytes += oedge.evidence.len() * 160;
    }
    bytes += snapshot.workflow_jobs.len() * 128;
    bytes += snapshot.inline_tests.len() * 64;
    bytes += snapshot.service_orders.len() * 96;
    bytes += snapshot.package_scripts.len() * 96;
    bytes += snapshot.workspace_memberships.len() * 96;
    for issue in &snapshot.issues {
        bytes += 96 + issue.file_path.len() + issue.message.len();
    }
    bytes += tree_entries.len() * 144;
    bytes
}

/// Bounded in-memory LRU cache for immutable committed revision analyses (bounded by entry count and optional byte budget).
pub struct RevisionLruCache<V> {
    capacity: usize,
    max_bytes: Option<usize>,
    total_bytes: usize,
    order: VecDeque<String>,
    entries: HashMap<String, (V, usize)>,
}

impl<V: Clone> RevisionLruCache<V> {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            max_bytes: None,
            total_bytes: 0,
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    pub fn with_byte_budget(capacity: usize, max_bytes: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            max_bytes: Some(max_bytes.max(1024)),
            total_bytes: 0,
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    pub fn approx_bytes(&self) -> usize {
        self.total_bytes
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&mut self, key: &str) -> Option<V> {
        let val = self.entries.get(key)?.0.clone();
        self.touch(key);
        Some(val)
    }

    pub fn insert(&mut self, key: String, val: V) {
        self.insert_with_bytes(key, val, 0);
    }

    pub fn insert_with_bytes(&mut self, key: String, val: V, approx_bytes: usize) {
        if let Some((_, old_bytes)) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.entries.len() >= self.capacity
            || (self.max_bytes.is_some_and(|limit| {
                !self.entries.is_empty() && self.total_bytes + approx_bytes > limit
            }))
        {
            if let Some(oldest) = self.order.pop_front() {
                if let Some((_, evicted_bytes)) = self.entries.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(evicted_bytes);
                }
            } else {
                break;
            }
        }
        self.total_bytes += approx_bytes;
        self.order.push_back(key.clone());
        self.entries.insert(key, (val, approx_bytes));
    }

    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
            self.order.push_back(key.to_string());
        }
    }
}

pub type RevisionCache = RevisionLruCache<Arc<CachedRevisionAnalysis>>;
pub type ComparisonCache = RevisionLruCache<Arc<BranchComparisonResult>>;

/// Read-only `RepoContentSource` backed by an immutable Git commit tree and preloaded blobs.
/// Never reads from the physical working directory.
pub struct GitTreeContentSource {
    git: Arc<GitEngine>,
    entries: Arc<HashMap<String, GitTreeEntry>>,
    preloaded_blobs: HashMap<String, Vec<u8>>,
}

impl GitTreeContentSource {
    pub fn new(
        git: Arc<GitEngine>,
        entries: Arc<HashMap<String, GitTreeEntry>>,
        preloaded_blobs: HashMap<String, Vec<u8>>,
    ) -> Self {
        Self {
            git,
            entries,
            preloaded_blobs,
        }
    }
}

impl RepoContentSource for GitTreeContentSource {
    fn read_file_to_string(
        &self,
        relative_path: &str,
        max_bytes: u64,
    ) -> Result<String, SafeReadError> {
        let clean = relative_path.trim_start_matches('/').replace('\\', "/");
        if !is_safe_relative_path(&clean) {
            return Err(SafeReadError::InvalidPath);
        }
        if RepositoryScanner::is_excluded_relative_path(&clean) {
            return Err(SafeReadError::Forbidden(clean));
        }
        let Some(entry) = self.entries.get(&clean) else {
            return Err(SafeReadError::NotFound(clean));
        };
        if entry.kind != GitTreeEntryKind::Blob {
            return Err(SafeReadError::EscapesRoot(clean));
        }
        if entry.size_bytes > max_bytes {
            return Err(SafeReadError::ExceedsLimit {
                actual: entry.size_bytes,
                max: max_bytes,
            });
        }

        let bytes = if let Some(b) = self.preloaded_blobs.get(&entry.object_id) {
            b.clone()
        } else {
            self.git
                .read_blob_bytes(&entry.object_id, max_bytes as usize)
                .map_err(|e| SafeReadError::NotFound(e.to_string()))?
        };

        if bytes.len() as u64 > max_bytes {
            return Err(SafeReadError::ExceedsLimit {
                actual: bytes.len() as u64,
                max: max_bytes,
            });
        }
        if bytes.contains(&0) {
            return Err(SafeReadError::InvalidPath);
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn file_exists(&self, relative_path: &str) -> bool {
        let clean = relative_path.trim_start_matches('/').replace('\\', "/");
        if !is_safe_relative_path(&clean) || RepositoryScanner::is_excluded_relative_path(&clean) {
            return false;
        }
        matches!(
            self.entries.get(&clean).map(|e| e.kind),
            Some(GitTreeEntryKind::Blob)
        )
    }
}

/// Analyzes a resolved immutable Git commit using `GitEngine` + `RepositoryAnalyzer`
/// without modifying or reading the physical working directory.
pub fn analyze_committed_revision(
    git: &Arc<GitEngine>,
    repository_id: &str,
    commit_id: &str,
    tree_id: &str,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CachedRevisionAnalysis, String> {
    analyze_committed_revision_with_cache(
        git,
        repository_id,
        commit_id,
        tree_id,
        None,
        is_cancelled,
    )
}

pub fn analyze_committed_revision_with_cache(
    git: &Arc<GitEngine>,
    repository_id: &str,
    commit_id: &str,
    tree_id: &str,
    extraction_cache: Option<Arc<ExtractionCache>>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CachedRevisionAnalysis, String> {
    if !is_valid_commit_hash(commit_id) {
        return Err(format!("Invalid commit identifier: {commit_id}"));
    }
    if is_cancelled() {
        return Err("Revision analysis cancelled".to_string());
    }

    let start = Instant::now();
    let raw_entries = git
        .list_tree_entries(commit_id)
        .map_err(|e| format!("Failed to enumerate tree for {commit_id}: {e}"))?;

    let mut discovered = Vec::with_capacity(raw_entries.len());
    let mut entry_map = HashMap::with_capacity(raw_entries.len());
    let mut excluded_count = 0usize;
    let mut oids_to_preload: Vec<(String, u64)> = Vec::new();
    let mut seen_oids: HashSet<String> = HashSet::new();

    for entry in raw_entries {
        if RepositoryScanner::is_excluded_relative_path(&entry.relative_path) {
            excluded_count += 1;
            continue;
        }

        let (filename, ext, mut file_kind, mut is_supported) =
            RepositoryScanner::classify_relative_path(&entry.relative_path);

        // Symlinks (120000) and Gitlinks/submodules (160000) are never followed or parsed as source.
        if entry.kind != GitTreeEntryKind::Blob {
            file_kind = FileKind::Other;
            is_supported = false;
        }

        let is_config_manifest = matches!(
            filename.as_str(),
            "tsconfig.json" | "jsconfig.json" | "package.json" | "Cargo.toml"
        );

        if entry.kind == GitTreeEntryKind::Blob
            && entry.size_bytes <= MAX_BLOB_BYTES
            && (is_supported || is_config_manifest)
            && seen_oids.insert(entry.object_id.clone())
        {
            oids_to_preload.push((entry.object_id.clone(), entry.size_bytes));
        }

        discovered.push(DiscoveredFile {
            absolute_path: PathBuf::new(), // Committed files have no physical working-tree path
            relative_path: entry.relative_path.clone(),
            filename,
            extension: ext,
            size_bytes: entry.size_bytes,
            file_kind,
            is_supported_language: is_supported,
        });
        entry_map.insert(entry.relative_path.clone(), entry);
    }

    let mut preloaded_blobs = HashMap::with_capacity(oids_to_preload.len());
    let mut idx = 0;
    while idx < oids_to_preload.len() {
        if is_cancelled() {
            return Err("Revision analysis cancelled during blob loading".to_string());
        }
        let start_idx = idx;
        let mut batch_bytes = 0u64;
        while idx < oids_to_preload.len() && (idx - start_idx) < BLOB_BATCH_CHUNK_SIZE {
            let next_bytes = oids_to_preload[idx].1;
            if idx > start_idx && batch_bytes + next_bytes > BLOB_BATCH_MAX_BYTES {
                break;
            }
            batch_bytes += next_bytes;
            idx += 1;
        }
        let refs: Vec<&str> = oids_to_preload[start_idx..idx]
            .iter()
            .map(|(oid, _)| oid.as_str())
            .collect();
        let batch = git
            .read_blobs_batch(&refs, MAX_BLOB_BYTES as usize)
            .map_err(|e| format!("Failed to read committed blobs: {e}"))?;
        preloaded_blobs.extend(batch);
    }

    let entries_arc = Arc::new(entry_map);
    let source = GitTreeContentSource::new(git.clone(), entries_arc.clone(), preloaded_blobs);
    let scan_output = ScanOutput {
        discovered,
        excluded_count,
        traversal_errors: Vec::new(),
    };

    let analyzer = match extraction_cache {
        Some(cache) => RepositoryAnalyzer::with_extraction_cache(Default::default(), cache),
        None => RepositoryAnalyzer::default(),
    };
    let (snapshot, index) =
        analyzer.analyze_with_source(&source, repository_id, scan_output, 1, is_cancelled)?;

    let duration_ms = start.elapsed().as_millis() as u64;
    let approx_bytes = estimate_revision_bytes(&snapshot, &entries_arc);
    Ok(CachedRevisionAnalysis {
        commit_id: commit_id.to_string(),
        tree_id: tree_id.to_string(),
        snapshot: Arc::new(snapshot),
        index: Arc::new(index),
        tree_entries: entries_arc,
        analysis_duration_ms: duration_ms,
        approx_bytes,
    })
}
