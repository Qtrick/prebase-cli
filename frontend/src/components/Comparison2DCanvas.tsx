import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CanvasFrameMetrics,
  measureCanvasFrameMetrics,
  subscribeDprChange,
  syncCanvasBackingStore,
} from '../utils/canvasFrameMetrics';
import {
  Comparison2DEdge,
  Comparison2DLayout,
  Comparison2DNode,
  hitTestComparison2D,
} from '../utils/comparison2DLayout';
import { fitTextMiddle } from '../utils/textFitting';

interface Comparison2DCanvasProps {
  layout: Comparison2DLayout;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  onSelectNode: (node: Comparison2DNode | null) => void;
  onSelectEdge: (edge: Comparison2DEdge | null) => void;
  fitViewTrigger?: number;
  resetViewTrigger?: number;
  zoomInTrigger?: number;
  zoomOutTrigger?: number;
  theme: 'dark' | 'light';
  isVisible: boolean;
}

interface Viewport2D {
  x: number;
  y: number;
  k: number;
}

function statusColor(status: Comparison2DNode['status'], isLight: boolean): string {
  switch (status) {
    case 'Added':
      return isLight ? '#15803d' : '#4ade80';
    case 'Removed':
      return isLight ? '#b91c1c' : '#f87171';
    case 'Modified':
    case 'ModeChanged':
    case 'TypeChanged':
      return isLight ? '#b45309' : '#fbbf24';
    case 'Renamed':
      return isLight ? '#1d4ed8' : '#60a5fa';
    default:
      return isLight ? '#64748b' : '#94a3b8';
  }
}

function statusGlyph(status: Comparison2DNode['status']): string {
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
      return isLight ? '#16a34a' : '#4ade80';
    case 'removed':
      return isLight ? '#dc2626' : '#f87171';
    case 'changed':
      return isLight ? '#d97706' : '#fbbf24';
    default:
      return isLight ? 'rgba(100, 116, 139, 0.45)' : 'rgba(148, 163, 184, 0.36)';
  }
}

