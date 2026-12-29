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

function isSafeRelativeFocus(val: string | null): string | null {
  if (!val || val.length > MAX_PARAM_LEN) return null;
  if (val.includes('\0') || /[\r\n]/.test(val)) return null;
  if (val.startsWith('/') || val.startsWith('\\')) return null;
  if (/^[A-Za-z]:/.test(val)) return null;
  const segments = val.split(/[\\/]/);
  if (segments.some((s) => s === '..')) return null;
  return val;
}

function isSafeRevParam(val: string | null): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (trimmed.startsWith('-') || /\s/.test(trimmed)) return null;
  if (trimmed.includes('..') || /[\0\r\n]/.test(trimmed)) return null;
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
    const dest = params.get('destination');
    const layout = params.get('layout');
    const settings = params.get('settings');
    const focus = isSafeRelativeFocus(params.get('focus'));
    const area = isSafeRelativeFocus(params.get('area'));
    const rev = isSafeRevParam(params.get('rev'));

    const networkViewMode: '3d' | '2d' = view === '2d' ? '2d' : '3d';
    const lastCenter: 'network' | 'history' =
      view === 'temporal' || dest === 'history' ? 'history' : 'network';

    let destination: WorkspaceDestination = lastCenter;
    if (dest === 'network' || dest === 'history' || dest === 'analysis' || dest === 'settings') {
      destination = dest;
    }

    const network2dView: Network2DView | null =
      layout === 'relationships' || layout === 'areas' ? layout : null;

    const settingsCategory: SettingsCategory =
      settings === 'ai' || settings === 'appearance' || settings === 'graph' || settings === 'analysis'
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

  if (state.lastCenter === 'history' || state.destination === 'history') {
    params.set('view', 'temporal');
  } else {
    params.set('view', state.networkViewMode);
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
    params.set('settings', state.settingsCategory !== 'ai' ? state.settingsCategory : 'ai');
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
