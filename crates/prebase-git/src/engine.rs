use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tracing::debug;

use crate::error::GitError;
use crate::model::{
    BranchCatalog, BranchInfo, BranchKind, CommitDetails, CommitStats, CommitSummary, FileChange,
    FileChangeStatus, FileHistoryResult, GitStatus, GitTreeEntry, GitTreeEntryKind, HistoryPage,
    HistorySearchDateField, HistorySearchItem, HistorySearchMatchKind, HistorySearchParams,
    HistorySearchResult, HistorySearchSort, ResolvedRevision,
};
use crate::topology::assign_topological_lanes;

const GIT_COMMAND_TIMEOUT_SECS: u64 = 10;
const GIT_MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024; // 10MB
const MAX_HISTORY_SCAN_CACHE_ENTRIES: usize = 4;
const MAX_HISTORY_SCAN_CACHE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PATCH_ID_CACHE_ENTRIES: usize = 2048;

#[derive(Debug, Clone)]
pub(crate) enum CachedPatchOutcome {
    Valid {
        patch_id: String,
        partial_excluded: bool,
    },
    Unavailable(crate::model::PatchUnavailableReason),
}

#[derive(Debug, Default)]
pub(crate) struct PatchIdCache {
    order: VecDeque<(String, Option<String>)>,
    entries: HashMap<(String, Option<String>), CachedPatchOutcome>,
}

impl PatchIdCache {
    pub(crate) fn get(&self, key: &(String, Option<String>)) -> Option<CachedPatchOutcome> {
        self.entries.get(key).cloned()
    }

    pub(crate) fn insert(&mut self, key: (String, Option<String>), val: CachedPatchOutcome) {
        if let std::collections::hash_map::Entry::Occupied(mut entry) =
            self.entries.entry(key.clone())
        {
            entry.insert(val);
            return;
        }
        if self.entries.len() >= MAX_PATCH_ID_CACHE_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, val);
    }
}

#[cfg(windows)]
const GIT_CONFIG_NULL_DEVICE: &str = "NUL";
#[cfg(not(windows))]
const GIT_CONFIG_NULL_DEVICE: &str = "/dev/null";

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct HistoryScanCacheKey {
    pinned_head: String,
    file_filter: Option<String>,
    max_scan: usize,
    shallow_state: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedScanRecord {
    hash: String,
    short_hash: String,
    parent_hashes: Vec<String>,
    author_name: String,
    author_timestamp: i64,
    committer_timestamp: i64,
    subject: String,
    body: String,
    topo_index: usize,
}

#[derive(Debug, Clone)]
struct CachedHistoryScan {
    records: Arc<Vec<CachedScanRecord>>,
    truncated_by_scan_limit: bool,
    approx_bytes: usize,
}

#[derive(Debug, Default)]
struct HistoryScanCache {
    order: VecDeque<HistoryScanCacheKey>,
    entries: HashMap<HistoryScanCacheKey, CachedHistoryScan>,
    total_bytes: usize,
    hits: usize,
    misses: usize,
}

impl HistoryScanCache {
    fn get(&mut self, key: &HistoryScanCacheKey) -> Option<(Arc<Vec<CachedScanRecord>>, bool)> {
        if let Some(entry) = self.entries.get(key) {
            let res = (entry.records.clone(), entry.truncated_by_scan_limit);
            self.hits += 1;
            if let Some(pos) = self.order.iter().position(|k| k == key) {
                self.order.remove(pos);
                self.order.push_back(key.clone());
            }
            return Some(res);
        }
        self.misses += 1;
        None
    }

    fn insert(
        &mut self,
        key: HistoryScanCacheKey,
        records: Arc<Vec<CachedScanRecord>>,
        truncated_by_scan_limit: bool,
        approx_bytes: usize,
    ) {
        if approx_bytes > MAX_HISTORY_SCAN_CACHE_BYTES {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.approx_bytes);
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.entries.len() >= MAX_HISTORY_SCAN_CACHE_ENTRIES
            || (!self.entries.is_empty()
                && self.total_bytes + approx_bytes > MAX_HISTORY_SCAN_CACHE_BYTES)
        {
            if let Some(oldest) = self.order.pop_front() {
                if let Some(evicted) = self.entries.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(evicted.approx_bytes);
                }
            } else {
                break;
            }
        }
        self.total_bytes += approx_bytes;
        self.order.push_back(key.clone());
        self.entries.insert(
            key,
            CachedHistoryScan {
                records,
                truncated_by_scan_limit,
                approx_bytes,
            },
        );
    }
}

#[derive(Debug, Clone)]
pub struct GitEngine {
    pub(crate) root_path: PathBuf,
    history_scan_cache: Arc<Mutex<HistoryScanCache>>,
    pub(crate) patch_id_cache: Arc<Mutex<PatchIdCache>>,
}

/// Parses NUL-delimited `git status --porcelain=v1 -z` bytes without trimming
/// leading or trailing whitespace from filenames.
pub(crate) fn parse_porcelain_z_dirty_files(status_bytes: &[u8]) -> Vec<String> {
    let mut dirty_files = Vec::new();
    let mut tokens = status_bytes.split(|&b| b == 0);
    while let Some(tok) = tokens.next() {
        if tok.len() < 3 {
            continue;
        }
        // Porcelain -z format: XY <path>\0 [orig_path\0]
        // First two bytes are status codes; third byte is ASCII space separator.
        // The filename bytes strictly preserve leading and trailing whitespace.
        if tok[2] == b' ' {
            let status_code = &tok[..2];
            let file_path = String::from_utf8_lossy(&tok[3..]).to_string();

            // If status is rename (R) or copy (C), next token is original path
            if status_code[0] == b'R'
                || status_code[0] == b'C'
                || status_code[1] == b'R'
                || status_code[1] == b'C'
            {
                let _ = tokens.next(); // consume orig_path
            }

            if !file_path.is_empty() {
                dirty_files.push(file_path);
            }
        }
    }
    dirty_files
}

impl GitEngine {
    pub fn new(root_path: PathBuf) -> Self {
        Self {
            root_path,
            history_scan_cache: Arc::new(Mutex::new(HistoryScanCache::default())),
            patch_id_cache: Arc::new(Mutex::new(PatchIdCache::default())),
        }
    }

    pub fn history_scan_cache_stats(&self) -> (usize, usize) {
        let guard = self.history_scan_cache.lock().unwrap();
        (guard.hits, guard.misses)
    }

    pub(crate) fn shallow_state_marker(&self) -> Option<String> {
        let is_shallow = self
            .run_git_str(&["rev-parse", "--is-shallow-repository"])
            .ok()
            .is_some_and(|s| s.trim() == "true");
        if !is_shallow {
            return None;
        }
        let shallow_path = self
            .run_git_str(&["rev-parse", "--git-path", "shallow"])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let resolved = shallow_path
            .map(|p| {
                let pb = PathBuf::from(&p);
                if pb.is_absolute() {
                    pb
                } else {
                    self.root_path.join(pb)
                }
            })
            .and_then(|p| std::fs::read_to_string(p).ok())
            .unwrap_or_else(|| "shallow-unknown".to_string());
        Some(resolved)
    }

    pub fn root_path(&self) -> &Path {
        &self.root_path
    }

