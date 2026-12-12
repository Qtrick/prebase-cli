use std::collections::{HashMap, HashSet};

use crate::engine::{
    is_safe_git_tree_path, is_valid_commit_hash, parse_commits_from_bytes, GitEngine,
};
use crate::error::GitError;
use crate::model::{
    AncestryRelation, BranchComparisonResult, CommitComparisonResult, CommitGroupingRecord,
    CommitGroupingScope, CommitMembershipStatus, ComparisonFileEntry, ComparisonFileStatus,
    ComparisonMembershipEntry, ComparisonMembershipResult, ComparisonMode, ComparisonSummary,
    FileDiffPatch, HistoryPage,
};
use crate::topology::assign_topological_lanes;

#[derive(Debug, Clone)]
struct RawDiffEntry {
    status: ComparisonFileStatus,
    path: String,
    old_path: Option<String>,
    similarity: Option<u32>,
    mode_changed: bool,
    content_changed: bool,
}

impl GitEngine {
    /// Compares two resolved committed revisions (`base_commit` -> `target_commit`)
    /// under the requested comparison mode, computing merge bases, unique commit counts,
    /// and deterministic file-level diffs (excluding sensitive paths via `is_excluded`).
    pub fn compare_commits(
        &self,
        base_commit: &str,
        target_commit: &str,
        mode: ComparisonMode,
        selected_merge_base: Option<&str>,
        is_excluded: &dyn Fn(&str) -> bool,
    ) -> Result<BranchComparisonResult, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }
        if !is_valid_commit_hash(base_commit) {
            return Err(GitError::InvalidRevision(base_commit.to_string()));
        }
        if !is_valid_commit_hash(target_commit) {
            return Err(GitError::InvalidRevision(target_commit.to_string()));
        }

        let same_commit = base_commit == target_commit;
        let merge_bases = if same_commit {
            vec![base_commit.to_string()]
        } else {
            self.compute_merge_bases(base_commit, target_commit)?
        };

        let chosen_merge_base = match selected_merge_base {
            Some(mb) if is_valid_commit_hash(mb) && merge_bases.iter().any(|m| m == mb) => {
                Some(mb.to_string())
            }
            Some(_) => {
                return Err(GitError::InvalidRevision(
                    "Requested merge_base is not a valid common ancestor for this pair".to_string(),
                ));
            }
            None => {
                if merge_bases.len() == 1 {
                    Some(merge_bases[0].clone())
                } else {
                    None
                }
            }
        };

        let (effective_base, effective_target) = match mode {
            ComparisonMode::TipToTip => (base_commit.to_string(), target_commit.to_string()),
            ComparisonMode::BaseSinceDivergence => {
                let mb = chosen_merge_base.as_ref().ok_or_else(|| {
                    GitError::InvalidRevision(
                        "Cannot compute divergence comparison without a unique or selected merge base".to_string(),
                    )
                })?;
                (mb.clone(), base_commit.to_string())
            }
            ComparisonMode::CompareSinceDivergence => {
                let mb = chosen_merge_base.as_ref().ok_or_else(|| {
                    GitError::InvalidRevision(
                        "Cannot compute divergence comparison without a unique or selected merge base".to_string(),
                    )
                })?;
                (mb.clone(), target_commit.to_string())
            }
        };

        let (unique_to_base_count, unique_to_target_count) = if same_commit {
            (0, 0)
        } else {
            self.count_unique_commits(base_commit, target_commit)?
        };

        let same_tree = if effective_base == effective_target {
            true
        } else {
            let base_tree = self
                .run_git_str(&[
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    &format!("{effective_base}^{{tree}}"),
                ])
                .ok();
            let target_tree = self
                .run_git_str(&[
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    &format!("{effective_target}^{{tree}}"),
                ])
                .ok();
            base_tree.is_some() && base_tree == target_tree
        };

        let (summary, files) = if same_tree {
            (ComparisonSummary::default(), Vec::new())
        } else {
            self.diff_two_commits(&effective_base, &effective_target, is_excluded)?
        };

        Ok(BranchComparisonResult {
            base_commit: base_commit.to_string(),
            target_commit: target_commit.to_string(),
            effective_base_commit: effective_base,
            effective_target_commit: effective_target,
            mode,
            merge_bases,
            selected_merge_base: chosen_merge_base,
            same_commit,
            same_tree,
            unique_to_base_count,
            unique_to_target_count,
            summary,
            files,
        })
    }

    fn compute_merge_bases(
        &self,
        base_commit: &str,
        target_commit: &str,
    ) -> Result<Vec<String>, GitError> {
        let (code, stdout) =
            self.run_git_cmd_allow_exit_1(&["merge-base", "--all", base_commit, target_commit])?;
        if code == 1 {
            return Ok(Vec::new());
        }
        let text = String::from_utf8_lossy(&stdout);
        Ok(text
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| is_valid_commit_hash(l))
            .collect())
    }

    fn is_ancestor(&self, ancestor: &str, descendant: &str) -> Result<bool, GitError> {
        let (code, _) =
            self.run_git_cmd_allow_exit_1(&["merge-base", "--is-ancestor", ancestor, descendant])?;
        Ok(code == 0)
    }

    /// Classifies up to 200 validated commit SHAs relative to `(base_commit, target_commit)`
    /// using bounded `git rev-list` walks. Commits beyond the traversal cap are marked
    /// `Unknown` rather than falsely claiming `Shared` or `Outside`.
    pub fn classify_comparison_membership(
        &self,
        base_commit: &str,
        target_commit: &str,
        commit_ids: &[String],
    ) -> Result<ComparisonMembershipResult, GitError> {
        const MAX_BATCH: usize = 200;
        const WALK_CAP: usize = 4000;

        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }
        if !is_valid_commit_hash(base_commit) || !is_valid_commit_hash(target_commit) {
            return Err(GitError::InvalidRevision(
                "Comparison endpoints must be valid commit SHAs".to_string(),
            ));
        }
        if commit_ids.len() > MAX_BATCH {
            return Err(GitError::InvalidRevision(format!(
                "Membership query exceeds maximum batch size of {MAX_BATCH}"
            )));
        }
        let mut unique_ids = Vec::with_capacity(commit_ids.len());
        let mut seen = HashSet::with_capacity(commit_ids.len());
        for cid in commit_ids {
            if !is_valid_commit_hash(cid) {
                return Err(GitError::InvalidRevision(cid.clone()));
            }
            if seen.insert(cid.clone()) {
                unique_ids.push(cid.clone());
            }
        }

        let same_commit = base_commit == target_commit;
        let merge_bases = if same_commit {
            vec![base_commit.to_string()]
        } else {
            self.compute_merge_bases(base_commit, target_commit)?
        };

        let relation = if same_commit {
            AncestryRelation::SameCommit
        } else if self.is_ancestor(base_commit, target_commit)? {
            AncestryRelation::BaseAncestorOfTarget
        } else if self.is_ancestor(target_commit, base_commit)? {
            AncestryRelation::TargetAncestorOfBase
        } else if merge_bases.is_empty() {
            AncestryRelation::Unrelated
        } else {
            AncestryRelation::Diverged
        };

        let mut base_only_set = HashSet::new();
        let mut target_only_set = HashSet::new();
        let mut sym_truncated = false;

        if !same_commit {
            let cap_arg = (WALK_CAP + 1).to_string();
            let range = format!("{base_commit}...{target_commit}");
            let out = self.run_git_str(&["rev-list", "--left-right", "-n", &cap_arg, &range])?;
            let mut count = 0usize;
            for line in out.lines() {
                let trimmed = line.trim();
                if let Some(sha) = trimmed.strip_prefix('<') {
                    count += 1;
                    if count <= WALK_CAP {
                        base_only_set.insert(sha.to_string());
                    }
                } else if let Some(sha) = trimmed.strip_prefix('>') {
                    count += 1;
                    if count <= WALK_CAP {
                        target_only_set.insert(sha.to_string());
                    }
                }
            }
            if count > WALK_CAP {
                sym_truncated = true;
            }
        }

        let mut shared_set = HashSet::new();
        let mut shared_truncated = false;
        if !merge_bases.is_empty() {
            let cap_arg = (WALK_CAP + 1).to_string();
            let mut args: Vec<&str> = vec!["rev-list", "-n", &cap_arg];
            for mb in &merge_bases {
                args.push(mb.as_str());
            }
            let out = self.run_git_str(&args)?;
            let mut count = 0usize;
            for line in out.lines() {
                let sha = line.trim();
                if is_valid_commit_hash(sha) {
                    count += 1;
                    if count <= WALK_CAP {
                        shared_set.insert(sha.to_string());
                    }
                }
            }
            if count > WALK_CAP {
                shared_truncated = true;
            }
        }

        let truncated = sym_truncated || shared_truncated;
        let entries = unique_ids
            .into_iter()
            .map(|commit_id| {
                let status = if base_only_set.contains(&commit_id) {
                    CommitMembershipStatus::BaseOnly
                } else if target_only_set.contains(&commit_id) {
                    CommitMembershipStatus::TargetOnly
                } else if shared_set.contains(&commit_id) {
                    CommitMembershipStatus::Shared
                } else if truncated {
                    CommitMembershipStatus::Unknown
                } else {
                    CommitMembershipStatus::Outside
                };
                ComparisonMembershipEntry { commit_id, status }
            })
            .collect();

        Ok(ComparisonMembershipResult {
            base_commit: base_commit.to_string(),
            target_commit: target_commit.to_string(),
            relation,
            merge_bases,
            truncated,
            entries,
        })
    }

    fn count_unique_commits(
        &self,
        base_commit: &str,
        target_commit: &str,
    ) -> Result<(usize, usize), GitError> {
        let range = format!("{base_commit}...{target_commit}");
        let out = self.run_git_str(&["rev-list", "--left-right", "--count", &range])?;
        let mut parts = out.split_ascii_whitespace();
        let left = parts
            .next()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        let right = parts
            .next()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        Ok((left, right))
    }

    /// Returns paginated commits unique to `target_commit` (`base..target`, when `side_is_target == true`)
    /// or unique to `base_commit` (`target..base`, when `side_is_target == false`).
    pub fn get_unique_commits(
        &self,
        base_commit: &str,
        target_commit: &str,
        side_is_target: bool,
        limit: usize,
        offset: usize,
    ) -> Result<HistoryPage, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }
        if !is_valid_commit_hash(base_commit) || !is_valid_commit_hash(target_commit) {
            return Err(GitError::InvalidRevision(
                "Invalid comparison commit".to_string(),
            ));
        }

        let range = if side_is_target {
            format!("{base_commit}..{target_commit}")
        } else {
            format!("{target_commit}..{base_commit}")
        };

        let fetch_limit = limit.clamp(1, 200);
        let total_commits = self
            .run_git_str(&["rev-list", "--count", &range])
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok());

        let limit_str = (fetch_limit + 1).to_string();
        let skip_str = offset.to_string();
        let bytes = self.run_git_cmd(&[
            "log",
            "--topo-order",
            "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00",
            "-n",
            &limit_str,
            "--skip",
            &skip_str,
            &range,
        ])?;

        let mut commits = parse_commits_from_bytes(&bytes);
        let has_more = commits.len() > fetch_limit;
        if has_more {
            commits.truncate(fetch_limit);
        }
        assign_topological_lanes(&mut commits);

        let next_cursor = if has_more {
            Some((offset + commits.len()).to_string())
        } else {
            None
        };

        Ok(HistoryPage {
            commits,
            next_cursor,
            has_more,
            total_commits,
        })
    }

    /// Compares an individual commit against its selected parent (or empty tree for root commits).
    pub fn get_commit_comparison(
        &self,
        commit_hash: &str,
        parent_index: Option<usize>,
        is_excluded: &dyn Fn(&str) -> bool,
    ) -> Result<CommitComparisonResult, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }
        if !is_valid_commit_hash(commit_hash) {
            return Err(GitError::InvalidRevision(commit_hash.to_string()));
        }

        let parents_out = self.run_git_str(&["rev-list", "--parents", "-n", "1", commit_hash])?;
        let mut tokens = parents_out.split_ascii_whitespace();
        let _self_hash = tokens.next();
        let parents: Vec<String> = tokens
            .map(|s| s.trim().to_string())
            .filter(|s| is_valid_commit_hash(s))
            .collect();

        let short_hash: String = commit_hash.chars().take(7).collect();
        if parents.is_empty() {
            let (summary, files) = self.diff_root_commit(commit_hash, is_excluded)?;
            return Ok(CommitComparisonResult {
                commit_hash: commit_hash.to_string(),
                short_hash,
                parents,
                selected_parent_index: None,
                selected_parent_hash: None,
                is_root_commit: true,
                summary,
                files,
            });
        }

        let idx = parent_index.unwrap_or(0);
        if idx >= parents.len() {
            return Err(GitError::InvalidRevision(format!(
                "Parent index {idx} out of range for commit {short_hash}"
            )));
        }
        let parent_hash = parents[idx].clone();
        let (summary, files) = self.diff_two_commits(&parent_hash, commit_hash, is_excluded)?;

        Ok(CommitComparisonResult {
            commit_hash: commit_hash.to_string(),
            short_hash,
            parents,
            selected_parent_index: Some(idx),
            selected_parent_hash: Some(parent_hash),
            is_root_commit: false,
            summary,
            files,
        })
    }

    fn diff_two_commits(
        &self,
        base_commit: &str,
        target_commit: &str,
        is_excluded: &dyn Fn(&str) -> bool,
    ) -> Result<(ComparisonSummary, Vec<ComparisonFileEntry>), GitError> {
        let raw_ns = self.run_git_cmd(&[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-z",
            "--name-status",
            base_commit,
            target_commit,
            "--",
        ])?;
        let raw_num = self.run_git_cmd(&[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-z",
            "--numstat",
            base_commit,
            target_commit,
            "--",
        ])?;
        let raw_meta = self.run_git_cmd(&[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-z",
            "--raw",
            base_commit,
            target_commit,
            "--",
        ])?;

        Ok(build_comparison_entries(
            &raw_ns,
            &raw_num,
            &raw_meta,
            is_excluded,
        ))
    }

    fn diff_root_commit(
        &self,
        commit_hash: &str,
        is_excluded: &dyn Fn(&str) -> bool,
    ) -> Result<(ComparisonSummary, Vec<ComparisonFileEntry>), GitError> {
        let raw_ns = self.run_git_cmd(&[
            "diff-tree",
            "--root",
            "--no-commit-id",
            "-r",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-z",
            "--name-status",
            commit_hash,
            "--",
        ])?;
        let raw_num = self.run_git_cmd(&[
            "diff-tree",
            "--root",
            "--no-commit-id",
            "-r",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-z",
            "--numstat",
            commit_hash,
            "--",
        ])?;
        let raw_meta = self.run_git_cmd(&[
            "diff-tree",
            "--root",
            "--no-commit-id",
            "-r",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-z",
            "--raw",
            commit_hash,
            "--",
        ])?;

        Ok(build_comparison_entries(
            &raw_ns,
            &raw_num,
            &raw_meta,
            is_excluded,
        ))
    }

    /// Generates a bounded, non-external unified diff patch for a single file between
    /// `base_commit` (or empty tree for root commits when `None`) and `target_commit`.
    pub fn get_diff_patch(
        &self,
        base_commit: Option<&str>,
        target_commit: &str,
        path: &str,
        old_path: Option<&str>,
        max_bytes: usize,
        is_excluded: &dyn Fn(&str) -> bool,
    ) -> Result<FileDiffPatch, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }
        if !is_valid_commit_hash(target_commit) {
            return Err(GitError::InvalidRevision(target_commit.to_string()));
        }
        if let Some(base) = base_commit {
            if !is_valid_commit_hash(base) {
                return Err(GitError::InvalidRevision(base.to_string()));
            }
        }
        if !is_safe_git_tree_path(path) || is_excluded(path) {
            return Err(GitError::InvalidRevision(
                "Path is invalid or excluded".to_string(),
            ));
        }
        if let Some(op) = old_path {
            if !is_safe_git_tree_path(op) || is_excluded(op) {
                return Err(GitError::InvalidRevision(
                    "Old path is invalid or excluded".to_string(),
                ));
            }
        }

        let raw_bytes = match base_commit {
            Some(base) => {
                if let Some(op) = old_path {
                    self.run_git_cmd(&[
                        "diff",
                        "--no-color",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--find-renames",
                        base,
                        target_commit,
                        "--",
                        op,
                        path,
                    ])?
                } else {
                    self.run_git_cmd(&[
                        "diff",
                        "--no-color",
                        "--no-ext-diff",
                        "--no-textconv",
                        base,
                        target_commit,
                        "--",
                        path,
                    ])?
                }
            }
            None => self.run_git_cmd(&[
                "diff-tree",
                "--root",
                "-p",
                "--no-commit-id",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                target_commit,
                "--",
                path,
            ])?,
        };

        let text = String::from_utf8_lossy(&raw_bytes);
        let is_binary = text.contains("Binary files ") && text.contains(" differ");
        let truncated = text.len() > max_bytes;
        let patch = if truncated {
            let mut end = max_bytes;
            while end > 0 && !text.is_char_boundary(end) {
                end -= 1;
            }
            text[..end].to_string()
        } else {
            text.to_string()
        };

        Ok(FileDiffPatch {
            base_commit: base_commit.map(|s| s.to_string()),
            target_commit: target_commit.to_string(),
            path: path.to_string(),
            old_path: old_path.map(|s| s.to_string()),
            is_binary,
            truncated,
            patch,
        })
    }
}

