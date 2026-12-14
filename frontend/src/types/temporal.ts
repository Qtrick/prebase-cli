export type FileChangeStatus = 'Added' | 'Modified' | 'Deleted' | 'Renamed' | 'Copied';

export interface FileChange {
  path: string;
  old_path?: string | null;
  status: FileChangeStatus;
  similarity?: number | null;
}

export interface CommitStats {
  files_changed: number;
  insertions: number;
  deletions: number;
}

export interface CommitSummary {
  hash: string;
  short_hash: string;
  parent_hashes: string[];
  author_name: string;
  author_email: string;
  author_timestamp: number;
  summary: string;
  lane: number;
}

export interface CommitDetails {
  hash: string;
  short_hash: string;
  parent_hashes: string[];
  author_name: string;
  author_email: string;
  author_date: string;
  committer_name: string;
  committer_email: string;
  committer_date: string;
  message: string;
  stats: CommitStats;
  files: FileChange[];
  comparison_basis?: string | null;
}

export interface HistoryPage {
  commits: CommitSummary[];
  next_cursor: string | null;
  has_more: boolean;
  total_commits: number | null;
}

export interface FileHistoryResult {
  file_path: string;
  commits: CommitSummary[];
  next_cursor?: string | null;
  has_more?: boolean;
  total_commits?: number | null;
}

export interface GitStatus {
  is_git_repo: boolean;
  branch: string | null;
  head_commit: string | null;
  is_dirty: boolean;
  dirty_files: string[];
  is_worktree?: boolean;
  status_known?: boolean;
}

export type BranchKind = 'Local' | 'RemoteTracking';

export interface BranchInfo {
  full_ref: string;
  name: string;
  kind: BranchKind;
  remote_name?: string | null;
  commit_id: string;
  short_commit_id: string;
  is_current: boolean;
  upstream?: string | null;
  commit_summary?: string | null;
  commit_timestamp?: number | null;
}

export interface BranchCatalog {
  is_git_repo: boolean;
  is_worktree: boolean;
  is_detached: boolean;
  is_unborn: boolean;
  current_branch?: string | null;
  current_ref?: string | null;
  head_commit?: string | null;
  branches: BranchInfo[];
}

export interface ResolvedRevision {
  requested: string;
  commit_id: string;
  short_commit_id: string;
  tree_id: string;
}

export type ComparisonMode = 'tip' | 'base_divergence' | 'target_divergence';

export type ComparisonFileStatus =
  | 'Added'
  | 'Removed'
  | 'Modified'
  | 'Renamed'
  | 'ModeChanged'
  | 'TypeChanged';

export interface ComparisonFileEntry {
  path: string;
  old_path?: string | null;
  status: ComparisonFileStatus;
  similarity?: number | null;
  additions?: number | null;
  deletions?: number | null;
  is_binary: boolean;
  content_changed: boolean;
  mode_changed: boolean;
}

export interface ComparisonSummary {
  added_files: number;
  removed_files: number;
  modified_files: number;
  renamed_files: number;
  mode_changed_files: number;
  type_changed_files: number;
  binary_files: number;
  total_additions: number;
  total_deletions: number;
  excluded_files_count: number;
}

export interface BranchComparisonResult {
  base_commit: string;
  target_commit: string;
  effective_base_commit: string;
  effective_target_commit: string;
  mode: ComparisonMode;
  merge_bases: string[];
  selected_merge_base?: string | null;
  same_commit: boolean;
  same_tree: boolean;
  unique_to_base_count: number;
  unique_to_target_count: number;
  summary: ComparisonSummary;
  files: ComparisonFileEntry[];
}

export interface CommitComparisonResult {
  commit_hash: string;
  short_hash: string;
  parents: string[];
  selected_parent_index?: number | null;
  selected_parent_hash?: string | null;
  is_root_commit: boolean;
  summary: ComparisonSummary;
  files: ComparisonFileEntry[];
}

export type AncestryRelation =
  | 'same_commit'
  | 'base_ancestor_of_target'
  | 'target_ancestor_of_base'
  | 'diverged'
  | 'unrelated';