    /// Executes a bounded, safe, read-only Git subprocess with execution deadline,
    /// output size limits, concurrent pipe draining (preventing OS pipe buffer deadlocks),
    /// and guaranteed child-process cleanup on cancellation.
    pub(crate) fn run_git_cmd(&self, args: &[&str]) -> Result<Vec<u8>, GitError> {
        self.run_git_cmd_internal(args, None, false)
            .map(|(_, out)| out)
    }

    pub(crate) fn run_git_cmd_allow_exit_1(
        &self,
        args: &[&str],
    ) -> Result<(i32, Vec<u8>), GitError> {
        self.run_git_cmd_internal(args, None, true)
    }

    pub(crate) fn run_git_cmd_with_stdin(
        &self,
        args: &[&str],
        stdin_bytes: &[u8],
    ) -> Result<Vec<u8>, GitError> {
        self.run_git_cmd_internal(args, Some(stdin_bytes), false)
            .map(|(_, out)| out)
    }

    fn run_git_cmd_internal(
        &self,
        args: &[&str],
        stdin_bytes: Option<&[u8]>,
        allow_exit_1: bool,
    ) -> Result<(i32, Vec<u8>), GitError> {
        let mut cmd = Command::new("git");
        cmd.current_dir(&self.root_path)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .env_remove("GIT_EXTERNAL_DIFF")
            .env_remove("GIT_COMMON_DIR")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_LITERAL_PATHSPECS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", GIT_CONFIG_NULL_DEVICE)
            .args(args)
            .env("LANG", "C")
            .env("LC_ALL", "C")
            .stdin(if stdin_bytes.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(GitError::Io)?;
        let start = Instant::now();
        let timeout = Duration::from_secs(GIT_COMMAND_TIMEOUT_SECS);

        let stdin_writer = if let Some(bytes) = stdin_bytes {
            let owned = bytes.to_vec();
            let mut stdin_handle = child.stdin.take().unwrap();
            Some(std::thread::spawn(move || {
                let _ = stdin_handle.write_all(&owned);
                let _ = stdin_handle.flush();
                drop(stdin_handle);
            }))
        } else {
            None
        };

        let mut stdout_handle = child.stdout.take().unwrap();
        let mut stderr_handle = child.stderr.take().unwrap();

        let overflow_flag = Arc::new(AtomicBool::new(false));
        let overflow_clone = overflow_flag.clone();

        // Concurrently drain stdout up to max limit. If exceeded, flag immediately
        // and keep draining the pipe so the child process doesn't block while being killed.
        let stdout_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 16384];
            loop {
                match stdout_handle.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if buf.len() <= GIT_MAX_OUTPUT_BYTES {
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.len() > GIT_MAX_OUTPUT_BYTES {
                                overflow_clone.store(true, Ordering::SeqCst);
                            }
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            buf
        });

        // Concurrently drain stderr up to 64KB for diagnostics; discard any further bytes
        // while continuing to drain the pipe to prevent child process buffer deadlocks.
        let stderr_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                match stderr_handle.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if buf.len() < 64 * 1024 {
                            let available = (64 * 1024) - buf.len();
                            let to_take = n.min(available);
                            buf.extend_from_slice(&chunk[..to_take]);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            buf
        });

        loop {
            // Immediate overflow response: kill child immediately without waiting for timeout
            if overflow_flag.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(w) = stdin_writer {
                    let _ = w.join();
                }
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(GitError::OutputLimitExceeded {
                    command: format!("git {}", args.join(" ")),
                    max_bytes: GIT_MAX_OUTPUT_BYTES,
                });
            }

            match child.try_wait().map_err(GitError::Io)? {
                Some(status) => {
                    if let Some(w) = stdin_writer {
                        let _ = w.join();
                    }
                    let stdout = stdout_reader.join().unwrap_or_default();
                    let stderr = stderr_reader.join().unwrap_or_default();

                    if stdout.len() > GIT_MAX_OUTPUT_BYTES || overflow_flag.load(Ordering::SeqCst) {
                        return Err(GitError::OutputLimitExceeded {
                            command: format!("git {}", args.join(" ")),
                            max_bytes: GIT_MAX_OUTPUT_BYTES,
                        });
                    }

                    let exit_code = status.code().unwrap_or(-1);
                    if !status.success() && !(allow_exit_1 && exit_code == 1) {
                        let stderr_str = String::from_utf8_lossy(&stderr).trim().to_string();
                        return Err(GitError::CommandFailed {
                            command: format!("git {}", args.join(" ")),
                            code: status.code(),
                            stderr: stderr_str,
                        });
                    }

                    return Ok((exit_code, stdout));
                }
                None => {
                    if start.elapsed() > timeout {
                        let _ = child.kill();
                        let _ = child.wait();
                        if let Some(w) = stdin_writer {
                            let _ = w.join();
                        }
                        let _ = stdout_reader.join();
                        let _ = stderr_reader.join();
                        return Err(GitError::Timeout {
                            command: format!("git {}", args.join(" ")),
                            duration_secs: GIT_COMMAND_TIMEOUT_SECS,
                        });
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
            }
        }
    }

    /// Executes git command and converts stdout bytes into a UTF-8 string.
    /// Uses lossy UTF-8 conversion (`String::from_utf8_lossy`), which preserves valid
    /// UTF-8 sequences (including multibyte Unicode filenames, messages, and author names)
    /// while replacing invalid byte sequences with U+FFFD to avoid panicking on arbitrary bytes.
    pub(crate) fn run_git_str(&self, args: &[&str]) -> Result<String, GitError> {
        let bytes = self.run_git_cmd(args)?;
        Ok(String::from_utf8_lossy(&bytes).to_string())
    }

    /// Checks if the target directory is inside a valid git repository or git worktree.
    pub fn is_git_repository(&self) -> bool {
        match self.run_git_str(&["rev-parse", "--is-inside-work-tree"]) {
            Ok(out) => out.trim() == "true",
            Err(_) => false,
        }
    }

    /// Checks if target is a Git linked worktree (i.e. `.git` is a pointer file rather than a directory).
    pub fn is_worktree(&self) -> bool {
        let git_meta = self.root_path.join(".git");
        git_meta.is_file()
    }