fn build_comparison_entries(
    raw_ns: &[u8],
    raw_num: &[u8],
    raw_meta: &[u8],
    is_excluded: &dyn Fn(&str) -> bool,
) -> (ComparisonSummary, Vec<ComparisonFileEntry>) {
    let ns_entries = parse_name_status_z(raw_ns);
    let numstats = parse_numstat_z(raw_num);
    let raw_modes = parse_raw_modes_z(raw_meta);

    let mut summary = ComparisonSummary::default();
    let mut files = Vec::new();

    for entry in ns_entries {
        if is_excluded(&entry.path) || entry.old_path.as_deref().is_some_and(is_excluded) {
            summary.excluded_files_count += 1;
            continue;
        }

        let (additions, deletions, is_binary) =
            numstats
                .get(&entry.path)
                .cloned()
                .unwrap_or((Some(0), Some(0), false));

        let (mode_changed, content_changed) =
            if let Some((old_mode, new_mode, old_oid, new_oid)) = raw_modes.get(&entry.path) {
                let m_changed = old_mode != new_mode;
                let c_changed = old_oid != new_oid;
                (m_changed, c_changed)
            } else {
                (entry.mode_changed, entry.content_changed)
            };

        let final_status = if matches!(entry.status, ComparisonFileStatus::Modified)
            && mode_changed
            && !content_changed
        {
            ComparisonFileStatus::ModeChanged
        } else {
            entry.status
        };

        match final_status {
            ComparisonFileStatus::Added => summary.added_files += 1,
            ComparisonFileStatus::Removed => summary.removed_files += 1,
            ComparisonFileStatus::Modified => summary.modified_files += 1,
            ComparisonFileStatus::Renamed => summary.renamed_files += 1,
            ComparisonFileStatus::ModeChanged => summary.mode_changed_files += 1,
            ComparisonFileStatus::TypeChanged => summary.type_changed_files += 1,
        }
        if is_binary {
            summary.binary_files += 1;
        }
        if let Some(a) = additions {
            summary.total_additions += a;
        }
        if let Some(d) = deletions {
            summary.total_deletions += d;
        }

        files.push(ComparisonFileEntry {
            path: entry.path,
            old_path: entry.old_path,
            status: final_status,
            similarity: entry.similarity,
            additions,
            deletions,
            is_binary,
            content_changed,
            mode_changed,
        });
    }

    (summary, files)
}

