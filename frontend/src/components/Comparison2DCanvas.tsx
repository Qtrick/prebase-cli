import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Comparison2DAreaHub,
  Comparison2DEdge,
  Comparison2DLayout,
  Comparison2DNode,
  formatLineStatsLabel,
  projectComparisonPaint,
} from '../utils/comparison2DLayout';
import {
  buildSafeTransitionStartViewport,
  GRAPH_MOTION_TIMINGS,
  interpolateViewport2D,
  isDocumentMotionEnabled,
  useDocumentMotionEnabled,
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
import {
  buildAreaFocusTransitionPlan,
  buildPresentedAreaScene,
  sampleAreaFocusTransition,
  type AreaFocusTransitionPlan,
  type PresentedAreaScene,
  type PresentedMark,
} from '../graphs/relationship/areaFocusTransition';
import {
  pickEdgeAtScreenPoint,
  pickGlyphAtScreenPoint,
  type PickableEdge,
  type PickableGlyph,
} from '../graphs/relationship/graphPicking';

interface Comparison2DCanvasProps {
  layout: Comparison2DLayout;
  revisionKey?: string;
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
  revisionKey = 'comparison-default',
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
  const paintedLayoutRef = useRef<{
    source: Comparison2DLayout;
    vp: { x: number; y: number; k: number };
    pickableNodes: PickableGlyph[];
    pickableHubs: PickableGlyph[];
    pickableEdges: PickableEdge[];
    nodeById: Map<string, PresentedMark<Comparison2DNode>>;
    hubById: Map<string, PresentedMark<Comparison2DAreaHub>>;
    edgeById: Map<string, Comparison2DEdge>;
  } | null>(null);
  const fitZoomRef = useRef<number>(1);
  const hasFittedRef = useRef(false);
  const prevFocusedAreaRef = useRef<string | null>(layout.focusedAreaId);
  const prevRevisionKeyRef = useRef<string>(revisionKey);
  const frameGenRef = useRef(0);
  const rafIdRef = useRef<number | null>(null);
  const animRafRef = useRef<number | null>(null);
  const transitionRafRef = useRef<number | null>(null);
  const transitionGenRef = useRef(0);
  const lastPaintedSceneRef = useRef<PresentedAreaScene<
    Comparison2DAreaHub,
    Comparison2DNode,
    Comparison2DEdge
  > | null>(null);
  const activeTransitionRef = useRef<{
    plan: AreaFocusTransitionPlan<Comparison2DAreaHub, Comparison2DNode, Comparison2DEdge>;
    startTime: number;
    durationMs: number;
    generation: number;
  } | null>(null);
  const presentedFrameRef = useRef<Record<string, unknown> | null>(null);
  const documentMotionEnabled = useDocumentMotionEnabled();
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

  const cancelTransition = useCallback(() => {
    if (transitionRafRef.current !== null) {
      cancelAnimationFrame(transitionRafRef.current);
      transitionRafRef.current = null;
    }
    activeTransitionRef.current = null;
  }, []);

  const cancelAnimation = useCallback(() => {
    if (animRafRef.current !== null) {
      cancelAnimationFrame(animRafRef.current);
      animRafRef.current = null;
    }
  }, []);

  const requestDraw = useCallback(() => {
    if (!isVisibleRef.current) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (rafIdRef.current !== null || transitionRafRef.current !== null) return;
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
    (immediate = false) => {
      cancelTransition();
      const target = computeTargetViewport();
      animateToViewport(target, immediate);
    },
    [animateToViewport, cancelTransition, computeTargetViewport]
  );
  const computeTargetViewportRef = useRef(computeTargetViewport);
  computeTargetViewportRef.current = computeTargetViewport;

  const buildComparisonTargetScene = useCallback(
    (
      targetVp: { x: number; y: number; k: number },
      cssWidth: number,
      cssHeight: number
    ): PresentedAreaScene<Comparison2DAreaHub, Comparison2DNode, Comparison2DEdge> => {
      const targetFiles = layout.appearance === 'compact' ? [] : layout.nodes;
      const targetEdges =
        layout.appearance === 'compact'
          ? layout.edges.filter((e) => e.kind === 'area_aggregate')
          : layout.edges;
      return buildPresentedAreaScene<Comparison2DAreaHub, Comparison2DNode, Comparison2DEdge>({
        revisionKey,
        scopeKey: `${layout.focusedAreaId ?? '__all__'}:${layout.appearance}`,
        appearance: layout.appearance,
        cssWidth,
        cssHeight,
        viewport: targetVp,
        minHubScreenRadius: 13,
        minDotScreenRadius: 4.5,
        hubs: layout.areas.map((a) => ({
          id: a.id,
          areaId: a.areaId,
          title: a.title,
          cx: a.cx,
          cy: a.cy,
          radius: a.radius,
          isFocused: a.isFocused,
          isExternalContext: a.isExternalContext,
          totalCount: a.totalCount,
          visibleCount: a.visibleNodeCount,
          collapsedCount: a.collapsedCount,
          meta: a,
        })),
        files: targetFiles.map((n) => ({
          id: n.id,
          areaId: n.areaId,
          label: n.label,
          cx: n.cx,
          cy: n.cy,
          radius: n.radius,
          width: n.width,
          height: n.height,
          dotMode: targetVp.k < 0.62,
          meta: n,
        })),
        edges: targetEdges.map((e) => ({
          id: e.id,
          kind: e.kind,
          sourceId: e.sourceId,
          targetId: e.targetId,
          sourceAreaId: e.sourceAreaId,
          targetAreaId: e.targetAreaId,
          count: e.count,
          isBidirectional: e.isBidirectional,
          meta: e,
        })),
      });
    },
    [layout, revisionKey]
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
      viewportRef.current = computeTargetViewport();
      hasFittedRef.current = true;
    }

    const isLight = theme === 'light';
    const vp = viewportRef.current;
    frameGenRef.current += 1;

    detailRef.current =
      chooseDetailLevel(vp.k, detailRef.current ? 'detail' : 'overview') === 'detail';

    let scene: PresentedAreaScene<Comparison2DAreaHub, Comparison2DNode, Comparison2DEdge>;
    let activePlan: AreaFocusTransitionPlan<
      Comparison2DAreaHub,
      Comparison2DNode,
      Comparison2DEdge
    > | null = null;
    let activeTransitionGen = transitionGenRef.current;

    const activeTr = activeTransitionRef.current;
    if (activeTr) {
      if (!isDocumentMotionEnabled() || document.hidden) {
        activeTransitionRef.current = null;
        if (transitionRafRef.current !== null) {
          cancelAnimationFrame(transitionRafRef.current);
          transitionRafRef.current = null;
        }
        scene = buildComparisonTargetScene(vp, live.cssWidth, live.cssHeight);
      } else {
        const rawP = Math.min(
          1,
          Math.max(0, (performance.now() - activeTr.startTime) / activeTr.durationMs)
        );
        scene = sampleAreaFocusTransition(activeTr.plan, rawP, vp);
        activePlan = activeTr.plan;
        activeTransitionGen = activeTr.generation;
        if (rawP >= 1) {
          activeTransitionRef.current = null;
          if (transitionRafRef.current !== null) {
            cancelAnimationFrame(transitionRafRef.current);
            transitionRafRef.current = null;
          }
          // Rebuild target scene from current props/state so mid-flight filter/selection updates land cleanly.
          scene = buildComparisonTargetScene(vp, live.cssWidth, live.cssHeight);
        }
      }
    } else {
      scene = buildComparisonTargetScene(vp, live.cssWidth, live.cssHeight);
    }

    lastPaintedSceneRef.current = scene;

    const showFileLabels = vp.k >= 0.54 || Boolean(layout.focusedAreaId);
    const hoveredNodeId = hoveredTarget?.kind === 'node' ? hoveredTarget.id : null;
    const hoveredEdgeId = hoveredTarget?.kind === 'edge' ? hoveredTarget.id : null;
    const hoveredAreaId = hoveredTarget?.kind === 'area' ? hoveredTarget.id : null;

    const visibleFileMarks: PresentedMark<Comparison2DNode>[] = [];
    const visibleFileIds = new Set<string>();
    if (layout.appearance === 'detailed') {
      for (const mark of scene.files.values()) {
        if (mark.alpha <= 0.01) continue;
        const sw =
          mark.shape.kind === 'circle'
            ? Math.max(8, mark.shape.radiusPx * 2)
            : Math.max(8, mark.shape.widthPx);
        const sh =
          mark.shape.kind === 'circle'
            ? Math.max(8, mark.shape.radiusPx * 2)
            : Math.max(8, mark.shape.heightPx);
        if (
          mark.sx + sw / 2 < 0 ||
          mark.sy + sh / 2 < 0 ||
          mark.sx - sw / 2 > live.cssWidth ||
          mark.sy - sh / 2 > live.cssHeight
        ) {
          continue;
        }
        visibleFileMarks.push(mark);
        visibleFileIds.add(mark.id);
      }
    }

    const screenScale = Math.max(0.55, vp.k);
    const arrowScale = Math.max(0.6, vp.k);
    const pickableEdges: PickableEdge[] = [];
    const edgeById = new Map<string, Comparison2DEdge>();
    const presentedEdgesDiag: Array<Record<string, unknown>> = [];

    // 1. Dependency edges behind hubs & spokes
    for (const edge of scene.edges.values()) {
      if (edge.kind === 'membership' || edge.alpha <= 0.01) continue;
      if (
        edge.kind === 'file' &&
        !visibleFileIds.has(edge.sourceId) &&
        !visibleFileIds.has(edge.targetId)
      ) {
        continue;
      }
      const compEdge = edge.meta;
      const edgeStatus = compEdge?.status ?? 'context';
      const uncertain = Boolean(compEdge?.uncertain);
      const isEdgeSel = selectedEdgeId === edge.id;
      const isEdgeHov = hoveredEdgeId === edge.id;
      const isIncidentToSel =
        selectedNodeId !== null &&
        (edge.sourceId === selectedNodeId || edge.targetId === selectedNodeId);
      const col =
        isEdgeSel || isEdgeHov
          ? isLight
            ? '#4f46e5'
            : '#818cf8'
          : edgeColor(edgeStatus, isLight);

      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      const baseWidth =
        edge.kind === 'area_aggregate'
          ? Math.min(2.8, 1.3 + Math.log2(edge.count + 1) * 0.45)
          : 1.3;
      ctx.lineWidth =
        ((isEdgeSel || isEdgeHov ? baseWidth + 1.1 : baseWidth) / screenScale) * vp.k;
      const baseAlpha =
        isEdgeSel || isEdgeHov || isIncidentToSel
          ? 0.96
          : edge.kind === 'area_aggregate'
            ? 0.62
            : 0.72;
      ctx.globalAlpha = baseAlpha * edge.alpha;
      if (uncertain || edgeStatus === 'removed') {
        const dashScale = vp.k / Math.max(0.6, vp.k);
        ctx.setLineDash([5 * dashScale, 4 * dashScale]);
      }

      ctx.beginPath();
      ctx.moveTo(edge.q0x, edge.q0y);
      ctx.quadraticCurveTo(edge.q1x, edge.q1y, edge.q2x, edge.q2y);
      ctx.stroke();
      ctx.setLineDash([]);

      if (edge.hasArrow) {
        const headLen = ((edge.kind === 'area_aggregate' ? 8 : 6.5) / arrowScale) * vp.k;
        const clampedHeadLen = Math.min(
          headLen,
          Math.max(4, Math.hypot(edge.q2x - edge.q0x, edge.q2y - edge.q0y) * 0.65)
        );
        ctx.beginPath();
        ctx.moveTo(edge.q2x, edge.q2y);
        ctx.lineTo(
          edge.q2x - clampedHeadLen * Math.cos(edge.arrowAngle - Math.PI / 6),
          edge.q2y - clampedHeadLen * Math.sin(edge.arrowAngle - Math.PI / 6)
        );
        ctx.lineTo(
          edge.q2x - clampedHeadLen * Math.cos(edge.arrowAngle + Math.PI / 6),
          edge.q2y - clampedHeadLen * Math.sin(edge.arrowAngle + Math.PI / 6)
        );
        ctx.closePath();
        ctx.fill();
      }

      if (edge.kind === 'area_aggregate' && edge.pickable && (isEdgeSel || isEdgeHov)) {
        const lx = (edge.q0x + 2 * edge.q1x + edge.q2x) / 4;
        const ly = (edge.q0y + 2 * edge.q1y + edge.q2y) / 4;
        ctx.save();
        ctx.translate(lx, ly);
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

      if (edge.pickable && compEdge) {
        pickableEdges.push({ id: edge.id, points: edge.points });
        edgeById.set(edge.id, compEdge);
      }
      presentedEdgesDiag.push({
        id: edge.id,
        kind: edge.kind,
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        sourceAreaId: edge.sourceAreaId,
        targetAreaId: edge.targetAreaId,
        classKind: edge.classKind,
        trimStart: edge.trimStart,
        trimEnd: edge.trimEnd,
        alpha: edge.alpha,
        hasArrow: edge.hasArrow,
        arrowAngle: edge.arrowAngle,
        pickable: edge.pickable,
        points: edge.points,
      });
    }

    // 2. Subordinate membership spokes (hub -> file)
    for (const edge of scene.edges.values()) {
      if (edge.kind !== 'membership' || edge.alpha <= 0.01) continue;
      if (!visibleFileIds.has(edge.targetId)) continue;
      ctx.save();
      ctx.strokeStyle = isLight ? 'rgba(100, 116, 139, 0.28)' : 'rgba(148, 163, 184, 0.24)';
      ctx.globalAlpha = edge.alpha;
      ctx.lineWidth = (1 / arrowScale) * vp.k;
      ctx.beginPath();
      ctx.moveTo(edge.q0x, edge.q0y);
      ctx.lineTo(edge.q2x, edge.q2y);
      ctx.stroke();
      ctx.restore();
    }

    // 3. Area Hub Nodes
    const pickableHubs: PickableGlyph[] = [];
    const hubById = new Map<string, PresentedMark<Comparison2DAreaHub>>();
    const presentedHubsDiag: Array<Record<string, unknown>> = [];
    const hubList = Array.from(scene.hubs.values());
    hubList.sort((a, b) => (a.phase === 'exiting' ? 0 : 1) - (b.phase === 'exiting' ? 0 : 1));

    for (let hIdx = 0; hIdx < hubList.length; hIdx++) {
      const hubMark = hubList[hIdx];
      if (hubMark.alpha <= 0.01 || !hubMark.meta) continue;
      const hub = hubMark.meta;
      const radiusCss = hubMark.shape.kind === 'circle' ? hubMark.shape.radiusPx : hub.radius * vp.k;
      const isExiting = hubMark.phase === 'exiting';
      const isAreaHovered =
        !isExiting && !hub.isFocused && hubMark.pickable && hoveredAreaId === hub.areaId;
      const dominantStatusColor =
        hub.addedCount > 0 && hub.removedCount === 0 && hub.modifiedCount === 0
          ? statusColor('Added', isLight)
          : hub.removedCount > 0 && hub.addedCount === 0 && hub.modifiedCount === 0
            ? statusColor('Removed', isLight)
            : hub.changedCount > 0
              ? isLight
                ? '#4f46e5'
                : '#818cf8'
              : isLight
                ? '#64748b'
                : '#94a3b8';

      if (hubMark.pickable) {
        pickableHubs.push({
          id: hub.areaId,
          shape: 'circle',
          sx: hubMark.sx,
          sy: hubMark.sy,
          rx: radiusCss,
          ry: radiusCss,
          order: hIdx,
        });
        hubById.set(hub.areaId, hubMark);
      }

      ctx.save();
      ctx.globalAlpha = hubMark.alpha;

      if (!isExiting && (hub.isFocused || isAreaHovered)) {
        ctx.beginPath();
        ctx.arc(hubMark.sx, hubMark.sy, radiusCss + 5 * vp.k, 0, Math.PI * 2);
        ctx.strokeStyle = isLight ? 'rgba(79, 70, 229, 0.45)' : 'rgba(129, 140, 248, 0.45)';
        ctx.lineWidth = (2 / arrowScale) * vp.k;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(hubMark.sx, hubMark.sy, radiusCss, 0, Math.PI * 2);
      ctx.fillStyle = !isExiting && hub.isFocused
        ? isLight
          ? '#eef2ff'
          : '#1e2b4d'
        : isAreaHovered
          ? isLight
            ? '#e0e7ff'
            : '#233154'
          : hub.isExternalContext
            ? isLight
              ? '#f1f5f9'
              : '#141d31'
            : isLight
              ? '#ffffff'
              : '#111a2e';
      ctx.fill();
      ctx.strokeStyle = dominantStatusColor;
      ctx.lineWidth = ((!isExiting && hub.isFocused) || isAreaHovered ? 2.4 : 1.8) * (vp.k / Math.max(0.6, vp.k));
      ctx.stroke();

      const innerScale = radiusCss / Math.max(1, hub.radius);
      ctx.save();
      ctx.translate(hubMark.sx, hubMark.sy);
      ctx.scale(innerScale, innerScale);
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(hub.changedCount || hub.totalCount), 0, 0);

      if (hub.collapsedCount > 0) {
        const badgeText = `+${hub.collapsedCount}`;
        ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        const bw = Math.max(20, ctx.measureText(badgeText).width + 8);
        const bx = hub.radius * 0.65;
        const by = -hub.radius * 0.78;
        ctx.fillStyle = isLight ? '#eef2ff' : '#1e293b';
        ctx.strokeStyle = isLight ? '#a5b4fc' : '#475569';
        ctx.lineWidth = 1;
        roundRect2D(ctx, bx - bw / 2, by - 8, bw, 16, 8);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isLight ? '#4338ca' : '#c7d2fe';
        ctx.fillText(badgeText, bx, by);
      }
      ctx.restore();

      const lblScale = Math.max(vp.k, 12 / 11.5);
      ctx.save();
      ctx.translate(hubMark.sx, hubMark.sy + radiusCss + 6 * Math.max(0.85, vp.k));
      ctx.scale(lblScale, lblScale);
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

      presentedHubsDiag.push({
        id: hubMark.id,
        areaId: hub.areaId,
        title: hub.title,
        phase: hubMark.phase,
        alpha: hubMark.alpha,
        sx: hubMark.sx,
        sy: hubMark.sy,
        radiusPx: radiusCss,
        pickable: hubMark.pickable,
        isFocused: hub.isFocused,
      });
    }

    // 4. File Satellite Nodes
    const pickableNodes: PickableGlyph[] = [];
    const nodeById = new Map<string, PresentedMark<Comparison2DNode>>();
    const presentedNodesDiag: Array<Record<string, unknown>> = [];

    for (let nIdx = 0; nIdx < visibleFileMarks.length; nIdx++) {
      const fMark = visibleFileMarks[nIdx];
      const item = fMark.meta;
      if (!item) continue;
      const isExiting = fMark.phase === 'exiting';
      const isSel = !isExiting && selectedNodeId === item.id;
      const isHov = fMark.pickable && hoveredNodeId === item.id;
      const col = statusColor(item.status, isLight);
      const glyph = statusGlyph(item.status);
      const stats = showLineChanges ? formatLineStatsLabel(item.entry) : null;

      ctx.save();
      ctx.globalAlpha = fMark.alpha;

      if (fMark.shape.kind === 'circle') {
        const dotR = fMark.shape.radiusPx;
        const unitScale = dotR / Math.max(1, item.radius);
        if (fMark.pickable) {
          pickableNodes.push({
            id: item.id,
            shape: 'circle',
            sx: fMark.sx,
            sy: fMark.sy,
            rx: dotR,
            ry: dotR,
            order: nIdx,
          });
          nodeById.set(item.id, fMark);
        }
        ctx.save();
        ctx.translate(fMark.sx, fMark.sy);
        ctx.scale(unitScale, unitScale);
        if (isSel || isHov) {
          ctx.beginPath();
          ctx.arc(0, 0, item.radius + 4, 0, Math.PI * 2);
          ctx.strokeStyle = isSel
            ? isLight
              ? '#4f46e5'
              : '#818cf8'
            : isLight
              ? 'rgba(79,70,229,0.4)'
              : 'rgba(129,140,248,0.4)';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(0, 0, item.radius, 0, Math.PI * 2);
        ctx.fillStyle = isSel
          ? isLight
            ? '#e0e7ff'
            : '#1e2b4d'
          : isHov
            ? isLight
              ? '#f8fafc'
              : '#1b2640'
            : isLight
              ? '#ffffff'
              : '#0f172a';
        ctx.fill();
        ctx.save();
        ctx.globalAlpha = fMark.alpha * 0.22;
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
        ctx.fillText(glyph, 0, 0.5);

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
          ctx.fillText(label, 0, item.radius + 4);
        }
        if (stats && stats.kind !== 'none' && (showFileLabels || isSel || isHov)) {
          const topY = -item.radius - 12;
          ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.textBaseline = 'middle';
          if (stats.kind === 'counts' && stats.additions !== null && stats.deletions !== null) {
            const addText = `+${stats.additions}`;
            const delText = `−${stats.deletions}`;
            const addW = ctx.measureText(addText).width;
            const delW = ctx.measureText(delText).width;
            const gap = 5;
            const startX = -(addW + gap + delW) / 2;
            ctx.textAlign = 'left';
            ctx.fillStyle = isLight ? '#15803d' : '#34d399';
            ctx.fillText(addText, startX, topY);
            ctx.fillStyle = isLight ? '#b91c1c' : '#f87171';
            ctx.fillText(delText, startX + addW + gap, topY);
          } else {
            ctx.textAlign = 'center';
            ctx.fillStyle = isLight ? '#64748b' : '#94a3b8';
            ctx.fillText(stats.text, 0, topY);
          }
        }
        ctx.restore();
      } else {
        const { widthPx, heightPx, cornerRadiusPx } = fMark.shape;
        const unitScale = widthPx / Math.max(1, item.width);
        if (fMark.pickable) {
          pickableNodes.push({
            id: item.id,
            shape: 'rect',
            sx: fMark.sx,
            sy: fMark.sy,
            rx: widthPx / 2,
            ry: heightPx / 2,
            order: nIdx,
          });
          nodeById.set(item.id, fMark);
        }
        ctx.save();
        ctx.translate(fMark.sx, fMark.sy);
        ctx.scale(unitScale, unitScale);
        const rx = -item.width / 2;
        const ry = -item.height / 2;
        ctx.fillStyle = isSel
          ? isLight
            ? '#e0e7ff'
            : '#1e2b4d'
          : isHov
            ? isLight
              ? '#f8fafc'
              : '#19243d'
            : isLight
              ? '#ffffff'
              : '#0f172a';
        ctx.strokeStyle = isSel
          ? isLight
            ? '#4f46e5'
            : '#818cf8'
          : isHov
            ? col
            : isLight
              ? '#cbd5e1'
              : '#2a3752';
        ctx.lineWidth = isSel ? 2 : 1;
        if (item.status === 'Removed') {
          ctx.setLineDash([4, 2]);
        }
        roundRect2D(ctx, rx, ry, item.width, item.height, cornerRadiusPx / Math.max(0.01, unitScale));
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = col;
        roundRect2D(ctx, rx + 2, ry + 4, 4, item.height - 8, 2);
        ctx.fill();

        ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(glyph, rx + 15, 0);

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
          ctx.fillText(label, rx + 24, -6);

          ctx.font = '400 11px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillStyle = isLight ? '#64748b' : '#94a3b8';
          const sub = fitTextMiddle(
            item.status,
            item.width - 32,
            (s: string) => ctx.measureText(s).width,
            ctx.font
          );
          ctx.fillText(sub, rx + 24, 9);
        }
        if (stats && stats.kind !== 'none' && (showFileLabels || isSel || isHov)) {
          const topY = ry - 11;
          ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.textBaseline = 'middle';
          if (stats.kind === 'counts' && stats.additions !== null && stats.deletions !== null) {
            const addText = `+${stats.additions}`;
            const delText = `−${stats.deletions}`;
            const addW = ctx.measureText(addText).width;
            const delW = ctx.measureText(delText).width;
            const gap = 5;
            const startX = -(addW + gap + delW) / 2;
            ctx.textAlign = 'left';
            ctx.fillStyle = isLight ? '#15803d' : '#34d399';
            ctx.fillText(addText, startX, topY);
            ctx.fillStyle = isLight ? '#b91c1c' : '#f87171';
            ctx.fillText(delText, startX + addW + gap, topY);
          } else {
            ctx.textAlign = 'center';
            ctx.fillStyle = isLight ? '#64748b' : '#94a3b8';
            ctx.fillText(stats.text, 0, topY);
          }
        }
        ctx.restore();
      }

      ctx.restore();

      presentedNodesDiag.push({
        id: item.id,
        areaId: item.areaId,
        label: item.label,
        phase: fMark.phase,
        alpha: fMark.alpha,
        sx: fMark.sx,
        sy: fMark.sy,
        pickable: fMark.pickable,
      });
    }

    const isAnimating =
      activeTransitionRef.current !== null || animRafRef.current !== null;

    presentedFrameRef.current = {
      frameGeneration: frameGenRef.current,
      transitionGeneration: activeTransitionGen,
      fromScopeKey: activePlan ? activePlan.fromScopeKey : scene.scopeKey,
      toScopeKey: scene.scopeKey,
      appearance: layout.appearance,
      phase: isAnimating ? 'animating' : 'settled',
      progress: scene.progress,
      cssWidth: live.cssWidth,
      cssHeight: live.cssHeight,
      dpr: live.dpr,
      viewport: { ...vp },
      finalViewport: activePlan ? { ...activePlan.targetViewport } : { ...vp },
      logicalTargetHubIds: scene.logicalTargetHubIds,
      logicalTargetFileIds: scene.logicalTargetFileIds,
      hubs: presentedHubsDiag,
      nodes: presentedNodesDiag,
      edges: presentedEdgesDiag,
    };

    paintedLayoutRef.current = {
      source: layout,
      vp: { ...vp },
      pickableNodes,
      pickableHubs,
      pickableEdges,
      nodeById,
      hubById,
      edgeById,
    };
  }, [
    buildComparisonTargetScene,
    computeTargetViewport,
    hoveredTarget,
    layout,
    selectedEdgeId,
    selectedNodeId,
    showLineChanges,
    theme,
  ]);

  drawRef.current = drawFrame;

  const startRearrangeTransition = useCallback(
    (
      sourceScene: PresentedAreaScene<Comparison2DAreaHub, Comparison2DNode, Comparison2DEdge>,
      targetVp: { x: number; y: number; k: number }
    ) => {
      cancelAnimation();
      cancelTransition();
      const m = metricsRef.current;
      if (!m.valid || !isDocumentMotionEnabled() || !isVisibleRef.current || document.hidden) {
        viewportRef.current = targetVp;
        hasFittedRef.current = true;
        requestDraw();
        return;
      }
      const targetScene = buildComparisonTargetScene(targetVp, m.cssWidth, m.cssHeight);
      const gen = ++transitionGenRef.current;
      const plan = buildAreaFocusTransitionPlan({
        transitionGeneration: gen,
        sourceScene,
        targetScene,
      });
      viewportRef.current = targetVp;
      hasFittedRef.current = true;
      activeTransitionRef.current = {
        plan,
        startTime: performance.now(),
        durationMs: GRAPH_MOTION_TIMINGS.areaRearrangeMs,
        generation: gen,
      };
      drawRef.current();
      const step = () => {
        const cur = activeTransitionRef.current;
        if (!cur || cur.generation !== gen) {
          transitionRafRef.current = null;
          return;
        }
        if (!isVisibleRef.current || document.hidden || !isDocumentMotionEnabled()) {
          activeTransitionRef.current = null;
          transitionRafRef.current = null;
          if (isVisibleRef.current && !document.hidden) {
            drawRef.current();
          }
          return;
        }
        drawRef.current();
        if (activeTransitionRef.current && activeTransitionRef.current.generation === gen) {
          transitionRafRef.current = requestAnimationFrame(step);
        } else {
          transitionRafRef.current = null;
        }
      };
      if (activeTransitionRef.current && activeTransitionRef.current.generation === gen) {
        transitionRafRef.current = requestAnimationFrame(step);
      }
    },
    [buildComparisonTargetScene, cancelAnimation, cancelTransition, requestDraw]
  );

  const startRearrangeTransitionRef = useRef(startRearrangeTransition);
  startRearrangeTransitionRef.current = startRearrangeTransition;

  // ResizeObserver & DPR sync
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measureAndDraw = () => {
      const next = measureCanvasFrameMetrics(container);
      if (next.valid) {
        const prevValid = metricsRef.current.valid;
        const sizeChanged =
          prevValid &&
          (Math.abs(next.cssWidth - metricsRef.current.cssWidth) > 0.5 ||
            Math.abs(next.cssHeight - metricsRef.current.cssHeight) > 0.5);
        metricsRef.current = next;
        if (!prevValid || !hasFittedRef.current) {
          viewportRef.current = computeTargetViewportRef.current();
          hasFittedRef.current = true;
        } else if (sizeChanged && activeTransitionRef.current && lastPaintedSceneRef.current) {
          startRearrangeTransitionRef.current(
            lastPaintedSceneRef.current,
            computeTargetViewportRef.current()
          );
          return;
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
        cancelTransition();
      } else {
        requestDraw();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      cancelAnimation();
      cancelTransition();
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [cancelAnimation, cancelTransition, requestDraw]);

  useEffect(() => {
    if (!documentMotionEnabled && activeTransitionRef.current) {
      cancelTransition();
      requestDraw();
    }
  }, [documentMotionEnabled, cancelTransition, requestDraw]);

  useEffect(() => {
    if (!isVisible && activeTransitionRef.current) {
      cancelTransition();
    }
  }, [isVisible, cancelTransition]);

  const prevAppearanceRef = useRef(layout.appearance);
  // Continuity-preserving rearrangement on area focus or appearance changes;
  // revision switches invalidate all ghosts cleanly.
  useLayoutEffect(() => {
    if (prevRevisionKeyRef.current !== revisionKey) {
      prevRevisionKeyRef.current = revisionKey;
      prevFocusedAreaRef.current = layout.focusedAreaId;
      prevAppearanceRef.current = layout.appearance;
      cancelTransition();
      lastPaintedSceneRef.current = null;
      fitToBounds(true);
      return;
    }

    const focusedAreaChanged = prevFocusedAreaRef.current !== layout.focusedAreaId;
    const appearanceChanged = prevAppearanceRef.current !== layout.appearance;
    prevFocusedAreaRef.current = layout.focusedAreaId;
    prevAppearanceRef.current = layout.appearance;
    if (focusedAreaChanged || appearanceChanged) {
      const targetVp = computeTargetViewport();
      const priorScene = lastPaintedSceneRef.current;
      if (
        focusedAreaChanged &&
        priorScene &&
        priorScene.revisionKey === revisionKey &&
        isDocumentMotionEnabled() &&
        isVisibleRef.current &&
        !document.hidden &&
        metricsRef.current.valid
      ) {
        startRearrangeTransition(priorScene, targetVp);
      } else if (
        appearanceChanged &&
        isDocumentMotionEnabled() &&
        isVisibleRef.current &&
        !document.hidden &&
        metricsRef.current.valid
      ) {
        cancelTransition();
        const m = metricsRef.current;
        animateToViewport(targetVp, false, {
          startPose: buildSafeTransitionStartViewport(targetVp, m.cssWidth, m.cssHeight, 0.88),
          durationMs: GRAPH_MOTION_TIMINGS.modeTransitionMs,
        });
      } else {
        fitToBounds(true);
      }
    } else {
      requestDraw();
    }
  }, [
    revisionKey,
    layout,
    selectedNodeId,
    selectedEdgeId,
    showLineChanges,
    theme,
    isVisible,
    cancelTransition,
    computeTargetViewport,
    fitToBounds,
    requestDraw,
    startRearrangeTransition,
  ]);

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

  const lastZoomInTriggerRef = useRef(zoomInTrigger);
  useEffect(() => {
    if (zoomInTrigger > 0 && zoomInTrigger !== lastZoomInTriggerRef.current) {
      lastZoomInTriggerRef.current = zoomInTrigger;
      applyZoomFactor(1.14);
    }
  }, [zoomInTrigger, applyZoomFactor]);

  const lastZoomOutTriggerRef = useRef(zoomOutTrigger);
  useEffect(() => {
    if (zoomOutTrigger > 0 && zoomOutTrigger !== lastZoomOutTriggerRef.current) {
      lastZoomOutTriggerRef.current = zoomOutTrigger;
      applyZoomFactor(1 / 1.14);
    }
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
          transitionRafRef.current === null && activeTransitionRef.current === null &&
          frame.vp.x === vp.x && frame.vp.y === vp.y && frame.vp.k === vp.k ? frame : null;
      };
      const readyPainted = () => {
        const frame = ready();
        if (!frame) return null;
        const m = metricsRef.current;
        const w = m.valid ? m.cssWidth : 480;
        const h = m.valid ? m.cssHeight : 360;
        return projectComparisonPaint(layout, frame.vp, w, h, detailRef.current);
      };
      (window as unknown as Record<string, unknown>).__prebaseHistoryCompare2DDebug = {
        getFrameGeneration: () => frameGenRef.current,
        getViewport: () => ({ ...viewportRef.current }),
        getPresentedFrame: () =>
          presentedFrameRef.current ? structuredClone(presentedFrameRef.current) : null,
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
          (readyPainted()?.areas ?? []).map((a) => ({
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
          (readyPainted()?.edges ?? [])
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
          return (readyPainted()?.nodes ?? []).map((n) => ({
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
          const nodePick = pickGlyphAtScreenPoint(sx, sy, painted.pickableNodes, 6);
          const pickedNode = nodePick ? painted.nodeById.get(nodePick.id) : undefined;
          const hubPick = !pickedNode ? pickGlyphAtScreenPoint(sx, sy, painted.pickableHubs, 6) : null;
          const pickedHub = hubPick ? painted.hubById.get(hubPick.id) : undefined;
          const edgePick = !pickedNode && !pickedHub ? pickEdgeAtScreenPoint(sx, sy, painted.pickableEdges, 7) : null;
          const pickedEdge = edgePick ? painted.edgeById.get(edgePick.id) : undefined;

          const next =
            pickedNode && pickedNode.meta
              ? { kind: 'node' as const, id: pickedNode.meta.id }
              : pickedHub && pickedHub.meta && !pickedHub.meta.isFocused
                ? { kind: 'area' as const, id: pickedHub.meta.areaId }
                : pickedEdge
                  ? { kind: 'edge' as const, id: pickedEdge.id }
                  : null;
          setHoveredTarget((prev) =>
            prev?.kind === next?.kind && prev?.id === next?.id ? prev : next
          );
          if (pickedNode && pickedNode.meta) {
            const node = pickedNode.meta;
            const renameFrom = node.entry?.old_path;
            const statusText = renameFrom ? `${node.status} (from ${renameFrom})` : String(node.status);
            setHoverTooltip({
              id: node.id,
              kind: 'node',
              screenX: pickedNode.sx,
              screenY: pickedNode.sy,
              radiusX: pickedNode.shape.kind === 'circle' ? pickedNode.shape.radiusPx : pickedNode.shape.widthPx / 2,
              radiusY: pickedNode.shape.kind === 'circle' ? pickedNode.shape.radiusPx : pickedNode.shape.heightPx / 2,
              title: node.label,
              subtitle: node.entry?.path ?? node.areaId,
              meta: statusText,
              accentColor: getAreaColor(node.areaId, theme),
            });
          } else if (pickedHub && pickedHub.meta && !pickedHub.meta.isFocused) {
            const area = pickedHub.meta;
            setHoverTooltip({
              id: area.areaId,
              kind: 'area',
              screenX: pickedHub.sx,
              screenY: pickedHub.sy,
              radiusX: pickedHub.shape.kind === 'circle' ? pickedHub.shape.radiusPx : area.radius,
              radiusY: pickedHub.shape.kind === 'circle' ? pickedHub.shape.radiusPx : area.radius,
              title: area.title,
              subtitle: area.areaId !== area.title ? area.areaId : undefined,
              meta: `${area.totalCount} files`,
              accentColor: getAreaColor(area.areaId, theme),
            });
          } else if (pickedEdge) {
            setHoverTooltip({
              id: pickedEdge.id,
              kind: 'edge',
              screenX: sx,
              screenY: sy,
              radiusX: 6,
              radiusY: 6,
              title: `${pickedEdge.sourceAreaId} → ${pickedEdge.targetAreaId}`,
              meta: `${pickedEdge.status} · ${pickedEdge.count} ${pickedEdge.count === 1 ? 'relation' : 'relations'}`,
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
            const sx = e.clientX - rect.left;
            const sy = e.clientY - rect.top;
            const nodePick = pickGlyphAtScreenPoint(sx, sy, painted.pickableNodes, 6);
            const pickedNode = nodePick ? painted.nodeById.get(nodePick.id) : undefined;
            if (pickedNode && pickedNode.meta) {
              onSelectNode(pickedNode.meta);
              return;
            }
            const hubPick = pickGlyphAtScreenPoint(sx, sy, painted.pickableHubs, 6);
            const pickedHub = hubPick ? painted.hubById.get(hubPick.id) : undefined;
            if (pickedHub && pickedHub.meta && !pickedHub.meta.isFocused && onFocusArea) {
              onSelectNode(null);
              onSelectEdge(null);
              onFocusArea(pickedHub.meta.areaId);
              return;
            }
            const edgePick = pickEdgeAtScreenPoint(sx, sy, painted.pickableEdges, 7);
            const pickedEdge = edgePick ? painted.edgeById.get(edgePick.id) : undefined;
            if (pickedEdge) {
              onSelectEdge(pickedEdge);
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
