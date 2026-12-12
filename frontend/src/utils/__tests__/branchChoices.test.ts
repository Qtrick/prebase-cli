import { describe, it, expect } from 'vitest';
import { BranchInfo } from '../../types/temporal';
import {
  deriveComparisonBranchChoices,
  formatAliasBadge,
  matchesChoiceQuery,
  pickDefaultComparisonPair,
} from '../branchChoices';

const sha = (char: string) => char.repeat(40);

const makeBranch = (overrides: Partial<BranchInfo>): BranchInfo => ({
  full_ref: 'refs/heads/main',
  name: 'main',
  kind: 'Local',
  commit_id: sha('a'),
  short_commit_id: sha('a').slice(0, 7),
  is_current: false,
  ...overrides,
});

describe('branchChoices (Gate C logical branch projection)', () => {
  it('B01: groups local branch and in-sync configured upstream into one primary choice while preserving raw refs', () => {
    const branches: BranchInfo[] = [
      makeBranch({
        full_ref: 'refs/heads/main',
        name: 'main',
        is_current: true,
        upstream: 'refs/remotes/origin/main',
        commit_id: sha('1'),
        short_commit_id: '1111111',
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/main',
        name: 'origin/main',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('1'),
        short_commit_id: '1111111',
      }),
    ];

    const derived = deriveComparisonBranchChoices(branches, 'refs/heads/main');
    expect(derived.primaryChoices).toHaveLength(1);
    expect(derived.primaryChoices[0].fullRef).toBe('refs/heads/main');
    expect(derived.primaryChoices[0].relation).toBe('tracked_in_sync');
    expect(derived.primaryChoices[0].aliases.map((a) => a.full_ref)).toEqual(['refs/remotes/origin/main']);
    expect(derived.groupedRemoteChoices).toHaveLength(1);
    expect(derived.byFullRef.get('refs/remotes/origin/main')?.fullRef).toBe('refs/remotes/origin/main');
    expect(formatAliasBadge(derived.primaryChoices[0])).toBe('= origin/main');
  });

  it('B02: screenshot scenario — main + Multi-Lang-Support with same-SHA remote aliases without upstream yields 2 default choices', () => {
    const branches: BranchInfo[] = [
      makeBranch({
        full_ref: 'refs/heads/main',
        name: 'main',
        is_current: true,
        commit_id: sha('a'),
        short_commit_id: 'aaaaaaa',
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/main',
        name: 'origin/main',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('a'),
        short_commit_id: 'aaaaaaa',
      }),
      makeBranch({
        full_ref: 'refs/heads/Multi-Lang-Support',
        name: 'Multi-Lang-Support',
        commit_id: sha('b'),
        short_commit_id: 'bbbbbbb',
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/Multi-Lang-Support',
        name: 'origin/Multi-Lang-Support',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('b'),
        short_commit_id: 'bbbbbbb',
      }),
    ];

    const derived = deriveComparisonBranchChoices(branches, 'refs/heads/main');
    expect(derived.primaryChoices.map((c) => c.label)).toEqual(['main', 'Multi-Lang-Support']);
    expect(derived.primaryChoices[0].relation).toBe('same_revision');
    expect(formatAliasBadge(derived.primaryChoices[0])).toContain('same rev');
    expect(derived.groupedRemoteChoices.map((c) => c.label)).toEqual([
      'origin/main',
      'origin/Multi-Lang-Support',
    ]);

    const pair = pickDefaultComparisonPair(derived, 'refs/heads/main');
    expect(pair).toEqual({
      baseRef: 'refs/heads/main',
      targetRef: 'refs/heads/Multi-Lang-Support',
      hasDistinctAlternative: true,
    });
  });

  it('B03: keeps configured upstream distinct when local and remote point to different SHAs', () => {
    const branches: BranchInfo[] = [
      makeBranch({
        full_ref: 'refs/heads/main',
        name: 'main',
        is_current: true,
        upstream: 'refs/remotes/origin/main',
        commit_id: sha('1'),
        short_commit_id: '1111111',
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/main',
        name: 'origin/main',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('2'),
        short_commit_id: '2222222',
      }),
    ];

    const derived = deriveComparisonBranchChoices(branches, 'refs/heads/main');
    expect(derived.primaryChoices).toHaveLength(2);
    expect(derived.primaryChoices.map((c) => c.fullRef)).toEqual([
      'refs/heads/main',
      'refs/remotes/origin/main',
    ]);
    expect(derived.primaryChoices[0].relation).toBe('diverged');
    expect(derived.primaryChoices[1].relation).toBe('diverged');
    expect(derived.hasDistinctRevisionChoice).toBe(true);
  });

  it('B04: never merges unrelated local branches that happen to share the same commit SHA', () => {
    const branches: BranchInfo[] = [
      makeBranch({ full_ref: 'refs/heads/main', name: 'main', is_current: true, commit_id: sha('1') }),
      makeBranch({ full_ref: 'refs/heads/release/v1', name: 'release/v1', commit_id: sha('1') }),
    ];

    const derived = deriveComparisonBranchChoices(branches, 'refs/heads/main');
    expect(derived.primaryChoices.map((c) => c.fullRef)).toEqual([
      'refs/heads/main',
      'refs/heads/release/v1',
    ]);
    expect(derived.groupedRemoteChoices).toHaveLength(0);
  });

  it('B05: preserves multiple remotes with same suffix and slash branch names without collapsing', () => {
    const branches: BranchInfo[] = [
      makeBranch({ full_ref: 'refs/heads/feat/ui', name: 'feat/ui', commit_id: sha('3') }),
      makeBranch({
        full_ref: 'refs/remotes/origin/feat/ui',
        name: 'origin/feat/ui',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('3'),
      }),
      makeBranch({
        full_ref: 'refs/remotes/upstream/feat/ui',
        name: 'upstream/feat/ui',
        kind: 'RemoteTracking',
        remote_name: 'upstream',
        commit_id: sha('3'),
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/remote-only/topic',
        name: 'origin/remote-only/topic',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('4'),
      }),
    ];

    const derived = deriveComparisonBranchChoices(branches, null);
    expect(derived.primaryChoices.map((c) => c.fullRef)).toEqual([
      'refs/heads/feat/ui',
      'refs/remotes/origin/feat/ui',
      'refs/remotes/upstream/feat/ui',
      'refs/remotes/origin/remote-only/topic',
    ]);
  });

  it('B06: matches search across alias names, full refs, and SHAs on the single primary row', () => {
    const branches: BranchInfo[] = [
      makeBranch({
        full_ref: 'refs/heads/main',
        name: 'main',
        is_current: true,
        upstream: 'refs/remotes/origin/main',
        commit_id: sha('c'),
        short_commit_id: 'ccccccc',
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/main',
        name: 'origin/main',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('c'),
        short_commit_id: 'ccccccc',
      }),
    ];
    const derived = deriveComparisonBranchChoices(branches);
    expect(matchesChoiceQuery(derived.primaryChoices[0], 'origin/main')).toBe(true);
    expect(matchesChoiceQuery(derived.primaryChoices[0], 'refs/remotes/origin/main')).toBe(true);
    expect(matchesChoiceQuery(derived.primaryChoices[0], 'ccccccc')).toBe(true);
    expect(matchesChoiceQuery(derived.primaryChoices[0], 'nonexistent')).toBe(false);
  });

  it('B07: handles single-branch repository without claiming a distinct revision alternative', () => {
    const branches: BranchInfo[] = [
      makeBranch({
        full_ref: 'refs/heads/main',
        name: 'main',
        is_current: true,
        upstream: 'refs/remotes/origin/main',
        commit_id: sha('a'),
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/main',
        name: 'origin/main',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('a'),
      }),
    ];
    const derived = deriveComparisonBranchChoices(branches);
    const pair = pickDefaultComparisonPair(derived, 'refs/heads/main');
    expect(derived.hasDistinctRevisionChoice).toBe(false);
    expect(pair.hasDistinctAlternative).toBe(false);
    expect(pair.baseRef).toBe('refs/heads/main');
    expect(pair.targetRef).toBe('refs/heads/main');
  });

  it('B08: retains exact case-sensitive identity when a grouped remote ref is explicitly selected', () => {
    const branches: BranchInfo[] = [
      makeBranch({
        full_ref: 'refs/heads/Main',
        name: 'Main',
        upstream: 'refs/remotes/origin/Main',
        commit_id: sha('e'),
      }),
      makeBranch({
        full_ref: 'refs/remotes/origin/Main',
        name: 'origin/Main',
        kind: 'RemoteTracking',
        remote_name: 'origin',
        commit_id: sha('e'),
      }),
    ];
    const derived = deriveComparisonBranchChoices(branches);
    expect(derived.byFullRef.get('refs/remotes/origin/Main')?.fullRef).toBe('refs/remotes/origin/Main');
    expect(derived.byFullRef.get('refs/remotes/origin/main')).toBeUndefined();
  });
});