fn parse_name_status_z(bytes: &[u8]) -> Vec<RawDiffEntry> {
    let tokens: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let tok = String::from_utf8_lossy(tokens[i]);
        let code = tok.trim();
        if code.is_empty() {
            i += 1;
            continue;
        }

        let first = code.chars().next().unwrap_or('M');
        if first == 'R' || first == 'C' {
            if i + 2 >= tokens.len() {
                break;
            }
            let old_p = String::from_utf8_lossy(tokens[i + 1]).to_string();
            let new_p = String::from_utf8_lossy(tokens[i + 2]).to_string();
            let sim = code[1..].parse::<u32>().ok();
            if is_safe_git_tree_path(&new_p) {
                out.push(RawDiffEntry {
                    status: if first == 'R' {
                        ComparisonFileStatus::Renamed
                    } else {
                        ComparisonFileStatus::Added
                    },
                    path: new_p,
                    old_path: if first == 'R' && is_safe_git_tree_path(&old_p) {
                        Some(old_p)
                    } else {
                        None
                    },
                    similarity: sim,
                    mode_changed: false,
                    content_changed: sim != Some(100),
                });
            }
            i += 3;
        } else {
            if i + 1 >= tokens.len() {
                break;
            }
            let p = String::from_utf8_lossy(tokens[i + 1]).to_string();
            if is_safe_git_tree_path(&p) {
                let status = match first {
                    'A' => ComparisonFileStatus::Added,
                    'D' => ComparisonFileStatus::Removed,
                    'T' => ComparisonFileStatus::TypeChanged,
                    _ => ComparisonFileStatus::Modified,
                };
                out.push(RawDiffEntry {
                    status,
                    path: p,
                    old_path: None,
                    similarity: None,
                    mode_changed: false,
                    content_changed: true,
                });
            }
            i += 2;
        }
    }
    out
}

