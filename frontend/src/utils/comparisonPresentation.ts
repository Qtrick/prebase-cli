export type SharedDetailTab = 'files' | 'similarity' | 'architecture' | 'summary';
export type LeftDetailTab = 'inspector' | SharedDetailTab;
export type RightDetailTab = SharedDetailTab | 'graph';

export interface ComparisonPresentationState {
  leftTab: LeftDetailTab;
  rightTab: RightDetailTab;
  lastRightNonGraphTab: SharedDetailTab;
}

const FALLBACK_SHARED_ORDER: readonly SharedDetailTab[] = [
  'files',
  'architecture',
  'similarity',
  'summary',
];

function firstEligibleSharedTab(
  exclude: LeftDetailTab | RightDetailTab | null,
  aiEnabled: boolean,
  preferred?: SharedDetailTab
): SharedDetailTab {
  if (
    preferred &&
    preferred !== exclude &&
    (preferred !== 'summary' || aiEnabled)
  ) {
    return preferred;
  }
  for (const tab of FALLBACK_SHARED_ORDER) {
    if (tab === exclude) continue;
    if (tab === 'summary' && !aiEnabled) continue;
    return tab;
  }
  return 'files';
}

export function createInitialComparisonPresentation(): ComparisonPresentationState {
  return {
    leftTab: 'inspector',
    rightTab: 'files',
    lastRightNonGraphTab: 'files',
  };
}

export function selectLeftTab(
  state: ComparisonPresentationState,
  tab: LeftDetailTab,
  aiEnabled: boolean
): ComparisonPresentationState {
  if (tab === 'summary' && !aiEnabled) return state;
  if (state.leftTab === tab) return state;

  if (tab === 'inspector') {
    return {
      ...state,
      leftTab: 'inspector',
    };
  }

  // Atomic last-selection-wins: if right currently owns `tab`, move right to Graph.
  const nextRightTab: RightDetailTab =
    state.rightTab === tab ? 'graph' : state.rightTab;

  return {
    ...state,
    leftTab: tab,
    rightTab: nextRightTab,
    lastRightNonGraphTab:
      nextRightTab !== 'graph' ? nextRightTab : state.lastRightNonGraphTab,
  };
}

export function selectRightTab(
  state: ComparisonPresentationState,
  tab: RightDetailTab,
  aiEnabled: boolean
): ComparisonPresentationState {
  if (tab === 'summary' && !aiEnabled) return state;

  if (tab === 'graph') {
    if (state.rightTab === 'graph') {
      return state;
    }
    return {
      ...state,
      rightTab: 'graph',
    };
  }

  if (state.rightTab === tab && state.leftTab !== tab) {
    return state;
  }

  // Atomic last-selection-wins: if left currently owns `tab`, return left to 'inspector'.
  const nextLeftTab: LeftDetailTab =
    state.leftTab === tab ? 'inspector' : state.leftTab;

  return {
    ...state,
    leftTab: nextLeftTab,
    rightTab: tab,
    lastRightNonGraphTab: tab,
  };
}

export function reconcilePresentationAiEnabled(
  state: ComparisonPresentationState,
  aiEnabled: boolean
): ComparisonPresentationState {
  if (aiEnabled) return state;
  let nextLeft = state.leftTab;
  let nextRight = state.rightTab;
  let nextLast = state.lastRightNonGraphTab;
  if (nextLast === 'summary') {
    nextLast = 'files';
  }
  if (nextLeft === 'summary') {
    nextLeft = 'inspector';
  }
  if (nextRight === 'summary') {
    nextRight = firstEligibleSharedTab(nextLeft, false, nextLast);
  }
  if (
    nextLeft === state.leftTab &&
    nextRight === state.rightTab &&
    nextLast === state.lastRightNonGraphTab
  ) {
    return state;
  }
  return {
    ...state,
    leftTab: nextLeft,
    rightTab: nextRight,
    lastRightNonGraphTab: nextLast,
  };
}

export function resetPresentationOnExit(): ComparisonPresentationState {
  return createInitialComparisonPresentation();
}
