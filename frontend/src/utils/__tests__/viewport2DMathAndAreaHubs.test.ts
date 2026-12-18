import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeNormalizedWheelZoom,
  disambiguateAreaTitles,
  fitBoundsToViewport,
} from '../viewport2DMath';
import { placeAreaHubs, placeSatellitesAroundHub } from '../areaHubTopology';
import { parseInitialUrlParams } from '../../app/App';
import { readWorkspacePreferences } from '../../components/SettingsPage';

describe('viewport2DMath', () => {
  it('disambiguates area titles concisely without collapsing collisions', () => {
    const titles = disambiguateAreaTitles([
      '(root)',
      'crates/prebase-server',
      'frontend/src/components',
      'frontend/src/utils',
      'src/utils',
      '.github/workflows',
    ]);
    expect(titles.get('(root)')).toBe('Root');
    expect(titles.get('crates/prebase-server')).toBe('prebase-server');
    expect(titles.get('frontend/src/components')).toBe('components');
    expect(titles.get('.github/workflows')).toBe('workflows');
    expect(titles.get('frontend/src/utils')).toBe('frontend/src/utils');
    expect(titles.get('src/utils')).toBe('src/utils');
  });

  it('fits huge bounds strictly inside viewport without readability floor cropping', () => {
    const hugeBounds = { minX: -2500, minY: -2000, maxX: 2500, maxY: 2000, width: 5000, height: 4000 };
    const cam = fitBoundsToViewport(hugeBounds, 460, 420, { top: 20, right: 12, bottom: 12, left: 12 });
    expect(cam.k).toBeLessThan(0.2);
    const left = cam.x + hugeBounds.minX * cam.k;
    const right = cam.x + hugeBounds.maxX * cam.k;
    const top = cam.y + hugeBounds.minY * cam.k;
    const bottom = cam.y + hugeBounds.maxY * cam.k;
    expect(left).toBeGreaterThanOrEqual(12);
    expect(right).toBeLessThanOrEqual(460 - 12 + 0.5);
    expect(top).toBeGreaterThanOrEqual(20);
    expect(bottom).toBeLessThanOrEqual(420 - 12 + 0.5);
  });

  it('handles zero/NaN viewport dimensions safely', () => {
    const bounds = { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100 };
    expect(fitBoundsToViewport(bounds, 0, 0)).toEqual({ x: 0, y: 0, k: 1 });
    expect(fitBoundsToViewport(bounds, NaN, 400)).toEqual({ x: 0, y: 0, k: 1 });
  });

  it('normalizes wheel deltaMode, rejects zero/horizontal, preserves anchor, and is reversible', () => {
    const baseCam = { x: 120, y: 80, k: 0.85 };
    expect(
      computeNormalizedWheelZoom({
        deltaY: 0,
        deltaMode: 0,
        viewportHeight: 600,
        camera: baseCam,
        anchorX: 300,
        anchorY: 240,
        minZoom: 0.05,
      })
    ).toBeNull();

    expect(
      computeNormalizedWheelZoom({
        deltaY: 0.5,
        deltaX: 30,
        deltaMode: 0,
        viewportHeight: 600,
        camera: baseCam,
        anchorX: 300,
        anchorY: 240,
        minZoom: 0.05,
      })
    ).toBeNull();

    const anchorX = 320;
    const anchorY = 210;
    const worldBeforeX = (anchorX - baseCam.x) / baseCam.k;
    const worldBeforeY = (anchorY - baseCam.y) / baseCam.k;

    const zoomedIn = computeNormalizedWheelZoom({
      deltaY: -100,
      deltaMode: 0,
      viewportHeight: 600,
      camera: baseCam,
      anchorX,
      anchorY,
      minZoom: 0.05,
    })!;
    expect(zoomedIn.k).toBeGreaterThan(baseCam.k);
    expect(zoomedIn.k).toBeLessThan(baseCam.k * 1.1); // ~7.25% gentle detent

    const worldAfterX = (anchorX - zoomedIn.x) / zoomedIn.k;
    const worldAfterY = (anchorY - zoomedIn.y) / zoomedIn.k;
    expect(worldAfterX).toBeCloseTo(worldBeforeX, 6);
    expect(worldAfterY).toBeCloseTo(worldBeforeY, 6);

    // Exact inverse restores original camera
    const zoomedOut = computeNormalizedWheelZoom({
      deltaY: 100,
      deltaMode: 0,
      viewportHeight: 600,
      camera: zoomedIn,
      anchorX,
      anchorY,
      minZoom: 0.05,
    })!;
    expect(zoomedOut.k).toBeCloseTo(baseCam.k, 6);
    expect(zoomedOut.x).toBeCloseTo(baseCam.x, 4);
    expect(zoomedOut.y).toBeCloseTo(baseCam.y, 4);

    // Line mode (deltaMode=1) scales reasonably
    const lineZoom = computeNormalizedWheelZoom({
      deltaY: -3,
      deltaMode: 1,
      viewportHeight: 600,
      camera: baseCam,
      anchorX,
      anchorY,
      minZoom: 0.05,
    })!;
    expect(lineZoom.k).toBeGreaterThan(baseCam.k);
  });
});