fn parse_numstat_z(bytes: &[u8]) -> HashMap<String, (Option<usize>, Option<usize>, bool)> {
    // In `git diff --numstat -z`:
    // Normal: "<add>\t<del>\t<path>\0"
    // Rename: "<add>\t<del>\t\0<old_path>\0<new_path>\0"
    let tokens: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut map = HashMap::new();
    let mut i = 0;
    while i < tokens.len() {
        let tok_str = String::from_utf8_lossy(tokens[i]);
        if tok_str.is_empty() {
            i += 1;
            continue;
        }
        let parts: Vec<&str> = tok_str.splitn(3, '\t').collect();
        if parts.len() < 3 {
            i += 1;
            continue;
        }
        let is_binary = parts[0] == "-" || parts[1] == "-";
        let add = if is_binary {
            None
        } else {
            parts[0].parse::<usize>().ok()
        };
        let del = if is_binary {
            None
        } else {
            parts[1].parse::<usize>().ok()
        };

        if parts[2].is_empty() {
            // Rename form: next two NUL tokens are old_path and new_path
            if i + 2 < tokens.len() {
                let new_p = String::from_utf8_lossy(tokens[i + 2]).to_string();
                map.insert(new_p, (add, del, is_binary));
                i += 3;
            } else {
                break;
            }
        } else {
            map.insert(parts[2].to_string(), (add, del, is_binary));
            i += 1;
        }
    }
    map
}

