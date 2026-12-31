import { describe, it, expect, vi } from 'vitest';
import { runCommittedRevisionSwitch, type RevisionResolveResult } from '../revisionSwitch';
import type { GraphSnapshot } from '../../types/graph';

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const makeSnapshot = (commitId: string): GraphSnapshot => ({
  schema_version: '1.0.0',
  repository_id: `repo-${commitId}`,
  revision: 1,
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

describe('Work Item D: committed revision request race and cancellation safety', () => {
  it('ensures an older delayed revision never overwrites a newer valid switch', async () => {
    const contextAbortRef = { current: null as AbortController | null };
    const contextRequestGenRef = { current: 0 };
    const pendingInitialRevRef = { current: 'old-branch' as string | null };

    const slowResolve = deferred<RevisionResolveResult>();
    const fastResolve = deferred<RevisionResolveResult>();
    const applied: string[] = [];
    const errors: string[] = [];

    const deps = {
      contextAbortRef,
      contextRequestGenRef,
      pendingInitialRevRef,
      resolveGitRevision: vi.fn((rev: string) =>
        rev === 'old-branch' ? slowResolve.promise : fastResolve.promise
      ),
      getNetwork: vi.fn(async (_sig: AbortSignal, commitId: string) => makeSnapshot(commitId)),
      onStartSwitch: vi.fn(),
      onClearPendingInitialRev: vi.fn(),
      onApplyCommittedSnapshot: vi.fn(({ resolved }) => {
        applied.push(resolved.commit_id);
      }),
      onError: vi.fn((msg: string) => {
        errors.push(msg);
      }),
    };

    const p1 = runCommittedRevisionSwitch(deps, 'old-branch', 'old-branch');
    const p2 = runCommittedRevisionSwitch(deps, 'new-branch', 'new-branch');

    // Newer switch resolves first
    fastResolve.resolve({ commit_id: '2222222222', short_commit_id: '2222222' });
    await p2;

    // Delayed older request resolves afterward (even if fetch wasn't aborted in mock)
    slowResolve.resolve({ commit_id: '1111111111', short_commit_id: '1111111' });
    await p1;

    expect(applied).toEqual(['2222222222']);
    expect(errors).toEqual([]);
    expect(pendingInitialRevRef.current).toBeNull();
  });

  it('clears pendingInitialRevRef when initial restore is superseded by a failing revision switch', async () => {
    const contextAbortRef = { current: null as AbortController | null };
    const contextRequestGenRef = { current: 0 };
    const pendingInitialRevRef = { current: 'initial-rev' as string | null };

    const initialResolve = deferred<RevisionResolveResult>();
    const badResolve = deferred<RevisionResolveResult>();
    const clearCalls: number[] = [];
    const errors: string[] = [];

    const deps = {
      contextAbortRef,
      contextRequestGenRef,
      pendingInitialRevRef,
      resolveGitRevision: vi.fn((rev: string) =>
        rev === 'initial-rev' ? initialResolve.promise : badResolve.promise
      ),
      getNetwork: vi.fn(async (_sig: AbortSignal, commitId: string) => makeSnapshot(commitId)),
      onStartSwitch: vi.fn(),
      onClearPendingInitialRev: vi.fn(() => {
        clearCalls.push(contextRequestGenRef.current);
      }),
      onApplyCommittedSnapshot: vi.fn(),
      onError: vi.fn((msg: string) => {
        errors.push(msg);
      }),
    };

    const pInitial = runCommittedRevisionSwitch(deps, 'initial-rev', 'initial-rev');
    const restoreGen = contextRequestGenRef.current;

    const pBad = runCommittedRevisionSwitch(deps, 'nonexistent-ref', 'nonexistent-ref');
    badResolve.reject(new Error('API error 404 on /api/v1/git/resolve?rev=nonexistent-ref: Revision not found'));
    await pBad;

    // Old initial promise resolves late after failure
    initialResolve.resolve({ commit_id: '1111111111', short_commit_id: '1111111' });
    await pInitial;

    expect(restoreGen).toBe(1);
    expect(contextRequestGenRef.current).toBe(2);
    expect(pendingInitialRevRef.current).toBeNull();
    expect(clearCalls).toEqual([2]);
    expect(errors).toEqual(["Could not load revision 'nonexistent-ref': Revision not found"]);
    expect(deps.onApplyCommittedSnapshot).not.toHaveBeenCalled();
  });
});
