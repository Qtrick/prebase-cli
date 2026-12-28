import { DependencyEdge, FileNode, WatcherHealth } from '../types/graph';
import { getAreaIdForPath } from '../utils/repositoryAreas';

export interface WatcherStatusBadgeInfo {
  text: string;
  color: string;
  pulse: boolean;
}

export type FreshnessAlertKind =
  | 'live'
  | 'updating'
  | 'confirmed_stale'
  | 'freshness_unknown'
  | 'watcher_disabled'
  | 'historical';

export interface FreshnessAlertState {
  kind: FreshnessAlertKind;
  episodeKey: string | null;
  shouldAutoOpen: boolean;
  title: string;
  detail: string;
  canRetry: boolean;
}

export function resolveFreshnessAlertState(params: {
  watcherHealth: WatcherHealth;
  sseState: 'connected' | 'reconnecting' | 'error';
  liveRevision: number;
  appliedRevision: number;
  isDelayedReconnecting: boolean;
  reconciliationFailed?: boolean;
  isUpdating?: boolean;
  isHistoricalOrCompare?: boolean;
}): FreshnessAlertState {
  const {
    watcherHealth,
    sseState,
    liveRevision,
    appliedRevision,
    isDelayedReconnecting,
    reconciliationFailed = false,
    isUpdating = false,
    isHistoricalOrCompare = false,
  } = params;

  if (isHistoricalOrCompare) {
    return {
      kind: 'historical',
      episodeKey: null,
      shouldAutoOpen: false,
      title: 'Viewing historical snapshot',
      detail:
        liveRevision > 0
          ? `Working tree is at revision ${liveRevision}.`
          : 'Live updates apply to the working tree view.',
      canRetry: false,
    };
  }

  if (reconciliationFailed) {
    const hasConfirmedNewer = appliedRevision > 0 && liveRevision > appliedRevision;
    return {
      kind: hasConfirmedNewer ? 'confirmed_stale' : 'freshness_unknown',
      episodeKey: 'nonfresh:active',
      shouldAutoOpen: true,
      title: hasConfirmedNewer ? 'Newer graph revision available' : 'Unable to refresh graph',
      detail: hasConfirmedNewer
        ? `Showing revision ${appliedRevision}; revision ${liveRevision} is ready.`
        : appliedRevision > 0
          ? `Sync paused at revision ${appliedRevision}. Retry to check for updates.`
          : 'Sync paused after a refresh error. Retry to check for updates.',
      canRetry: true,
    };
  }

  if (
    !isUpdating &&
    appliedRevision > 0 &&
    liveRevision > appliedRevision
  ) {
    return {
      kind: 'confirmed_stale',
      episodeKey: 'nonfresh:active',
      shouldAutoOpen: true,
      title: 'Newer graph revision available',
      detail: `Showing revision ${appliedRevision}; revision ${liveRevision} is ready.`,
      canRetry: true,
    };
  }

  if (isUpdating) {
    return {
      kind: 'updating',
      episodeKey: null,
      shouldAutoOpen: false,
      title: 'Updating graph',
      detail:
        liveRevision > 0
          ? `Refreshing to revision ${liveRevision}…`
          : 'Refreshing repository graph…',
      canRetry: false,
    };
  }

  if (watcherHealth === 'disabled') {
    return {
      kind: 'watcher_disabled',
      episodeKey: 'disabled',
      shouldAutoOpen: false,
      title: 'Automatic updates off',
      detail: 'Started with --no-watch. Refresh manually after editing files.',
      canRetry: true,
    };
  }

  if (sseState === 'error' || isDelayedReconnecting || watcherHealth === 'degraded') {
    return {
      kind: 'freshness_unknown',
      episodeKey: 'nonfresh:active',
      shouldAutoOpen: true,
      title: 'Live freshness unconfirmed',
      detail:
        watcherHealth === 'degraded'
          ? 'File watcher is degraded; recent edits may not appear automatically.'
          : sseState === 'error'
            ? 'Live event stream disconnected. Retry to check for updates.'
            : 'Reconnecting to live event stream…',
      canRetry: true,
    };
  }

  return {
    kind: 'live',
    episodeKey: null,
    shouldAutoOpen: false,
    title: 'Graph is up to date',
    detail:
      liveRevision > 0
        ? `Live watcher connected at revision ${liveRevision}.`
        : 'Live watcher connected.',
    canRetry: false,
  };
}