fn parse_raw_modes_z(bytes: &[u8]) -> HashMap<String, (String, String, String, String)> {
    // Format: ":<old_mode> <new_mode> <old_oid> <new_oid> <status>\0<path>\0[<new_path>\0]"
    let tokens: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut map = HashMap::new();
    let mut i = 0;
    while i < tokens.len() {
        let tok = String::from_utf8_lossy(tokens[i]);
        if !tok.starts_with(':') {
            i += 1;
            continue;
        }
        let mut parts = tok[1..].split_ascii_whitespace();
        let (Some(old_m), Some(new_m), Some(old_o), Some(new_o), Some(status)) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            i += 1;
            continue;
        };

        let is_rename_or_copy = status.starts_with('R') || status.starts_with('C');
        if is_rename_or_copy {
            if i + 2 < tokens.len() {
                let new_p = String::from_utf8_lossy(tokens[i + 2]).to_string();
                map.insert(
                    new_p,
                    (
                        old_m.to_string(),
                        new_m.to_string(),
                        old_o.to_string(),
                        new_o.to_string(),
                    ),
                );
                i += 3;
            } else {
                break;
            }
        } else if i + 1 < tokens.len() {
            let p = String::from_utf8_lossy(tokens[i + 1]).to_string();
            map.insert(
                p,
                (
                    old_m.to_string(),
                    new_m.to_string(),
                    old_o.to_string(),
                    new_o.to_string(),
                ),
            );
            i += 2;
        } else {
            break;
        }
    }
    map
}

