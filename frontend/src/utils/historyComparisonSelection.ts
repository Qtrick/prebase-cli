import { ComparisonMode } from '../types/temporal';

export type ComparisonEndpointRole = 'base' | 'target';

export interface HistoryComparisonDraft {
  /** Whether a comparison session is active (picking, loading, incomplete, or viewing results). */
  sessionActive: boolean;
  /** Explicit scope: pair of endpoints, or single commit vs parent. */
  scopeKind: 'pair' | 'commit_parent';
  /** Full immutable base commit SHA (null if unselected or root commit empty tree). */
  baseHash: string | null;
  /** Full immutable target commit SHA (null if unselected). */
  targetHash: string | null;
  /** Which role the next timeline node click will fill when picking, or null if pair is complete. */
  pickingRole: ComparisonEndpointRole | null;
  /** Comparison mode for pair comparisons. */
  mode: ComparisonMode;
  /** Explicitly selected merge base SHA (valid only when mode !== 'tip' and pair is complete). */
  selectedMergeBase: string | null;
  /** Selected parent index when scopeKind === 'commit_parent'. */
  parentIndex: number;
  /** Monotonic generation counter to guard async fetches and prevent stale results. */
  generation: number;
}

export type TimelineClickOutcome =
  | { nextDraft: HistoryComparisonDraft; action: 'inspect_only' }
  | { nextDraft: HistoryComparisonDraft; action: 'picked_endpoint'; role: ComparisonEndpointRole }
  | { nextDraft: HistoryComparisonDraft; action: 'released_endpoint'; role: ComparisonEndpointRole }
  | { nextDraft: HistoryComparisonDraft; action: 'same_commit_prompt' };

function normHash(hash: string | null | undefined): string {
  return (hash ?? '').trim().toLowerCase();
}

export function createInitialHistoryComparisonDraft(generation = 0): HistoryComparisonDraft {
  return {
    sessionActive: false,
    scopeKind: 'pair',
    baseHash: null,
    targetHash: null,
    pickingRole: null,
    mode: 'tip',
    selectedMergeBase: null,
    parentIndex: 0,
    generation,
  };
}

export function isDraftComplete(draft: HistoryComparisonDraft): boolean {
  if (!draft.sessionActive) return false;
  if (draft.scopeKind === 'commit_parent') {
    return Boolean(draft.targetHash);
  }
  return Boolean(draft.baseHash && draft.targetHash);
}

export function startPairComparisonSession(
  draft: HistoryComparisonDraft,
  prefillBaseHash?: string | null
): HistoryComparisonDraft {
  const baseHash = prefillBaseHash?.trim() || null;
  return {
    sessionActive: true,
    scopeKind: 'pair',
    baseHash,
    targetHash: null,
    pickingRole: baseHash ? 'target' : 'base',
    mode: 'tip',
    selectedMergeBase: null,
    parentIndex: 0,
    generation: draft.generation + 1,
  };
}

export function startCommitParentComparison(
  draft: HistoryComparisonDraft,
  commitHash: string,
  parentHash: string | null,
  parentIndex = 0
): HistoryComparisonDraft {
  return {
    sessionActive: true,
    scopeKind: 'commit_parent',
    baseHash: parentHash?.trim() || null,
    targetHash: commitHash.trim(),
    pickingRole: null,
    mode: 'tip',
    selectedMergeBase: null,
    parentIndex,
    generation: draft.generation + 1,
  };
}

export function setEndpointRole(
  draft: HistoryComparisonDraft,
  role: ComparisonEndpointRole,
  hash: string
): HistoryComparisonDraft {
  const cleanHash = hash.trim();
  if (!cleanHash) return draft;
  const nextBase = role === 'base' ? cleanHash : draft.scopeKind === 'pair' ? draft.baseHash : null;
  const nextTarget =
    role === 'target' ? cleanHash : draft.scopeKind === 'pair' ? draft.targetHash : null;
  const nextPicking: ComparisonEndpointRole | null =
    nextBase && nextTarget ? null : role === 'base' ? 'target' : 'base';

  return {
    sessionActive: true,
    scopeKind: 'pair',
    baseHash: nextBase,
    targetHash: nextTarget,
    pickingRole: nextPicking,
    mode: draft.scopeKind === 'pair' ? draft.mode : 'tip',
    selectedMergeBase: null,
    parentIndex: 0,
    generation: draft.generation + 1,
  };
}

