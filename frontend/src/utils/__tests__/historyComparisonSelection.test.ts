import { describe, expect, it } from 'vitest';
import {
  activateSlotPicking,
  createInitialHistoryComparisonDraft,
  exitComparisonSession,
  handleTimelineCommitClick,
  isDraftComplete,
  releaseEndpointRole,
  setComparisonMode,
  setEndpointPair,
  setEndpointRole,
  setSelectedMergeBase,
  startCommitParentComparison,
  startPairComparisonSession,
  swapEndpoints,
} from '../historyComparisonSelection';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';
const SHA_MB = 'dddddddddddddddddddddddddddddddddddddddd';

describe('historyComparisonSelection', () => {
  it('starts fresh compare with empty slots when no commit is inspected (E01)', () => {
    const init = createInitialHistoryComparisonDraft();
    const next = startPairComparisonSession(init, null);
    expect(next.sessionActive).toBe(true);
    expect(next.baseHash).toBeNull();
    expect(next.targetHash).toBeNull();
    expect(next.pickingRole).toBe('base');
    expect(isDraftComplete(next)).toBe(false);
  });

  it('retains prefilled inspected A without guessing B (E02)', () => {
    const init = createInitialHistoryComparisonDraft();
    const next = startPairComparisonSession(init, SHA_A);
    expect(next.baseHash).toBe(SHA_A);
    expect(next.targetHash).toBeNull();
    expect(next.pickingRole).toBe('target');
    expect(isDraftComplete(next)).toBe(false);
  });

  it('picks A then B and completes pair, then inspects non-endpoint clicks (E03, E10)', () => {
    let draft = startPairComparisonSession(createInitialHistoryComparisonDraft(), null);
    const pickA = handleTimelineCommitClick(draft, SHA_A);
    expect(pickA.action).toBe('picked_endpoint');
    expect(pickA.nextDraft.baseHash).toBe(SHA_A);
    expect(pickA.nextDraft.targetHash).toBeNull();
    expect(pickA.nextDraft.pickingRole).toBe('target');
    expect(isDraftComplete(pickA.nextDraft)).toBe(false);

    const pickB = handleTimelineCommitClick(pickA.nextDraft, SHA_B);
    expect(pickB.action).toBe('picked_endpoint');
    expect(pickB.nextDraft.baseHash).toBe(SHA_A);
    expect(pickB.nextDraft.targetHash).toBe(SHA_B);
    expect(pickB.nextDraft.pickingRole).toBeNull();
    expect(isDraftComplete(pickB.nextDraft)).toBe(true);

    const nonEndpoint = handleTimelineCommitClick(pickB.nextDraft, SHA_C);
    expect(nonEndpoint.action).toBe('inspect_only');
    expect(nonEndpoint.nextDraft).toBe(pickB.nextDraft);
  });

  it('releases ONLY clicked A or B endpoint and allows immediate reselection (E04, E05, E06, E07, E08)', () => {
    let draft = setEndpointPair(createInitialHistoryComparisonDraft(), SHA_A, SHA_B);
    expect(isDraftComplete(draft)).toBe(true);

    // Click A -> releases A only, retains B
    const relA = handleTimelineCommitClick(draft, SHA_A.toUpperCase());
    expect(relA.action).toBe('released_endpoint');
    if (relA.action === 'released_endpoint') {
      expect(relA.role).toBe('base');
    }
    expect(relA.nextDraft.baseHash).toBeNull();
    expect(relA.nextDraft.targetHash).toBe(SHA_B);
    expect(relA.nextDraft.pickingRole).toBe('base');
    expect(isDraftComplete(relA.nextDraft)).toBe(false);

    // Clicking retained B while A is missing leaves both empty and defaults pickingRole to 'base'
    const relBToo = handleTimelineCommitClick(relA.nextDraft, SHA_B);
    expect(relBToo.action).toBe('released_endpoint');
    expect(relBToo.nextDraft.baseHash).toBeNull();
    expect(relBToo.nextDraft.targetHash).toBeNull();
    expect(relBToo.nextDraft.pickingRole).toBe('base');

    // Reselect C into missing A -> pair becomes (C, B)
    const reselectA = handleTimelineCommitClick(relA.nextDraft, SHA_C);
    expect(reselectA.action).toBe('picked_endpoint');
    expect(reselectA.nextDraft.baseHash).toBe(SHA_C);
    expect(reselectA.nextDraft.targetHash).toBe(SHA_B);
    expect(isDraftComplete(reselectA.nextDraft)).toBe(true);

    // Release B -> retains C
    const relB = releaseEndpointRole(reselectA.nextDraft, 'target');
    expect(relB.baseHash).toBe(SHA_C);
    expect(relB.targetHash).toBeNull();
    expect(relB.pickingRole).toBe('target');
  });

  it('supports B-first explicit slot picking without guessing A (E09)', () => {
    let draft = startPairComparisonSession(createInitialHistoryComparisonDraft(), null);
    draft = activateSlotPicking(draft, 'target');
    const pickB = handleTimelineCommitClick(draft, SHA_B);
    expect(pickB.action).toBe('picked_endpoint');
    expect(pickB.nextDraft.baseHash).toBeNull();
    expect(pickB.nextDraft.targetHash).toBe(SHA_B);
    expect(pickB.nextDraft.pickingRole).toBe('base');
    expect(isDraftComplete(pickB.nextDraft)).toBe(false);
  });

  it('returns same_commit_prompt when clicking A=B node rather than clearing both unexpectedly (E12)', () => {
    const same = setEndpointPair(createInitialHistoryComparisonDraft(), SHA_A, SHA_A);
    const res = handleTimelineCommitClick(same, SHA_A);
    expect(res.action).toBe('same_commit_prompt');
    expect(res.nextDraft.baseHash).toBe(SHA_A);
    expect(res.nextDraft.targetHash).toBe(SHA_A);
  });

  it('sets single role from search/grouping/dropdown without synthesizing counterpart (E13, E14, E17)', () => {
    const init = createInitialHistoryComparisonDraft();
    const onlyTarget = setEndpointRole(init, 'target', SHA_B);
    expect(onlyTarget.sessionActive).toBe(true);
    expect(onlyTarget.baseHash).toBeNull();
    expect(onlyTarget.targetHash).toBe(SHA_B);
    expect(onlyTarget.pickingRole).toBe('base');
    expect(isDraftComplete(onlyTarget)).toBe(false);
  });

  it('swaps only when complete and invalidates selectedMergeBase (E19, E20, E22)', () => {
    const incomplete = setEndpointRole(createInitialHistoryComparisonDraft(), 'base', SHA_A);
    expect(swapEndpoints(incomplete)).toBe(incomplete);

    let complete = setEndpointPair(createInitialHistoryComparisonDraft(), SHA_A, SHA_B, 'base_divergence');
    complete = setSelectedMergeBase(complete, SHA_MB);
    expect(complete.selectedMergeBase).toBe(SHA_MB);

    const swapped = swapEndpoints(complete);
    expect(swapped.baseHash).toBe(SHA_B);
    expect(swapped.targetHash).toBe(SHA_A);
    expect(swapped.mode).toBe('base_divergence');
    expect(swapped.selectedMergeBase).toBeNull();
  });

  it('handles commit_parent mode including root empty tree and exit cleanup (E21, E28)', () => {
    const parentRoot = startCommitParentComparison(createInitialHistoryComparisonDraft(), SHA_A, null, 0);
    expect(parentRoot.scopeKind).toBe('commit_parent');
    expect(parentRoot.baseHash).toBeNull();
    expect(parentRoot.targetHash).toBe(SHA_A);
    expect(isDraftComplete(parentRoot)).toBe(true);

    const modeIgnored = setComparisonMode(parentRoot, 'base_divergence');
    expect(modeIgnored).toBe(parentRoot);

    const exited = exitComparisonSession(parentRoot);
    expect(exited.sessionActive).toBe(false);
    expect(exited.baseHash).toBeNull();
    expect(exited.targetHash).toBeNull();
    expect(exited.generation).toBeGreaterThan(parentRoot.generation);
  });
});