#[derive(Debug, Clone)]
struct ParsedGroupingCommit {
    hash: String,
    timestamp: i64,
    subject: String,
    changed_files: Vec<(String, String)>,
    total_changed_files: usize,
    excluded_files_count: usize,
}

fn parse_commit_grouping_z(
    bytes: &[u8],
    sentinel: &[u8],
    max_files_per_commit: usize,
    is_excluded: &dyn Fn(&str) -> bool,
) -> HashMap<String, ParsedGroupingCommit> {
    let mut records = HashMap::new();
    // Split on the unique per-invocation NUL-framed sentinel so untrusted commit subjects
    // cannot inject synthetic boundaries even with control bytes like 0x1e.
    let mut starts = Vec::new();
    let mut scan = 0usize;
    while scan + sentinel.len() <= bytes.len() {
        if let Some(rel) = bytes[scan..]
            .windows(sentinel.len())
            .position(|w| w == sentinel)
        {
            let pos = scan + rel;
            starts.push(pos);
            scan = pos + sentinel.len();
        } else {
            break;
        }
    }
    for (idx_s, &start) in starts.iter().enumerate() {
        let body_start = start + sentinel.len();
        let body_end = starts.get(idx_s + 1).copied().unwrap_or(bytes.len());
        let chunk = &bytes[body_start..body_end];
        if chunk.is_empty() {
            continue;
        }
        let tokens: Vec<&[u8]> = chunk.split(|&b| b == 0).collect();
        if tokens.len() < 3 {
            continue;
        }
        let hash = String::from_utf8_lossy(tokens[0]).trim().to_string();
        if !is_valid_commit_hash(&hash) || records.contains_key(&hash) {
            continue;
        }
        let timestamp = String::from_utf8_lossy(tokens[1])
            .trim()
            .parse::<i64>()
            .unwrap_or(0);
        let subject = String::from_utf8_lossy(tokens[2]).trim().to_string();

        let mut changed_files = Vec::new();
        let mut total_changed_files = 0usize;
        let mut excluded_files_count = 0usize;
        let mut idx = 3usize;
        while idx < tokens.len() {
            let status_raw = String::from_utf8_lossy(tokens[idx]);
            let status = status_raw.trim_start_matches('\n').trim();
            if status.is_empty() {
                idx += 1;
                continue;
            }
            let is_rename_or_copy = status.starts_with('R') || status.starts_with('C');
            if is_rename_or_copy {
                if idx + 2 >= tokens.len() {
                    break;
                }
                let old_path = String::from_utf8_lossy(tokens[idx + 1]).to_string();
                let new_path = String::from_utf8_lossy(tokens[idx + 2]).to_string();
                idx += 3;
                if !is_safe_git_tree_path(&new_path)
                    || is_excluded(&new_path)
                    || (!old_path.is_empty() && is_excluded(&old_path))
                {
                    excluded_files_count += 1;
                    continue;
                }
                total_changed_files += 1;
                if changed_files.len() < max_files_per_commit {
                    let code = status.chars().next().unwrap_or('R').to_string();
                    changed_files.push((code, new_path));
                }
            } else {
                if idx + 1 >= tokens.len() {
                    break;
                }
                let path = String::from_utf8_lossy(tokens[idx + 1]).to_string();
                idx += 2;
                if !is_safe_git_tree_path(&path) || is_excluded(&path) {
                    excluded_files_count += 1;
                    continue;
                }
                total_changed_files += 1;
                if changed_files.len() < max_files_per_commit {
                    let code = status.chars().next().unwrap_or('M').to_string();
                    changed_files.push((code, path));
                }
            }
        }

        records.insert(
            hash.clone(),
            ParsedGroupingCommit {
                hash,
                timestamp,
                subject,
                changed_files,
                total_changed_files,
                excluded_files_count,
            },
        );
    }
    records
}

