export type SharedDetailTab = 'files' | 'similarity' | 'architecture' | 'summary';
export type LeftDetailTab = 'inspector' | SharedDetailTab;
export type RightDetailTab = SharedDetailTab | 'graph';
export type GraphPlacement = 'docked' | 'floating' | 'closed';
export type ComparisonGraphMode = '2d' | '3d';

export interface ComparisonPresentationState {
  leftTab: LeftDetailTab;
  rightTab: RightDetailTab;
  lastRightNonGraphTab: SharedDetailTab;
  graphPlacement: GraphPlacement;
  graphMode: ComparisonGraphMode;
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

export function createInitialComparisonPresentation(
  graphMode: ComparisonGraphMode = '2d'
): ComparisonPresentationState {
  return {
    leftTab: 'inspector',
    rightTab: 'files',
    lastRightNonGraphTab: 'files',
    graphPlacement: 'docked',
    graphMode,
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

  // Atomic last-selection-wins: if right currently owns `tab`, move right to deterministic fallback
  let nextRightTab: RightDetailTab = state.rightTab;
  if (state.rightTab === tab) {
    if (state.graphPlacement === 'docked') {
      nextRightTab = 'graph';
    } else {
      nextRightTab = firstEligibleSharedTab(tab, aiEnabled, state.lastRightNonGraphTab);
    }
  }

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
    // Never open a second graph when floating; caller focuses floating window instead.
    if (state.graphPlacement === 'floating') {
      return state;
    }
    if (state.rightTab === 'graph' && state.graphPlacement === 'docked') {
      return state;
    }
    return {
      ...state,
      rightTab: 'graph',
      graphPlacement: 'docked',
    };
  }

  if (state.rightTab === tab && state.leftTab !== tab) {
    return state;
  }

  // Atomic last-selection-wins: if left currently owns `tab`, return left to 'inspector'
  const nextLeftTab: LeftDetailTab = state.leftTab === tab ? 'inspector' : state.leftTab;

  return {
    ...state,
    leftTab: nextLeftTab,
    rightTab: tab,
    lastRightNonGraphTab: tab,
  };
}

export function detachGraphToFloating(
  state: ComparisonPresentationState,
  aiEnabled: boolean
): ComparisonPresentationState {
  if (state.graphPlacement === 'floating') return state;
  const nextRightTab =
    state.rightTab === 'graph'
      ? firstEligibleSharedTab(state.leftTab, aiEnabled, state.lastRightNonGraphTab)
      : state.rightTab;
  return {
    ...state,
    graphPlacement: 'floating',
    rightTab: nextRightTab,
    lastRightNonGraphTab: nextRightTab,
  };
}

export function dockFloatingGraph(
  state: ComparisonPresentationState
): ComparisonPresentationState {
  return {
    ...state,
    graphPlacement: 'docked',
    rightTab: 'graph',
  };
}

export function closeFloatingGraph(
  state: ComparisonPresentationState
): ComparisonPresentationState {
  if (state.graphPlacement !== 'floating') return state;
  return {
    ...state,
    graphPlacement: 'closed',
  };
}

export function reopenFloatingGraph(
  state: ComparisonPresentationState
): ComparisonPresentationState {
  return {
    ...state,
    graphPlacement: 'floating',
  };
}

export function setComparisonGraphMode(
  state: ComparisonPresentationState,
  mode: ComparisonGraphMode
): ComparisonPresentationState {
  if (state.graphMode === mode) return state;
  return {
    ...state,
    graphMode: mode,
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
  if (nextLeft === state.leftTab && nextRight === state.rightTab && nextLast === state.lastRightNonGraphTab) {
    return state;
  }
  return {
    ...state,
    leftTab: nextLeft,
    rightTab: nextRight,
    lastRightNonGraphTab: nextLast,
  };
}

export function resetPresentationOnExit(
  state: ComparisonPresentationState
): ComparisonPresentationState {
  return createInitialComparisonPresentation(state.graphMode);
}
