import type { Network2DView, SettingsCategory } from '../components/SettingsPage';

export type WorkspaceDestination = 'network' | 'history' | 'analysis' | 'settings';

export interface WorkspaceRouteState {
  destination: WorkspaceDestination;
  lastCenter: 'network' | 'history';
  networkViewMode: '3d' | '2d';
  network2dView: Network2DView | null;
  settingsCategory: SettingsCategory;
  focusPath: string | null;
  focusArea: string | null;
  rev: string | null;
}

const MAX_PARAM_LEN = 512;

function hasUnsafePathShape(candidate: string): boolean {
  if (!candidate || candidate.trim().length === 0 || candidate.length > MAX_PARAM_LEN) return true;
  if (candidate.includes('\0') || /[\x00-\x1f\x7f]/.test(candidate)) return true;
  const trimmed = candidate.trimStart();
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return true;
  if (/^[A-Za-z]:/.test(trimmed)) return true;
  const segments = candidate.split(/[\\/]/);
  return segments.some((s) => s === '..');
}

function isSafeRelativeFocus(val: string | null): string | null {
  if (!val || hasUnsafePathShape(val)) return null;
  if (val.includes('%')) {
    try {
      const decodedOnce = decodeURIComponent(val);
      if (hasUnsafePathShape(decodedOnce)) return null;
    } catch {
      // Malformed percent sequence is treated as literal; already checked by hasUnsafePathShape.
    }
  }
  return val;
}

function isSafeRevParam(val: string | null): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (trimmed.startsWith('-') || /\s/.test(trimmed)) return null;
  if (trimmed.includes('..') || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

export function parseWorkspaceRoute(search: string): WorkspaceRouteState {
  const defaults: WorkspaceRouteState = {
    destination: 'network',
    lastCenter: 'network',
    networkViewMode: '3d',
    network2dView: null,
    settingsCategory: 'ai',
    focusPath: null,
    focusArea: null,
    rev: null,
  };
  try {
    const params = new URLSearchParams(search);
    const view = params.get('view');
    const net = params.get('net');
    const dest = params.get('destination');
    const layout = params.get('layout');
    const settings = params.get('settings');
    const focus = isSafeRelativeFocus(params.get('focus'));
    const area = isSafeRelativeFocus(params.get('area'));
    const rev = isSafeRevParam(params.get('rev'));

    const lastCenter: 'network' | 'history' =
      dest === 'network'
        ? 'network'
        : dest === 'history'
          ? 'history'
          : view === 'temporal'
            ? 'history'
            : 'network';

    const networkViewMode: '3d' | '2d' =
      view === '2d' || (view === 'temporal' && net === '2d') ? '2d' : '3d';

    let destination: WorkspaceDestination = lastCenter;
    if (dest === 'network' || dest === 'history' || dest === 'analysis' || dest === 'settings') {
      destination = dest;
    }

    const network2dView: Network2DView | null =
      networkViewMode === '2d' && (layout === 'relationships' || layout === 'areas') ? layout : null;

    const settingsCategory: SettingsCategory =
      destination === 'settings' &&
      (settings === 'ai' || settings === 'appearance' || settings === 'graph' || settings === 'analysis')
        ? settings
        : 'ai';

    return {
      destination,
      lastCenter,
      networkViewMode,
      network2dView,
      settingsCategory,
      focusPath: focus,
      focusArea: area,
      rev,
    };
  } catch {
    return defaults;
  }
}

export function serializeWorkspaceRoute(
  state: WorkspaceRouteState,
  currentSearch: string,
  options: { preservePendingFocus?: boolean; pendingFocusPath?: string | null } = {}
): string {
  const params = new URLSearchParams(currentSearch);

  const effectiveCenter: 'network' | 'history' =
    state.destination === 'network' || state.destination === 'history'
      ? state.destination
      : state.lastCenter;

  if (effectiveCenter === 'history') {
    params.set('view', 'temporal');
    if (state.networkViewMode === '2d') {
      params.set('net', '2d');
    } else {
      params.delete('net');
    }
  } else {
    params.set('view', state.networkViewMode);
    params.delete('net');
  }

  if (state.destination === 'analysis' || state.destination === 'settings') {
    params.set('destination', state.destination);
  } else {
    params.delete('destination');
  }

  if (state.networkViewMode === '2d' && state.network2dView) {
    params.set('layout', state.network2dView);
  } else {
    params.delete('layout');
  }

  if (state.destination === 'settings') {
    params.set('settings', state.settingsCategory);
  } else {
    params.delete('settings');
  }

  if (state.focusPath) {
    params.set('focus', state.focusPath);
  } else if (options.preservePendingFocus && options.pendingFocusPath) {
    params.set('focus', options.pendingFocusPath);
  } else {
    params.delete('focus');
  }

  if (state.focusArea) {
    params.set('area', state.focusArea);
  } else {
    params.delete('area');
  }

  if (state.rev) {
    params.set('rev', state.rev);
  } else {
    params.delete('rev');
  }

  return params.toString();
}