impl GitEngine {
    /// Verifies that every commit in `commit_ids` belongs to `scope` and fetches bounded
    /// commit metadata and non-excluded changed paths in input order.
    pub fn extract_commit_grouping_records(
        &self,
        scope: &CommitGroupingScope,
        commit_ids: &[String],
        file_filter: Option<&str>,
        max_commits: usize,
        max_files_per_commit: usize,
        is_excluded: &dyn Fn(&str) -> bool,
    ) -> Result<Vec<CommitGroupingRecord>, GitError> {
        if !self.is_git_repository() {
            return Err(GitError::NotAGitRepository(self.root_path.clone()));
        }
        if commit_ids.len() < 2 || commit_ids.len() > max_commits {
            return Err(GitError::InvalidRevision(format!(
                "Commit grouping requires between 2 and {max_commits} commits"
            )));
        }
        let mut seen = HashSet::with_capacity(commit_ids.len());
        for cid in commit_ids {
            if !is_valid_commit_hash(cid) {
                return Err(GitError::InvalidRevision(format!(
                    "Invalid commit hash in grouping scope: {cid}"
                )));
            }
            if !seen.insert(cid.as_str()) {
                return Err(GitError::InvalidRevision(format!(
                    "Duplicate commit hash in grouping scope: {cid}"
                )));
            }
        }
        if let Some(filter_path) = file_filter {
            if !is_safe_git_tree_path(filter_path) || is_excluded(filter_path) {
                return Err(GitError::InvalidRevision(
                    "Invalid or excluded file filter for commit grouping".to_string(),
                ));
            }
        }

        let mut side_by_hash: HashMap<String, String> = HashMap::new();
        match scope {
            CommitGroupingScope::LoadedHistory { anchor_commit } => {
                if !is_valid_commit_hash(anchor_commit) {
                    return Err(GitError::InvalidRevision(format!(
                        "Invalid anchor commit: {anchor_commit}"
                    )));
                }
                let anchor_spec = format!("{anchor_commit}^{{commit}}");
                self.run_git_cmd(&["rev-parse", "--verify", "--end-of-options", &anchor_spec])?;
                let walk_bytes =
                    self.run_git_cmd(&["rev-list", "--max-count=4000", anchor_commit])?;
                let walk_str = String::from_utf8_lossy(&walk_bytes);
                let mut reachable = HashSet::new();
                for line in walk_str.lines() {
                    let h = line.trim();
                    if is_valid_commit_hash(h) {
                        reachable.insert(h.to_string());
                    }
                }
                let is_exhaustive = reachable.len() < 4000;
                for cid in commit_ids {
                    if !reachable.contains(cid)
                        && (is_exhaustive || !self.is_ancestor(cid, anchor_commit)?)
                    {
                        return Err(GitError::InvalidRevision(format!(
                            "Commit {cid} does not belong to the loaded history scope of {anchor_commit}"
                        )));
                    }
                }
            }
            CommitGroupingScope::ComparisonUnique {
                base_commit,
                target_commit,
            } => {
                if !is_valid_commit_hash(base_commit) || !is_valid_commit_hash(target_commit) {
                    return Err(GitError::InvalidRevision(
                        "Invalid comparison commit in grouping scope".to_string(),
                    ));
                }
                let base_spec = format!("{base_commit}^{{commit}}");
                let target_spec = format!("{target_commit}^{{commit}}");
                self.run_git_cmd(&["rev-parse", "--verify", "--end-of-options", &base_spec])?;
                self.run_git_cmd(&["rev-parse", "--verify", "--end-of-options", &target_spec])?;
                if base_commit == target_commit {
                    return Err(GitError::InvalidRevision(
                        "Comparison unique commit scope requires distinct base and target commits"
                            .to_string(),
                    ));
                }
                let range = format!("{base_commit}...{target_commit}");
                let walk_bytes =
                    self.run_git_cmd(&["rev-list", "--left-right", "--max-count=4000", &range])?;
                let walk_str = String::from_utf8_lossy(&walk_bytes);
                let mut walked_count = 0usize;
                for line in walk_str.lines() {
                    let trimmed = line.trim();
                    if let Some(h) = trimmed.strip_prefix('<') {
                        walked_count += 1;
                        if is_valid_commit_hash(h) {
                            side_by_hash.insert(h.to_string(), "base_only".to_string());
                        }
                    } else if let Some(h) = trimmed.strip_prefix('>') {
                        walked_count += 1;
                        if is_valid_commit_hash(h) {
                            side_by_hash.insert(h.to_string(), "target_only".to_string());
                        }
                    }
                }
                let is_exhaustive = walked_count < 4000;
                for cid in commit_ids {
                    if !side_by_hash.contains_key(cid) {
                        if is_exhaustive {
                            return Err(GitError::InvalidRevision(format!(
                                "Commit {cid} is not unique to base or target in comparison scope"
                            )));
                        }
                        let in_base = self.is_ancestor(cid, base_commit)?;
                        let in_target = self.is_ancestor(cid, target_commit)?;
                        if in_base == in_target {
                            return Err(GitError::InvalidRevision(format!(
                                "Commit {cid} is not unique to base or target in comparison scope"
                            )));
                        }
                        side_by_hash.insert(
                            cid.clone(),
                            if in_target {
                                "target_only".to_string()
                            } else {
                                "base_only".to_string()
                            },
                        );
                    }
                }
            }
        }

        let mut stdin_payload = String::with_capacity(commit_ids.len() * 42);
        for cid in commit_ids {
            stdin_payload.push_str(cid);
            stdin_payload.push('\n');
        }
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let nonce_tok = format!(
            "__PREBASE_CG_{}_{}_{:x}__",
            std::process::id(),
            nanos,
            stdin_payload.as_ptr() as usize
        );
        let format_flag = format!("--format=%x00{nonce_tok}%x00%H%x00%at%x00%s%x00");
        let sentinel_bytes = format!("\x00{nonce_tok}\x00").into_bytes();
        let log_bytes = self.run_git_cmd_with_stdin(
            &[
                "-c",
                "core.quotePath=false",
                "log",
                "--no-walk=unsorted",
                "--stdin",
                "--first-parent",
                "-m",
                "--root",
                "-z",
                &format_flag,
                "--name-status",
            ],
            stdin_payload.as_bytes(),
        )?;
        let mut parsed = parse_commit_grouping_z(
            &log_bytes,
            &sentinel_bytes,
            max_files_per_commit,
            is_excluded,
        );

        let mut out = Vec::with_capacity(commit_ids.len());
        for cid in commit_ids {
            let rec = parsed.remove(cid).ok_or_else(|| {
                GitError::InvalidRevision(format!("Commit not found in repository: {cid}"))
            })?;
            let short_hash = rec.hash[..rec.hash.len().min(7)].to_string();
            let side = side_by_hash.get(&rec.hash).cloned();
            out.push(CommitGroupingRecord {
                hash: rec.hash,
                short_hash,
                timestamp: rec.timestamp,
                subject: rec.subject,
                side,
                changed_files: rec.changed_files,
                total_changed_files: rec.total_changed_files,
                excluded_files_count: rec.excluded_files_count,
            });
        }
        Ok(out)
    }
}