    /// Returns the HEAD commit hash, or None if empty repository, non-git directory, or unborn branch.
    pub fn get_head_commit(&self) -> Option<String> {
        match self.run_git_str(&["rev-parse", "HEAD"]) {
            Ok(h) => {
                let trimmed = h.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(sanitize_git_text(trimmed))
                }
            }
            Err(_) => None,
        }
    }

    /// Retrieves repository status including active branch, head commit, and uncommitted dirty files,
    /// using null-delimited porcelain format to prevent path-escaping and encoding bugs.
    pub fn get_status(&self) -> Result<GitStatus, GitError> {
        if !self.is_git_repository() {
            return Ok(GitStatus {
                is_git_repo: false,
                is_worktree: false,
                branch: None,
                head_commit: None,
                is_dirty: false,
                dirty_files: Vec::new(),
                status_known: true,
            });
        }

        let is_worktree = self.is_worktree();

        // Branch name or detached HEAD
        let branch = match self.run_git_str(&["branch", "--show-current"]) {
            Ok(b) => {
                let trimmed = b.trim();
                if trimmed.is_empty() {
                    match self.run_git_str(&["rev-parse", "--short", "HEAD"]) {
                        Ok(head) => Some(format!("HEAD (detached at {})", head.trim())),
                        Err(_) => None,
                    }
                } else {
                    Some(sanitize_git_text(trimmed))
                }
            }
            Err(_) => None,
        };

        // Head commit hash
        let head_commit = self.get_head_commit();

        // Parse dirty files using NUL-delimited porcelain format (-z)
        // Format: XY <path>\0 [orig_path\0]
        let mut dirty_files = Vec::new();
        let mut status_known = false;
        if let Ok(status_bytes) = self.run_git_cmd(&["status", "--porcelain=v1", "-z", "-uall"]) {
            status_known = true;
            dirty_files = parse_porcelain_z_dirty_files(&status_bytes);
        }

        let is_dirty = !dirty_files.is_empty();

        Ok(GitStatus {
            is_git_repo: true,
            is_worktree,
            branch,
            head_commit,
            is_dirty,
            dirty_files,
            status_known,
        })
    }

    /// Enumerates local and locally cached remote-tracking branches using bounded,
    /// strictly read-only `git for-each-ref` plumbing. Never mutates HEAD, refs,
    /// index, working tree, or contacts external remotes.
    pub fn get_branches(&self) -> Result<BranchCatalog, GitError> {
        if !self.is_git_repository() {
            return Ok(BranchCatalog {
                is_git_repo: false,
                is_worktree: false,
                is_detached: false,
                is_unborn: false,
                current_branch: None,
                current_ref: None,
                head_commit: None,
                branches: Vec::new(),
            });
        }

        let is_worktree = self.is_worktree();
        let head_commit = self.get_head_commit();

        let current_ref = match self.run_git_str(&["symbolic-ref", "-q", "HEAD"]) {
            Ok(sym) => {
                let trimmed = sym.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
            Err(_) => None,
        };

        let current_branch = current_ref
            .as_deref()
            .map(|r| sanitize_git_text(r.strip_prefix("refs/heads/").unwrap_or(r)));
        let is_detached = current_ref.is_none() && head_commit.is_some();
        let is_unborn = head_commit.is_none();

        let output = self.run_git_cmd(&[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)%09%(symref)%09%(upstream)%09%(objectname)%09%(committerdate:unix)%09%(subject)%00",
            "refs/heads/",
            "refs/remotes/",
        ])?;

        let branches = parse_for_each_ref_output(&output, current_ref.as_deref());

        Ok(BranchCatalog {
            is_git_repo: true,
            is_worktree,
            is_detached,
            is_unborn,
            current_branch,
            current_ref,
            head_commit,
            branches,
        })
    }

    /// Resolves a Git reference or commit expression into canonical immutable commit & tree IDs.
    /// Rejects option-like inputs, whitespace padding, control characters, and non-commit objects.
    pub fn resolve_revision(&self, rev: &str) -> Result<ResolvedRevision, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }
        if rev.is_empty()
            || rev.trim() != rev
            || rev.starts_with('-')
            || rev.chars().any(|c| c.is_control() || is_bidi_control(c))
        {
            return Err(GitError::InvalidRevision(rev.to_string()));
        }

        let commit_spec = format!("{rev}^{{commit}}");
        let commit_out = self
            .run_git_str(&["rev-parse", "--verify", "--end-of-options", &commit_spec])
            .map_err(|_| GitError::InvalidRevision(rev.to_string()))?;
        let commit_id = commit_out.trim().to_string();
        if !is_valid_commit_hash(&commit_id) {
            return Err(GitError::InvalidRevision(rev.to_string()));
        }

        let tree_spec = format!("{commit_id}^{{tree}}");
        let tree_out = self
            .run_git_str(&["rev-parse", "--verify", "--end-of-options", &tree_spec])
            .map_err(|_| GitError::InvalidRevision(rev.to_string()))?;
        let tree_id = tree_out.trim().to_string();
        if !is_valid_commit_hash(&tree_id) {
            return Err(GitError::InvalidRevision(rev.to_string()));
        }

        let short_commit_id: String = commit_id.chars().take(7).collect();
        Ok(ResolvedRevision {
            requested: rev.to_string(),
            commit_id,
            short_commit_id,
            tree_id,
        })
    }

    /// Enumerates all tree entries at a verified commit ID using NUL-delimited `git ls-tree`.
    /// Classifies symlinks (120000) and gitlinks (160000) strictly by mode and rejects
    /// unsafe traversal paths.
    pub fn list_tree_entries(&self, commit_id: &str) -> Result<Vec<GitTreeEntry>, GitError> {
        if !is_valid_commit_hash(commit_id) {
            return Err(GitError::InvalidRevision(commit_id.to_string()));
        }
        let raw = self.run_git_cmd(&["ls-tree", "-r", "-l", "-z", "--full-tree", commit_id])?;
        Ok(parse_ls_tree_output(&raw))
    }

    /// Batch-reads verified blob object IDs using a single `git cat-file --batch` subprocess.
    /// Callers must pre-filter oversized blobs (`> max_blob_bytes`) using `list_tree_entries`.
    pub fn read_blobs_batch(
        &self,
        object_ids: &[&str],
        max_blob_bytes: usize,
    ) -> Result<HashMap<String, Vec<u8>>, GitError> {
        let mut result = HashMap::new();
        if object_ids.is_empty() {
            return Ok(result);
        }

        let mut stdin_buf = String::with_capacity(object_ids.len() * 42);
        for oid in object_ids {
            if !is_valid_commit_hash(oid) {
                return Err(GitError::InvalidRevision((*oid).to_string()));
            }
            stdin_buf.push_str(oid);
            stdin_buf.push('\n');
        }

        let stdout = self.run_git_cmd_with_stdin(&["cat-file", "--batch"], stdin_buf.as_bytes())?;
        parse_cat_file_batch_output(&stdout, max_blob_bytes, &mut result);
        Ok(result)
    }

    /// Reads a single blob by verified object ID with strict size and type enforcement.
    pub fn read_blob_bytes(
        &self,
        object_id: &str,
        max_blob_bytes: usize,
    ) -> Result<Vec<u8>, GitError> {
        if !is_valid_commit_hash(object_id) {
            return Err(GitError::InvalidRevision(object_id.to_string()));
        }
        let mut map = self.read_blobs_batch(&[object_id], max_blob_bytes)?;
        map.remove(object_id).ok_or_else(|| {
            GitError::InvalidRevision(format!(
                "Blob object unavailable or exceeds limit: {object_id}"
            ))
        })
    }

    /// Retrieves paginated commit history anchored at `HEAD` (when `anchor` is `None`)
    /// or at an explicit resolved commit ID (when `anchor` is `Some`).
    pub fn get_history(&self, limit: usize, cursor: Option<&str>) -> Result<HistoryPage, GitError> {
        self.get_history_at(None, limit, cursor)
    }

    pub fn get_history_at(
        &self,
        anchor: Option<&str>,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<HistoryPage, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }

        let current_head = match anchor {
            Some(rev) => {
                if !is_valid_commit_hash(rev) {
                    return Err(GitError::InvalidRevision(rev.to_string()));
                }
                rev.to_string()
            }
            None => match self.get_head_commit() {
                Some(out) => out,
                None => {
                    // Empty repository (unborn branch)
                    return Ok(HistoryPage {
                        commits: Vec::new(),
                        next_cursor: None,
                        has_more: false,
                        total_commits: Some(0),
                    });
                }
            },
        };

        let fetch_limit = limit.clamp(1, 200);

        // Determine traversal pinned HEAD and offset from cursor
        let (pinned_head, offset) = match cursor {
            Some(c) if !c.trim().is_empty() => {
                let cursor_str = c.trim();
                // Cursor format: "<head_sha>:<offset>" or "<head_sha>:<offset>:<last_sha>"
                if let Some((head_part, rest)) = cursor_str.split_once(':') {
                    let head_part = head_part.trim();
                    let offset_part = rest.split(':').next().unwrap_or(rest).trim();
                    if !is_valid_sha(head_part) {
                        return Err(GitError::InvalidRevision(head_part.to_string()));
                    }

                    if anchor.is_some() && head_part != current_head {
                        return Err(GitError::StaleCursor(cursor_str.to_string()));
                    }

                    // Check if pinned_head is equal to current_head or an ancestor of current_head
                    let is_valid_ancestor = if head_part == current_head {
                        true
                    } else {
                        self.run_git_cmd(&["merge-base", "--is-ancestor", head_part, &current_head])
                            .is_ok()
                    };

                    if !is_valid_ancestor {
                        return Err(GitError::StaleCursor(cursor_str.to_string()));
                    }

                    let parsed_offset = offset_part
                        .parse::<usize>()
                        .map_err(|_| GitError::InvalidRevision(cursor_str.to_string()))?;
                    (head_part.to_string(), parsed_offset)
                } else if let Ok(offset_num) = cursor_str.parse::<usize>() {
                    // Plain numeric offset
                    (current_head.clone(), offset_num)
                } else if is_valid_sha(cursor_str) {
                    // Legacy single-SHA cursor:
                    // Check if it's an ancestor of current_head
                    let is_valid_ancestor = if cursor_str == current_head {
                        true
                    } else {
                        self.run_git_cmd(&[
                            "merge-base",
                            "--is-ancestor",
                            cursor_str,
                            &current_head,
                        ])
                        .is_ok()
                    };
                    if !is_valid_ancestor {
                        return Err(GitError::StaleCursor(cursor_str.to_string()));
                    }

                    // For a single SHA cursor, find its index in the topological history from current_head
                    let revs_bytes =
                        self.run_git_cmd(&["rev-list", "--topo-order", &current_head])?;
                    let revs_str = String::from_utf8_lossy(&revs_bytes);
                    let mut found_idx = None;
                    for (idx, line) in revs_str.lines().enumerate() {
                        if line.trim() == cursor_str {
                            found_idx = Some(idx + 1); // continue strictly after cursor
                            break;
                        }
                    }
                    match found_idx {
                        Some(idx) => (current_head.clone(), idx),
                        None => return Err(GitError::StaleCursor(cursor_str.to_string())),
                    }
                } else {
                    return Err(GitError::InvalidRevision(cursor_str.to_string()));
                }
            }
            _ => (current_head.clone(), 0),
        };

        // Total commits reachable from the pinned HEAD
        let total_commits = match self.run_git_str(&["rev-list", "--count", &pinned_head]) {
            Ok(out) => out.trim().parse::<usize>().ok(),
            Err(_) => Some(0),
        };

        let mut args: Vec<String> = vec![
            "log".into(),
            "--topo-order".into(),
            "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00".into(),
            "-n".into(),
            (fetch_limit + 1).to_string(),
        ];

        if offset > 0 {
            args.push(format!("--skip={offset}"));
        }

        args.push(pinned_head.clone());

        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let output_bytes = self.run_git_cmd(&arg_refs)?;

        let mut raw_commits = parse_commits_from_bytes(&output_bytes);

        let has_more = raw_commits.len() > fetch_limit;
        if has_more {
            raw_commits.truncate(fetch_limit);
        }

        let next_offset = offset + raw_commits.len();
        let next_cursor = if has_more {
            let last_hash = raw_commits.last().map(|c| c.hash.as_str()).unwrap_or("");
            Some(format!("{pinned_head}:{next_offset}:{last_hash}"))
        } else {
            None
        };

        assign_topological_lanes(&mut raw_commits);

        Ok(HistoryPage {
            commits: raw_commits,
            next_cursor,
            has_more,
            total_commits,
        })
    }

    /// Fetches commit metadata, stats, and changed files with rename tracking.
    /// Handles merge commits with explicit first-parent comparison basis and label.
    pub fn get_commit_details(&self, hash: &str) -> Result<CommitDetails, GitError> {
        let hash = hash.trim();
        if !is_valid_sha(hash) {
            return Err(GitError::CommitNotFound(hash.to_string()));
        }

        // 1. Commit metadata using NUL-delimited format (%x00)
        let meta_bytes = match self.run_git_cmd(&[
            "log",
            "-1",
            "--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B",
            hash,
        ]) {
            Ok(bytes) => bytes,
            Err(_) => return Err(GitError::CommitNotFound(hash.to_string())),
        };

        let fields: Vec<&[u8]> = meta_bytes.split(|&b| b == 0).collect();
        if fields.len() < 9 {
            return Err(GitError::ParseError("Incomplete commit metadata".into()));
        }

        let commit_hash = String::from_utf8_lossy(fields[0]).trim().to_string();
        let short_hash = if commit_hash.len() >= 7 {
            commit_hash[..7].to_string()
        } else {
            commit_hash.clone()
        };

        let parents_str = String::from_utf8_lossy(fields[1]);
        let parent_hashes: Vec<String> = parents_str
            .split_whitespace()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();

        let author_name = String::from_utf8_lossy(fields[2]).trim().to_string();
        let author_email = String::from_utf8_lossy(fields[3]).trim().to_string();
        let author_date = String::from_utf8_lossy(fields[4]).trim().to_string();
        let committer_name = String::from_utf8_lossy(fields[5]).trim().to_string();
        let committer_email = String::from_utf8_lossy(fields[6]).trim().to_string();
        let committer_date = String::from_utf8_lossy(fields[7]).trim().to_string();
        let message = String::from_utf8_lossy(fields[8]).trim().to_string();

        // 2. Commit stats (insertions, deletions, files_changed)
        let mut stats = CommitStats::default();
        if let Ok(stat_output) = self.run_git_str(&[
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--shortstat",
            "--format=",
            hash,
        ]) {
            parse_shortstat(&stat_output, &mut stats);
        }

        // 3. Changed files with diff-tree -z -M
        let parent_ref = format!("{hash}^1");
        let (diff_args, comparison_basis) = if parent_hashes.is_empty() {
            // Root commit: diff against empty tree
            (
                vec![
                    "diff-tree",
                    "-r",
                    "--root",
                    "-M",
                    "--name-status",
                    "-z",
                    hash,
                ],
                None,
            )
        } else if parent_hashes.len() == 1 {
            // Single-parent commit
            (
                vec![
                    "diff-tree",
                    "-r",
                    "-M",
                    "--name-status",
                    "-z",
                    &parent_ref,
                    hash,
                ],
                None,
            )
        } else {
            // Merge commit: diff against first parent by default, and clearly label comparison basis
            let p0_short = if parent_hashes[0].len() >= 7 {
                &parent_hashes[0][..7]
            } else {
                &parent_hashes[0]
            };
            (
                vec![
                    "diff-tree",
                    "-r",
                    "-M",
                    "--name-status",
                    "-z",
                    &parent_ref,
                    hash,
                ],
                Some(format!("First parent ({p0_short})")),
            )
        };

        let diff_bytes = self.run_git_cmd(&diff_args)?;
        let files = parse_diff_tree_null_output(&diff_bytes);

        if stats.files_changed == 0 && !files.is_empty() {
            stats.files_changed = files.len();
        }

        Ok(CommitDetails {
            hash: commit_hash,
            short_hash,
            parent_hashes,
            author_name,
            author_email,
            author_date,
            committer_name,
            committer_email,
            committer_date,
            message,
            stats,
            files,
            comparison_basis,
        })
    }

    /// Fetches the commit history that touched a specific file path (supports renames via --follow and pinned cursor continuation).
    pub fn get_file_history(
        &self,
        file_path: &str,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<FileHistoryResult, GitError> {
        self.get_file_history_at(None, file_path, limit, cursor)
    }

    pub fn get_file_history_at(
        &self,
        anchor: Option<&str>,
        file_path: &str,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<FileHistoryResult, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }

        let clean_path = file_path.trim_start_matches('/').trim_start_matches('\\');
        if clean_path.is_empty() {
            return Err(GitError::FileNotFound(file_path.to_string()));
        }
        if clean_path.contains('\0')
            || std::path::Path::new(clean_path)
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(GitError::InvalidRevision(clean_path.to_string()));
        }
        let current_head = match anchor {
            Some(rev) => {
                if !is_valid_commit_hash(rev) {
                    return Err(GitError::InvalidRevision(rev.to_string()));
                }
                rev.to_string()
            }
            None => match self.get_head_commit() {
                Some(h) => h,
                None => {
                    return Ok(FileHistoryResult {
                        file_path: clean_path.to_string(),
                        commits: Vec::new(),
                        next_cursor: None,
                        has_more: false,
                        total_commits: Some(0),
                    });
                }
            },
        };

        let fetch_limit = limit.clamp(1, 200);

        let (pinned_head, offset) = match cursor {
            Some(cur) if !cur.trim().is_empty() => {
                let cursor_str = cur.trim();
                let parts: Vec<&str> = cursor_str.split(':').collect();
                if parts.len() != 3 {
                    return Err(GitError::InvalidRevision(cursor_str.to_string()));
                }
                let pinned = parts[0].trim();
                let offset_str = parts[1].trim();
                let last_hash = parts[2].trim();

                if !is_valid_commit_hash(pinned) {
                    return Err(GitError::InvalidRevision(cursor_str.to_string()));
                }

                if self
                    .run_git_cmd(&["cat-file", "-e", &format!("{pinned}^{{commit}}")])
                    .is_err()
                {
                    return Err(GitError::StaleCursor(cursor_str.to_string()));
                }

                let parsed_offset = offset_str
                    .parse::<usize>()
                    .map_err(|_| GitError::InvalidRevision(cursor_str.to_string()))?;

                if !last_hash.is_empty() && !is_valid_commit_hash(last_hash) {
                    return Err(GitError::InvalidRevision(cursor_str.to_string()));
                }

                if parsed_offset > 0 && !last_hash.is_empty() {
                    let skip_arg = format!("--skip={}", parsed_offset - 1);
                    let verify_args = [
                        "log",
                        "--follow",
                        "--topo-order",
                        "--format=%H",
                        "-n",
                        "1",
                        &skip_arg,
                        pinned,
                        "--",
                        clean_path,
                    ];
                    let expected_hash = self.run_git_str(&verify_args).unwrap_or_default();
                    if expected_hash.trim() != last_hash {
                        return Err(GitError::StaleCursor(cursor_str.to_string()));
                    }
                }

                (pinned.to_string(), parsed_offset)
            }
            _ => (current_head, 0),
        };

        // Total commits touching file from the pinned HEAD
        let total_commits = match self.run_git_str(&[
            "log",
            "--follow",
            "--format=%H",
            &pinned_head,
            "--",
            clean_path,
        ]) {
            Ok(out) => Some(out.lines().filter(|l| !l.trim().is_empty()).count()),
            Err(_) => None,
        };

        let mut args: Vec<String> = vec![
            "log".into(),
            "--follow".into(),
            "--topo-order".into(),
            "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00".into(),
            "-n".into(),
            (fetch_limit + 1).to_string(),
        ];

        if offset > 0 {
            args.push(format!("--skip={offset}"));
        }

        args.push(pinned_head.clone());
        args.push("--".into());
        args.push(clean_path.into());

        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let output_bytes = self.run_git_cmd(&arg_refs)?;
        let mut raw_commits = parse_commits_from_bytes(&output_bytes);

        let has_more = raw_commits.len() > fetch_limit;
        if has_more {
            raw_commits.truncate(fetch_limit);
        }

        let next_offset = offset + raw_commits.len();
        let next_cursor = if has_more {
            let last_hash = raw_commits.last().map(|c| c.hash.as_str()).unwrap_or("");
            Some(format!("{pinned_head}:{next_offset}:{last_hash}"))
        } else {
            None
        };

        assign_topological_lanes(&mut raw_commits);

        Ok(FileHistoryResult {
            file_path: clean_path.to_string(),
            commits: raw_commits,
            next_cursor,
            has_more,
            total_commits,
        })
    }

    pub fn search_history_at(
        &self,
        params: &HistorySearchParams,
    ) -> Result<HistorySearchResult, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }

        if params.query.len() > 512 || params.query.chars().count() > 256 {
            return Err(GitError::InvalidRevision(
                "Search query exceeds maximum length".to_string(),
            ));
        }

        if let (Some(from), Some(to)) = (params.from_inclusive, params.to_exclusive) {
            if from >= to {
                return Err(GitError::InvalidRevision(
                    "Invalid date range: start must precede end".to_string(),
                ));
            }
        }

        let clean_file_filter = match params.file_filter.as_deref() {
            Some(fp) => {
                let cleaned = fp.trim_start_matches('/').trim_start_matches('\\');
                if cleaned.is_empty() {
                    None
                } else {
                    if cleaned.contains('\0')
                        || std::path::Path::new(cleaned)
                            .components()
                            .any(|c| matches!(c, std::path::Component::ParentDir))
                    {
                        return Err(GitError::InvalidRevision(cleaned.to_string()));
                    }
                    Some(cleaned.to_string())
                }
            }
            None => None,
        };

        let current_head = match params.anchor.as_deref() {
            Some(rev) => {
                let r = rev.trim();
                if !is_valid_commit_hash(r) {
                    return Err(GitError::InvalidRevision(r.to_string()));
                }
                r.to_string()
            }
            None => match self.get_head_commit() {
                Some(h) => h,
                None => {
                    return Ok(HistorySearchResult {
                        pinned_head: String::new(),
                        items: Vec::new(),
                        next_cursor: None,
                        has_more: false,
                        total_matches: Some(0),
                        scanned_count: 0,
                        truncated_by_scan_limit: false,
                        ambiguous_sha_prefix: false,
                    });
                }
            },
        };

        let fetch_limit = params.limit.clamp(1, 200);
        let max_scan = params.max_scan.clamp(100, 10000);
        let fingerprint = compute_search_fingerprint(
            clean_file_filter.as_deref(),
            &params.query,
            params.date_field,
            params.from_inclusive,
            params.to_exclusive,
            params.sort,
            max_scan,
        );

        let (pinned_head, offset) = match params.cursor.as_deref() {
            Some(c) if !c.trim().is_empty() => {
                let cursor_str = c.trim();
                let parts: Vec<&str> = cursor_str.split(':').collect();
                if parts.len() != 4 || parts[0] != "v1" {
                    return Err(GitError::StaleCursor(cursor_str.to_string()));
                }
                let head_part = parts[1].trim();
                let fp_part = parts[2].trim();
                let offset_part = parts[3].trim();

                if !is_valid_commit_hash(head_part) || fp_part != fingerprint {
                    return Err(GitError::StaleCursor(cursor_str.to_string()));
                }

                if params.anchor.is_some() && head_part != current_head {
                    return Err(GitError::StaleCursor(cursor_str.to_string()));
                }

                let is_valid_ancestor = if head_part == current_head {
                    true
                } else {
                    self.run_git_cmd(&["merge-base", "--is-ancestor", head_part, &current_head])
                        .is_ok()
                };
                if !is_valid_ancestor {
                    return Err(GitError::StaleCursor(cursor_str.to_string()));
                }

                let parsed_offset = offset_part
                    .parse::<usize>()
                    .map_err(|_| GitError::StaleCursor(cursor_str.to_string()))?;
                (head_part.to_string(), parsed_offset)
            }
            _ => (current_head.clone(), 0),
        };

        let shallow_state = self.shallow_state_marker();
        let cache_key = HistoryScanCacheKey {
            pinned_head: pinned_head.clone(),
            file_filter: clean_file_filter.clone(),
            max_scan,
            shallow_state,
        };

        let cached_scan = {
            let mut cache = self.history_scan_cache.lock().unwrap();
            cache.get(&cache_key)
        };

        let (records, truncated_by_scan_limit) = if let Some(hit) = cached_scan {
            hit
        } else {
            let scan_n_arg = (max_scan + 1).to_string();
            let mut args: Vec<&str> = vec![
                "log",
                "--topo-order",
                "--format=%H%x00%P%x00%an%x00%at%x00%ct%x00%s%x00%b%x00",
                "-n",
                &scan_n_arg,
            ];
            if clean_file_filter.is_some() {
                args.push("--follow");
            }
            args.push(&pinned_head);
            if let Some(ref fp) = clean_file_filter {
                args.push("--");
                args.push(fp.as_str());
            }

            let output_bytes = self.run_git_cmd(&args)?;
            let fields: Vec<&[u8]> = output_bytes.split(|&b| b == 0).collect();
            let chunks = fields.as_chunks::<7>().0;

            let truncated_by_scan_limit = chunks.len() > max_scan;
            let scanned_chunks = if truncated_by_scan_limit {
                &chunks[..max_scan]
            } else {
                chunks
            };

            let mut parsed = Vec::with_capacity(scanned_chunks.len());
            let mut approx_bytes = 64usize;
            for (topo_index, chunk) in scanned_chunks.iter().enumerate() {
                let hash = String::from_utf8_lossy(chunk[0]).trim().to_string();
                if hash.is_empty() {
                    continue;
                }
                let short_hash = if hash.len() >= 7 {
                    hash[..7].to_string()
                } else {
                    hash.clone()
                };
                let parent_hashes: Vec<String> = String::from_utf8_lossy(chunk[1])
                    .split_whitespace()
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty())
                    .collect();
                let author_name = sanitize_git_text(&String::from_utf8_lossy(chunk[2]));
                let author_timestamp = String::from_utf8_lossy(chunk[3])
                    .trim()
                    .parse::<i64>()
                    .unwrap_or(0);
                let committer_timestamp = String::from_utf8_lossy(chunk[4])
                    .trim()
                    .parse::<i64>()
                    .unwrap_or(0);
                let subject = sanitize_git_text(&String::from_utf8_lossy(chunk[5]));
                let body = sanitize_git_multiline(&String::from_utf8_lossy(chunk[6]));
                approx_bytes += 128
                    + hash.len()
                    + author_name.len()
                    + subject.len()
                    + body.len()
                    + parent_hashes.len() * 48;
                parsed.push(CachedScanRecord {
                    hash,
                    short_hash,
                    parent_hashes,
                    author_name,
                    author_timestamp,
                    committer_timestamp,
                    subject,
                    body,
                    topo_index,
                });
            }
            let arc_records = Arc::new(parsed);
            if approx_bytes <= MAX_HISTORY_SCAN_CACHE_BYTES {
                let mut cache = self.history_scan_cache.lock().unwrap();
                cache.insert(
                    cache_key,
                    arc_records.clone(),
                    truncated_by_scan_limit,
                    approx_bytes,
                );
            }
            (arc_records, truncated_by_scan_limit)
        };

        let scanned_count = records.len();

        let q = params.query.as_str();
        let q_lower = q.to_lowercase();
        let is_hex_prefix = q.len() >= 4 && q.chars().all(|c| c.is_ascii_hexdigit());

        let mut matches: Vec<HistorySearchItem> = Vec::new();
        let mut sha_match_count = 0usize;

        for rec in records.iter() {
            let ts = match params.date_field {
                HistorySearchDateField::Author => rec.author_timestamp,
                HistorySearchDateField::Committer => rec.committer_timestamp,
            };
            if let Some(from) = params.from_inclusive {
                if ts < from {
                    continue;
                }
            }
            if let Some(to) = params.to_exclusive {
                if ts >= to {
                    continue;
                }
            }

            let (match_kind, match_snippet) = if q_lower.is_empty() {
                (HistorySearchMatchKind::Date, None)
            } else if is_hex_prefix && rec.hash.to_ascii_lowercase().starts_with(&q_lower) {
                sha_match_count += 1;
                (HistorySearchMatchKind::Sha, None)
            } else if rec.subject.to_lowercase().contains(&q_lower) {
                (HistorySearchMatchKind::Subject, None)
            } else if let Some(snippet) = extract_body_match_snippet(&rec.body, &q_lower) {
                (HistorySearchMatchKind::Body, Some(snippet))
            } else {
                continue;
            };

            matches.push(HistorySearchItem {
                hash: rec.hash.clone(),
                short_hash: rec.short_hash.clone(),
                parent_hashes: rec.parent_hashes.clone(),
                author_name: rec.author_name.clone(),
                author_timestamp: rec.author_timestamp,
                committer_timestamp: rec.committer_timestamp,
                subject: rec.subject.clone(),
                match_kind,
                match_snippet,
                topo_index: rec.topo_index,
            });
        }

        let ambiguous_sha_prefix = is_hex_prefix && sha_match_count > 1;

        matches.sort_by(|a, b| {
            // Exact SHA match ranks first when searching by hex
            if is_hex_prefix {
                let a_exact = a.hash.eq_ignore_ascii_case(&q_lower);
                let b_exact = b.hash.eq_ignore_ascii_case(&q_lower);
                if a_exact != b_exact {
                    return b_exact.cmp(&a_exact);
                }
            }
            let ts_a = match params.date_field {
                HistorySearchDateField::Author => a.author_timestamp,
                HistorySearchDateField::Committer => a.committer_timestamp,
            };
            let ts_b = match params.date_field {
                HistorySearchDateField::Author => b.author_timestamp,
                HistorySearchDateField::Committer => b.committer_timestamp,
            };
            let ord = match params.sort {
                HistorySearchSort::Newest => ts_b.cmp(&ts_a),
                HistorySearchSort::Oldest => ts_a.cmp(&ts_b),
            };
            ord.then_with(|| a.hash.cmp(&b.hash))
        });

        let total_found = matches.len();
        let total_matches = if truncated_by_scan_limit {
            None
        } else {
            Some(total_found)
        };

        let start = offset.min(total_found);
        let end = (start + fetch_limit).min(total_found);
        let has_more = end < total_found;
        let items = matches[start..end].to_vec();
        let next_cursor = if has_more {
            Some(format!("v1:{pinned_head}:{fingerprint}:{end}"))
        } else {
            None
        };

        Ok(HistorySearchResult {
            pinned_head,
            items,
            next_cursor,
            has_more,
            total_matches,
            scanned_count,
            truncated_by_scan_limit,
            ambiguous_sha_prefix,
        })
    }
}

