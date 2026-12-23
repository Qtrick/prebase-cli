import React from 'react';

export interface GraphHoverTooltipTarget {
  id: string;
  kind: 'node' | 'area' | 'group' | 'edge';
  screenX: number;
  screenY: number;
  radiusX?: number;
  radiusY?: number;
  title: string;
  subtitle?: string;
  meta?: string;
  accentColor?: string;
}

interface GraphHoverTooltipProps {
  target: GraphHoverTooltipTarget | null;
  stageWidth: number;
  stageHeight: number;
  topSafePx?: number;
  bottomSafePx?: number;
}

/**
 * Compute viewport-clamped tooltip anchor coordinates around a painted glyph.
 * Prefers above-right / above-center, falling back to below / left / right
 * so the callout stays inside the stage and clear of HUD bars.
 */
export function computeTooltipPosition(
  target: GraphHoverTooltipTarget,
  stageWidth: number,
  stageHeight: number,
  topSafePx = 44,
  bottomSafePx = 32,
): { left: number; top: number; placement: 'top' | 'bottom' | 'right' | 'left' } {
  const estW = Math.min(300, Math.max(150, Math.max(target.title.length * 7.2, (target.subtitle?.length ?? 0) * 6.2) + 28));
  const estH = (target.subtitle ? 44 : 28) + (target.meta ? 18 : 0);
  const rx = target.radiusX ?? 10;
  const ry = target.radiusY ?? 10;
  const gap = 10;
  const margin = 8;

  const minX = margin;
  const maxX = Math.max(minX, stageWidth - estW - margin);
  const minY = Math.max(margin, topSafePx);
  const maxY = Math.max(minY, stageHeight - estH - Math.max(margin, bottomSafePx));

  const clampX = (x: number) => Math.min(maxX, Math.max(minX, x));
  const clampY = (y: number) => Math.min(maxY, Math.max(minY, y));

  // Candidate 1: Top centered
  const topY = target.screenY - ry - gap - estH;
  if (topY >= minY) {
    return { left: clampX(target.screenX - estW / 2), top: topY, placement: 'top' };
  }
  // Candidate 2: Bottom centered
  const botY = target.screenY + ry + gap;
  if (botY <= maxY) {
    return { left: clampX(target.screenX - estW / 2), top: botY, placement: 'bottom' };
  }
  // Candidate 3: Right
  const rightX = target.screenX + rx + gap;
  if (rightX <= maxX) {
    return { left: rightX, top: clampY(target.screenY - estH / 2), placement: 'right' };
  }
  // Candidate 4: Left
  const leftX = target.screenX - rx - gap - estW;
  return { left: clampX(leftX), top: clampY(target.screenY - estH / 2), placement: 'left' };
}

export const GraphHoverTooltip: React.FC<GraphHoverTooltipProps> = ({
  target,
  stageWidth,
  stageHeight,
  topSafePx = 44,
  bottomSafePx = 32,
}) => {
  if (!target || stageWidth <= 0 || stageHeight <= 0) return null;
  const pos = computeTooltipPosition(target, stageWidth, stageHeight, topSafePx, bottomSafePx);

  return (
    <div
      className="graph-hover-tooltip"
      role="tooltip"
      data-testid="graph-hover-tooltip"
      data-hover-id={target.id}
      data-hover-kind={target.kind}
      data-placement={pos.placement}
      style={{
        left: `${Math.round(pos.left)}px`,
        top: `${Math.round(pos.top)}px`,
      }}
    >
      <div className="graph-hover-tooltip-row">
        {target.accentColor && (
          <span
            className="graph-hover-tooltip-swatch"
            style={{ backgroundColor: target.accentColor }}
            aria-hidden="true"
          />
        )}
        <span className="graph-hover-tooltip-title">{target.title}</span>
      </div>
      {target.subtitle && (
        <div className="graph-hover-tooltip-subtitle">{target.subtitle}</div>
      )}
      {target.meta && (
        <div className="graph-hover-tooltip-meta">{target.meta}</div>
      )}
    </div>
  );
};