export function setEndpointPair(
  draft: HistoryComparisonDraft,
  baseHash: string,
  targetHash: string,
  mode?: ComparisonMode
): HistoryComparisonDraft {
  const cleanBase = baseHash.trim();
  const cleanTarget = targetHash.trim();
  if (!cleanBase || !cleanTarget) return draft;
  return {
    sessionActive: true,
    scopeKind: 'pair',
    baseHash: cleanBase,
    targetHash: cleanTarget,
    pickingRole: null,
    mode: mode ?? (draft.scopeKind === 'pair' ? draft.mode : 'tip'),
    selectedMergeBase: null,
    parentIndex: 0,
    generation: draft.generation + 1,
  };
}

export function releaseEndpointRole(
  draft: HistoryComparisonDraft,
  role: ComparisonEndpointRole
): HistoryComparisonDraft {
  if (!draft.sessionActive || draft.scopeKind !== 'pair') return draft;
  const nextBase = role === 'base' ? null : draft.baseHash;
  const nextTarget = role === 'target' ? null : draft.targetHash;
  const nextPicking: ComparisonEndpointRole =
    !nextBase && !nextTarget ? 'base' : role;

  return {
    ...draft,
    sessionActive: true,
    scopeKind: 'pair',
    baseHash: nextBase,
    targetHash: nextTarget,
    pickingRole: nextPicking,
    selectedMergeBase: null,
    generation: draft.generation + 1,
  };
}

export function activateSlotPicking(
  draft: HistoryComparisonDraft,
  role: ComparisonEndpointRole
): HistoryComparisonDraft {
  return {
    ...draft,
    sessionActive: true,
    scopeKind: 'pair',
    pickingRole: role,
  };
}

export function handleTimelineCommitClick(
  draft: HistoryComparisonDraft,
  clickedHash: string
): TimelineClickOutcome {
  if (!draft.sessionActive || draft.scopeKind !== 'pair') {
    return { nextDraft: draft, action: 'inspect_only' };
  }

  const clickedNorm = normHash(clickedHash);
  if (!clickedNorm) {
    return { nextDraft: draft, action: 'inspect_only' };
  }

  const isBase = Boolean(draft.baseHash && normHash(draft.baseHash) === clickedNorm);
  const isTarget = Boolean(draft.targetHash && normHash(draft.targetHash) === clickedNorm);

  if (isBase && isTarget) {
    return { nextDraft: draft, action: 'same_commit_prompt' };
  }
  if (isBase) {
    return {
      nextDraft: releaseEndpointRole(draft, 'base'),
      action: 'released_endpoint',
      role: 'base',
    };
  }
  if (isTarget) {
    return {
      nextDraft: releaseEndpointRole(draft, 'target'),
      action: 'released_endpoint',
      role: 'target',
    };
  }

  // Complete pair: clicking a non-endpoint commit only inspects it.
  if (draft.baseHash && draft.targetHash) {
    return { nextDraft: draft, action: 'inspect_only' };
  }

  const roleToPick: ComparisonEndpointRole =
    draft.pickingRole ?? (!draft.baseHash ? 'base' : 'target');
  return {
    nextDraft: setEndpointRole(draft, roleToPick, clickedHash),
    action: 'picked_endpoint',
    role: roleToPick,
  };
}

export function swapEndpoints(draft: HistoryComparisonDraft): HistoryComparisonDraft {
  if (!draft.sessionActive || draft.scopeKind !== 'pair' || !draft.baseHash || !draft.targetHash) {
    return draft;
  }
  return {
    ...draft,
    baseHash: draft.targetHash,
    targetHash: draft.baseHash,
    selectedMergeBase: null,
    generation: draft.generation + 1,
  };
}

export function setComparisonMode(
  draft: HistoryComparisonDraft,
  mode: ComparisonMode
): HistoryComparisonDraft {
  if (!draft.sessionActive || draft.scopeKind !== 'pair') return draft;
  return {
    ...draft,
    mode,
    selectedMergeBase: mode === 'tip' ? null : draft.selectedMergeBase,
    generation: draft.generation + 1,
  };
}

export function setSelectedMergeBase(
  draft: HistoryComparisonDraft,
  mergeBase: string | null
): HistoryComparisonDraft {
  if (!draft.sessionActive || draft.scopeKind !== 'pair') return draft;
  return {
    ...draft,
    selectedMergeBase: mergeBase,
    generation: draft.generation + 1,
  };
}

export function exitComparisonSession(draft: HistoryComparisonDraft): HistoryComparisonDraft {
  return createInitialHistoryComparisonDraft(draft.generation + 1);
}
