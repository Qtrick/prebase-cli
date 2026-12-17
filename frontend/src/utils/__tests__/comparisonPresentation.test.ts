import { describe, expect, it, vi } from 'vitest';
import {
  createInitialComparisonPresentation,
  reconcilePresentationAiEnabled,
  resetPresentationOnExit,
  selectLeftTab,
  selectRightTab,
} from '../comparisonPresentation';
import { readLayoutPrefs, writeLayoutPrefs } from '../chatController';

describe('comparisonPresentation', () => {
  it('starts with left inspector and right files', () => {
    const s = createInitialComparisonPresentation();
    expect(s.leftTab).toBe('inspector');
    expect(s.rightTab).toBe('files');
  });

  it('enforces atomic last-selection-wins across left and right shared tabs', () => {
    let s = createInitialComparisonPresentation();

    // Right currently owns 'files'; selecting 'files' on left moves right to 'graph'
    s = selectLeftTab(s, 'files', true);
    expect(s.leftTab).toBe('files');
    expect(s.rightTab).toBe('graph');

    // Selecting 'files' on right takes it back and returns left to 'inspector'
    s = selectRightTab(s, 'files', true);
    expect(s.leftTab).toBe('inspector');
    expect(s.rightTab).toBe('files');

    // Left selects 'architecture' while right owns 'files' -> both stay distinct
    s = selectLeftTab(s, 'architecture', true);
    expect(s.leftTab).toBe('architecture');
    expect(s.rightTab).toBe('files');

    // Right selects 'architecture' -> left returns to 'inspector'
    s = selectRightTab(s, 'architecture', true);
    expect(s.leftTab).toBe('inspector');
    expect(s.rightTab).toBe('architecture');
  });

  it('evicts summary when AI is disabled', () => {
    let s = createInitialComparisonPresentation();
    s = selectLeftTab(s, 'summary', true);
    expect(s.leftTab).toBe('summary');

    s = reconcilePresentationAiEnabled(s, false);
    expect(s.leftTab).toBe('inspector');

    // Cannot select summary when AI is disabled
    const blockedLeft = selectLeftTab(s, 'summary', false);
    expect(blockedLeft.leftTab).toBe('inspector');
    const blockedRight = selectRightTab(s, 'summary', false);
    expect(blockedRight.rightTab).toBe('files');
  });

  it('resets presentation on exit', () => {
    let s = createInitialComparisonPresentation();
    s = selectRightTab(s, 'graph', true);
    s = selectLeftTab(s, 'files', true);
    const reset = resetPresentationOnExit();
    expect(reset.leftTab).toBe('inspector');
    expect(reset.rightTab).toBe('files');
  });
});

describe('readLayoutPrefs migration and corruption handling', () => {
  it('ignores legacy floatingCompareRect and comparisonGraphMode and strips them on next write', () => {
    const store: Record<string, string> = {
      prebase_workspace_layout_v1: JSON.stringify({
        leftPaneOpen: false,
        leftPaneWidth: 340,
        rightPaneWidth: 420,
        agentPaneMode: 'docked',
        historyComparePaneWidth: 520,
        historyComparePaneMode: 'expanded',
        floatingCompareRect: { x: 100, y: 100, width: 700, height: 500 },
        comparisonGraphMode: '3d',
      }),
    };
    const mockStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => {
        store[k] = v;
      },
    };
    vi.stubGlobal('localStorage', mockStorage);
    try {
      const prefs = readLayoutPrefs();
      expect(prefs.leftPaneOpen).toBe(false);
      expect(prefs.leftPaneWidth).toBe(340);
      expect(prefs.rightPaneWidth).toBe(420);
      expect(prefs.agentPaneMode).toBe('docked');
      expect(prefs.historyComparePaneWidth).toBe(520);
      expect(prefs.historyComparePaneMode).toBe('expanded');
      expect('floatingCompareRect' in prefs).toBe(false);
      expect('comparisonGraphMode' in prefs).toBe(false);

      writeLayoutPrefs(prefs);
      const written = JSON.parse(store.prebase_workspace_layout_v1);
      expect(written.floatingCompareRect).toBeUndefined();
      expect(written.comparisonGraphMode).toBeUndefined();
      expect(written.leftPaneWidth).toBe(340);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns safe defaults on corrupt or array localStorage payloads', () => {
    for (const bad of ['{not-json', '[]', 'null', '123']) {
      vi.stubGlobal('localStorage', {
        getItem: () => bad,
        setItem: () => {},
      });
      try {
        const prefs = readLayoutPrefs();
        expect(prefs.leftPaneOpen).toBe(true);
        expect(prefs.historyComparePaneMode).toBe('docked');
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });
});
