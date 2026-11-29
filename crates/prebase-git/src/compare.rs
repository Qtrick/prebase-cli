use std::collections::HashMap;

use crate::engine::{
    is_safe_git_tree_path, is_valid_commit_hash, parse_commits_from_bytes, GitEngine,
};
use crate::error::GitError;
use crate::model::{
    BranchComparisonResult, CommitComparisonResult, ComparisonFileEntry, ComparisonFileStatus,
    ComparisonMode, ComparisonSummary, FileDiffPatch, HistoryPage,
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
            _ => {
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
