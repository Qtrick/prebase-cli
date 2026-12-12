import { FileNode, GraphSnapshot } from '../types/graph';
import {
  BranchComparisonResult,
  CommitComparisonResult,
  CommitSummary,
  ComparisonFileEntry,
  ComparisonFileStatus,
  ComparisonMode,
} from '../types/temporal';

export type ComparisonStatusFilter =
  | 'all'
  | 'changed'
  | 'Added'
  | 'Removed'
  | 'Modified'
  | 'Renamed';

export type ComparisonScopeKind = 'branch_pair' | 'commit_pair' | 'commit_parent';

export interface ActiveComparisonState {
  scopeKind?: ComparisonScopeKind;
  originContext?: 'network' | 'history';
  baseRef: string;
  baseName: string;
  baseCommitId: string;
  targetRef: string;
  targetName: string;
  targetCommitId: string;
  mode: ComparisonMode;
  selectedMergeBase: string | null;
  result: BranchComparisonResult;
  baseSnapshot: GraphSnapshot;
  targetSnapshot: GraphSnapshot;
  selectedCommit: CommitComparisonResult | null;
  selectedCommitSummary: CommitSummary | null;
  baseCommitSummary?: CommitSummary | null;
  targetCommitSummary?: CommitSummary | null;
  commitBaseSnapshot?: GraphSnapshot | null;
  commitTargetSnapshot?: GraphSnapshot | null;
}

/**
 * Builds a deterministic parent-relative `ActiveComparisonState` without issuing
 * a redundant same-SHA `compareGitBranches` network request.
 */
export function buildCommitParentComparisonState(params: {
  commit: CommitSummary;
  commitComparison: CommitComparisonResult;
  baseSnapshot: GraphSnapshot | null;
  targetSnapshot: GraphSnapshot;
  originContext?: 'network' | 'history';
}): ActiveComparisonState {
  const { commit, commitComparison, baseSnapshot, targetSnapshot, originContext = 'history' } = params;
  const parentHash = commitComparison.selected_parent_hash ?? null;
  const syntheticResult: BranchComparisonResult = {
    base_commit: parentHash ?? commitComparison.commit_hash,
    target_commit: commitComparison.commit_hash,
    effective_base_commit: parentHash ?? commitComparison.commit_hash,
    effective_target_commit: commitComparison.commit_hash,
    mode: 'tip',
    merge_bases: parentHash ? [parentHash] : [],
    selected_merge_base: parentHash,
    same_commit: false,
    same_tree: commitComparison.files.length === 0,
    unique_to_base_count: 0,
    unique_to_target_count: 1,
    summary: commitComparison.summary,
    files: commitComparison.files,
  };
  return {
    scopeKind: 'commit_parent',
    originContext,
    baseRef: parentHash ?? 'empty-tree',
    baseName: commitComparison.is_root_commit
      ? 'Empty tree'
      : `Parent ${(parentHash ?? '').slice(0, 7)}`,
    baseCommitId: parentHash ?? '',
    targetRef: commitComparison.commit_hash,
    targetName: commitComparison.short_hash,
    targetCommitId: commitComparison.commit_hash,
    mode: 'tip',
    selectedMergeBase: parentHash,
    result: syntheticResult,
    baseSnapshot: baseSnapshot ?? targetSnapshot,
    targetSnapshot,
    selectedCommit: commitComparison,
    selectedCommitSummary: commit,
    commitBaseSnapshot: baseSnapshot,
    commitTargetSnapshot: targetSnapshot,
  };
}

export interface ComparisonGraphModel {
  snapshot: GraphSnapshot;
  nodeStatusMap: Map<string, ComparisonFileStatus>;
  entryByNodeId: Map<string, ComparisonFileEntry>;
  matchingIds: Set<string>;
  filterActive: boolean;
  effectiveBaseCommit: string | null;
  effectiveTargetCommit: string;
  files: ComparisonFileEntry[];
}

export function buildComparisonGraphModel(
  comp: ActiveComparisonState,
  filter: ComparisonStatusFilter
): ComparisonGraphModel {
  const isCommitMode = comp.selectedCommit !== null;
  const files = isCommitMode ? comp.selectedCommit!.files : comp.result.files;
  const effectiveBase = isCommitMode
    ? comp.selectedCommit!.selected_parent_hash ?? null
    : comp.result.effective_base_commit;
  const effectiveTarget = isCommitMode
    ? comp.selectedCommit!.commit_hash
    : comp.result.effective_target_commit;

  const baseSnap = isCommitMode
    ? comp.selectedCommit!.is_root_commit
      ? { ...comp.targetSnapshot, nodes: [], edges: [], issues: [], insights: undefined,
          coverage: { total_discovered: 0, total_analyzed: 0, total_excluded: 0, total_issues: 0, is_complete: true } }
      : comp.commitBaseSnapshot
    : comp.baseSnapshot;
  const targetSnap = isCommitMode
    ? comp.commitTargetSnapshot
    : comp.targetSnapshot;
  if (!baseSnap || !targetSnap) throw new Error('The selected comparison revision graph is unavailable.');

  const baseNodeMap = new Map<string, FileNode>();
  for (const n of baseSnap.nodes) {
    baseNodeMap.set(n.relative_path, n);
  }

  const targetNodeSet = new Set<string>();
  const unionNodes: FileNode[] = [];
  for (const n of targetSnap.nodes) {
    targetNodeSet.add(n.relative_path);
    unionNodes.push(n);
  }

  const nodeStatusMap = new Map<string, ComparisonFileStatus>();
  const entryByNodeId = new Map<string, ComparisonFileEntry>();
  const matchingIds = new Set<string>();

  for (const entry of files) {
    nodeStatusMap.set(entry.path, entry.status);
    entryByNodeId.set(entry.path, entry);

    if (entry.status === 'Removed' && !targetNodeSet.has(entry.path)) {
      const baseNode = baseNodeMap.get(entry.path);
      if (baseNode) {
        unionNodes.push(baseNode);
        targetNodeSet.add(entry.path);
      } else {
        const parts = entry.path.split('/');
        unionNodes.push({
          id: entry.path,
          relative_path: entry.path,
          filename: parts[parts.length - 1] || entry.path,
          language: 'unknown',
          size_bytes: 0,
          file_kind: 'Other',
          analysis_status: 'Unsupported',
          direct_dependency_count: 0,
          direct_dependent_count: 0,
        });
        targetNodeSet.add(entry.path);
      }
    }
  }

  const filterActive = filter !== 'all';
  if (!filterActive) {
    for (const node of unionNodes) matchingIds.add(node.id);
  }
  if (filterActive) {
    for (const [id, status] of nodeStatusMap.entries()) {
      if (filter === 'changed') {
        matchingIds.add(id);
      } else if (filter === 'Modified') {
        if (status === 'Modified' || status === 'ModeChanged' || status === 'TypeChanged') {
          matchingIds.add(id);
        }
      } else if (status === filter) {
        matchingIds.add(id);
      }
    }
  }

  return {
    snapshot: {
      ...targetSnap,
      nodes: unionNodes,
    },
    nodeStatusMap,
    entryByNodeId,
    matchingIds,
    filterActive,
    effectiveBaseCommit: effectiveBase,
    effectiveTargetCommit: effectiveTarget,
    files,
  };
}