pub fn is_valid_commit_hash(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn is_valid_sha(s: &str) -> bool {
    (4..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn parse_shortstat(stat_output: &str, stats: &mut CommitStats) {
    for part in stat_output.split(',') {
        let part = part.trim();
        if part.contains("file") {
            if let Some(num) = part.split_whitespace().next().and_then(|s| s.parse().ok()) {
                stats.files_changed = num;
            }
        } else if part.contains("insertion") {
            if let Some(num) = part.split_whitespace().next().and_then(|s| s.parse().ok()) {
                stats.insertions = num;
            }
        } else if part.contains("deletion") {
            if let Some(num) = part.split_whitespace().next().and_then(|s| s.parse().ok()) {
                stats.deletions = num;
            }
        }
    }
}

fn parse_diff_tree_null_output(bytes: &[u8]) -> Vec<FileChange> {
    let mut files = Vec::new();
    let tokens: Vec<&[u8]> = bytes
        .split(|&b| b == 0)
        .filter(|tok| !tok.is_empty())
        .collect();

    if tokens.is_empty() {
        return files;
    }

    let mut idx = 0;
    // Skip initial commit hash if output by diff-tree
    if tokens[0].len() >= 40 && tokens[0].iter().all(|c| c.is_ascii_hexdigit()) {
        idx = 1;
    }

    while idx < tokens.len() {
        let status_token = String::from_utf8_lossy(tokens[idx]).trim().to_string();
        idx += 1;

        if status_token.is_empty() {
            continue;
        }

        let first_char = status_token.chars().next().unwrap_or(' ');
        match first_char {
            'A' => {
                if idx < tokens.len() {
                    let path = String::from_utf8_lossy(tokens[idx]).to_string();
                    idx += 1;
                    files.push(FileChange {
                        path,
                        old_path: None,
                        status: FileChangeStatus::Added,
                        similarity: None,
                    });
                }
            }
            'M' => {
                if idx < tokens.len() {
                    let path = String::from_utf8_lossy(tokens[idx]).to_string();
                    idx += 1;
                    files.push(FileChange {
                        path,
                        old_path: None,
                        status: FileChangeStatus::Modified,
                        similarity: None,
                    });
                }
            }
            'D' => {
                if idx < tokens.len() {
                    let path = String::from_utf8_lossy(tokens[idx]).to_string();
                    idx += 1;
                    files.push(FileChange {
                        path,
                        old_path: None,
                        status: FileChangeStatus::Deleted,
                        similarity: None,
                    });
                }
            }
            'R' => {
                let similarity = status_token[1..].parse::<u32>().ok();
                if idx + 1 < tokens.len() {
                    let old_path = String::from_utf8_lossy(tokens[idx]).to_string();
                    let new_path = String::from_utf8_lossy(tokens[idx + 1]).to_string();
                    idx += 2;
                    files.push(FileChange {
                        path: new_path,
                        old_path: Some(old_path),
                        status: FileChangeStatus::Renamed,
                        similarity,
                    });
                }
            }
            'C' => {
                let similarity = status_token[1..].parse::<u32>().ok();
                if idx + 1 < tokens.len() {
                    let old_path = String::from_utf8_lossy(tokens[idx]).to_string();
                    let new_path = String::from_utf8_lossy(tokens[idx + 1]).to_string();
                    idx += 2;
                    files.push(FileChange {
                        path: new_path,
                        old_path: Some(old_path),
                        status: FileChangeStatus::Copied,
                        similarity,
                    });
                }
            }
            _ => {
                debug!("Unrecognized diff-tree status token: {status_token}");
            }
        }
    }

    files
}

pub fn parse_commits_from_bytes(output_bytes: &[u8]) -> Vec<CommitSummary> {
    let mut raw_commits: Vec<CommitSummary> = Vec::new();
    let fields: Vec<&[u8]> = output_bytes.split(|&b| b == 0).collect();
    // Since each commit produces exactly 6 NUL-delimited fields (%H, %P, %an, %ae, %at, %s),
    // chunking by 6 completely eliminates record-separator collisions on arbitrary subject bytes (e.g. 0x1e)!
    for chunk in fields.as_chunks::<6>().0 {
        let hash = String::from_utf8_lossy(chunk[0]).trim().to_string();
        if hash.is_empty() {
            continue;
        }

        let short_hash = if hash.len() >= 7 {
            hash[..7].to_string()
        } else {
            hash.clone()
        };

        let parents_str = String::from_utf8_lossy(chunk[1]);
        let parent_hashes = parents_str
            .split_whitespace()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();

        let author_name = String::from_utf8_lossy(chunk[2]).trim().to_string();
        let author_email = String::from_utf8_lossy(chunk[3]).trim().to_string();
        let timestamp_str = String::from_utf8_lossy(chunk[4]);
        let author_timestamp = timestamp_str.trim().parse::<i64>().unwrap_or(0);
        let summary = String::from_utf8_lossy(chunk[5]).trim().to_string();

        raw_commits.push(CommitSummary {
            hash,
            short_hash,
            parent_hashes,
            author_name,
            author_email,
            author_timestamp,
            summary,
            lane: 0,
        });
    }
    raw_commits
}

fn is_bidi_control(c: char) -> bool {
    matches!(
        c,
        '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

fn sanitize_git_text(raw: &str) -> String {
    raw.chars()
        .filter(|&c| (!c.is_control() || c == ' ') && !is_bidi_control(c))
        .collect::<String>()
        .trim()
        .to_string()
}

fn sanitize_git_multiline(raw: &str) -> String {
    raw.chars()
        .filter(|&c| (!c.is_control() || c == ' ' || c == '\n') && !is_bidi_control(c))
        .collect::<String>()
        .trim()
        .to_string()
}

fn extract_body_match_snippet(body: &str, q_lower: &str) -> Option<String> {
    if q_lower.is_empty() || body.is_empty() {
        return None;
    }
    let body_lower = body.to_lowercase();
    let byte_idx = body_lower.find(q_lower)?;
    // Find safe char boundary around byte_idx
    let mut start_char = 0usize;
    let mut match_char = 0usize;
    for (ci, (bi, _)) in body.char_indices().enumerate() {
        if bi <= byte_idx {
            match_char = ci;
        } else {
            break;
        }
    }
    if match_char > 40 {
        start_char = match_char - 40;
    }
    let snippet_chars: String = body
        .chars()
        .skip(start_char)
        .take(140)
        .map(|c| if c == '\n' { ' ' } else { c })
        .collect();
    let trimmed = snippet_chars.trim();
    if trimmed.is_empty() {
        None
    } else if start_char > 0 {
        Some(format!("…{trimmed}"))
    } else {
        Some(trimmed.to_string())
    }
}

fn compute_search_fingerprint(
    file_filter: Option<&str>,
    query: &str,
    date_field: HistorySearchDateField,
    from_inclusive: Option<i64>,
    to_exclusive: Option<i64>,
    sort: HistorySearchSort,
    max_scan: usize,
) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x100000001b3);
    };
    feed(file_filter.unwrap_or("").as_bytes());
    feed(query.as_bytes());
    feed(match date_field {
        HistorySearchDateField::Committer => b"committer",
        HistorySearchDateField::Author => b"author",
    });
    feed(
        from_inclusive
            .map(|v| v.to_string())
            .unwrap_or_default()
            .as_bytes(),
    );
    feed(
        to_exclusive
            .map(|v| v.to_string())
            .unwrap_or_default()
            .as_bytes(),
    );
    feed(match sort {
        HistorySearchSort::Newest => b"newest",
        HistorySearchSort::Oldest => b"oldest",
    });
    feed(max_scan.to_string().as_bytes());
    format!("{hash:016x}")
}

/// Parses NUL-terminated `git for-each-ref` records into `BranchInfo` entries.
/// Expected format per record:
/// `%(refname)%09%(symref)%09%(upstream)%09%(objectname)%09%(committerdate:unix)%09%(subject)%00`
pub fn parse_for_each_ref_output(bytes: &[u8], current_ref: Option<&str>) -> Vec<BranchInfo> {
    let mut branches = Vec::new();
    for raw_record in bytes.split(|&b| b == 0) {
        let record_str = String::from_utf8_lossy(raw_record);
        // `git for-each-ref` appends `\n` after `%00` on each record, so strip `\r`/`\n`.
        let record = record_str.trim_matches(|c| c == '\r' || c == '\n');
        if record.is_empty() {
            continue;
        }

        let mut fields = record.splitn(6, '\t');
        let full_ref = match fields.next() {
            Some(v) if !v.trim().is_empty() => v.trim(),
            _ => continue,
        };
        let symref = fields.next().unwrap_or("").trim();
        let upstream_raw = fields.next().unwrap_or("").trim();
        let commit_id = match fields.next() {
            Some(v) if !v.trim().is_empty() => v.trim(),
            _ => continue,
        };
        let timestamp_raw = fields.next().unwrap_or("").trim();
        let subject_raw = fields.next().unwrap_or("");

        // Exclude symbolic references (e.g. refs/remotes/origin/HEAD) from selectable branches.
        if !symref.is_empty()
            || (full_ref.starts_with("refs/remotes/") && full_ref.ends_with("/HEAD"))
        {
            continue;
        }

        let (kind, name, remote_name) =
            if let Some(local_name) = full_ref.strip_prefix("refs/heads/") {
                (BranchKind::Local, sanitize_git_text(local_name), None)
            } else if let Some(remote_rest) = full_ref.strip_prefix("refs/remotes/") {
                let remote = remote_rest
                    .split('/')
                    .next()
                    .filter(|s| !s.is_empty())
                    .map(sanitize_git_text);
                (
                    BranchKind::RemoteTracking,
                    sanitize_git_text(remote_rest),
                    remote,
                )
            } else {
                continue;
            };

        if name.is_empty() {
            continue;
        }

        let clean_commit_id = sanitize_git_text(commit_id);
        if clean_commit_id.is_empty() {
            continue;
        }
        let short_commit_id: String = clean_commit_id.chars().take(7).collect();
        let is_current = current_ref.is_some_and(|cr| cr == full_ref);

        let upstream = if upstream_raw.is_empty() {
            None
        } else {
            let clean = sanitize_git_text(upstream_raw);
            if clean.is_empty() {
                None
            } else {
                Some(clean)
            }
        };

        let commit_timestamp = timestamp_raw.parse::<i64>().ok();
        let clean_subject = sanitize_git_text(subject_raw);
        let commit_summary = if clean_subject.is_empty() {
            None
        } else {
            Some(clean_subject)
        };

        branches.push(BranchInfo {
            full_ref: full_ref.to_string(),
            name,
            kind,
            remote_name,
            commit_id: clean_commit_id,
            short_commit_id,
            is_current,
            upstream,
            commit_summary,
            commit_timestamp,
        });
    }
    branches
}

pub(crate) fn is_safe_git_tree_path(path: &str) -> bool {
    if path.is_empty()
        || path.starts_with('/')
        || path.starts_with('\\')
        || path.contains('\0')
        || path.chars().any(|c| c.is_control())
    {
        return false;
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
    }
    true
}

/// Parses NUL-delimited `git ls-tree -r -l -z --full-tree` records.
/// Format: `<mode> SP <type> SP <oid> SP <size> TAB <path>\0`
pub fn parse_ls_tree_output(bytes: &[u8]) -> Vec<GitTreeEntry> {
    let mut entries = Vec::new();
    for raw_record in bytes.split(|&b| b == 0) {
        if raw_record.is_empty() {
            continue;
        }
        let Some(tab_pos) = raw_record.iter().position(|&b| b == b'\t') else {
            continue;
        };
        let meta_str = String::from_utf8_lossy(&raw_record[..tab_pos]);
        let path_raw = &raw_record[tab_pos + 1..];
        let Ok(path_str) = std::str::from_utf8(path_raw) else {
            // Skip non-UTF-8 paths safely rather than introducing lossy identity collisions.
            continue;
        };
        if !is_safe_git_tree_path(path_str) {
            continue;
        }

        let mut parts = meta_str.split_ascii_whitespace();
        let (Some(mode), Some(_obj_type), Some(oid), Some(size_str)) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if !is_valid_commit_hash(oid) {
            continue;
        }

        // Classify strictly by Git mode (symlinks 120000 also have object type "blob").
        let kind = match mode {
            "120000" => GitTreeEntryKind::Symlink,
            "160000" => GitTreeEntryKind::Gitlink,
            "100644" | "100755" => GitTreeEntryKind::Blob,
            _ => continue,
        };
        let size_bytes = if size_str == "-" {
            0
        } else {
            size_str.parse::<u64>().unwrap_or(0)
        };

        entries.push(GitTreeEntry {
            relative_path: path_str.to_string(),
            object_id: oid.to_string(),
            mode: mode.to_string(),
            kind,
            size_bytes,
        });
    }
    entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    entries
}

/// Parses `git cat-file --batch` stdout: `<oid> <type> <size>\n<bytes>\n` (or `<oid> missing\n`).
pub fn parse_cat_file_batch_output(
    bytes: &[u8],
    max_blob_bytes: usize,
    out: &mut HashMap<String, Vec<u8>>,
) {
    let mut pos = 0;
    while pos < bytes.len() {
        let Some(nl_rel) = bytes[pos..].iter().position(|&b| b == b'\n') else {
            break;
        };
        let header_line = String::from_utf8_lossy(&bytes[pos..pos + nl_rel]);
        pos += nl_rel + 1;

        let mut parts = header_line.split_ascii_whitespace();
        let Some(oid) = parts.next() else {
            continue;
        };
        let Some(second) = parts.next() else {
            continue;
        };
        if second == "missing" {
            continue;
        }
        let Some(size_str) = parts.next() else {
            continue;
        };
        let Ok(size) = size_str.parse::<usize>() else {
            break;
        };
        if pos + size > bytes.len() {
            break;
        }
        if second == "blob" && size <= max_blob_bytes && is_valid_commit_hash(oid) {
            out.insert(oid.to_string(), bytes[pos..pos + size].to_vec());
        }
        pos += size;
        if pos < bytes.len() && bytes[pos] == b'\n' {
            pos += 1;
        }
    }
}
