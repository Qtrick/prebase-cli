import { describe, expect, it, vi } from 'vitest';
import {
  closeFloatingGraph,
  createInitialComparisonPresentation,
  detachGraphToFloating,
  dockFloatingGraph,
  reconcilePresentationAiEnabled,
  reopenFloatingGraph,
  resetPresentationOnExit,
  selectLeftTab,
  selectRightTab,
  setComparisonGraphMode,
} from '../comparisonPresentation';
import { clampFloatingRect, readLayoutPrefs } from '../chatController';

describe('comparisonPresentation ownership & floating state machine', () => {
  it('starts with inspector left, files right, docked 2D graph (D01, E01)', () => {
    const s = createInitialComparisonPresentation();
    expect(s.leftTab).toBe('inspector');
    expect(s.rightTab).toBe('files');
    expect(s.graphPlacement).toBe('docked');
    expect(s.graphMode).toBe('2d');
  });

  it('transfers shared tab atomically on last-selection-wins without duplicating (D02-D09)', () => {
    let s = createInitialComparisonPresentation();
    // Left requests Files currently owned by right -> Files left, Graph right
    s = selectLeftTab(s, 'files', true);
    expect(s.leftTab).toBe('files');
    expect(s.rightTab).toBe('graph');

    // Right requests Files currently owned by left -> Files right, Inspector left
    s = selectRightTab(s, 'files', true);
    expect(s.leftTab).toBe('inspector');
    expect(s.rightTab).toBe('files');

    // Left requests Architecture, Right requests Summary -> both independent
    s = selectLeftTab(s, 'architecture', true);
    s = selectRightTab(s, 'summary', true);
    expect(s.leftTab).toBe('architecture');
    expect(s.rightTab).toBe('summary');

    // Right requests Architecture -> Left returns to Inspector
    s = selectRightTab(s, 'architecture', true);
    expect(s.leftTab).toBe('inspector');
    expect(s.rightTab).toBe('architecture');
  });

  it('never duplicates graph when floating and preserves tab on detach/close/reopen/dock (C01-C03, D08)', () => {
    let s = createInitialComparisonPresentation('3d');
    s = selectRightTab(s, 'graph', true);
    s = detachGraphToFloating(s, true);
    expect(s.graphPlacement).toBe('floating');
    expect(s.rightTab).toBe('files');
    expect(s.graphMode).toBe('3d');

    // Selecting graph on right while floating is a no-op (focuses float instead of opening 2nd graph)
    const same = selectRightTab(s, 'graph', true);
    expect(same).toBe(s);

    // Close float preserves comparison mode and falls back to closed
    s = closeFloatingGraph(s);
    expect(s.graphPlacement).toBe('closed');
    expect(s.graphMode).toBe('3d');

    // Reopen float restores floating placement and 3D mode
    s = reopenFloatingGraph(s);
    expect(s.graphPlacement).toBe('floating');
    expect(s.graphMode).toBe('3d');

    // Dock back returns graph to right tab
    s = dockFloatingGraph(s);
    expect(s.graphPlacement).toBe('docked');
    expect(s.rightTab).toBe('graph');
  });

  it('chooses non-conflicting fallback on detach when left owns files', () => {
    let s = createInitialComparisonPresentation();
    s = selectLeftTab(s, 'files', false);
    expect(s.leftTab).toBe('files');
    expect(s.rightTab).toBe('graph');

    s = detachGraphToFloating(s, false);
    expect(s.graphPlacement).toBe('floating');
    expect(s.leftTab).toBe('files');
    expect(s.rightTab).toBe('architecture');
  });

  it('removes Summary from both sides immediately when AI is disabled (D18, G01)', () => {
    let s = createInitialComparisonPresentation();
    s = selectLeftTab(s, 'summary', true);
    expect(s.leftTab).toBe('summary');
    s = reconcilePresentationAiEnabled(s, false);
    expect(s.leftTab).toBe('inspector');

    s = selectRightTab(s, 'summary', true);
    s = selectLeftTab(s, 'files', true);
    // Right was moved to graph when left took files? No, right was summary so right stayed summary
    expect(s.rightTab).toBe('summary');
    s = reconcilePresentationAiEnabled(s, false);
    expect(s.rightTab).toBe('architecture');
  });

  it('preserves graphMode across exit reset', () => {
    let s = createInitialComparisonPresentation();
    s = setComparisonGraphMode(s, '3d');
    s = selectLeftTab(s, 'architecture', true);
    const reset = resetPresentationOnExit(s);
    expect(reset.leftTab).toBe('inspector');
    expect(reset.rightTab).toBe('files');
    expect(reset.graphPlacement).toBe('docked');
    expect(reset.graphMode).toBe('3d');
  });

  it('clamps floating window geometry within narrow/normal viewports and sanitizes invalid prefs', () => {
    const clamped = clampFloatingRect({ x: -999, y: 9999, width: 9999, height: 10 }, 900, 600);
    expect(clamped.width).toBeLessThanOrEqual(900 - 24);
    expect(clamped.height).toBeGreaterThanOrEqual(280);
    expect(clamped.x).toBeGreaterThanOrEqual(12);
    expect(clamped.y).toBeGreaterThanOrEqual(48);

    const store = new Map<string, string>([
      [
        'prebase_workspace_layout_v1',
        JSON.stringify({
          comparisonGraphMode: 'invalid-mode',
          floatingCompareRect: { x: 5000, y: -200, width: 'bad', height: 9000 },
        }),
      ],
    ]);
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    vi.stubGlobal('localStorage', mockStorage);
    vi.stubGlobal('window', {
      innerWidth: 1280,
      innerHeight: 800,
      localStorage: mockStorage,
    });
    try {
      const prefs = readLayoutPrefs();
      expect(prefs.comparisonGraphMode).toBe('2d');
      expect(prefs.floatingCompareRect).not.toBeNull();
      expect(prefs.floatingCompareRect!.x).toBeLessThanOrEqual(1280 - prefs.floatingCompareRect!.width);
      expect(prefs.floatingCompareRect!.y).toBeGreaterThanOrEqual(48);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
