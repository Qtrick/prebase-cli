import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ComparisonBar } from '../ComparisonBar';
import { BranchInfo } from '../../types/temporal';

const sha = (c: string) => c.repeat(40);

const makeBranches = (): BranchInfo[] => [
  {
    full_ref: 'refs/heads/main',
    name: 'main',
    kind: 'Local',
    commit_id: sha('1'),
    short_commit_id: '1111111',
    is_current: true,
    upstream: 'refs/remotes/origin/main',
    commit_summary: 'chore: root',
  },
  {
    full_ref: 'refs/remotes/origin/main',
    name: 'origin/main',
    kind: 'RemoteTracking',
    remote_name: 'origin',
    commit_id: sha('1'),
    short_commit_id: '1111111',
    is_current: false,
  },
  {
    full_ref: 'refs/heads/Multi-Lang-Support',
    name: 'Multi-Lang-Support',
    kind: 'Local',
    commit_id: sha('2'),
    short_commit_id: '2222222',
    is_current: false,
    commit_summary: 'feat: i18n',
  },
];

describe('ComparisonBar custom selectors', () => {
  it('renders custom listbox triggers without native <select> elements', () => {
    const html = renderToStaticMarkup(
      <ComparisonBar
        branches={makeBranches()}
        currentRef="refs/heads/main"
        comparison={null}
        pendingBaseRef="refs/heads/main"
        pendingTargetRef="refs/heads/Multi-Lang-Support"
        pendingMode="tip"
        loading={false}
        error={null}
        statusFilter="all"
        onChangeBase={vi.fn()}
        onChangeTarget={vi.fn()}
        onSwap={vi.fn()}
        onChangeMode={vi.fn()}
        onChangeFilter={vi.fn()}
        onSelectMergeParent={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onRefresh={vi.fn()}
        onExit={vi.fn()}
      />
    );

    expect(html).not.toContain('<select');
    expect(html).toContain('id="compare-base-select"');
    expect(html).toContain('id="compare-target-select"');
    expect(html).toContain('id="compare-mode-select"');
    expect(html).toContain('Multi-Lang-Support');
    expect(html).toContain('Branch tips');
  });

  it('shows neutral guidance banner when only one unique branch revision exists', () => {
    const singleBranchSet = makeBranches().slice(0, 2);
    const html = renderToStaticMarkup(
      <ComparisonBar
        branches={singleBranchSet}
        currentRef="refs/heads/main"
        comparison={null}
        pendingBaseRef="refs/heads/main"
        pendingTargetRef="refs/heads/main"
        pendingMode="tip"
        loading={false}
        error={null}
        statusFilter="all"
        onChangeBase={vi.fn()}
        onChangeTarget={vi.fn()}
        onSwap={vi.fn()}
        onChangeMode={vi.fn()}
        onChangeFilter={vi.fn()}
        onSelectMergeParent={vi.fn()}
        onBackToBranchTips={vi.fn()}
        onRefresh={vi.fn()}
        onExit={vi.fn()}
      />
    );

    expect(html).toContain('Only one unique branch revision is present');
  });
});