export const Comparison2DCanvas: React.FC<Comparison2DCanvasProps> = ({
  layout,
  selectedNodeId,
  selectedEdgeId,
  onSelectNode,
  onSelectEdge,
  fitViewTrigger = 0,
  resetViewTrigger = 0,
  zoomInTrigger = 0,
  zoomOutTrigger = 0,
  theme,
  isVisible,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const metricsRef = useRef<CanvasFrameMetrics>({
    cssWidth: 0,
    cssHeight: 0,
    dpr: 1,
    backingWidth: 0,
    backingHeight: 0,
    valid: false,
  });
  const viewportRef = useRef<Viewport2D>({ x: 0, y: 0, k: 1 });
  const hasFittedRef = useRef(false);
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;

  const rafIdRef = useRef<number | null>(null);
  const frameGenRef = useRef(0);
  const drawRef = useRef<() => void>(() => {});

  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const isDraggingRef = useRef(false);
  const didDragRef = useRef(false);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const dragOriginRef = useRef<Viewport2D>({ x: 0, y: 0, k: 1 });

  const requestDraw = useCallback(() => {
    if (!isVisibleRef.current) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      drawRef.current();
    });
  }, []);

  const fitToBounds = useCallback(() => {
    const m = metricsRef.current;
    const w = m.valid ? m.cssWidth : 480;
    const h = m.valid ? m.cssHeight : 360;
    const pad = 28;
    const bw = Math.max(1, layout.bounds.width);
    const bh = Math.max(1, layout.bounds.height);
    const k = Math.max(0.25, Math.min(1.35, Math.min((w - pad * 2) / bw, (h - pad * 2) / bh)));
    const x = (w - bw * k) / 2 - layout.bounds.minX * k;
    const y = (h - bh * k) / 2 - layout.bounds.minY * k;
    viewportRef.current = { x, y, k };
    hasFittedRef.current = true;
    requestDraw();
  }, [layout.bounds, requestDraw]);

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
      const pad = 28;
      const bw = Math.max(1, layout.bounds.width);
      const bh = Math.max(1, layout.bounds.height);
      const k = Math.max(
        0.25,
        Math.min(1.35, Math.min((live.cssWidth - pad * 2) / bw, (live.cssHeight - pad * 2) / bh))
      );
      viewportRef.current = {
        x: (live.cssWidth - bw * k) / 2 - layout.bounds.minX * k,
        y: (live.cssHeight - bh * k) / 2 - layout.bounds.minY * k,
        k,
      };
      hasFittedRef.current = true;
    }

    const isLight = theme === 'light';
    const vp = viewportRef.current;
    frameGenRef.current += 1;

    ctx.save();
    ctx.translate(vp.x, vp.y);
    ctx.scale(vp.k, vp.k);

    // 1. Area containers
    for (const area of layout.areas) {
      ctx.fillStyle = isLight ? 'rgba(241, 245, 249, 0.85)' : 'rgba(20, 29, 51, 0.72)';
      ctx.strokeStyle = isLight ? '#cbd5e1' : '#26334d';
      ctx.lineWidth = 1 / Math.max(0.5, vp.k);
      roundRect2D(ctx, area.x, area.y, area.width, area.height, 8);
      ctx.fill();
      ctx.stroke();

      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillStyle = isLight ? '#1e293b' : '#e2e8f0';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const title = fitTextMiddle(
        area.title,
        area.width - 78,
        (s) => ctx.measureText(s).width,
        ctx.font
      );
      ctx.fillText(title, area.x + 12, area.y + 15);

      ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = isLight ? '#475569' : '#94a3b8';
      ctx.textAlign = 'right';
      ctx.fillText(`${area.changedCount}/${area.totalCount}`, area.x + area.width - 10, area.y + 15);
    }

    // 2. Edges with directional arrowheads
    for (const edge of layout.edges) {
      const isSel = edge.id === selectedEdgeId || edge.id === hoveredId;
      const isRelatedToSelectedNode =
        selectedNodeId && (edge.sourceId === selectedNodeId || edge.targetId === selectedNodeId);
      const col = edgeColor(edge.status, isLight);
      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = isSel || isRelatedToSelectedNode ? 2.2 : 1.3;
      ctx.globalAlpha =
        selectedNodeId && !isRelatedToSelectedNode && !isSel
          ? 0.28
          : edge.status === 'context' || edge.status === 'unchanged'
            ? 0.65
            : 0.92;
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

        // Arrowhead near target center
        const ux = dx / len;
        const uy = dy / len;
        const tipX = edge.targetX - ux * 16;
        const tipY = edge.targetY - uy * 16;
        const arrowLen = 7;
        const angle = Math.atan2(dy, dx);
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(
          tipX - arrowLen * Math.cos(angle - Math.PI / 6),
          tipY - arrowLen * Math.sin(angle - Math.PI / 6)
        );
        ctx.lineTo(
          tipX - arrowLen * Math.cos(angle + Math.PI / 6),
          tipY - arrowLen * Math.sin(angle + Math.PI / 6)
        );
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // 3. File cards
    for (const item of layout.nodes) {
      const isSel = item.id === selectedNodeId;
      const isHov = item.id === hoveredId;
      const col = statusColor(item.status, isLight);
      const glyph = statusGlyph(item.status);

      ctx.save();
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

      // Left status stripe
      ctx.fillStyle = col;
      roundRect2D(ctx, item.x + 2, item.y + 4, 4, item.height - 8, 2);
      ctx.fill();

      // Status glyph
      ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = col;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(glyph, item.x + 15, item.y + item.height / 2);

      // File label
      ctx.font = `${item.status !== 'unchanged' ? '600' : '400'} 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
      ctx.textAlign = 'left';
      const text = fitTextMiddle(
        item.label,
        item.width - 30,
        (s) => ctx.measureText(s).width,
        ctx.font
      );
      ctx.fillText(text, item.x + 24, item.y + item.height / 2);
      ctx.restore();
    }

    ctx.restore();
  }, [hoveredId, layout, selectedEdgeId, selectedNodeId, theme]);

  drawRef.current = drawFrame;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const handleMetrics = (m: CanvasFrameMetrics) => {
      metricsRef.current = m;
      if (m.valid && isVisibleRef.current && !(typeof document !== 'undefined' && document.hidden)) {
        drawRef.current();
      }
    };
    handleMetrics(measureCanvasFrameMetrics(el));
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
              handleMetrics(measureCanvasFrameMetrics(el, entry));
            }
          })
        : null;
    if (ro) {
      try {
        ro.observe(el, { box: 'device-pixel-content-box' } as ResizeObserverOptions);
      } catch {
        ro.observe(el);
      }
    }
    const unsubDpr = subscribeDprChange(() => {
      handleMetrics(measureCanvasFrameMetrics(el));
    });
    return () => {
      ro?.disconnect();
      unsubDpr();
    };
  }, []);

  useEffect(() => {
    if (isVisible) {
      requestDraw();
    } else {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      setHoveredId(null);
    }
  }, [isVisible, layout, selectedNodeId, selectedEdgeId, hoveredId, theme, requestDraw]);

  useEffect(() => {
    if (fitViewTrigger > 0 || resetViewTrigger > 0) {
      fitToBounds();
    }
  }, [fitViewTrigger, resetViewTrigger, fitToBounds]);

  const applyZoomFactor = useCallback(
    (factor: number, anchorX?: number, anchorY?: number) => {
      const m = metricsRef.current;
      const cx = anchorX ?? (m.valid ? m.cssWidth / 2 : 240);
      const cy = anchorY ?? (m.valid ? m.cssHeight / 2 : 180);
      const vp = viewportRef.current;
      const nextK = Math.max(0.2, Math.min(2.5, vp.k * factor));
      const scale = nextK / vp.k;
      viewportRef.current = {
        k: nextK,
        x: cx - (cx - vp.x) * scale,
        y: cy - (cy - vp.y) * scale,
      };
      requestDraw();
    },
    [requestDraw]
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
      (window as any).__prebaseHistoryCompare2DDebug = {
        getFrameGeneration: () => frameGenRef.current,
        getViewport: () => ({ ...viewportRef.current }),
        getMetrics: () => ({ ...metricsRef.current, counts: layout.counts }),
        getProjectedNodes: () => {
          const vp = viewportRef.current;
          return layout.nodes.map((n) => ({
            id: n.id,
            relativePath: n.relativePath,
            status: n.status,
            screenX: vp.x + (n.x + n.width / 2) * vp.k,
            screenY: vp.y + (n.y + n.height / 2) * vp.k,
          }));
        },
      };
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as any).__prebaseHistoryCompare2DDebug;
      }
    };
  }, [layout]);

  const toWorld = (clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const vp = viewportRef.current;
    return {
      x: (clientX - rect.left - vp.x) / vp.k,
      y: (clientY - rect.top - vp.y) / vp.k,
    };
  };

  return (
    <div
      ref={containerRef}
      className="history-2d-canvas-container"
      data-testid="comparison-2d-canvas-wrap"
      style={{ width: '100%', height: '100%', position: 'relative', overflow: 'hidden' }}
    >
      <canvas
        ref={canvasRef}
        className="comparison-2d-canvas"
        tabIndex={0}
        role="application"
        aria-label="2D comparison dependency graph"
        style={{ width: '100%', height: '100%', display: 'block', cursor: 'grab' }}
        onPointerDown={(e) => {
          isDraggingRef.current = true;
          didDragRef.current = false;
          dragStartRef.current = { x: e.clientX, y: e.clientY };
          dragOriginRef.current = { ...viewportRef.current };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // ignore synthetic events
          }
        }}
        onPointerMove={(e) => {
          if (isDraggingRef.current) {
            const dx = e.clientX - dragStartRef.current.x;
            const dy = e.clientY - dragStartRef.current.y;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
              didDragRef.current = true;
            }
            viewportRef.current = {
              ...dragOriginRef.current,
              x: dragOriginRef.current.x + dx,
              y: dragOriginRef.current.y + dy,
            };
            requestDraw();
            return;
          }
          const world = toWorld(e.clientX, e.clientY);
          const hit = hitTestComparison2D(layout, world.x, world.y);
          const nextHover = hit ? (hit.kind === 'node' ? hit.node.id : hit.edge.id) : null;
          setHoveredId((prev) => (prev === nextHover ? prev : nextHover));
          e.currentTarget.style.cursor = hit ? 'pointer' : 'grab';
        }}
        onPointerUp={(e) => {
          isDraggingRef.current = false;
          try {
            e.currentTarget.releasePointerCapture(e.pointerId);
          } catch {
            // ignore
          }
          if (!didDragRef.current) {
            const world = toWorld(e.clientX, e.clientY);
            const hit = hitTestComparison2D(layout, world.x, world.y);
            if (hit?.kind === 'node') {
              onSelectEdge(null);
              onSelectNode(hit.node);
            } else if (hit?.kind === 'edge') {
              onSelectNode(null);
              onSelectEdge(hit.edge);
            } else {
              onSelectNode(null);
              onSelectEdge(null);
            }
          }
        }}
        onPointerCancel={() => {
          isDraggingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && (selectedNodeId || selectedEdgeId)) {
            e.preventDefault();
            e.stopPropagation();
            onSelectNode(null);
            onSelectEdge(null);
          }
        }}
      />
    </div>
  );
};

function roundRect2D(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