describe('areaHubTopology', () => {
  it('places area hubs deterministically without overlapping footprints', () => {
    const areas = Array.from({ length: 12 }, (_, i) => ({
      areaId: `src/mod_${i}`,
      totalCount: 10,
      visibleFileCount: 4,
    }));
    const edges = areas.slice(1).map((a, idx) => ({
      sourceAreaId: areas[idx].areaId,
      targetAreaId: a.areaId,
      weight: 2,
    }));

    const r1 = placeAreaHubs({ areas, edges, viewportAspect: 1.3 });
    const r2 = placeAreaHubs({ areas, edges, viewportAspect: 1.3 });
    expect(r1.hubs).toEqual(r2.hubs);
    expect(r1.hubs).toHaveLength(12);

    // Verify no two hubs overlap
    for (let i = 0; i < r1.hubs.length; i++) {
      for (let j = i + 1; j < r1.hubs.length; j++) {
        const dist = Math.hypot(r1.hubs[i].cx - r1.hubs[j].cx, r1.hubs[i].cy - r1.hubs[j].cy);
        expect(dist).toBeGreaterThan(r1.hubs[i].radius + r1.hubs[j].radius + 40);
      }
    }

    const slots = placeSatellitesAroundHub(0, 0, 90, 12);
    expect(slots).toHaveLength(12);
  });
});

describe('Campaign 26B dual 2D view URL & preference resolution', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
      clear: () => {
        storage.clear();
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses ?view=2d&layout=areas|relationships without overriding omitted layout', () => {
    expect(parseInitialUrlParams('?view=2d&layout=relationships')).toMatchObject({
      networkViewMode: '2d',
      network2dView: 'relationships',
    });
    expect(parseInitialUrlParams('?view=2d&layout=areas')).toMatchObject({
      networkViewMode: '2d',
      network2dView: 'areas',
    });
    expect(parseInitialUrlParams('?view=2d').network2dView).toBeNull();
  });

  it('preserves valid network2dView in workspace preferences and ignores invalid values', () => {
    localStorage.setItem(
      'prebase_workspace_preferences_v1',
      JSON.stringify({ network2dView: 'relationships' }),
    );
    expect(readWorkspacePreferences().network2dView).toBe('relationships');

    localStorage.setItem(
      'prebase_workspace_preferences_v1',
      JSON.stringify({ network2dView: 'areas' }),
    );
    expect(readWorkspacePreferences().network2dView).toBe('areas');

    localStorage.setItem(
      'prebase_workspace_preferences_v1',
      JSON.stringify({ network2dView: 'invalid-mode' }),
    );
    expect(readWorkspacePreferences().network2dView).toBeUndefined();
  });
});
