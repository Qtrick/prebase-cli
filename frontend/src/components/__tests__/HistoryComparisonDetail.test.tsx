import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryComparisonDetail } from '../HistoryComparisonDetail';
import { buildCommitParentComparisonState } from '../../utils/comparisonGraph';
import { GraphSnapshot } from '../../types/graph';
import { CommitSummary } from '../../types/temporal';

const sha = (c: string) => c.repeat(40);

const makeSnap = (rev: number): GraphSnapshot => ({
  schema_version: '1',
  repository_id: 'repo-1',
  revision: rev,
  nodes: [],
  edges: [],
  coverage: {
    total_discovered: 0,
    total_analyzed: 0,
    total_excluded: 0,
    total_issues: 0,
    is_complete: true,
  },
  issues: [],
});

const makeCommit = (hash: string, summary: string, parents: string[] = []): CommitSummary => ({
  hash,
  short_hash: hash.slice(0, 7),
  parent_hashes: parents,
  author_name: 'Tester',
  author_email: 'tester@prebase.local',
  author_timestamp: 1700000000,
  summary,
  lane: 0,
});

describe('HistoryComparisonDetail & commit_parent builder', () => {
  it('builds root commit parent comparison state without fake same-SHA branch calls', () => {
    const c1 = makeCommit(sha('1'), 'chore: root');
    const state = buildCommitParentComparisonState({
      commit: c1,
      commitComparison: {
        commit_hash: c1.hash,
        short_hash: c1.short_hash,
        parents: [],
        selected_parent_index: null,
        selected_parent_hash: null,
        is_root_commit: true,
        summary: {
          added_files: 2,
          removed_files: 0,
          modified_files: 0,
          renamed_files: 0,
          mode_changed_files: 0,
          type_changed_files: 0,
          binary_files: 0,
          total_additions: 12,
          total_deletions: 0,
          excluded_files_count: 0,
        },
        files: [
          {
            path: 'src/index.ts',
            status: 'Added',
            additions: 12,
            deletions: 0,
            is_binary: false,
            content_changed: true,
            mode_changed: false,
          },
        ],
      },
      baseSnapshot: null,
      targetSnapshot: makeSnap(1),
    });

    expect(state.scopeKind).toBe('commit_parent');
    expect(state.baseCommitId).toBe('');
    expect(state.baseName).toBe('Empty tree');

    const html = renderToStaticMarkup(
      <HistoryComparisonDetail
        comparison={state}
        membership={null}
        loading={false}
        error={null}
        loadedCommits={[c1]}
        pendingBaseCommit=""
        pendingTargetCommit={c1.hash}
        pendingMode="tip"
        temporalFilterPath="src/index.ts"
        statusFilter="all"
        selectedEntry={null}
        onSelectEntry={vi.fn()}
        onChangeStatusFilter={vi.fn()}
        onChangeBaseCommit={vi.fn()}
        onChangeTargetCommit={vi.fn()}
        onSwapCommits={vi.fn()}
        onChangeMode={vi.fn()}
        onSelectMergeBase={vi.fn()}
        onSelectMergeParent={vi.fn()}
        onRefresh={vi.fn()}
        onExit={vi.fn()}
        onDrillOutToNetwork={vi.fn()}
        onOpenRevision={vi.fn()}
        architectureLens="files"
        architectureSelection={null}
        architectureShowUnchanged={false}
        onArchitectureLensChange={vi.fn()}
        onArchitectureSelectionChange={vi.fn()}
        onArchitectureShowUnchangedChange={vi.fn()}
        onArchitectureLoaded={vi.fn()}
      />
    );

    expect(html).toContain('Root commit vs. empty tree');
    expect(html).toContain('src/index.ts');
    expect(html).toContain('endpoint comparison shows all included repository files');
    expect(html).toContain('View in Network');
  });

  it('renders same-tree divergent commit comparison explanation cleanly', () => {
    const c1 = makeCommit(sha('a'), 'feat: add x');
    const c2 = makeCommit(sha('b'), 'revert: remove x', [c1.hash]);
    const html = renderToStaticMarkup(
      <HistoryComparisonDetail
        comparison={{
          scopeKind: 'commit_pair',
          originContext: 'history',
          baseRef: c1.hash,
          baseName: c1.short_hash,
          baseCommitId: c1.hash,
          targetRef: c2.hash,
          targetName: c2.short_hash,
          targetCommitId: c2.hash,
          mode: 'tip',
          selectedMergeBase: c1.hash,
          baseSnapshot: makeSnap(1),
          targetSnapshot: makeSnap(2),
          selectedCommit: null,
          selectedCommitSummary: null,
          result: {
            base_commit: c1.hash,
            target_commit: c2.hash,
            effective_base_commit: c1.hash,
            effective_target_commit: c2.hash,
            mode: 'tip',
            merge_bases: [c1.hash],
            selected_merge_base: c1.hash,
            same_commit: false,
            same_tree: true,
            unique_to_base_count: 0,
            unique_to_target_count: 2,
            summary: {
              added_files: 0,
              removed_files: 0,
              modified_files: 0,
              renamed_files: 0,
              mode_changed_files: 0,
              type_changed_files: 0,
              binary_files: 0,
              total_additions: 0,
              total_deletions: 0,
              excluded_files_count: 0,
            },
            files: [],
          },
        }}
        membership={{
          base_commit: c1.hash,
          target_commit: c2.hash,
          relation: 'base_ancestor_of_target',
          merge_bases: [c1.hash],
          truncated: false,
          entries: [],
        }}
        loading={false}
        error={null}
        loadedCommits={[c2, c1]}
        pendingBaseCommit={c1.hash}
        pendingTargetCommit={c2.hash}
        pendingMode="tip"
        temporalFilterPath={null}
        statusFilter="all"
        selectedEntry={null}
        onSelectEntry={vi.fn()}
        onChangeStatusFilter={vi.fn()}
        onChangeBaseCommit={vi.fn()}
        onChangeTargetCommit={vi.fn()}
        onSwapCommits={vi.fn()}
        onChangeMode={vi.fn()}
        onSelectMergeBase={vi.fn()}
        onSelectMergeParent={vi.fn()}
        onRefresh={vi.fn()}
        onExit={vi.fn()}
        onDrillOutToNetwork={vi.fn()}
        onOpenRevision={vi.fn()}
        architectureLens="files"
        architectureSelection={null}
        architectureShowUnchanged={false}
        onArchitectureLensChange={vi.fn()}
        onArchitectureSelectionChange={vi.fn()}
        onArchitectureShowUnchangedChange={vi.fn()}
        onArchitectureLoaded={vi.fn()}
      />
    );

    expect(html).toContain('Net tree snapshots are identical despite 2 unique commit(s)');
    expect(html).toContain('Base is ancestor of Target');
  });
});
