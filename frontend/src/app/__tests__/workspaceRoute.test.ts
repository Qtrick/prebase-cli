import { describe, it, expect } from 'vitest';
import { parseWorkspaceRoute, serializeWorkspaceRoute } from '../workspaceRoute';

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
});
