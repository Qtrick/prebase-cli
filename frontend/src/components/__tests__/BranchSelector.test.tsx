import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BranchSelector } from '../BranchSelector';
import { GitStatus } from '../../types/temporal';

describe('BranchSelector', () => {
  it('renders nothing for non-Git directories', () => {
    const status: GitStatus = {
      is_git_repo: false,
      branch: null,
      head_commit: null,
      is_dirty: false,
      dirty_files: [],
    };
    const html = renderToStaticMarkup(<BranchSelector gitStatus={status} />);
    expect(html).toBe('');
  });

  it('renders interactive trigger with branch name and accessible dirty status', () => {
    const status: GitStatus = {
      is_git_repo: true,
      branch: 'main',
      head_commit: 'abcdef1234567',
      is_dirty: true,
      dirty_files: ['README.md'],
      status_known: true,
    };
    const html = renderToStaticMarkup(<BranchSelector gitStatus={status} />);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('main');
    expect(html).toContain('Working tree has uncommitted changes');
    expect(html).toContain('dirty-dot');
  });

  it('renders detached HEAD clearly instead of hiding git context', () => {
    const status: GitStatus = {
      is_git_repo: true,
      branch: 'HEAD (detached at 8f2d31a)',
      head_commit: '8f2d31a99999999',
      is_dirty: false,
      dirty_files: [],
      status_known: true,
    };
    const html = renderToStaticMarkup(<BranchSelector gitStatus={status} />);
    expect(html).toContain('Detached · 8f2d31a');
    expect(html).toContain('Working tree is clean');
  });

  it('renders unborn branch and unknown status without claiming clean', () => {
    const status: GitStatus = {
      is_git_repo: true,
      branch: 'main',
      head_commit: null,
      is_dirty: false,
      dirty_files: [],
      status_known: false,
    };
    const html = renderToStaticMarkup(<BranchSelector gitStatus={status} />);
    expect(html).toContain('Working tree status unavailable');
    expect(html).toContain('branch-status-unknown');
  });

  it('renders committed branch view indicator, WT return control, and Compare button', () => {
    const status: GitStatus = {
      is_git_repo: true,
      branch: 'main',
      head_commit: 'abcdef1234567',
      is_dirty: true,
      dirty_files: ['README.md'],
      status_known: true,
    };
    const html = renderToStaticMarkup(
      <BranchSelector
        gitStatus={status}
        viewContext={{
          kind: 'committed',
          commitId: '1234567890abcdef1234567890abcdef12345678',
          shortCommitId: '1234567',
          displayRef: 'feature/auth',
          fullRef: 'refs/heads/feature/auth',
        }}
        onSelectWorkingTree={() => {}}
        onOpenCompare={() => {}}
      />
    );
    expect(html).toContain('Viewing committed revision 1234567');
    expect(html).toContain('feature/auth');
    expect(html).toContain('1234567');
    expect(html).toContain('WT: <span class="mono">main</span>');
    expect(html).toContain('Live');
    expect(html).toContain('Compare');
  });
});
