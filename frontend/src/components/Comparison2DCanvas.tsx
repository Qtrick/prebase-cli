import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Comparison2DEdge,
  Comparison2DLayout,
  Comparison2DNode,
  formatLineStatsLabel,
  hitTestComparison2D,
} from '../utils/comparison2DLayout';
import { fitTextMiddle } from '../utils/textFitting';
import {
  CanvasFrameMetrics,
  measureCanvasFrameMetrics,
  syncCanvasBackingStore,
} from '../utils/canvasFrameMetrics';
import { ComparisonFileStatus } from '../types/temporal';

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

function isReducedMotion(): boolean {
  if (typeof window === 'undefined') return true;
  if (document.documentElement.dataset.motion === 'reduced') return true;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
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

  const computeTargetViewport = useCallback(
    (allowReadableFloor: boolean) => {
      const m = metricsRef.current;
      const w = m.valid ? m.cssWidth : 480;
      const h = m.valid ? m.cssHeight : 360;
      const pad = 24;
      const bw = Math.max(1, layout.bounds.width);
      const bh = Math.max(1, layout.bounds.height);
      const fitK = Math.max(0.28, Math.min(1.25, Math.min((w - pad * 2) / bw, (h - pad * 2) / bh)));

      if (allowReadableFloor && !layout.focusedAreaId && fitK < 0.76) {
        // Keep area titles legible on entry when there are many areas; user can pan or click Fit.
        const entryK = Math.min(1.0, Math.max(0.78, (w - pad * 2) / bw));
        const xOffset =
          bw * entryK <= w - pad * 2
            ? (w - bw * entryK) / 2
            : pad;
        return {
          x: xOffset - layout.bounds.minX * entryK,
          y: pad - layout.bounds.minY * entryK,
          k: entryK,
        };
      }
      return {
        x: (w - bw * fitK) / 2 - layout.bounds.minX * fitK,
        y: (h - bh * fitK) / 2 - layout.bounds.minY * fitK,
        k: fitK,
      };
    },
    [layout.bounds, layout.focusedAreaId]
  );

  const animateToViewport = useCallback(
    (target: { x: number; y: number; k: number }, immediate = false) => {
      cancelAnimation();
      if (immediate || isReducedMotion() || !isVisibleRef.current || document.hidden) {
        viewportRef.current = target;
        hasFittedRef.current = true;
        requestDraw();
        return;
      }
      const start = { ...viewportRef.current };
      const durationMs = 240;
      const t0 = performance.now();
      const step = (now: number) => {
        if (!isVisibleRef.current || document.hidden) {
          viewportRef.current = target;
          animRafRef.current = null;
          return;
        }
        const p = Math.min(1, (now - t0) / durationMs);
        const ease = 1 - Math.pow(1 - p, 3);
        viewportRef.current = {
          x: start.x + (target.x - start.x) * ease,
          y: start.y + (target.y - start.y) * ease,
          k: start.k + (target.k - start.k) * ease,
        };
        drawRef.current();
        if (p < 1) {
          animRafRef.current = requestAnimationFrame(step);
        } else {
          animRafRef.current = null;
          hasFittedRef.current = true;
        }
      };
      animRafRef.current = requestAnimationFrame(step);
    },
    [cancelAnimation, requestDraw]
  );

  const fitToBounds = useCallback(
    (allowReadableFloor = false, immediate = false) => {
      const target = computeTargetViewport(allowReadableFloor);
      animateToViewport(target, immediate);
    },
    [animateToViewport, computeTargetViewport]
  );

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
      viewportRef.current = computeTargetViewport(true);
      hasFittedRef.current = true;
    }

    const isLight = theme === 'light';
    const vp = viewportRef.current;
    frameGenRef.current += 1;

    ctx.save();
    ctx.translate(vp.x, vp.y);
    ctx.scale(vp.k, vp.k);

    const showLabelsAtZoom = vp.k >= 0.56 || Boolean(layout.focusedAreaId);
    const hoveredNodeId = hoveredTarget?.kind === 'node' ? hoveredTarget.id : null;
    const hoveredEdgeId = hoveredTarget?.kind === 'edge' ? hoveredTarget.id : null;
    const hoveredAreaId = hoveredTarget?.kind === 'area' ? hoveredTarget.id : null;

    // 1. Area contours and headers
    for (const area of layout.areas) {
      const isAreaHovered = !area.isFocused && hoveredAreaId === area.areaId;
      ctx.save();
      ctx.fillStyle = area.isFocused
        ? (isLight ? 'rgba(248, 250, 252, 0.92)' : 'rgba(17, 24, 43, 0.82)')
        : isAreaHovered
          ? (isLight ? 'rgba(224, 231, 255, 0.65)' : 'rgba(30, 41, 74, 0.82)')
          : (isLight ? 'rgba(241, 245, 249, 0.85)' : 'rgba(20, 29, 51, 0.72)');
      ctx.strokeStyle = isAreaHovered
        ? (isLight ? '#4f46e5' : '#818cf8')
        : (isLight ? '#cbd5e1' : '#26334d');
      ctx.lineWidth = (isAreaHovered ? 1.5 : 1) / Math.max(0.5, vp.k);
      roundRect2D(ctx, area.x, area.y, area.width, area.height, 10);
      ctx.fill();
      ctx.stroke();

      // Header divider
      ctx.beginPath();
      ctx.moveTo(area.x, area.y + area.headerHeight);
      ctx.lineTo(area.x + area.width, area.y + area.headerHeight);
      ctx.strokeStyle = isLight ? 'rgba(203, 213, 225, 0.6)' : 'rgba(51, 65, 85, 0.5)';
      ctx.lineWidth = 1 / Math.max(0.5, vp.k);
      ctx.stroke();

      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const title = fitTextMiddle(
        area.title,
        Math.max(48, area.width - 82),
        (s: string) => ctx.measureText(s).width,
        ctx.font
      );
      ctx.fillText(title, area.x + 12, area.y + area.headerHeight / 2);

      ctx.font = '500 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = isLight ? '#475569' : '#94a3b8';
      ctx.textAlign = 'right';
      ctx.fillText(
        `${area.changedCount}/${area.totalCount}`,
        area.x + area.width - 10,
        area.y + area.headerHeight / 2
      );

      if (area.collapsedCount > 0) {
        ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isLight ? '#4f46e5' : '#93c5fd';
        ctx.textAlign = 'center';
        ctx.fillText(
          `+${area.collapsedCount} more · click area to inspect`,
          area.x + area.width / 2,
          area.y + area.height - 12
        );
      }
      ctx.restore();
    }

    // 2. Edges terminating at actual shape boundaries
    for (const edge of layout.edges) {
      const isSel = edge.id === selectedEdgeId || edge.id === hoveredEdgeId;
      const isRelatedToSelectedNode =
        selectedNodeId &&
        edge.kind === 'file' &&
        (edge.sourceId === selectedNodeId || edge.targetId === selectedNodeId);
      const col = edgeColor(edge.status, isLight);
      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = isSel || isRelatedToSelectedNode ? 2.2 : edge.kind === 'area_aggregate' ? 1.6 : 1.25;
      ctx.globalAlpha =
        selectedNodeId && !isRelatedToSelectedNode && !isSel
          ? 0.22
          : edge.status === 'context' || edge.status === 'unchanged'
            ? 0.58
            : 0.9;
      if (edge.status === 'removed' || edge.uncertain) {
        ctx.setLineDash([4, 3]);
      }

      const dx = edge.targetX - edge.sourceX;
      const dy = edge.targetY - edge.sourceY;
      const len = Math.hypot(dx, dy);
      if (len > 4) {
        ctx.beginPath();
        ctx.moveTo(edge.sourceX, edge.sourceY);
        ctx.lineTo(edge.targetX, edge.targetY);
        ctx.stroke();

        // Arrowhead terminates cleanly at target shape boundary
        const arrowLen = 7;
        const angle = Math.atan2(dy, dx);
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(edge.targetX, edge.targetY);
        ctx.lineTo(
          edge.targetX - arrowLen * Math.cos(angle - Math.PI / 6),
          edge.targetY - arrowLen * Math.sin(angle - Math.PI / 6)
        );
        ctx.lineTo(
          edge.targetX - arrowLen * Math.cos(angle + Math.PI / 6),
          edge.targetY - arrowLen * Math.sin(angle + Math.PI / 6)
        );
        ctx.closePath();
        ctx.fill();

        if (edge.kind === 'area_aggregate' && edge.count > 1 && (isSel || layout.edges.length <= 18)) {
          const mx = (edge.sourceX + edge.targetX) / 2;
          const my = (edge.sourceY + edge.targetY) / 2;
          ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
          const badge = `${edge.count}`;
          const bw = ctx.measureText(badge).width + 8;
          ctx.fillStyle = isLight ? '#ffffff' : '#0f172a';
          roundRect2D(ctx, mx - bw / 2, my - 7, bw, 14, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = col;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(badge, mx, my);
        }
      }
      ctx.restore();
    }

    // 3. File nodes (Compact circular or Detailed card at shared world center)
    for (const item of layout.nodes) {
      const isSel = item.id === selectedNodeId;
      const isHov = item.id === hoveredNodeId;
      const col = statusColor(item.status, isLight);
      const glyph = statusGlyph(item.status);
      const stats = showLineChanges ? formatLineStatsLabel(item.entry) : null;

      ctx.save();

      if (layout.appearance === 'compact') {
        // High-contrast selection/hover halo
        if (isSel || isHov) {
          ctx.beginPath();
          ctx.arc(item.cx, item.cy, item.radius + 4, 0, Math.PI * 2);
          ctx.strokeStyle = isSel ? (isLight ? '#4f46e5' : '#818cf8') : col;
          ctx.lineWidth = isSel ? 2.2 : 1.5;
          ctx.stroke();
        }

        // Circular node body
        ctx.beginPath();
        ctx.arc(item.cx, item.cy, item.radius, 0, Math.PI * 2);
        ctx.fillStyle = isSel
          ? (isLight ? '#e0e7ff' : '#1e2b4d')
          : (isLight ? '#ffffff' : '#0f172a');
        ctx.fill();

        ctx.strokeStyle = col;
        ctx.lineWidth = item.status !== 'unchanged' ? 2.2 : 1.4;
        if (item.status === 'Removed') {
          ctx.setLineDash([3, 2]);
        }
        ctx.stroke();
        ctx.setLineDash([]);

        // Center status glyph
        ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(glyph, item.cx, item.cy + 0.5);

        // Filename below circle (semantic zoom)
        if (showLabelsAtZoom || isSel || isHov) {
          ctx.font = `${item.status !== 'unchanged' ? '600' : '400'} 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
          ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          const maxLabelW = layout.focusedAreaId ? 156 : 86;
          const label = fitTextMiddle(
            item.label,
            maxLabelW,
            (s: string) => ctx.measureText(s).width,
            ctx.font
          );
          ctx.fillText(label, item.cx, item.cy + item.radius + 4);
        }
      } else {
        // Detailed card centered at same (cx, cy)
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

        if (showLabelsAtZoom || isSel || isHov) {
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

          ctx.font = '400 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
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
      if (stats && stats.kind !== 'none' && (showLabelsAtZoom || isSel || isHov)) {
        const topY = layout.appearance === 'compact' ? item.cy - item.radius - 13 : item.y - 12;
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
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
  }, [computeTargetViewport, hoveredTarget, layout, selectedEdgeId, selectedNodeId, showLineChanges, theme]);

  drawRef.current = drawFrame;

  // ResizeObserver & DPR sync
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measureAndDraw = () => {
      const next = measureCanvasFrameMetrics(container);
      if (next.valid) {
        metricsRef.current = next;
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

  // Animate on area focus transitions; otherwise keep camera stable on appearance/annotation toggle
  useEffect(() => {
    if (prevFocusedAreaRef.current !== layout.focusedAreaId) {
      prevFocusedAreaRef.current = layout.focusedAreaId;
      fitToBounds(true, false);
    } else {
      requestDraw();
    }
  }, [layout, selectedNodeId, selectedEdgeId, showLineChanges, theme, isVisible, fitToBounds, requestDraw]);

  useEffect(() => {
    if (fitViewTrigger > 0) fitToBounds(false, false);
  }, [fitViewTrigger, fitToBounds]);

  useEffect(() => {
    if (resetViewTrigger > 0) fitToBounds(true, false);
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
      const nextK = Math.max(0.24, Math.min(3.5, vp.k * factor));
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
    if (zoomInTrigger > 0) applyZoomFactor(1.22);
  }, [zoomInTrigger, applyZoomFactor]);

  useEffect(() => {
    if (zoomOutTrigger > 0) applyZoomFactor(0.82);
  }, [zoomOutTrigger, applyZoomFactor]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      if (!isVisibleRef.current) return;
      if (e.cancelable) e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      applyZoomFactor(factor, e.clientX - rect.left, e.clientY - rect.top);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [applyZoomFactor]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__prebaseHistoryCompare2DDebug = {
        getFrameGeneration: () => frameGenRef.current,
        getViewport: () => ({ ...viewportRef.current }),
        getMetrics: () => ({
          ...metricsRef.current,
          counts: layout.counts,
          appearance: layout.appearance,
          focusedAreaId: layout.focusedAreaId,
          showLineChanges,
        }),
        getAreas: () =>
          layout.areas.map((a) => ({
            areaId: a.areaId,
            title: a.title,
            changedCount: a.changedCount,
            totalCount: a.totalCount,
            collapsedCount: a.collapsedCount,
            screenX: viewportRef.current.x + (a.x + a.width / 2) * viewportRef.current.k,
            screenY: viewportRef.current.y + (a.y + a.headerHeight / 2) * viewportRef.current.k,
          })),
        getProjectedNodes: () => {
          const vp = viewportRef.current;
          return layout.nodes.map((n) => ({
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

  const toWorld = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const vp = viewportRef.current;
    return { x: (sx - vp.x) / vp.k, y: (sy - vp.y) / vp.k };
  };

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
      <canvas
        ref={canvasRef}
        className="history-2d-canvas"
        tabIndex={0}
        aria-label="Comparison dependency graph"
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
            if (Math.hypot(dx, dy) > 4) {
              dragRef.current.moved = true;
            }
            viewportRef.current = {
              ...viewportRef.current,
              x: dragRef.current.vpStartX + dx,
              y: dragRef.current.vpStartY + dy,
            };
            requestDraw();
            return;
          }
          const w = toWorld(e.clientX, e.clientY);
          const hit = hitTestComparison2D(layout, w.x, w.y, viewportRef.current.k);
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
            const w = toWorld(e.clientX, e.clientY);
            const hit = hitTestComparison2D(layout, w.x, w.y, viewportRef.current.k);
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
        }}
        onPointerLeave={() => {
          setHoveredTarget(null);
        }}
      />
    </div>
  );
};