/**
 * Resolves the display text, indicator color, and pulse animation for the live watcher badge.
 * Implements decoupled watcher health checks and a 2.0s SSE reconnection grace period.
 */
export function resolveWatcherStatusInfo(
  watcherHealth: WatcherHealth,
  sseState: 'connected' | 'reconnecting' | 'error',
  liveRevision: number,
  isDelayedReconnecting: boolean,
  reconciliationFailed = false,
  isUpdating = false
): WatcherStatusBadgeInfo {
  if (reconciliationFailed) {
    return {
      text:
        liveRevision > 0
          ? `Sync paused — click to update (rev ${liveRevision})`
          : 'Sync paused — click to update',
      color: '#f59e0b',
      pulse: false,
    };
  }
  if (watcherHealth === 'disabled') {
    return {
      text: 'Watcher Disabled (--no-watch)',
      color: '#64748b',
      pulse: false,
    };
  }
  if (watcherHealth === 'degraded') {
    return {
      text: 'Watcher Degraded',
      color: '#f59e0b',
      pulse: false,
    };
  }
  if (isUpdating && sseState === 'connected') {
    return {
      text: liveRevision > 0 ? `Updating graph (rev ${liveRevision})...` : 'Updating graph...',
      color: '#2dd4bf',
      pulse: false,
    };
  }
  if (sseState === 'connected') {
    return {
      text: liveRevision > 0 ? `Live (rev ${liveRevision})` : 'Live Watcher Active',
      color: '#2dd4bf',
      pulse: false,
    };
  }
  if (sseState === 'reconnecting') {
    if (isDelayedReconnecting) {
      return {
        text:
          liveRevision > 0
            ? `Restoring live updates — showing revision ${liveRevision}`
            : 'Restoring live updates...',
        color: '#f59e0b',
        pulse: true,
      };
    }
    return {
      text: liveRevision > 0 ? `Live (rev ${liveRevision})` : 'Live Watcher Active',
      color: '#2dd4bf',
      pulse: false,
    };
  }
  return {
    text:
      liveRevision > 0
        ? `Live updates offline — graph remains available (rev ${liveRevision})`
        : 'Live updates offline — graph remains available',
    color: '#ef4444',
    pulse: false,
  };
}

/**
 * Reconciles the selected node across snapshot revisions:
 * Returns the fresh node object if it still exists in the new snapshot;
 * returns null if the node was deleted.
 */
export function reconcileSelectedNodeOnSnapshot(
  prevSelectedNode: FileNode | null,
  newSnapshotNodes: readonly FileNode[]
): FileNode | null {
  if (!prevSelectedNode) return null;
  return newSnapshotNodes.find((n) => n.id === prevSelectedNode.id) || null;
}

/**
 * Reconciles the selected edge across snapshot revisions:
 * Returns the fresh edge object if the relationship still exists in the new snapshot;
 * returns null if the edge or either of its endpoint files was deleted or modified away.
 */
export function reconcileSelectedEdgeOnSnapshot(
  prevSelectedEdge: DependencyEdge | null,
  newSnapshotEdges: readonly DependencyEdge[]
): DependencyEdge | null {
  if (!prevSelectedEdge) return null;
  // Match on authoritative ID or identical (source, target) endpoint pair
  return (
    newSnapshotEdges.find(
      (e) =>
        e.id === prevSelectedEdge.id ||
        (e.source_file_id === prevSelectedEdge.source_file_id &&
          e.target_file_id === prevSelectedEdge.target_file_id)
    ) || null
  );
}

/**
 * Reconciles the selected architectural area across snapshot revisions:
 * Preserves the selection if at least one file still belongs to the area;
 * returns null if the directory was deleted or renamed.
 */
export function reconcileSelectedAreaOnSnapshot(
  prevAreaId: string | null,
  newSnapshotNodes: readonly FileNode[]
): string | null {
  if (!prevAreaId) return null;
  const hasMatchingFiles = newSnapshotNodes.some(
    (node) => getAreaIdForPath(node.relative_path) === prevAreaId
  );
  return hasMatchingFiles ? prevAreaId : null;
}
