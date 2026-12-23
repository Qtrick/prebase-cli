import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Comparison2DEdge,
  Comparison2DLayout,
  Comparison2DNode,
  formatLineStatsLabel,
  hitTestComparison2D,
  projectComparisonPaint,
} from '../utils/comparison2DLayout';
import {
  buildSafeTransitionStartViewport,
  GRAPH_MOTION_TIMINGS,
  interpolateViewport2D,
  isDocumentMotionEnabled,
} from '../utils/motionPolicy';
import { chooseDetailLevel } from '../utils/graphPresentation';
import { fitTextMiddle } from '../utils/textFitting';
import {
  CanvasFrameMetrics,
  measureCanvasFrameMetrics,
  syncCanvasBackingStore,
} from '../utils/canvasFrameMetrics';
import { ComparisonFileStatus } from '../types/temporal';
import {
  ABS_MIN_FIT_ZOOM_2D,
  computeNormalizedWheelZoom,
  DEFAULT_MAX_ZOOM_2D,
  fitBoundsToViewport,
} from '../utils/viewport2DMath';
import { getAreaColor } from '../graphs/network/fileTypeColors';
import { GraphHoverTooltip, type GraphHoverTooltipTarget } from '../graphs/relationship/GraphHoverTooltip';

interface Comparison2DCanvasProps {
  layout: Comparison2DLayout;
  showLineChanges: boolean;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  onSelectNode: (node: Comparison2DNode | null) => void;
  onSelectEdge: (edge: Comparison2DEdge | null) => void;
  onFocusArea?: (areaId: string) => void;
  fitViewTrigger: number;
  resetViewTrigger: number;
  zoomInTrigger: number;
  zoomOutTrigger: number;
  theme: 'dark' | 'light';
  isVisible: boolean;
}

