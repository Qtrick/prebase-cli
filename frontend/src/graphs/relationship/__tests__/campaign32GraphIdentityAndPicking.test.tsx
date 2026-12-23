import { describe, expect, it } from 'vitest';
import {
  pickEdgeAtScreenPoint,
  pickGlyphAtScreenPoint,
  type PickableEdge,
  type PickableGlyph,
} from '../graphPicking';
import { computeTooltipPosition } from '../GraphHoverTooltip';
import { getAreaColor } from '../../network/fileTypeColors';

describe('Campaign 32 graph identity, picking, and tooltip geometry', () => {
  it('prefers exact body hits over slop and resolves dense neighbors by nearest boundary distance', () => {
    const glyphs: PickableGlyph[] = [
      { id: 'a', shape: 'circle', sx: 100, sy: 100, rx: 5, ry: 5, order: 0 },
      { id: 'b', shape: 'circle', sx: 112, sy: 100, rx: 5, ry: 5, order: 1 },
    ];
    // Inside 'a' body (sx=102) -> must pick 'a', even though 'b' has higher order and is within slop
    expect(pickGlyphAtScreenPoint(102, 100, glyphs, 6)?.id).toBe('a');
    // Inside 'b' body (sx=111) -> must pick 'b'
    expect(pickGlyphAtScreenPoint(111, 100, glyphs, 6)?.id).toBe('b');
    // Between them at sx=105.2 (closer to 'a' than 'b') -> picks 'a' via nearest slop
    expect(pickGlyphAtScreenPoint(105.2, 100, glyphs, 6)?.id).toBe('a');
    // Between them at sx=106.8 (closer to 'b' than 'a') -> picks 'b' via nearest slop
    expect(pickGlyphAtScreenPoint(106.8, 100, glyphs, 6)?.id).toBe('b');
    // Far background -> null
    expect(pickGlyphAtScreenPoint(200, 200, glyphs, 6)).toBeNull();
  });

  it('picks nearest painted edge curve within threshold and ignores distant background', () => {
    const edges: PickableEdge[] = [
      { id: 'e1', points: [{ x: 10, y: 10 }, { x: 110, y: 10 }] },
      { id: 'e2', points: [{ x: 10, y: 30 }, { x: 110, y: 30 }] },
    ];
    expect(pickEdgeAtScreenPoint(50, 14, edges, 7)?.id).toBe('e1');
    expect(pickEdgeAtScreenPoint(50, 26, edges, 7)?.id).toBe('e2');
    expect(pickEdgeAtScreenPoint(50, 80, edges, 7)).toBeNull();
  });

  it('clamps hover tooltip inside stage and avoids top/bottom HUD safe zones', () => {
    const posTopEdge = computeTooltipPosition(
      { id: 'n1', kind: 'node', screenX: 20, screenY: 48, radiusX: 6, radiusY: 6, title: 'long_file_name_with_unicode_αβγ.ts' },
      800,
      600,
      44,
      32,
    );
    expect(posTopEdge.left).toBeGreaterThanOrEqual(8);
    expect(posTopEdge.top).toBeGreaterThanOrEqual(44);

    const posRightEdge = computeTooltipPosition(
      { id: 'n2', kind: 'node', screenX: 792, screenY: 300, radiusX: 6, radiusY: 6, title: 'RelationshipCanvas.tsx', subtitle: 'frontend/src/graphs/relationship' },
      800,
      600,
      44,
      32,
    );
    expect(posRightEdge.left).toBeLessThanOrEqual(800 - 150);
  });

  it('maps canonical area IDs deterministically across dark and light themes', () => {
    const cDark1 = getAreaColor('crates/prebase-server', 'dark');
    const cDark2 = getAreaColor('crates/prebase-server', 'dark');
    const cLight = getAreaColor('crates/prebase-server', 'light');
    expect(cDark1).toBe(cDark2);
    expect(cDark1).not.toBe('#71717a');
    expect(cLight).not.toBe('#71717a');
  });
});
