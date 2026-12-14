use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitStatus {
    pub is_git_repo: bool,
    pub is_worktree: bool,
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub is_dirty: bool,
    pub dirty_files: Vec<String>,
    #[serde(default = "default_true")]
    pub status_known: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum BranchKind {
    Local,
    RemoteTracking,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BranchInfo {
    pub full_ref: String,
    pub name: String,
    pub kind: BranchKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_name: Option<String>,
    pub commit_id: String,
    pub short_commit_id: String,
    pub is_current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_timestamp: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BranchCatalog {
    pub is_git_repo: bool,
    pub is_worktree: bool,
    pub is_detached: bool,
    pub is_unborn: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    pub branches: Vec<BranchInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResolvedRevision {
    pub requested: String,
    pub commit_id: String,
    pub short_commit_id: String,
    pub tree_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum GitTreeEntryKind {
    Blob,
    Symlink,
    Gitlink,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitTreeEntry {
    pub relative_path: String,
    pub object_id: String,
    pub mode: String,
    pub kind: GitTreeEntryKind,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum ComparisonMode {
    #[serde(rename = "tip")]
    TipToTip,
    #[serde(rename = "base_divergence")]
    BaseSinceDivergence,
    #[serde(rename = "target_divergence")]
    CompareSinceDivergence,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum ComparisonFileStatus {
    Added,
    Removed,
    Modified,
    Renamed,
    ModeChanged,
    TypeChanged,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComparisonFileEntry {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: ComparisonFileStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub similarity: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<usize>,
    pub is_binary: bool,
    pub content_changed: bool,
    pub mode_changed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComparisonSummary {
    pub added_files: usize,
    pub removed_files: usize,
    pub modified_files: usize,
    pub renamed_files: usize,
    pub mode_changed_files: usize,
    pub type_changed_files: usize,
    pub binary_files: usize,
    pub total_additions: usize,
    pub total_deletions: usize,
    pub excluded_files_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BranchComparisonResult {
    pub base_commit: String,
    pub target_commit: String,
    pub effective_base_commit: String,
    pub effective_target_commit: String,
    pub mode: ComparisonMode,
    pub merge_bases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_merge_base: Option<String>,
    pub same_commit: bool,
    pub same_tree: bool,
    pub unique_to_base_count: usize,
    pub unique_to_target_count: usize,
    pub summary: ComparisonSummary,
    pub files: Vec<ComparisonFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommitComparisonResult {
    pub commit_hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_parent_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_parent_hash: Option<String>,
    pub is_root_commit: bool,
    pub summary: ComparisonSummary,
    pub files: Vec<ComparisonFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileDiffPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    pub target_commit: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub is_binary: bool,
    pub truncated: bool,
    pub patch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommitSummary {
    pub hash: String,
    pub short_hash: String,
    pub parent_hashes: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    pub author_timestamp: i64,
    pub summary: String,
    pub lane: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum FileChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileChangeStatus,
    pub similarity: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommitStats {
    pub files_changed: usize,
    pub insertions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommitDetails {
    pub hash: String,
    pub short_hash: String,
    pub parent_hashes: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    pub author_date: String,
    pub committer_name: String,
    pub committer_email: String,
    pub committer_date: String,
    pub message: String,
    pub stats: CommitStats,
    pub files: Vec<FileChange>,
    pub comparison_basis: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistoryPage {
    pub commits: Vec<CommitSummary>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub total_commits: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileHistoryResult {
    pub file_path: String,
    pub commits: Vec<CommitSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_commits: Option<usize>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AncestryRelation {
    SameCommit,
    BaseAncestorOfTarget,
    TargetAncestorOfBase,
    Diverged,
    Unrelated,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CommitMembershipStatus {
    BaseOnly,
    TargetOnly,
    Shared,
    Outside,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComparisonMembershipEntry {
    pub commit_id: String,
    pub status: CommitMembershipStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComparisonMembershipResult {
    pub base_commit: String,
    pub target_commit: String,
    pub relation: AncestryRelation,
    pub merge_bases: Vec<String>,
    pub truncated: bool,
    pub entries: Vec<ComparisonMembershipEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitGroupingScope {
    LoadedHistory {
        anchor_commit: String,
    },
    ComparisonUnique {
        base_commit: String,
        target_commit: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitGroupingRecord {
    pub hash: String,
    pub short_hash: String,
    pub timestamp: i64,
    pub subject: String,
    pub side: Option<String>,
    pub changed_files: Vec<(String, String)>,
    pub total_changed_files: usize,
    pub excluded_files_count: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HistorySearchDateField {
    Committer,
    Author,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HistorySearchSort {
    Newest,
    Oldest,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HistorySearchMatchKind {
    Sha,
    Subject,
    Body,
    Date,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistorySearchParams {
    pub anchor: Option<String>,
    pub file_filter: Option<String>,
    pub query: String,
    pub date_field: HistorySearchDateField,
    pub from_inclusive: Option<i64>,
    pub to_exclusive: Option<i64>,
    pub sort: HistorySearchSort,
    pub limit: usize,
    pub max_scan: usize,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistorySearchItem {
    pub hash: String,
    pub short_hash: String,
    pub parent_hashes: Vec<String>,
    pub author_name: String,
    pub author_timestamp: i64,
    pub committer_timestamp: i64,
    pub subject: String,
    pub match_kind: HistorySearchMatchKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_snippet: Option<String>,
    pub topo_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistorySearchResult {
    pub pinned_head: String,
    pub items: Vec<HistorySearchItem>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub total_matches: Option<usize>,
    pub scanned_count: usize,
    pub truncated_by_scan_limit: bool,
    pub ambiguous_sha_prefix: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CompareGraphSide {
    BaseOnly,
    TargetOnly,
    Shared,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompareHistoryGraphNode {
    pub hash: String,
    pub short_hash: String,
    pub parent_hashes: Vec<String>,
    pub author_name: String,
    pub author_timestamp: i64,
    pub summary: String,
    pub side: CompareGraphSide,
    pub is_base_endpoint: bool,
    pub is_target_endpoint: bool,
    pub is_merge_base: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompareHistoryGraphEdge {
    pub child_hash: String,
    pub parent_hash: String,
    pub parent_in_graph: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompareHistoryGraphResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    pub target_commit: String,
    pub same_tree: bool,
    pub relation: AncestryRelation,
    pub merge_bases: Vec<String>,
    pub total_base_only: usize,
    pub total_target_only: usize,
    pub base_only_truncated: bool,
    pub target_only_truncated: bool,
    pub shared_truncated: bool,
    pub nodes: Vec<CompareHistoryGraphNode>,
    pub edges: Vec<CompareHistoryGraphEdge>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PatchUnavailableReason {
    MergeCommit,
    BinaryOrModeOnly,
    EmptyDiff,
    ExcludedFilesOnly,
    PatchTooLarge,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PatchMatchUnavailableEntry {
    pub commit_hash: String,
    pub side: CompareGraphSide,
    pub reason: PatchUnavailableReason,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PatchMatchGroup {
    pub patch_id: String,
    pub base_commits: Vec<String>,
    pub target_commits: Vec<String>,
    pub is_ambiguous: bool,
    pub partial_due_to_exclusions: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComparePatchMatchesResult {
    pub algorithm: String,
    pub base_commit: String,
    pub target_commit: String,
    pub base_truncated: bool,
    pub target_truncated: bool,
    pub scanned_base_count: usize,
    pub scanned_target_count: usize,
    pub groups: Vec<PatchMatchGroup>,
    pub unavailable: Vec<PatchMatchUnavailableEntry>,
}