function roundRect2D(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function statusColor(status: ComparisonFileStatus | 'unchanged', isLight: boolean): string {
  switch (status) {
    case 'Added':
      return isLight ? '#15803d' : '#34d399';
    case 'Removed':
      return isLight ? '#b91c1c' : '#f87171';
    case 'Modified':
    case 'ModeChanged':
    case 'TypeChanged':
      return isLight ? '#b45309' : '#fbbf24';
    case 'Renamed':
      return isLight ? '#4f46e5' : '#818cf8';
    default:
      return isLight ? '#64748b' : '#94a3b8';
  }
}

function statusGlyph(status: ComparisonFileStatus | 'unchanged'): string {
  switch (status) {
    case 'Added':
      return '+';
    case 'Removed':
      return '−';
    case 'Modified':
    case 'ModeChanged':
    case 'TypeChanged':
      return '~';
    case 'Renamed':
      return '→';
    default:
      return '·';
  }
}

function edgeColor(status: Comparison2DEdge['status'], isLight: boolean): string {
  switch (status) {
    case 'added':
      return isLight ? '#15803d' : '#34d399';
    case 'removed':
      return isLight ? '#b91c1c' : '#f87171';
    case 'unchanged':
    case 'context':
    default:
      return isLight ? '#64748b' : '#64748b';
  }
}

export const Comparison2DCanvas: React.FC<Comparison2DCanvasProps> = ({
  layout,
  showLineChanges,
  selectedNodeId,
  selectedEdgeId,
  onSelectNode,
  onSelectEdge,
  onFocusArea,
  fitViewTrigger,
  resetViewTrigger,
  zoomInTrigger,
  zoomOutTrigger,
  theme,
  isVisible,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const metricsRef = useRef<CanvasFrameMetrics>({
    cssWidth: 0,
    cssHeight: 0,
    backingWidth: 0,
    backingHeight: 0,
    dpr: 1,
    valid: false,
  });
  const viewportRef = useRef<{ x: number; y: number; k: number }>({ x: 0, y: 0, k: 1 });
  const detailRef = useRef(false);
  const paintedLayoutRef = useRef<{source: Comparison2DLayout;painted:Comparison2DLayout;vp:{x:number;y:number;k:number}} | null>(null);
  const fitZoomRef = useRef<number>(1);
  const hasFittedRef = useRef(false);
  const prevFocusedAreaRef = useRef<string | null>(layout.focusedAreaId);
  const frameGenRef = useRef(0);
  const rafIdRef = useRef<number | null>(null);
  const animRafRef = useRef<number | null>(null);
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    vpStartX: number;
    vpStartY: number;
  }>({ active: false, moved: false, startX: 0, startY: 0, vpStartX: 0, vpStartY: 0 });
  const [hoveredTarget, setHoveredTarget] = useState<{
    kind: 'node' | 'area' | 'edge';
    id: string;
  } | null>(null);
  const [hoverTooltip, setHoverTooltip] = useState<GraphHoverTooltipTarget | null>(null);
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const drawRef = useRef<() => void>(() => {});

  const cancelAnimation = useCallback(() => {
    if (animRafRef.current !== null) {
      cancelAnimationFrame(animRafRef.current);
      animRafRef.current = null;
    }
  }, []);

  const requestDraw = useCallback(() => {
    if (!isVisibleRef.current) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      drawRef.current();
    });
  }, []);

  const computeTargetViewport = useCallback(() => {
    const m = metricsRef.current;
    if (!m.valid) return { x: 0, y: 0, k: 1 };
    const cam = fitBoundsToViewport(
      layout.bounds,
      m.cssWidth,
      m.cssHeight,
      { top: 12, right: 12, bottom: 12, left: 12 },
      layout.focusedAreaId ? 1.35 : 1.15,
      ABS_MIN_FIT_ZOOM_2D
    );
    fitZoomRef.current = cam.k;
    return cam;
  }, [layout.bounds, layout.focusedAreaId]);

  const animateToViewport = useCallback(
    (
      target: { x: number; y: number; k: number },
      immediate = false,
      options?: { startPose?: { x: number; y: number; k: number }; durationMs?: number }
    ) => {
      cancelAnimation();
      if (immediate || !isDocumentMotionEnabled() || !isVisibleRef.current || document.hidden) {
        viewportRef.current = target;
        hasFittedRef.current = true;
        requestDraw();
        return;
      }
      const start = options?.startPose ? { ...options.startPose } : { ...viewportRef.current };
      viewportRef.current = start;
      const durationMs = options?.durationMs ?? GRAPH_MOTION_TIMINGS.fitMs;
      const t0 = performance.now();
      const step = (now: number) => {
        if (!isVisibleRef.current || document.hidden) {
          viewportRef.current = target;
          animRafRef.current = null;
          return;
        }
        const p = Math.min(1, (now - t0) / durationMs);
        const m = metricsRef.current;
        viewportRef.current = interpolateViewport2D(start, target, p, m.cssWidth, m.cssHeight);
        if (p < 1) {
          drawRef.current();
          animRafRef.current = requestAnimationFrame(step);
        } else {
          animRafRef.current = null;
          hasFittedRef.current = true;
          drawRef.current();
        }
      };
      animRafRef.current = requestAnimationFrame(step);
    },
    [cancelAnimation, requestDraw]
  );

  const fitToBounds = useCallback(
    (immediate = false, safeStructuralTransition = false) => {
      const target = computeTargetViewport();
      if (safeStructuralTransition && !immediate && isDocumentMotionEnabled()) {
        const m = metricsRef.current;
        const startPose = buildSafeTransitionStartViewport(target, m.cssWidth, m.cssHeight, 0.88);
        animateToViewport(target, false, {
          startPose,
          durationMs: GRAPH_MOTION_TIMINGS.modeTransitionMs,
        });
        return;
      }
      animateToViewport(target, immediate);
    },
    [animateToViewport, computeTargetViewport]
  );
  const computeTargetViewportRef = useRef(computeTargetViewport);
  computeTargetViewportRef.current = computeTargetViewport;

  const drawFrame = useCallback(() => {
    if (!isVisibleRef.current) return;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const live = metricsRef.current.valid
      ? metricsRef.current
      : measureCanvasFrameMetrics(container);
    if (!live.valid) return;
    metricsRef.current = live;

    if (!syncCanvasBackingStore(canvas, ctx, live)) return;

    if (!hasFittedRef.current) {
      viewportRef.current = computeTargetViewport();
      hasFittedRef.current = true;
    }

    const isLight = theme === 'light';
    const vp = viewportRef.current;
    frameGenRef.current += 1;

    ctx.save();
    ctx.translate(vp.x, vp.y);
    ctx.scale(vp.k, vp.k);

    detailRef.current = chooseDetailLevel(vp.k,detailRef.current?'detail':'overview') === 'detail';
    const painted = projectComparisonPaint(layout,vp,live.cssWidth,live.cssHeight,detailRef.current);
    const showFileLabels = vp.k >= 0.54 || Boolean(layout.focusedAreaId);
    const hoveredNodeId = hoveredTarget?.kind === 'node' ? hoveredTarget.id : null;
    const hoveredEdgeId = hoveredTarget?.kind === 'edge' ? hoveredTarget.id : null;
    const hoveredAreaId = hoveredTarget?.kind === 'area' ? hoveredTarget.id : null;

    // 1. Dependency edges (area-to-area aggregates and focused file-to-file edges) behind hubs & spokes
    for (const edge of painted.edges) {
      if (edge.kind === 'membership') continue;
      const isEdgeSel = selectedEdgeId === edge.id;
      const isEdgeHov = hoveredEdgeId === edge.id;
      const isIncidentToSel =
        selectedNodeId !== null &&
        (edge.sourceId === selectedNodeId || edge.targetId === selectedNodeId);
      const col = isEdgeSel || isEdgeHov
        ? (isLight ? '#4f46e5' : '#818cf8')
        : edgeColor(edge.status, isLight);

      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      const baseWidth = edge.kind === 'area_aggregate' ? Math.min(2.8, 1.3 + Math.log2(edge.count + 1) * 0.45) : 1.3;
      ctx.lineWidth = (isEdgeSel || isEdgeHov ? baseWidth + 1.1 : baseWidth) / Math.max(0.55, vp.k);
      ctx.globalAlpha =
        isEdgeSel || isEdgeHov || isIncidentToSel
          ? 0.96
          : edge.kind === 'area_aggregate'
            ? 0.62
            : 0.72;
      if (edge.uncertain || edge.status === 'removed') {
        ctx.setLineDash([5 / Math.max(0.6, vp.k), 4 / Math.max(0.6, vp.k)]);
      }

      const dx = edge.targetX - edge.sourceX;
      const dy = edge.targetY - edge.sourceY;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const curveOffset = edge.isBidirectional ? Math.min(26, len * 0.14) : 0;
      const ctrlX = (edge.sourceX + edge.targetX) / 2 + nx * curveOffset;
      const ctrlY = (edge.sourceY + edge.targetY) / 2 + ny * curveOffset;

      ctx.beginPath();
      ctx.moveTo(edge.sourceX, edge.sourceY);
      if (curveOffset > 0) {
        ctx.quadraticCurveTo(ctrlX, ctrlY, edge.targetX, edge.targetY);
      } else {
        ctx.lineTo(edge.targetX, edge.targetY);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      // Arrowhead at target boundary
      const angle = curveOffset > 0
        ? Math.atan2(edge.targetY - ctrlY, edge.targetX - ctrlX)
        : Math.atan2(dy, dx);
      const headLen = (edge.kind === 'area_aggregate' ? 8 : 6.5) / Math.max(0.6, vp.k);
      ctx.beginPath();
      ctx.moveTo(edge.targetX, edge.targetY);
      ctx.lineTo(
        edge.targetX - headLen * Math.cos(angle - Math.PI / 6),
        edge.targetY - headLen * Math.sin(angle - Math.PI / 6)
      );
      ctx.lineTo(
        edge.targetX - headLen * Math.cos(angle + Math.PI / 6),
        edge.targetY - headLen * Math.sin(angle + Math.PI / 6)
      );
      ctx.closePath();
      ctx.fill();

      // Restrained count pill on selected/hovered aggregate edge
      if (edge.kind === 'area_aggregate' && (isEdgeSel || isEdgeHov)) {
        const lx = curveOffset > 0 ? (edge.sourceX + 2 * ctrlX + edge.targetX) / 4 : (edge.sourceX + edge.targetX) / 2;
        const ly = curveOffset > 0 ? (edge.sourceY + 2 * ctrlY + edge.targetY) / 4 : (edge.sourceY + edge.targetY) / 2;
        const invScale = 1 / Math.max(0.45, vp.k);
        ctx.save();
        ctx.translate(lx, ly);
        ctx.scale(invScale, invScale);
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        const txt = `${edge.count}`;
        const tw = Math.max(18, ctx.measureText(txt).width + 10);
        ctx.fillStyle = isLight ? '#ffffff' : '#0f172a';
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        roundRect2D(ctx, -tw / 2, -9, tw, 18, 9);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isLight ? '#0f172a' : '#f8fafc';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, 0, 0);
        ctx.restore();
      }

      ctx.restore();
    }

    // 2. Subordinate membership spokes (hub -> file)
    ctx.save();
    ctx.strokeStyle = isLight ? 'rgba(100, 116, 139, 0.28)' : 'rgba(148, 163, 184, 0.24)';
    ctx.lineWidth = 1 / Math.max(0.6, vp.k);
    ctx.beginPath();
    for (const edge of painted.edges) {
      if (edge.kind !== 'membership') continue;
      ctx.moveTo(edge.sourceX, edge.sourceY);
      ctx.lineTo(edge.targetX, edge.targetY);
    }
    ctx.stroke();
    ctx.restore();

    // 3. Area Hub Nodes (circular hubs — never rectangular boxes)
    const hubLabelScale = Math.max(1, 11.5 / Math.max(0.2, 12 * vp.k));
    for (const hub of layout.areas) {
      const isAreaHovered = !hub.isFocused && hoveredAreaId === hub.areaId;
      const dominantStatusColor =
        hub.addedCount > 0 && hub.removedCount === 0 && hub.modifiedCount === 0
          ? statusColor('Added', isLight)
          : hub.removedCount > 0 && hub.addedCount === 0 && hub.modifiedCount === 0
            ? statusColor('Removed', isLight)
            : hub.changedCount > 0
              ? (isLight ? '#4f46e5' : '#818cf8')
              : (isLight ? '#64748b' : '#94a3b8');

      ctx.save();
      // Outer subtle ring when focused or hovered
      if (hub.isFocused || isAreaHovered) {
        ctx.beginPath();
        ctx.arc(hub.cx, hub.cy, hub.radius + 5, 0, Math.PI * 2);
        ctx.strokeStyle = isLight ? 'rgba(79, 70, 229, 0.45)' : 'rgba(129, 140, 248, 0.45)';
        ctx.lineWidth = 2 / Math.max(0.6, vp.k);
        ctx.stroke();
      }

      // Main hub circle
      ctx.beginPath();
      ctx.arc(hub.cx, hub.cy, hub.radius, 0, Math.PI * 2);
      ctx.fillStyle = hub.isFocused
        ? (isLight ? '#eef2ff' : '#1e2b4d')
        : isAreaHovered
          ? (isLight ? '#e0e7ff' : '#233154')
          : hub.isExternalContext
            ? (isLight ? '#f1f5f9' : '#141d31')
            : (isLight ? '#ffffff' : '#111a2e');
      ctx.fill();
      ctx.strokeStyle = dominantStatusColor;
      ctx.lineWidth = (hub.isFocused || isAreaHovered ? 2.4 : 1.8) / Math.max(0.6, vp.k);
      ctx.stroke();

      // Count inside hub
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(hub.changedCount || hub.totalCount), hub.cx, hub.cy);

      // Collapsed satellite indicator (+N) at top-right of hub
      if (hub.collapsedCount > 0) {
        const badgeText = `+${hub.collapsedCount}`;
        ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        const bw = Math.max(20, ctx.measureText(badgeText).width + 8);
        const bx = hub.cx + hub.radius * 0.65;
        const by = hub.cy - hub.radius * 0.78;
        ctx.fillStyle = isLight ? '#eef2ff' : '#1e293b';
        ctx.strokeStyle = isLight ? '#a5b4fc' : '#475569';
        ctx.lineWidth = 1;
        roundRect2D(ctx, bx - bw / 2, by - 8, bw, 16, 8);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isLight ? '#4338ca' : '#c7d2fe';
        ctx.fillText(badgeText, bx, by);
      }

      // Concise area hub label below hub at readable screen-space size
      ctx.save();
      ctx.translate(hub.cx, hub.cy + hub.radius + 6);
      const effectiveScale = Math.max(hubLabelScale,12/(11.5*vp.k));
      ctx.scale(effectiveScale, effectiveScale);
      ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      const title = fitTextMiddle(
        hub.title,
        120,
        (s: string) => ctx.measureText(s).width,
        ctx.font
      );
      const tw = ctx.measureText(title).width;
      ctx.fillStyle = isLight ? 'rgba(248, 250, 252, 0.86)' : 'rgba(11, 17, 32, 0.82)';
      roundRect2D(ctx, -tw / 2 - 4, 0, tw + 8, 16, 4);
      ctx.fill();
      ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(title, 0, 2);
      ctx.restore();

      ctx.restore();
    }

    // 4. File Satellite Nodes
    for (const item of painted.nodes) {
      const isSel = selectedNodeId === item.id;
      const isHov = hoveredNodeId === item.id;
      const col = statusColor(item.status, isLight);
      const glyph = statusGlyph(item.status);
      const stats = showLineChanges ? formatLineStatsLabel(item.entry) : null;

      ctx.save();
      if (layout.appearance === 'compact' || vp.k < 0.62) {
        if (isSel || isHov) {
          ctx.beginPath();
          ctx.arc(item.cx, item.cy, item.radius + 4, 0, Math.PI * 2);
          ctx.strokeStyle = isSel
            ? (isLight ? '#4f46e5' : '#818cf8')
            : (isLight ? 'rgba(79,70,229,0.4)' : 'rgba(129,140,248,0.4)');
          ctx.lineWidth = 2;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(item.cx, item.cy, item.radius, 0, Math.PI * 2);
        ctx.fillStyle = isSel
          ? (isLight ? '#e0e7ff' : '#1e2b4d')
          : isHov
            ? (isLight ? '#f8fafc' : '#1b2640')
            : (isLight ? '#ffffff' : '#0f172a');
        ctx.fill();
        ctx.save();
        ctx.globalAlpha = 0.22;
        ctx.fillStyle = getAreaColor(item.areaId, theme);
        ctx.fill();
        ctx.restore();
        ctx.strokeStyle = col;
        ctx.lineWidth = isSel ? 2.2 : 1.5;
        if (item.status === 'Removed') {
          ctx.setLineDash([3, 2]);
        }
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.font = '700 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(glyph, item.cx, item.cy + 0.5);

        if (showFileLabels || isSel || isHov) {
          ctx.font = `${item.status !== 'unchanged' ? '600' : '400'} 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
          ctx.fillStyle = isLight ? '#0f172a' : '#e2e8f0';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          const maxLabelW = layout.focusedAreaId ? 148 : 88;
          const label = fitTextMiddle(
            item.label,
            maxLabelW,
            (s: string) => ctx.measureText(s).width,
            ctx.font
          );
          ctx.fillText(label, item.cx, item.cy + item.radius + 4);
        }
      } else {
        // Detailed file card centered at same (cx, cy)
        ctx.fillStyle = isSel
          ? (isLight ? '#e0e7ff' : '#1e2b4d')
          : isHov
            ? (isLight ? '#f8fafc' : '#19243d')
            : (isLight ? '#ffffff' : '#0f172a');
        ctx.strokeStyle = isSel
          ? (isLight ? '#4f46e5' : '#818cf8')
          : isHov
            ? col
            : (isLight ? '#cbd5e1' : '#2a3752');
        ctx.lineWidth = isSel ? 2 : 1;
        if (item.status === 'Removed') {
          ctx.setLineDash([4, 2]);
        }
        roundRect2D(ctx, item.x, item.y, item.width, item.height, 6);
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = col;
        roundRect2D(ctx, item.x + 2, item.y + 4, 4, item.height - 8, 2);
        ctx.fill();

        ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(glyph, item.x + 15, item.cy);

        if (showFileLabels || isSel || isHov) {
          ctx.font = `${item.status !== 'unchanged' ? '600' : '400'} 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
          ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const label = fitTextMiddle(
            item.label,
            item.width - 32,
            (s: string) => ctx.measureText(s).width,
            ctx.font
          );
          ctx.fillText(label, item.x + 24, item.cy - 6);

          ctx.font = '400 11px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillStyle = isLight ? '#64748b' : '#94a3b8';
          const sub = fitTextMiddle(
            item.status,
            item.width - 32,
            (s: string) => ctx.measureText(s).width,
            ctx.font
          );
          ctx.fillText(sub, item.x + 24, item.cy + 9);
        }
      }

      // Line-change annotations above node when enabled
      if (stats && stats.kind !== 'none' && (showFileLabels || isSel || isHov)) {
        const topY = layout.appearance === 'compact' ? item.cy - item.radius - 12 : item.y - 11;
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textBaseline = 'middle';
        if (stats.kind === 'counts' && stats.additions !== null && stats.deletions !== null) {
          const addText = `+${stats.additions}`;
          const delText = `−${stats.deletions}`;
          const addW = ctx.measureText(addText).width;
          const delW = ctx.measureText(delText).width;
          const gap = 5;
          const totalW = addW + gap + delW;
          const startX = item.cx - totalW / 2;
          ctx.textAlign = 'left';
          ctx.fillStyle = isLight ? '#15803d' : '#34d399';
          ctx.fillText(addText, startX, topY);
          ctx.fillStyle = isLight ? '#b91c1c' : '#f87171';
          ctx.fillText(delText, startX + addW + gap, topY);
        } else {
          ctx.textAlign = 'center';
          ctx.fillStyle = isLight ? '#64748b' : '#94a3b8';
          ctx.fillText(stats.text, item.cx, topY);
        }
      }

      ctx.restore();
    }

    ctx.restore();
    paintedLayoutRef.current = {source:layout,painted,vp:{...vp}};
  }, [computeTargetViewport, hoveredTarget, layout, selectedEdgeId, selectedNodeId, showLineChanges, theme]);

  drawRef.current = drawFrame;

  // ResizeObserver & DPR sync
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measureAndDraw = () => {
      const next = measureCanvasFrameMetrics(container);
      if (next.valid) {
        const prevValid = metricsRef.current.valid;
        metricsRef.current = next;
        if (!prevValid || !hasFittedRef.current) {
          viewportRef.current = computeTargetViewportRef.current();
          hasFittedRef.current = true;
        }
        requestDraw();
      }
    };
    measureAndDraw();
    const ro = new ResizeObserver(measureAndDraw);
    ro.observe(container);
    const onVis = () => {
      if (document.hidden) {
        cancelAnimation();
      } else {
        requestDraw();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      cancelAnimation();
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [cancelAnimation, requestDraw]);

  const prevAppearanceRef = useRef(layout.appearance);
  // Animate on area focus or appearance transitions; keep camera stable on annotation toggles
  useEffect(() => {
    const appearanceChanged = prevAppearanceRef.current !== layout.appearance;
    prevAppearanceRef.current = layout.appearance;
    if (prevFocusedAreaRef.current !== layout.focusedAreaId || appearanceChanged) {
      prevFocusedAreaRef.current = layout.focusedAreaId;
      fitToBounds(false, true);
    } else {
      requestDraw();
    }
  }, [layout, selectedNodeId, selectedEdgeId, showLineChanges, theme, isVisible, fitToBounds, requestDraw]);

  const lastFitTriggerRef = useRef(fitViewTrigger);
  useEffect(() => {
    if (fitViewTrigger > 0 && fitViewTrigger !== lastFitTriggerRef.current) {
      lastFitTriggerRef.current = fitViewTrigger;
      fitToBounds(false);
    }
  }, [fitViewTrigger, fitToBounds]);

  const lastResetTriggerRef = useRef(resetViewTrigger);
  useEffect(() => {
    if (resetViewTrigger > 0 && resetViewTrigger !== lastResetTriggerRef.current) {
      lastResetTriggerRef.current = resetViewTrigger;
      fitToBounds(false);
    }
  }, [resetViewTrigger, fitToBounds]);

  const applyZoomFactor = useCallback(
    (factor: number, anchorX?: number, anchorY?: number) => {
      cancelAnimation();
      const m = metricsRef.current;
      const w = m.valid ? m.cssWidth : 480;
      const h = m.valid ? m.cssHeight : 360;
      const ax = anchorX ?? w / 2;
      const ay = anchorY ?? h / 2;
      const vp = viewportRef.current;
      const minK = Math.min(0.12, fitZoomRef.current * 0.65);
      const nextK = Math.max(minK, Math.min(DEFAULT_MAX_ZOOM_2D, vp.k * factor));
      const worldX = (ax - vp.x) / vp.k;
      const worldY = (ay - vp.y) / vp.k;
      viewportRef.current = {
        x: ax - worldX * nextK,
        y: ay - worldY * nextK,
        k: nextK,
      };
      requestDraw();
    },
    [cancelAnimation, requestDraw]
  );

  useEffect(() => {
    if (zoomInTrigger > 0) applyZoomFactor(1.14);
  }, [zoomInTrigger, applyZoomFactor]);

  useEffect(() => {
    if (zoomOutTrigger > 0) applyZoomFactor(1 / 1.14);
  }, [zoomOutTrigger, applyZoomFactor]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      if (!isVisibleRef.current) return;
      const m = metricsRef.current;
      const rect = canvas.getBoundingClientRect();
      const nextVp = computeNormalizedWheelZoom({
        deltaY: e.deltaY,
        deltaX: e.deltaX,
        deltaMode: e.deltaMode,
        viewportHeight: m.valid ? m.cssHeight : rect.height || 360,
        camera: viewportRef.current,
        anchorX: e.clientX - rect.left,
        anchorY: e.clientY - rect.top,
        minZoom: Math.min(0.12, fitZoomRef.current * 0.65),
        maxZoom: DEFAULT_MAX_ZOOM_2D,
      });
      if (!nextVp) return;
      if (e.cancelable) e.preventDefault();
      cancelAnimation();
      viewportRef.current = nextVp;
      requestDraw();
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [cancelAnimation, requestDraw]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const ready = () => {
        const frame = paintedLayoutRef.current, vp = viewportRef.current;
        return frame && frame.source === layout && animRafRef.current === null &&
          frame.vp.x === vp.x && frame.vp.y === vp.y && frame.vp.k === vp.k ? frame : null;
      };
      (window as unknown as Record<string, unknown>).__prebaseHistoryCompare2DDebug = {
        getFrameGeneration: () => frameGenRef.current,
        getViewport: () => ({ ...viewportRef.current }),
        getMetrics: () => ({
          ...metricsRef.current,
          counts: layout.counts,
          bounds: layout.bounds,
          fitZoom: fitZoomRef.current,
          appearance: layout.appearance,
          focusedAreaId: layout.focusedAreaId,
          showLineChanges,
        }),
        getAreas: () =>
          (ready()?.painted.areas ?? []).map((a) => ({
            areaId: a.areaId,
            title: a.title,
            changedCount: a.changedCount,
            totalCount: a.totalCount,
            collapsedCount: a.collapsedCount,
            cx: a.cx,
            cy: a.cy,
            radius: a.radius,
            screenX: paintedLayoutRef.current!.vp.x + a.cx * paintedLayoutRef.current!.vp.k,
            screenY: paintedLayoutRef.current!.vp.y + a.cy * paintedLayoutRef.current!.vp.k,
          })),
        getEdges: () =>
          (ready()?.painted.edges ?? [])
            .filter((e) => e.kind !== 'membership')
            .map((e) => ({
              id: e.id,
              kind: e.kind,
              sourceAreaId: e.sourceAreaId,
              targetAreaId: e.targetAreaId,
              count: e.count,
              screenMidX: viewportRef.current.x + ((e.sourceX + e.targetX) / 2) * viewportRef.current.k,
              screenMidY: viewportRef.current.y + ((e.sourceY + e.targetY) / 2) * viewportRef.current.k,
            })),
        getProjectedNodes: () => {
          const vp = viewportRef.current;
          return (ready()?.painted.nodes ?? []).map((n) => ({
            id: n.id,
            relativePath: n.relativePath,
            status: n.status,
            cx: n.cx,
            cy: n.cy,
            screenX: vp.x + n.cx * vp.k,
            screenY: vp.y + n.cy * vp.k,
          }));
        },
      };
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as unknown as Record<string, unknown>).__prebaseHistoryCompare2DDebug;
      }
    };
  }, [layout, showLineChanges]);

  return (
    <div
      ref={containerRef}
      className="history-2d-canvas-wrap"
      style={{
        cursor: dragRef.current.active
          ? 'grabbing'
          : hoveredTarget
            ? 'pointer'
            : 'grab',
      }}
    >
      <span style={{position:'absolute',bottom:8,left:12,fontSize:12,pointerEvents:'none',color:'var(--text-secondary)'}}>
        {layout.appearance === 'compact'
          ? `${layout.areas.length} areas · ${layout.counts.matchingNodes} matching files (Compact)`
          : `${layout.counts.visibleNodes} files shown · ${layout.counts.totalNodes} total in comparison`}
      </span>
      <canvas
        ref={canvasRef}
        className="history-2d-canvas"
        tabIndex={0}
        aria-label="Comparison dependency graph"
        style={{
          cursor: dragRef.current.active
            ? 'grabbing'
            : hoveredTarget
              ? 'pointer'
              : 'grab',
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.focus({ preventScroll: true });
          cancelAnimation();
          dragRef.current = {
            active: true,
            moved: false,
            startX: e.clientX,
            startY: e.clientY,
            vpStartX: viewportRef.current.x,
            vpStartY: viewportRef.current.y,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (dragRef.current.active) {
            const dx = e.clientX - dragRef.current.startX;
            const dy = e.clientY - dragRef.current.startY;
            if (Math.hypot(dx, dy) > 5) {
              dragRef.current.moved = true;
              setHoverTooltip(null);
            }
            if (dragRef.current.moved) {
              viewportRef.current = {
                ...viewportRef.current,
                x: dragRef.current.vpStartX + dx,
                y: dragRef.current.vpStartY + dy,
              };
              requestDraw();
            }
            return;
          }
          const painted = paintedLayoutRef.current;
          const canvas = canvasRef.current;
          if (!painted || painted.source !== layout || !canvas) {
            setHoveredTarget(null);
            setHoverTooltip(null);
            return;
          }
          const rect = canvas.getBoundingClientRect();
          const sx = e.clientX - rect.left;
          const sy = e.clientY - rect.top;
          const wx = (sx - painted.vp.x) / painted.vp.k;
          const wy = (sy - painted.vp.y) / painted.vp.k;
          const hit = hitTestComparison2D(painted.painted, wx, wy, painted.vp.k);
          const next =
            hit?.kind === 'node'
              ? { kind: 'node' as const, id: hit.node.id }
              : hit?.kind === 'area' && !hit.area.isFocused
                ? { kind: 'area' as const, id: hit.area.areaId }
                : hit?.kind === 'edge'
                  ? { kind: 'edge' as const, id: hit.edge.id }
                  : null;
          setHoveredTarget((prev) =>
            prev?.kind === next?.kind && prev?.id === next?.id ? prev : next
          );
          if (hit?.kind === 'node') {
            const renameFrom = hit.node.entry?.old_path;
            const statusText = renameFrom ? `${hit.node.status} (from ${renameFrom})` : String(hit.node.status);
            setHoverTooltip({
              id: hit.node.id,
              kind: 'node',
              screenX: painted.vp.x + hit.node.cx * painted.vp.k,
              screenY: painted.vp.y + hit.node.cy * painted.vp.k,
              radiusX: hit.node.radius * painted.vp.k,
              radiusY: hit.node.radius * painted.vp.k,
              title: hit.node.label,
              subtitle: hit.node.entry?.path ?? hit.node.areaId,
              meta: statusText,
              accentColor: getAreaColor(hit.node.areaId, theme),
            });
          } else if (hit?.kind === 'area' && !hit.area.isFocused) {
            setHoverTooltip({
              id: hit.area.areaId,
              kind: 'area',
              screenX: painted.vp.x + hit.area.cx * painted.vp.k,
              screenY: painted.vp.y + hit.area.cy * painted.vp.k,
              radiusX: hit.area.radius * painted.vp.k,
              radiusY: hit.area.radius * painted.vp.k,
              title: hit.area.title,
              subtitle: hit.area.areaId !== hit.area.title ? hit.area.areaId : undefined,
              meta: `${hit.area.totalCount} files`,
              accentColor: getAreaColor(hit.area.areaId, theme),
            });
          } else if (hit?.kind === 'edge') {
            setHoverTooltip({
              id: hit.edge.id,
              kind: 'edge',
              screenX: sx,
              screenY: sy,
              radiusX: 6,
              radiusY: 6,
              title: `${hit.edge.sourceAreaId} → ${hit.edge.targetAreaId}`,
              meta: `${hit.edge.status} · ${hit.edge.count} ${hit.edge.count === 1 ? 'relation' : 'relations'}`,
            });
          } else {
            setHoverTooltip(null);
          }
        }}
        onPointerUp={(e) => {
          if (e.button !== 0 || !dragRef.current.active) return;
          const wasMoved = dragRef.current.moved;
          dragRef.current.active = false;
          dragRef.current.moved = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          if (!wasMoved) {
            const painted = paintedLayoutRef.current;
            const canvas = canvasRef.current;
            if (!painted || painted.source !== layout || !canvas) return;
            const rect = canvas.getBoundingClientRect();
            const wx = (e.clientX - rect.left - painted.vp.x) / painted.vp.k;
            const wy = (e.clientY - rect.top - painted.vp.y) / painted.vp.k;
            const hit = hitTestComparison2D(painted.painted, wx, wy, painted.vp.k);
            if (hit?.kind === 'node') {
              onSelectNode(hit.node);
            } else if (hit?.kind === 'area' && !hit.area.isFocused && onFocusArea) {
              onSelectNode(null);
              onSelectEdge(null);
              onFocusArea(hit.area.areaId);
            } else if (hit?.kind === 'edge') {
              onSelectEdge(hit.edge);
            } else {
              onSelectNode(null);
              onSelectEdge(null);
            }
          }
        }}
        onPointerCancel={() => {
          dragRef.current.active = false;
          dragRef.current.moved = false;
          setHoveredTarget(null);
          setHoverTooltip(null);
        }}
        onPointerLeave={() => {
          setHoveredTarget(null);
          setHoverTooltip(null);
        }}
      />
      <GraphHoverTooltip
        target={hoverTooltip}
        stageWidth={metricsRef.current.cssWidth}
        stageHeight={metricsRef.current.cssHeight}
        topSafePx={8}
        bottomSafePx={28}
      />
    </div>
  );
};
