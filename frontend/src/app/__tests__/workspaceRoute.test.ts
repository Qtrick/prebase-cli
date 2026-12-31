import { describe, it, expect } from 'vitest';
import {
  parseWorkspaceRoute,
  serializeWorkspaceRoute,
  type WorkspaceDestination,
  type WorkspaceRouteState,
} from '../workspaceRoute';
import type { Network2DView, SettingsCategory } from '../../components/SettingsPage';

describe('workspaceRoute continuity parsing and serialization', () => {
  it('parses Network 2D, focus, area, History, Analysis, and Settings categories safely', () => {
    expect(
      parseWorkspaceRoute('?view=2d&layout=relationships&focus=src%2Fapp.ts&rev=main')
    ).toEqual({
      destination: 'network',
      lastCenter: 'network',
      networkViewMode: '2d',
      network2dView: 'relationships',
      settingsCategory: 'ai',
      focusPath: 'src/app.ts',
      focusArea: null,
      rev: 'main',
    });

    expect(parseWorkspaceRoute('?view=temporal&destination=analysis')).toEqual({
      destination: 'analysis',
      lastCenter: 'history',
      networkViewMode: '3d',
      network2dView: null,
      settingsCategory: 'ai',
      focusPath: null,
      focusArea: null,
      rev: null,
    });

    expect(
      parseWorkspaceRoute('?view=2d&layout=areas&destination=settings&settings=appearance&area=area-ui')
    ).toEqual({
      destination: 'settings',
      lastCenter: 'network',
      networkViewMode: '2d',
      network2dView: 'areas',
      settingsCategory: 'appearance',
      focusPath: null,
      focusArea: 'area-ui',
      rev: null,
    });
  });

  it('rejects traversal, absolute paths, and option-like rev values', () => {
    expect(
      parseWorkspaceRoute('?focus=../etc/passwd&area=/abs/path&rev=--upload-pack=bad')
    ).toMatchObject({
      focusPath: null,
      focusArea: null,
      rev: null,
    });
  });

  it('serializes route cleanly while preserving bootstrap/unrelated query params and pending focus', () => {
    const out = serializeWorkspaceRoute(
      {
        destination: 'settings',
        lastCenter: 'history',
        networkViewMode: '3d',
        network2dView: null,
        settingsCategory: 'analysis',
        focusPath: null,
        focusArea: null,
        rev: 'abc1234',
      },
      '?bootstrap=secret'
    );
    const params = new URLSearchParams(out);
    expect(params.get('bootstrap')).toBe('secret');
    expect(params.get('view')).toBe('temporal');
    expect(params.get('destination')).toBe('settings');
    expect(params.get('settings')).toBe('analysis');
    expect(params.get('rev')).toBe('abc1234');

    const withPendingFocus = serializeWorkspaceRoute(
      {
        destination: 'network',
        lastCenter: 'network',
        networkViewMode: '2d',
        network2dView: 'relationships',
        settingsCategory: 'ai',
        focusPath: null,
        focusArea: null,
        rev: null,
      },
      '?focus=src/main.rs',
      { preservePendingFocus: true, pendingFocusPath: 'src/main.rs' }
    );
    expect(new URLSearchParams(withPendingFocus).get('focus')).toBe('src/main.rs');
  });

  it('strips rejected unsafe params on non-network destinations cleanly', () => {
    const out = serializeWorkspaceRoute(
      {
        destination: 'analysis',
        lastCenter: 'network',
        networkViewMode: '3d',
        network2dView: null,
        settingsCategory: 'ai',
        focusPath: null,
        focusArea: null,
        rev: null,
      },
      '?destination=analysis&focus=..%2Fetc%2Fpasswd&area=%2Fabs&layout=areas'
    );
    const params = new URLSearchParams(out);
    expect(params.get('focus')).toBeNull();
    expect(params.get('area')).toBeNull();
    expect(params.get('layout')).toBeNull();
  });

  it('round-trips all compound destination/lastCenter/networkViewMode/layout/settings combinations', () => {
    const destinations: WorkspaceDestination[] = ['network', 'history', 'analysis', 'settings'];
    const centers: Array<'network' | 'history'> = ['network', 'history'];
    const modes: Array<'3d' | '2d'> = ['3d', '2d'];
    const layouts: Array<Network2DView | null> = [null, 'relationships', 'areas'];
    const categories: SettingsCategory[] = ['ai', 'appearance', 'graph', 'analysis'];

    for (const destination of destinations) {
      for (const lastCenter of centers) {
        if (destination === 'network' && lastCenter !== 'network') continue;
        if (destination === 'history' && lastCenter !== 'history') continue;
        for (const networkViewMode of modes) {
          for (const rawLayout of layouts) {
            const network2dView = networkViewMode === '2d' ? rawLayout : null;
            for (const rawCat of categories) {
              const settingsCategory: SettingsCategory = destination === 'settings' ? rawCat : 'ai';
              const state: WorkspaceRouteState = {
                destination,
                lastCenter,
                networkViewMode,
                network2dView,
                settingsCategory,
                focusPath: 'src/nested dir/file ü.ts',
                focusArea: networkViewMode === '2d' && network2dView === 'areas' ? 'src/nested dir' : null,
                rev: '0123456789abcdef0123456789abcdef01234567',
              };
              const serialized = serializeWorkspaceRoute(state, '?unrelated=keep');
              const parsed = parseWorkspaceRoute(`?${serialized}`);
              expect(parsed).toEqual(state);
              // Idempotence across second round-trip
              expect(serializeWorkspaceRoute(parsed, `?${serialized}`)).toBe(serialized);
            }
          }
        }
      }
    }
  });

  it('rejects double-encoded traversal, UNC/drive paths, control chars, and normalizes duplicate params', () => {
    expect(
      parseWorkspaceRoute(
        '?focus=..%252Fsecret&area=\\\\server\\share&rev=bad%0Aref&destination=settings&destination=network'
      )
    ).toMatchObject({
      focusPath: null,
      focusArea: null,
      rev: null,
      destination: 'settings',
    });

    const normalized = serializeWorkspaceRoute(
      {
        destination: 'settings',
        lastCenter: 'history',
        networkViewMode: '2d',
        network2dView: 'relationships',
        settingsCategory: 'appearance',
        focusPath: 'src/a b/c.ts',
        focusArea: null,
        rev: null,
      },
      '?view=3d&view=temporal&destination=network&destination=settings&settings=ai&settings=appearance'
    );
    const parsed = parseWorkspaceRoute(`?${normalized}`);
    expect(parsed).toEqual({
      destination: 'settings',
      lastCenter: 'history',
      networkViewMode: '2d',
      network2dView: 'relationships',
      settingsCategory: 'appearance',
      focusPath: 'src/a b/c.ts',
      focusArea: null,
      rev: null,
    });
  });

  it('canonicalizes conflicting view and destination parameters idempotently on reload', () => {
    const cases: Array<{
      raw: string;
      expectedDest: 'network' | 'history';
      expectedMode: '3d' | '2d';
      expectedLayout: 'areas' | 'relationships' | null;
    }> = [
      {
        raw: '?view=temporal&destination=network&net=2d&layout=areas',
        expectedDest: 'network',
        expectedMode: '2d',
        expectedLayout: 'areas',
      },
      {
        raw: '?view=2d&destination=history&layout=relationships',
        expectedDest: 'history',
        expectedMode: '2d',
        expectedLayout: 'relationships',
      },
      {
        raw: '?view=3d&destination=history',
        expectedDest: 'history',
        expectedMode: '3d',
        expectedLayout: null,
      },
      {
        raw: '?view=3d&view=temporal&destination=network&net=2d&layout=relationships&focus=..%252Fetc%252Fpasswd',
        expectedDest: 'network',
        expectedMode: '3d',
        expectedLayout: null,
      },
      {
        raw: '?view=temporal&view=3d&destination=network&net=2d&layout=relationships&focus=..%252Fetc%252Fpasswd',
        expectedDest: 'network',
        expectedMode: '2d',
        expectedLayout: 'relationships',
      },
    ];

    for (const tc of cases) {
      const p1 = parseWorkspaceRoute(tc.raw);
      expect(p1.destination).toBe(tc.expectedDest);
      expect(p1.lastCenter).toBe(tc.expectedDest);
      expect(p1.networkViewMode).toBe(tc.expectedMode);
      expect(p1.network2dView).toBe(tc.expectedLayout);

      const s1 = serializeWorkspaceRoute(p1, tc.raw);
      const p2 = parseWorkspaceRoute(`?${s1}`);
      expect(p2).toEqual(p1);
      expect(serializeWorkspaceRoute(p2, `?${s1}`)).toBe(s1);
    }
  });
});