export type CommitMembershipStatus =
  | 'base_only'
  | 'target_only'
  | 'shared'
  | 'outside'
  | 'unknown';

export interface ComparisonMembershipEntry {
  commit_id: string;
  status: CommitMembershipStatus;
}

export interface ComparisonMembershipResult {
  base_commit: string;
  target_commit: string;
  relation: AncestryRelation;
  merge_bases: string[];
  truncated: boolean;
  entries: ComparisonMembershipEntry[];
}

export interface FileDiffPatch {
  base_commit?: string | null;
  target_commit: string;
  path: string;
  old_path?: string | null;
  is_binary: boolean;
  truncated: boolean;
  patch: string;
}

export interface NetworkUpdatedEventData {
  revision: number;
  changed_files: string[];
  node_count: number;
  edge_count: number;
}

export interface GitUpdatedEventData {
  head_commit: string | null;
  branch: string | null;
}

export interface WorkspaceNavigateEventData {
  request_id: string;
  target_client_id?: string | null;
  view: '3d' | '2d' | 'temporal';
  focus?: string | null;
}

export type ServerEvent =
  | { type: 'network.updated'; data: NetworkUpdatedEventData }
  | { type: 'git.updated'; data: GitUpdatedEventData }
  | { type: 'reconcile.required'; data: { current_revision: number } }
  | { type: 'workspace.navigate'; data: WorkspaceNavigateEventData }
  | { type: 'heartbeat'; data: { timestamp: number } };

export type HistorySearchDateField = 'committer' | 'author';
export type HistorySearchSort = 'newest' | 'oldest';
export type HistorySearchMatchKind = 'sha' | 'subject' | 'body' | 'date';

export interface HistorySearchItem {
  hash: string;
  short_hash: string;
  parent_hashes: string[];
  author_name: string;
  author_timestamp: number;
  committer_timestamp: number;
  subject: string;
  match_kind: HistorySearchMatchKind;
  match_snippet?: string | null;
  topo_index: number;
}

export interface HistorySearchResult {
  pinned_head: string;
  items: HistorySearchItem[];
  next_cursor: string | null;
  has_more: boolean;
  total_matches: number | null;
  scanned_count: number;
  truncated_by_scan_limit: boolean;
  ambiguous_sha_prefix: boolean;
}

export type CompareGraphSide = 'base_only' | 'target_only' | 'shared';

export interface CompareHistoryGraphNode {
  hash: string;
  short_hash: string;
  parent_hashes: string[];
  author_name: string;
  author_timestamp: number;
  summary: string;
  side: CompareGraphSide;
  is_base_endpoint: boolean;
  is_target_endpoint: boolean;
  is_merge_base: boolean;
}

export interface CompareHistoryGraphEdge {
  child_hash: string;
  parent_hash: string;
  parent_in_graph: boolean;
}

export interface CompareHistoryGraphResult {
  base_commit?: string | null;
  target_commit: string;
  same_tree: boolean;
  relation: AncestryRelation;
  merge_bases: string[];
  total_base_only: number;
  total_target_only: number;
  base_only_truncated: boolean;
  target_only_truncated: boolean;
  shared_truncated: boolean;
  nodes: CompareHistoryGraphNode[];
  edges: CompareHistoryGraphEdge[];
}

export type PatchUnavailableReason =
  | 'merge_commit'
  | 'binary_or_mode_only'
  | 'empty_diff'
  | 'excluded_files_only'
  | 'patch_too_large';

export interface PatchMatchUnavailableEntry {
  commit_hash: string;
  side: CompareGraphSide;
  reason: PatchUnavailableReason;
}

export interface PatchMatchGroup {
  patch_id: string;
  base_commits: string[];
  target_commits: string[];
  is_ambiguous: boolean;
  partial_due_to_exclusions: boolean;
}

export interface ComparePatchMatchesResult {
  algorithm: string;
  base_commit: string;
  target_commit: string;
  base_truncated: boolean;
  target_truncated: boolean;
  scanned_base_count: number;
  scanned_target_count: number;
  groups: PatchMatchGroup[];
  unavailable: PatchMatchUnavailableEntry[];
}

