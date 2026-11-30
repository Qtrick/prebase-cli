import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ComparisonInspector } from '../ComparisonInspector';
import { ActiveComparisonState } from '../../utils/comparisonGraph';
import {
  CommitComparisonResult,
  ComparisonFileEntry,
} from '../../types/temporal';
import { GraphSnapshot } from '../../types/graph';

vi.mock('../../transport/api', () => ({
  api: {
    getGitCompareDiff: vi.fn().mockResolvedValue({
      base_commit: 'a'.repeat(40),
      target_commit: 'b'.repeat(40),
      path: 'src/utils/mod.ts',
      is_binary: false,
      truncated: false,
      patch: '@@ -1,1 +1,1 @@\n-old\n+new',
    }),
    getSource: vi.fn().mockResolvedValue({ content: 'export const x = 1;' }),
    getGitCompareCommits: vi.fn().mockResolvedValue({
      commits: [],
      has_more: false,
    }),
  },
}));

const emptySnap = (rev = 1): GraphSnapshot => ({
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

const makeFile = (
  path: string,
  overrides?: Partial<ComparisonFileEntry>
): ComparisonFileEntry => ({
  path,
  status: 'Modified',
  additions: 5,
  deletions: 2,
  is_binary: false,
  content_changed: true,
  mode_changed: false,
  ...overrides,
});

const makeComparison = (
  overrides?: Partial<ActiveComparisonState>
): ActiveComparisonState => ({
  baseRef: 'main',
  baseName: 'main',
  baseCommitId: 'a'.repeat(40),
  targetRef: 'feature',
  targetName: 'feature',
  targetCommitId: 'b'.repeat(40),
  mode: 'tip',
  selectedMergeBase: '0'.repeat(40),
  baseSnapshot: emptySnap(1),
  targetSnapshot: emptySnap(2),
  selectedCommit: null,
  selectedCommitSummary: null,
  result: {
    base_commit: 'a'.repeat(40),
    target_commit: 'b'.repeat(40),
    effective_base_commit: 'a'.repeat(40),
    effective_target_commit: 'b'.repeat(40),
    mode: 'tip',
    merge_bases: ['0'.repeat(40)],
    selected_merge_base: '0'.repeat(40),
    same_commit: false,
    same_tree: false,
    unique_to_base_count: 2,
    unique_to_target_count: 3,
    summary: {
      added_files: 1,
      removed_files: 1,
      modified_files: 1,
      renamed_files: 1,
      mode_changed_files: 0,
      type_changed_files: 0,
      binary_files: 0,
      total_additions: 15,
      total_deletions: 5,
      excluded_files_count: 2,
    },
    files: [
      makeFile('src/utils/added.ts', { status: 'Added', additions: 10, deletions: 0 }),
      makeFile('src/utils/removed.ts', { status: 'Removed', additions: 0, deletions: 3 }),
      makeFile('src/core/mod.ts', { status: 'Modified', additions: 5, deletions: 2 }),
      makeFile('docs/renamed.md', {
        status: 'Renamed',
        old_path: 'docs/old.md',
        additions: 0,
        deletions: 0,
      }),
    ],
  },
  ...overrides,
});

describe('ComparisonInspector', () => {
  it('renders unified single-scroll overview without peer Files/Commits tabs', () => {
    const html = renderToStaticMarkup(
      <ComparisonInspector
        comparison={makeComparison()}
        selectedEntry={null}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        graphVisibleCount={3}
        aiReady={{ enabled: true, configured: true }}
        onExit={vi.fn()}
      />
    );

    expect(html).toContain('comp-unified-overview');
    expect(html).toContain('Branch Comparison');
    expect(html).not.toContain('role="tablist"');
    expect(html).toContain('2 base-only');
    expect(html).toContain('3 target-only');
    expect(html).toContain('Ancestor 0000000');
    expect(html).toContain('<strong>4</strong> files changed');
    expect(html).toContain('+15');
    expect(html).toContain('-5');
    expect(html).toContain('Graph-visible: 3 of 4 eligible changed files');
    expect(html).toContain('2 excluded paths omitted for security');
  });

  it('renders Diff, Base, and Target source tabs when a file is selected and disables unavailable sides', () => {
    const comp = makeComparison();

    const modifiedHtml = renderToStaticMarkup(
      <ComparisonInspector
        comparison={comp}
        selectedEntry={comp.result.files[2]}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        onExit={vi.fn()}
      />
    );
    expect(modifiedHtml).toContain('Back to comparison overview');
    expect(modifiedHtml).toContain('role="tablist"');
    expect(modifiedHtml).toContain('>Diff<');
    expect(modifiedHtml).toContain('>Base (aaaaaaa)<');
    expect(modifiedHtml).toContain('>Target (bbbbbbb)<');
    expect(modifiedHtml).toContain('Open @aaaaaaa');
    expect(modifiedHtml).toContain('Open @bbbbbbb');

    const addedHtml = renderToStaticMarkup(
      <ComparisonInspector
        comparison={comp}
        selectedEntry={comp.result.files[0]}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        onExit={vi.fn()}
      />
    );
    expect(addedHtml).toMatch(/<button[^>]*disabled=""[^>]*>Base \(aaaaaaa\)<\/button>/);
    expect(addedHtml).not.toContain('Open @aaaaaaa');
    expect(addedHtml).toContain('Open @bbbbbbb');

    const removedHtml = renderToStaticMarkup(
      <ComparisonInspector
        comparison={comp}
        selectedEntry={comp.result.files[1]}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        onExit={vi.fn()}
      />
    );
    expect(removedHtml).toMatch(/<button[^>]*disabled=""[^>]*>Target \(bbbbbbb\)<\/button>/);
    expect(removedHtml).toContain('Open @aaaaaaa');
    expect(removedHtml).not.toContain('Open @bbbbbbb');
  });

  it('renders distribution bar segments, active status filter state, and hotspot graph filter pill', () => {
    const comp = makeComparison();
    const html = renderToStaticMarkup(
      <ComparisonInspector
        comparison={comp}
        selectedEntry={null}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        statusFilter="Added"
        onChangeStatusFilter={vi.fn()}
        activeHotspotId="src/utils"
        onSelectHotspotFilter={vi.fn()}
        onExit={vi.fn()}
      />
    );

    expect(html).toContain('comp-dist-bar');
    expect(html).toContain('comp-dist-seg added active');
    expect(html).toContain('aria-label="Filter Added (1)"');
    expect(html).toContain('aria-label="Filter Removed (1)"');
    expect(html).toContain('aria-label="Filter Modified (1)"');
    expect(html).toContain('aria-label="Filter Renamed (1)"');

    // Filtered to Added -> only src/utils hotspot remains
    expect(html).toContain('src/utils');
    expect(html).not.toContain('src/core');
    expect(html).not.toContain('docs');

    // Active hotspot filter pill & highlight button state
    expect(html).toContain('comp-active-hotspot-pill');
    expect(html).toContain('Graph filtered to <strong class="mono">src/utils</strong>');
    expect(html).toContain('aria-label="Highlight src/utils on graph"');
  });

  it('renders both-side divergent commit lanes and AiTaskPanel in branch mode, and switches cleanly to commit mode', () => {
    const comp = makeComparison();
    const branchHtml = renderToStaticMarkup(
      <ComparisonInspector
        comparison={comp}
        selectedEntry={null}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        aiReady={{ enabled: true, configured: true }}
        onExit={vi.fn()}
      />
    );

    expect(branchHtml).toContain('Summarize changes');
    expect(branchHtml).toContain('Commits unique to each branch');
    expect(branchHtml).toContain('Unique to feature (3)');
    expect(branchHtml).toContain('Unique to main (2)');

    const unconfiguredHtml = renderToStaticMarkup(
      <ComparisonInspector
        comparison={comp}
        selectedEntry={null}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        aiReady={{ enabled: true, configured: false }}
        onExit={vi.fn()}
      />
    );
    expect(unconfiguredHtml).toContain('Configure Gemini key');

    const selectedCommit: CommitComparisonResult = {
      commit_hash: 'c'.repeat(40),
      short_hash: 'ccccccc',
      parents: ['d'.repeat(40)],
      selected_parent_index: 0,
      selected_parent_hash: 'd'.repeat(40),
      is_root_commit: false,
      summary: {
        added_files: 0,
        removed_files: 0,
        modified_files: 1,
        renamed_files: 0,
        mode_changed_files: 0,
        type_changed_files: 0,
        binary_files: 0,
        total_additions: 2,
        total_deletions: 1,
        excluded_files_count: 0,
      },
      files: [makeFile('src/core/mod.ts', { additions: 2, deletions: 1 })],
    };

    const commitHtml = renderToStaticMarkup(
      <ComparisonInspector
        comparison={makeComparison({ selectedCommit })}
        selectedEntry={null}
        onSelectEntry={vi.fn()}
        onSelectCommit={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onOpenRevision={vi.fn()}
        aiReady={{ enabled: true, configured: true }}
        onExit={vi.fn()}
      />
    );

    expect(commitHtml).toContain('Commit ccccccc');
    expect(commitHtml).toContain('Back to branch comparison');
    expect(commitHtml).toContain('Summarize this commit');
    expect(commitHtml).not.toContain('Commits unique to each branch');
  });
});
