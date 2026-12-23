import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DependencyEdge, FileNode, GraphSnapshot } from '../../types/graph';
import { deriveRepositoryStructure, DerivedRepositoryStructure, AreaEdge } from '../../utils/repositoryAreas';
import {
  ABS_MIN_FIT_ZOOM_2D,
  computeNormalizedWheelZoom,
  DEFAULT_MAX_ZOOM_2D,
  fitBoundsToViewport,
} from '../../utils/viewport2DMath';
import { getAreaColor } from '../network/fileTypeColors';
import { LanguageFilterType } from '../../utils/languageFilter';
import { fitTextMiddle } from '../../utils/textFitting';
import {
  CanvasFrameMetrics,
  measureCanvasFrameMetrics,
  syncCanvasBackingStore,
} from '../../utils/canvasFrameMetrics';
import { ArrowLeft, X } from 'lucide-react';
import { ProductSelect } from '../../components/ProductSelect';
import type { RelationshipNodeAppearance } from './relationshipTypes';
import {
  buildSafeTransitionStartViewport,
  GRAPH_MOTION_TIMINGS,
  interpolateViewport2D,
  isDocumentMotionEnabled,
} from '../../utils/motionPolicy';
import {
  buildNormal2DOverviewModel,
  type OverviewEdge,
  type OverviewFileNode,
  type OverviewHub,
} from './normal2DOverviewModel';
import { GraphHoverTooltip, type GraphHoverTooltipTarget } from './GraphHoverTooltip';
import {
  pickEdgeAtScreenPoint,
  pickGlyphAtScreenPoint,
  type PickableEdge,
  type PickableGlyph,
} from './graphPicking';

interface Normal2DOverviewProps {
  snapshot: GraphSnapshot;
  repoStructure?: DerivedRepositoryStructure | null;
  selectedNodeId: string | null;
  selectedAreaId: string | null;
  selectedEdgeId?: string | null;
  highlightedPathNodeIds?: ReadonlySet<string>;
  highlightedPathEdgeIds?: ReadonlySet<string>;
  focusedAreaId?: string | null;
  onFocusedAreaChange?: (areaId: string | null) => void;
  languageFilter: LanguageFilterType;
  nodeAppearance: RelationshipNodeAppearance;
  onNodeAppearanceChange?: (next: RelationshipNodeAppearance) => void;
  onSelectNode: (node: FileNode | null) => void;
  onSelectArea?: (areaId: string) => void;
  onSelectAreaEdge?: (edge: AreaEdge) => void;
  onSelectEdge?: (edge: DependencyEdge | null) => void;
  onRefocusNodeInRelationships?: (node: FileNode) => void;
  fitViewTrigger: number;
  resetViewTrigger: number;
  zoomInTrigger: number;
  zoomOutTrigger: number;
  theme: 'dark' | 'light';
  isVisible: boolean;
  onExit2D?: () => void;
}

// Hub, node, and edge interfaces are imported from ./normal2DOverviewModel.

function edgePoints(edge: OverviewEdge): Array<{x:number;y:number}> {
  const dx=edge.targetX-edge.sourceX, dy=edge.targetY-edge.sourceY;
  const len=Math.hypot(dx,dy)||1;
  const offset=edge.isBidirectional?Math.min(26,len*0.14):0;
  const cx=(edge.sourceX+edge.targetX)/2-dy/len*offset;
  const cy=(edge.sourceY+edge.targetY)/2+dx/len*offset;
  return Array.from({length:offset?17:2},(_,i)=>{
    const t=i/(offset?16:1), u=1-t;
    return {x:u*u*edge.sourceX+2*u*t*cx+t*t*edge.targetX,y:u*u*edge.sourceY+2*u*t*cy+t*t*edge.targetY};
  });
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

export const Normal2DOverview: React.FC<Normal2DOverviewProps> = ({
  snapshot,
  repoStructure,
  selectedNodeId,
  selectedAreaId,
  selectedEdgeId = null,
  highlightedPathNodeIds,
  highlightedPathEdgeIds,
  focusedAreaId: controlledFocusedAreaId,
  onFocusedAreaChange,
  languageFilter,
  nodeAppearance,
  onNodeAppearanceChange,
  onSelectNode,
  onSelectArea,
  onSelectAreaEdge,
  onSelectEdge,
  onRefocusNodeInRelationships,
  fitViewTrigger,
  resetViewTrigger,
  zoomInTrigger,
  zoomOutTrigger,
  theme,
  isVisible,
  onExit2D,
}) => {
  const [internalFocusedAreaId, setInternalFocusedAreaId] = useState<string | null>(null);
  const activeFocusedAreaId =
    controlledFocusedAreaId !== undefined ? controlledFocusedAreaId : internalFocusedAreaId;

  const setFocusedArea = useCallback(
    (areaId: string | null) => {
      if (controlledFocusedAreaId === undefined) {
        setInternalFocusedAreaId(areaId);
      }
      onFocusedAreaChange?.(areaId);
    },
    [controlledFocusedAreaId, onFocusedAreaChange]
  );

  const [links, setLinks] = useState<'auto' | 'focused' | 'all'>('auto');

  const detailRef = useRef(false);
  const paintedRef = useRef<{
    nodes: OverviewFileNode[];
    edges: OverviewEdge[];
    hubs: OverviewHub[];
    pickableNodes: PickableGlyph[];
    pickableHubs: PickableGlyph[];
    pickableEdges: PickableEdge[];
    nodeById: Map<string, OverviewFileNode>;
    hubById: Map<string, OverviewHub>;
    edgeById: Map<string, OverviewEdge>;
    model: unknown;
    vp: { x: number; y: number; k: number };
  } | null>(null);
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
  const viewportByScopeRef = useRef<Map<string, { x: number; y: number; k: number }>>(new Map());
  const fitZoomRef = useRef<number>(1);
  const hasFittedRef = useRef(false);
  const prevScopeKeyRef = useRef<string | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const animRafRef = useRef<number | null>(null);
  const prevFitTriggerRef = useRef(fitViewTrigger);
  const prevResetTriggerRef = useRef(resetViewTrigger);
  const prevZoomInTriggerRef = useRef(zoomInTrigger);
  const prevZoomOutTriggerRef = useRef(zoomOutTrigger);
  const frameGenRef = useRef(0);
  const dragRef = useRef({
    active: false,
    moved: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    vpStartX: 0,
    vpStartY: 0,
  });
  const [hovered, setHovered] = useState<{ kind: 'node' | 'area' | 'edge'; id: string } | null>(null);
  const [hoverTooltip, setHoverTooltip] = useState<GraphHoverTooltipTarget | null>(null);
  const hoverProgressRef = useRef(0);
  const hoverAnimRafRef = useRef<number | null>(null);
  const [selectedAggEdgeId, setSelectedAggEdgeId] = useState<string | null>(null);
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const drawRef = useRef<() => void>(() => {});

  const effectiveStructure = useMemo(() => {
    if (repoStructure && repoStructure.fileToAreaId.size === snapshot.nodes.length) {
      return repoStructure;
    }
    return deriveRepositoryStructure(snapshot.nodes, snapshot.edges);
  }, [repoStructure, snapshot]);

  const validFocusedAreaId = useMemo(() => {
    if (!activeFocusedAreaId) return null;
    return effectiveStructure.areaMap.has(activeFocusedAreaId) ? activeFocusedAreaId : null;
  }, [activeFocusedAreaId, effectiveStructure]);

  const overview = useMemo(
    () =>
      buildNormal2DOverviewModel({
        snapshot,
        structure: effectiveStructure,
        focusedAreaId: validFocusedAreaId,
        nodeAppearance,
        languageFilter,
      }),
    [snapshot, effectiveStructure, validFocusedAreaId, nodeAppearance, languageFilter]
  );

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
      overview.bounds,
      m.cssWidth,
      m.cssHeight,
      { top: 16, right: 16, bottom: 16, left: 16 },
      validFocusedAreaId ? 1.25 : 1.15,
      ABS_MIN_FIT_ZOOM_2D
    );
    fitZoomRef.current = cam.k;
    return cam;
  }, [overview.bounds, validFocusedAreaId]);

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

  const fitToView = useCallback(
    (immediate = true, safeStructuralTransition = false) => {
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
  const fitToViewRef = useRef(fitToView);
  fitToViewRef.current = fitToView;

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

    // Explicit node visibility: Compact models 0 files; Detailed models and draws every
    // eligible file in the viewport (only culling offscreen marks).
    detailRef.current = nodeAppearance === 'detailed';
    const paintedLabels: Array<{id:string;x:number;y:number;width:number;height:number;fontSize:number}> = [];
    const visibleNodes: OverviewFileNode[] = [];
    if (nodeAppearance === 'detailed') {
      for (const n of overview.nodes) {
        const sx = vp.x + n.cx * vp.k;
        const sy = vp.y + n.cy * vp.k;
        const sw = Math.max(8, n.width * vp.k);
        const sh = Math.max(8, n.height * vp.k);
        if (sx + sw / 2 < 0 || sy + sh / 2 < 0 || sx - sw / 2 > live.cssWidth || sy - sh / 2 > live.cssHeight) {
          continue;
        }
        visibleNodes.push(n);
      }
    }
    const visibleIds = new Set(visibleNodes.map(n => n.id));
    const hoveredNodeId = hovered?.kind === 'node' ? hovered.id : null;
    const hoveredAreaId = hovered?.kind === 'area' ? hovered.id : null;
    const hasPathHighlight = Boolean(highlightedPathEdgeIds && highlightedPathEdgeIds.size > 0);

    // Calm Auto edge policy: no 160-node cliff or focused-area all-edges hairball.
    // Always include active selection/hover/path edges; in focused Auto without a selected file,
    // admit area architecture aggregates plus a bounded set of direct area-boundary literal edges.
    let autoFocusedLiteralBudget = validFocusedAreaId && !selectedNodeId && !hoveredNodeId ? 32 : 0;
    const visibleEdges = overview.edges.filter((e) => {
      if (e.kind === 'membership') return visibleIds.has(e.targetId);
      if (e.kind === 'file') {
        if (!visibleIds.has(e.sourceId) && !visibleIds.has(e.targetId)) return false;
        const isPathEdge = Boolean(e.rawEdge && highlightedPathEdgeIds?.has(e.rawEdge.id));
        const isIncident =
          e.sourceId === selectedNodeId ||
          e.targetId === selectedNodeId ||
          e.sourceId === hoveredNodeId ||
          e.targetId === hoveredNodeId ||
          e.id === selectedEdgeId ||
          isPathEdge;
        if (links === 'all') return true;
        if (links === 'focused') return isIncident;
        // Auto
        if (isIncident) return true;
        if (validFocusedAreaId && autoFocusedLiteralBudget > 0) {
          const touchesFocused =
            e.sourceAreaId === validFocusedAreaId || e.targetAreaId === validFocusedAreaId;
          if (touchesFocused) {
            autoFocusedLiteralBudget--;
            return true;
          }
        }
        return false;
      }
      // area_aggregate edges
      if (links === 'focused') {
        return (
          e.sourceAreaId === selectedAreaId ||
          e.targetAreaId === selectedAreaId ||
          e.sourceAreaId === hoveredAreaId ||
          e.targetAreaId === hoveredAreaId ||
          (validFocusedAreaId !== null &&
            (e.sourceAreaId === validFocusedAreaId || e.targetAreaId === validFocusedAreaId))
        );
      }
      return true;
    });
    const activeEdgeId = selectedEdgeId ?? selectedAggEdgeId;
    const hoverAlpha = hoverProgressRef.current;
    const hasHoverContext = hovered !== null;

    // 1. Dependency edges (area-to-area aggregates and focused/hovered/path file-to-file edges)
    for (const edge of visibleEdges) {
      if (edge.kind === 'membership') continue;
      const isEdgeSel = activeEdgeId === edge.id;
      const isEdgeHov = hovered?.kind === 'edge' && hovered.id === edge.id;
      const isPathEdge = Boolean(edge.rawEdge && highlightedPathEdgeIds?.has(edge.rawEdge.id));
      const isIncidentToSel =
        selectedNodeId !== null &&
        (edge.sourceId === selectedNodeId || edge.targetId === selectedNodeId);
      const isIncidentToHov =
        hoveredNodeId !== null &&
        (edge.sourceId === hoveredNodeId || edge.targetId === hoveredNodeId);
      const isIncidentToHovArea =
        hoveredAreaId !== null &&
        (edge.sourceAreaId === hoveredAreaId || edge.targetAreaId === hoveredAreaId);
      const col = isPathEdge
        ? isLight
          ? '#4f46e5'
          : '#818cf8'
        : isEdgeSel || isEdgeHov
          ? isLight
            ? '#0d9488'
            : '#2dd4bf'
          : isIncidentToHov || isIncidentToSel
            ? isLight
              ? '#0284c7'
              : '#38bdf8'
            : isLight
              ? '#475569'
              : '#94a3b8';

      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      const baseWidth =
        edge.kind === 'area_aggregate'
          ? Math.min(2.6, 1.2 + Math.log2(edge.count + 1) * 0.4)
          : 1.25;
      ctx.lineWidth =
        (isPathEdge || isEdgeSel || isEdgeHov
          ? baseWidth + 1.2
          : isIncidentToHov || isIncidentToSel
            ? baseWidth + 0.6
            : baseWidth) / Math.max(0.55, vp.k);
      const dimOthers =
        (selectedNodeId !== null || hasHoverContext || hasPathHighlight) &&
        !isPathEdge &&
        !isEdgeSel &&
        !isEdgeHov &&
        !isIncidentToSel &&
        !isIncidentToHov &&
        !isIncidentToHovArea;
      ctx.globalAlpha =
        isPathEdge || isEdgeSel || isEdgeHov || isIncidentToSel || isIncidentToHov
          ? 0.96
          : dimOthers
            ? 0.16
            : edge.kind === 'area_aggregate'
              ? validFocusedAreaId
                ? 0.34
                : 0.48
              : 0.42;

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

      const angle =
        curveOffset > 0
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

      if (edge.kind === 'area_aggregate' && (isEdgeSel || isEdgeHov)) {
        const lx =
          curveOffset > 0
            ? (edge.sourceX + 2 * ctrlX + edge.targetX) / 4
            : (edge.sourceX + edge.targetX) / 2;
        const ly =
          curveOffset > 0
            ? (edge.sourceY + 2 * ctrlY + edge.targetY) / 4
            : (edge.sourceY + edge.targetY) / 2;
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

    // 2. Subordinate membership spokes (faint containment cue, never dependency)
    ctx.save();
    ctx.strokeStyle = isLight ? 'rgba(100, 116, 139, 0.14)' : 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 0.85 / Math.max(0.6, vp.k);
    ctx.beginPath();
    for (const edge of visibleEdges) {
      if (edge.kind !== 'membership') continue;
      ctx.moveTo(edge.sourceX, edge.sourceY);
      ctx.lineTo(edge.targetX, edge.targetY);
    }
    ctx.stroke();
    ctx.restore();

    // 3. Area Hub Nodes (canonical 3D area color, no permanent monogram/count text)
    const hubLabelScale = 1 / Math.max(0.15, vp.k);
    const nodeScreenRects = (nodeAppearance === 'detailed' ? visibleNodes : []).map((n) => {
      if (vp.k < 0.62) {
        const r = Math.max(4, n.radius * vp.k);
        return { x: vp.x + n.cx * vp.k - r, y: vp.y + n.cy * vp.k - r, width: r * 2, height: r * 2 };
      }
      return { x: vp.x + (n.cx - n.width / 2) * vp.k, y: vp.y + (n.cy - n.height / 2) * vp.k, width: n.width * vp.k, height: n.height * vp.k };
    });
    const pickableHubs: PickableGlyph[] = [];
    const hubById = new Map<string, OverviewHub>();
    for (let hIdx = 0; hIdx < overview.hubs.length; hIdx++) {
      const hub = overview.hubs[hIdx];
      hubById.set(hub.areaId, hub);
      const areaColor = getAreaColor(hub.areaId, theme);
      const isSel = selectedAreaId === hub.areaId || hub.isFocused;
      const isHov = hovered?.kind === 'area' && hovered.id === hub.areaId;
      const minWorldR = Math.max(hub.radius, 11 / Math.max(0.15, vp.k));
      pickableHubs.push({
        id: hub.areaId,
        shape: 'circle',
        sx: vp.x + hub.cx * vp.k,
        sy: vp.y + hub.cy * vp.k,
        rx: minWorldR * vp.k,
        ry: minWorldR * vp.k,
        order: hIdx,
      });

      ctx.save();
      if (isSel || isHov) {
        const haloAlpha = isHov && !isSel ? Math.max(0.25, hoverAlpha) : 0.85;
        ctx.save();
        ctx.globalAlpha = haloAlpha;
        ctx.beginPath();
        ctx.arc(hub.cx, hub.cy, minWorldR + 5 / Math.max(0.2, vp.k), 0, Math.PI * 2);
        ctx.strokeStyle = isSel ? (isLight ? '#4f46e5' : '#818cf8') : areaColor;
        ctx.lineWidth = 2.2 / Math.max(0.4, vp.k);
        ctx.stroke();
        ctx.restore();
      }
      ctx.beginPath();
      ctx.arc(hub.cx, hub.cy, minWorldR, 0, Math.PI * 2);
      ctx.fillStyle = isLight ? '#ffffff' : '#0f172a';
      ctx.fill();
      ctx.save();
      ctx.globalAlpha = hub.isExternalContext ? 0.16 : isSel || isHov ? 0.34 : 0.24;
      ctx.fillStyle = areaColor;
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = isSel ? (isLight ? '#4f46e5' : '#818cf8') : areaColor;
      ctx.lineWidth = (isSel || isHov ? 2.4 : 1.8) / Math.max(0.4, vp.k);
      ctx.stroke();

      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      const title = fitTextMiddle(hub.title, 180, (s) => ctx.measureText(s).width, ctx.font);
      const tw = ctx.measureText(title).width;
      const lblW = tw + 10;
      const lblH = 18;
      const collidesLabelOrHub = (rx: number, ry: number, rw: number, rh: number) =>
        paintedLabels.some((l) => rx < l.x + l.width + 2 && rx + rw + 2 > l.x && ry < l.y + l.height + 2 && ry + rh + 2 > l.y) ||
        (nodeAppearance === 'detailed' &&
          nodeScreenRects.some((c) => rx < c.x + c.width + 1 && rx + rw + 1 > c.x && ry < c.y + c.height + 1 && ry + rh + 1 > c.y));

      const baseWorldX = hub.cx;
      const offsetWorld = minWorldR + 6 / Math.max(0.15, vp.k);
      const candidatesY = [
        hub.cy + offsetWorld,
        hub.cy - offsetWorld - lblH * hubLabelScale,
        hub.cy + offsetWorld + 20 * hubLabelScale,
        hub.cy - offsetWorld - 38 * hubLabelScale,
      ];
      let chosenWorldY = candidatesY[0];
      let placed = false;
      for (const cyWorld of candidatesY) {
        const sx = vp.x + baseWorldX * vp.k - lblW / 2;
        const sy = vp.y + cyWorld * vp.k;
        if (!collidesLabelOrHub(sx, sy, lblW, lblH)) {
          chosenWorldY = cyWorld;
          placed = true;
          break;
        }
      }
      if (placed || nodeAppearance === 'compact' || isSel || isHov) {
        const sx = vp.x + baseWorldX * vp.k - lblW / 2;
        const sy = vp.y + chosenWorldY * vp.k;
        ctx.save();
        ctx.translate(baseWorldX, chosenWorldY);
        ctx.scale(hubLabelScale, hubLabelScale);
        paintedLabels.push({ id: hub.id, x: sx, y: sy, width: lblW, height: lblH, fontSize: 12 });
        ctx.fillStyle = isLight ? 'rgba(248, 250, 252, 0.92)' : 'rgba(11, 17, 32, 0.88)';
        roundRect2D(ctx, -tw / 2 - 5, 0, tw + 10, lblH, 4);
        ctx.fill();
        ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(title, 0, 2.5);
        ctx.restore();
      }

      ctx.restore();
    }

    // 4. File Satellites (drawn in Detailed mode; semantic zoom adapts mark/label density only)
    const showFileLabels = vp.k >= 0.62 || Boolean(validFocusedAreaId);
    const drawAsDotMark = vp.k < 0.62;
    const occupiedFileLabels: Array<{ x: number; y: number; w: number; h: number }> = overview.hubs.map((h) => ({
      x: vp.x + h.cx * vp.k - 70,
      y: vp.y + (h.cy - h.radius) * vp.k - 4,
      w: 140,
      h: (h.radius * 2 + 28) * vp.k,
    }));
    const pickableNodes: PickableGlyph[] = [];
    const nodeById = new Map<string, OverviewFileNode>();
    for (let nIdx = 0; nIdx < visibleNodes.length; nIdx++) {
      const item = visibleNodes[nIdx];
      nodeById.set(item.id, item);
      const isSel = selectedNodeId === item.id;
      const isHov = hovered?.kind === 'node' && hovered.id === item.id;
      const isPathNode = Boolean(highlightedPathNodeIds?.has(item.id));
      const col = getAreaColor(item.areaId, theme);
      ctx.save();
      if (drawAsDotMark) {
        const dotR = Math.max(4.5 / Math.max(0.15, vp.k), item.radius);
        pickableNodes.push({
          id: item.id,
          shape: 'circle',
          sx: vp.x + item.cx * vp.k,
          sy: vp.y + item.cy * vp.k,
          rx: dotR * vp.k,
          ry: dotR * vp.k,
          order: nIdx,
        });
        if (isSel || isHov || isPathNode) {
          ctx.save();
          ctx.globalAlpha = isHov && !isSel && !isPathNode ? Math.max(0.25, hoverAlpha) : 0.95;
          ctx.beginPath();
          ctx.arc(item.cx, item.cy, dotR + 3.5 / Math.max(0.15, vp.k), 0, Math.PI * 2);
          ctx.strokeStyle = isPathNode || isSel ? (isLight ? '#4f46e5' : '#818cf8') : (isLight ? '#0f172a' : '#f8fafc');
          ctx.lineWidth = 2.2 / Math.max(0.15, vp.k);
          ctx.stroke();
          ctx.restore();
        }
        ctx.beginPath();
        ctx.arc(item.cx, item.cy, dotR, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.globalAlpha = (selectedNodeId !== null || hasPathHighlight) && !isSel && !isHov && !isPathNode ? 0.42 : 0.92;
        ctx.fill();
        ctx.strokeStyle = isSel || isPathNode
          ? (isLight ? '#4f46e5' : '#f8fafc')
          : isHov
            ? (isLight ? '#0f172a' : '#f8fafc')
            : (isLight ? 'rgba(15, 23, 42, 0.28)' : 'rgba(15, 23, 42, 0.65)');
        ctx.lineWidth = (isSel || isHov || isPathNode ? 2 : 1) / Math.max(0.2, vp.k);
        ctx.stroke();
      } else {
        const x = item.cx - item.width / 2;
        const y = item.cy - item.height / 2;
        pickableNodes.push({
          id: item.id,
          shape: 'rect',
          sx: vp.x + item.cx * vp.k,
          sy: vp.y + item.cy * vp.k,
          rx: (item.width / 2) * vp.k,
          ry: (item.height / 2) * vp.k,
          order: nIdx,
        });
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
        ctx.strokeStyle =
          isSel || isHov || isPathNode
            ? isLight
              ? '#4f46e5'
              : '#818cf8'
            : isLight
              ? '#cbd5e1'
              : '#2a3752';
        ctx.lineWidth = isSel || isPathNode ? 2 : isHov ? 1.6 : 1;
        roundRect2D(ctx, x, y, item.width, item.height, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = col;
        roundRect2D(ctx, x + 2, y + 4, 4, item.height - 8, 2);
        ctx.fill();
        ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const lbl = fitTextMiddle(
          item.label,
          item.width - 18,
          (s) => ctx.measureText(s).width,
          ctx.font
        );
        const labelBox = {
          x: vp.x + (x + 12) * vp.k,
          y: vp.y + (item.cy - 6) * vp.k,
          w: Math.min(item.width - 14, ctx.measureText(lbl).width) * vp.k,
          h: 12 * vp.k,
        };
        const overlapsLabel = !isSel && !isHov && occupiedFileLabels.some(
          (o) => labelBox.x < o.x + o.w && labelBox.x + labelBox.w > o.x && labelBox.y < o.y + o.h && labelBox.y + labelBox.h > o.y
        );
        if ((showFileLabels && !overlapsLabel) || isSel || isHov) {
          occupiedFileLabels.push(labelBox);
          ctx.fillText(lbl, x + 12, item.cy);
        }
      }
      ctx.restore();
    }

    ctx.restore();
    const pickableEdges: PickableEdge[] = [];
    const edgeById = new Map<string, OverviewEdge>();
    const represented = new Set<string>();
    const edgeMarks = visibleEdges.filter((e) => e.kind !== 'membership').map((e) => {
      const ids = e.rawEdge ? [e.rawEdge.id] : (effectiveStructure.areaEdges.find((a) => a.id === e.id)?.contributingEdges.map((c) => c.id) ?? []);
      ids.forEach((id) => represented.add(id));
      const pts = edgePoints(e).map((p) => ({ x: vp.x + p.x * vp.k, y: vp.y + p.y * vp.k }));
      pickableEdges.push({ id: e.id, points: pts });
      edgeById.set(e.id, e);
      return { id: e.id, contributorIds: ids, points: pts };
    });
    paintedRef.current = {
      nodes: visibleNodes,
      edges: visibleEdges,
      hubs: overview.hubs,
      pickableNodes,
      pickableHubs,
      pickableEdges,
      nodeById,
      hubById,
      edgeById,
      model: overview,
      vp: { ...vp },
    };
    (window as unknown as Record<string,unknown>).__prebaseGraphPresentation = {
      view:'areas',scopeKey:validFocusedAreaId,revisionKey:`${snapshot.repository_id}:${snapshot.revision}`,appearance:nodeAppearance,lod:detailRef.current?'detail':'overview',transitionPhase:animRafRef.current!==null?'animating':'settled',frameGeneration:frameGenRef.current,viewport:{...vp},safeBounds:{x:12,y:12,width:live.cssWidth-24,height:live.cssHeight-24},
      cards:(nodeAppearance === 'detailed' ? visibleNodes : []).map(n => {
        if (vp.k < 0.62) {
          const r = Math.max(3.5, n.radius * vp.k);
          return { id: n.id, x: vp.x + n.cx * vp.k - r, y: vp.y + n.cy * vp.k - r, width: r * 2, height: r * 2 };
        }
        return { id: n.id, x: vp.x + (n.cx - n.width / 2) * vp.k, y: vp.y + (n.cy - n.height / 2) * vp.k, width: n.width * vp.k, height: n.height * vp.k, fontSize: 11 };
      }),
      labels:paintedLabels,edges:edgeMarks,
      ledger:{eligible:snapshot.edges.length,individual:visibleEdges.filter(e=>e.kind==='file').length,aggregate:visibleEdges.filter(e=>e.kind==='area_aggregate').length,represented:represented.size,deferred:snapshot.edges.length-represented.size,omitted:0}
    };
  }, [
    computeTargetViewport,
    links, effectiveStructure, snapshot.edges,
    hovered,
    nodeAppearance,
    overview,
    selectedAggEdgeId,
    selectedAreaId,
    selectedEdgeId,
    selectedNodeId,
    theme,
    validFocusedAreaId,
  ]);

  drawRef.current = drawFrame;

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measureAndDraw = () => {
      const next = measureCanvasFrameMetrics(container);
      if (next.valid) {
        const prevValid = metricsRef.current.valid;
        metricsRef.current = next;
        if (!prevValid || !hasFittedRef.current) {
          fitToViewRef.current(true);
        }
        if (rafIdRef.current !== null) { cancelAnimationFrame(rafIdRef.current); rafIdRef.current = null; }
        drawRef.current();
      }
    };
    measureAndDraw();
    const ro = new ResizeObserver(measureAndDraw);
    ro.observe(container);
    return () => {
      ro.disconnect();
      cancelAnimation();
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [cancelAnimation]);

  const prevAppearanceRef = useRef(nodeAppearance);
  // Animate on area focus or appearance transitions and restore prior scope camera if saved
  useLayoutEffect(() => {
    const nextScope = `${validFocusedAreaId ?? '__all__'}:${nodeAppearance}`;
    if (prevScopeKeyRef.current === null) {
      prevScopeKeyRef.current = nextScope;
      prevAppearanceRef.current = nodeAppearance;
      return;
    }
    const appearanceChanged = prevAppearanceRef.current !== nodeAppearance;
    prevAppearanceRef.current = nodeAppearance;
    if (prevScopeKeyRef.current !== nextScope || appearanceChanged) {
      viewportByScopeRef.current.set(prevScopeKeyRef.current, { ...viewportRef.current });
      prevScopeKeyRef.current = nextScope;
      const saved = !appearanceChanged ? viewportByScopeRef.current.get(nextScope) : undefined;
      if (saved && nextScope.startsWith('__all__:')) {
        animateToViewport(saved, false, {
          startPose: buildSafeTransitionStartViewport(
            saved,
            metricsRef.current.cssWidth,
            metricsRef.current.cssHeight,
            0.88
          ),
          durationMs: GRAPH_MOTION_TIMINGS.modeTransitionMs,
        });
      } else {
        fitToView(false, true);
      }
    } else {
      requestDraw();
    }
  }, [
    validFocusedAreaId,
    nodeAppearance,
    overview,
    selectedNodeId,
    selectedAreaId,
    selectedEdgeId,
    selectedAggEdgeId,
    links,
    theme,
    isVisible,
    animateToViewport,
    fitToView,
    requestDraw,
  ]);

  useEffect(() => {
    const fitChanged = fitViewTrigger !== prevFitTriggerRef.current;
    const resetChanged = resetViewTrigger !== prevResetTriggerRef.current;
    prevFitTriggerRef.current = fitViewTrigger;
    prevResetTriggerRef.current = resetViewTrigger;
    if ((fitChanged && fitViewTrigger > 0) || (resetChanged && resetViewTrigger > 0)) {
      fitToView(false);
    }
  }, [fitViewTrigger, resetViewTrigger, fitToView]);

  const applyButtonZoom = useCallback(
    (factor: number) => {
      cancelAnimation();
      const m = metricsRef.current;
      const w = m.valid ? m.cssWidth : 800;
      const h = m.valid ? m.cssHeight : 600;
      const vp = viewportRef.current;
      const minK = Math.min(0.12, fitZoomRef.current * 0.65);
      const nextK = Math.max(minK, Math.min(DEFAULT_MAX_ZOOM_2D, vp.k * factor));
      const ax = w / 2;
      const ay = h / 2;
      const wx = (ax - vp.x) / vp.k;
      const wy = (ay - vp.y) / vp.k;
      viewportRef.current = { x: ax - wx * nextK, y: ay - wy * nextK, k: nextK };
      requestDraw();
    },
    [cancelAnimation, requestDraw]
  );

  useEffect(() => {
    const changed = zoomInTrigger !== prevZoomInTriggerRef.current;
    prevZoomInTriggerRef.current = zoomInTrigger;
    if (changed && zoomInTrigger > 0) applyButtonZoom(1.14);
  }, [zoomInTrigger, applyButtonZoom]);

  useEffect(() => {
    const changed = zoomOutTrigger !== prevZoomOutTriggerRef.current;
    prevZoomOutTriggerRef.current = zoomOutTrigger;
    if (changed && zoomOutTrigger > 0) applyButtonZoom(1 / 1.14);
  }, [zoomOutTrigger, applyButtonZoom]);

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
        viewportHeight: m.valid ? m.cssHeight : rect.height || 600,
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
        const painted = paintedRef.current, vp = viewportRef.current;
        return painted && painted.model === overview && animRafRef.current === null &&
          painted.vp.x === vp.x && painted.vp.y === vp.y && painted.vp.k === vp.k ? painted : null;
      };
      (window as unknown as Record<string, unknown>).__prebaseNormal2DOverviewDebug = {
        getFrameGeneration: () => frameGenRef.current,
        getViewport: () => ({ ...viewportRef.current }),
        getBounds: () => ({ ...overview.bounds }),
        getFitZoom: () => fitZoomRef.current,
        getFocusedAreaId: () => validFocusedAreaId,
        getAreas: () =>
          (ready()?.hubs ?? []).map((h) => ({
            areaId: h.areaId,
            title: h.title,
            cx: h.cx,
            cy: h.cy,
            radius: h.radius,
            totalCount: h.totalCount,
            collapsedCount: h.collapsedCount,
            isFocused: h.isFocused,
            screenX: paintedRef.current!.vp.x + h.cx * paintedRef.current!.vp.k,
            screenY: paintedRef.current!.vp.y + h.cy * paintedRef.current!.vp.k,
          })),
        getEdges: () =>
          (ready()?.edges ?? [])
            .filter((e) => e.kind !== 'membership')
            .map((e) => ({
              id: e.id,
              kind: e.kind,
              sourceAreaId: e.sourceAreaId,
              targetAreaId: e.targetAreaId,
              count: e.count,
              screenMidX:
                paintedRef.current!.vp.x + (e.isBidirectional ? edgePoints(e)[8].x : (e.sourceX+e.targetX)/2) * paintedRef.current!.vp.k,
              screenMidY:
                paintedRef.current!.vp.y + (e.isBidirectional ? edgePoints(e)[8].y : (e.sourceY+e.targetY)/2) * paintedRef.current!.vp.k,
            })),
      };
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as unknown as Record<string, unknown>).__prebaseNormal2DOverviewDebug;
        if (window.__prebaseGraphPresentation?.view === 'areas') delete window.__prebaseGraphPresentation;
      }
    };
  }, [overview, validFocusedAreaId]);

  // Subtle pulse-free hover highlight animation (~130ms enter, ~90ms exit)
  useEffect(() => {
    if (hoverAnimRafRef.current !== null) {
      cancelAnimationFrame(hoverAnimRafRef.current);
      hoverAnimRafRef.current = null;
    }
    const targetVal = hovered ? 1 : 0;
    if (!isDocumentMotionEnabled() || !isVisibleRef.current) {
      hoverProgressRef.current = targetVal;
      requestDraw();
      return;
    }
    const startVal = hoverProgressRef.current;
    if (Math.abs(targetVal - startVal) < 0.01) {
      hoverProgressRef.current = targetVal;
      return;
    }
    const duration = hovered ? 130 : 90;
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / duration);
      hoverProgressRef.current = startVal + (targetVal - startVal) * p;
      drawRef.current();
      if (p < 1) {
        hoverAnimRafRef.current = requestAnimationFrame(step);
      } else {
        hoverAnimRafRef.current = null;
      }
    };
    hoverAnimRafRef.current = requestAnimationFrame(step);
    return () => {
      if (hoverAnimRafRef.current !== null) {
        cancelAnimationFrame(hoverAnimRafRef.current);
        hoverAnimRafRef.current = null;
      }
    };
  }, [hovered, requestDraw]);

  // Clear hover & tooltip on structural/view changes
  useEffect(() => {
    setHovered(null);
    setHoverTooltip(null);
  }, [overview, nodeAppearance, validFocusedAreaId, isVisible]);

  const hitTest = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const painted = paintedRef.current;
    if (!painted || painted.model !== overview) return null;
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;

    const nodePick = pickGlyphAtScreenPoint(sx, sy, painted.pickableNodes, 6);
    if (nodePick) {
      const n = painted.nodeById.get(nodePick.id);
      if (n) {
        return { kind: 'node' as const, node: n.node, overviewNode: n, glyph: nodePick, id: n.id };
      }
    }

    const hubPick = pickGlyphAtScreenPoint(sx, sy, painted.pickableHubs, 6);
    if (hubPick) {
      const h = painted.hubById.get(hubPick.id);
      if (h) {
        return { kind: 'area' as const, areaId: h.areaId, hub: h, glyph: hubPick, isFocused: h.isFocused, id: h.areaId };
      }
    }

    const edgePick = pickEdgeAtScreenPoint(sx, sy, painted.pickableEdges, 7);
    if (edgePick) {
      const e = painted.edgeById.get(edgePick.id);
      if (e) {
        return { kind: 'edge' as const, edge: e, id: e.id };
      }
    }
    return null;
  }, [overview]);

  const buildTooltipTarget = useCallback(
    (hit: ReturnType<typeof hitTest>, clientX: number, clientY: number): GraphHoverTooltipTarget | null => {
      if (!hit || !containerRef.current) return null;
      const rect = containerRef.current.getBoundingClientRect();
      if (hit.kind === 'node') {
        const rel = hit.node.relative_path;
        const slash = rel.lastIndexOf('/');
        const parent = slash > 0 ? rel.slice(0, slash) : hit.overviewNode.areaId;
        return {
          id: hit.id,
          kind: 'node',
          screenX: hit.glyph.sx,
          screenY: hit.glyph.sy,
          radiusX: hit.glyph.rx,
          radiusY: hit.glyph.ry,
          title: hit.node.filename,
          subtitle: parent,
          accentColor: getAreaColor(hit.overviewNode.areaId, theme),
        };
      }
      if (hit.kind === 'area') {
        return {
          id: hit.id,
          kind: 'area',
          screenX: hit.glyph.sx,
          screenY: hit.glyph.sy,
          radiusX: hit.glyph.rx,
          radiusY: hit.glyph.ry,
          title: hit.hub.title,
          subtitle: hit.areaId !== hit.hub.title ? hit.areaId : undefined,
          meta: `${hit.hub.totalCount} ${hit.hub.totalCount === 1 ? 'file' : 'files'}`,
          accentColor: getAreaColor(hit.areaId, theme),
        };
      }
      const edge = hit.edge;
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      if (edge.kind === 'area_aggregate') {
        return {
          id: edge.id,
          kind: 'edge',
          screenX: sx,
          screenY: sy,
          radiusX: 6,
          radiusY: 6,
          title: `${edge.sourceAreaId} → ${edge.targetAreaId}`,
          meta: `${edge.count} ${edge.count === 1 ? 'relationship' : 'relationships'}`,
        };
      }
      const srcName = edge.rawEdge
        ? snapshot.nodes.find((n) => n.id === edge.rawEdge?.source_file_id)?.filename ?? edge.sourceId
        : edge.sourceId;
      const tgtName = edge.rawEdge
        ? snapshot.nodes.find((n) => n.id === edge.rawEdge?.target_file_id)?.filename ?? edge.targetId
        : edge.targetId;
      return {
        id: edge.id,
        kind: 'edge',
        screenX: sx,
        screenY: sy,
        radiusX: 6,
        radiusY: 6,
        title: `${srcName} → ${tgtName}`,
        subtitle: edge.rawEdge?.relationship_kind,
      };
    },
    [snapshot.nodes, theme]
  );

  const focusedTitle = validFocusedAreaId
    ? overview.hubs.find((h) => h.areaId === validFocusedAreaId)?.title ?? validFocusedAreaId
    : null;
  const hasLocalExploration = Boolean(
    validFocusedAreaId || selectedNodeId || selectedAreaId || selectedEdgeId || selectedAggEdgeId
  );

  return (
    <div
      className="relationship-shell"
      data-testid="normal-2d-area-map"
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && validFocusedAreaId) {
          e.preventDefault();
          e.stopPropagation();
          setFocusedArea(null);
        }
      }}
    >
      <div
        className="relationship-hud-top-left"
        style={{
          position: 'relative',
          padding: '8px 12px',
          zIndex: 10,
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 8,
          pointerEvents: 'auto',
        }}
      >
        {validFocusedAreaId ? (
          <div className="history-graph-breadcrumb">
            <button
              type="button"
              className="comparison-action-btn"
              onClick={() => setFocusedArea(null)}
            >
              <ArrowLeft size={12} /> All areas
            </button>
            <span className="history-graph-crumb-sep">/</span>
            <span className="history-graph-crumb-current">{focusedTitle}</span>
          </div>
        ) : (
          <span className="relationship-scope-pill" style={{ fontSize: 12, fontWeight: 600 }}>
            All areas · {overview.totalAreaCount} areas · {snapshot.nodes.length} files
          </span>
        )}
        {onNodeAppearanceChange && (
          <div className="comparison-segmented" role="group" aria-label="Node appearance">
            <button
              type="button"
              className={`comparison-seg-btn ${nodeAppearance === 'compact' ? 'active' : ''}`}
              aria-pressed={nodeAppearance === 'compact'}
              onClick={() => onNodeAppearanceChange('compact')}
            >
              Compact
            </button>
            <button
              type="button"
              className={`comparison-seg-btn ${nodeAppearance === 'detailed' ? 'active' : ''}`}
              aria-pressed={nodeAppearance === 'detailed'}
              onClick={() => onNodeAppearanceChange('detailed')}
            >
              Detailed
            </button>
          </div>
        )}
        <ProductSelect ariaLabel="Area map links" prefixLabel="Links" value={links}
          options={[{value:'auto',label:'Auto'},{value:'focused',label:'Focused'},{value:'all',label:'All links'}]}
          onChange={value => setLinks(value as typeof links)} />
        <span className="graph-context-hint">
          {nodeAppearance === 'compact'
            ? `${overview.totalAreaCount} areas · ${overview.eligibleFileCount} files`
            : `${overview.nodes.length} files in scope`}
        </span>
        {validFocusedAreaId && <button type="button" className="hud-btn" onClick={() => {
          onSelectArea?.(validFocusedAreaId);
          requestAnimationFrame(() => document.querySelector('[data-area-files]')?.scrollIntoView({block:'nearest'}));
        }}>All files ({effectiveStructure.areaMap.get(validFocusedAreaId)?.nodes.length ?? 0})</button>}
        {onExit2D && hasLocalExploration && (
          <button
            type="button"
            className="hud-icon-btn hud-exit-btn"
            onClick={onExit2D}
            title="Return to 2D overview"
            aria-label="Return to 2D overview"
          >
            <X size={14} />
          </button>
        )}
      </div>

      <div ref={containerRef} className="relationship-canvas-container" style={{position:'relative',flex:1,minHeight:0}}>
      <canvas
        ref={canvasRef}
        className="relationship-canvas"
        tabIndex={0}
        aria-label="Repository 2D area map"
        style={{
          width: '100%',
          height: '100%',
          display: 'block',
          cursor: dragRef.current.active ? 'grabbing' : hovered ? 'pointer' : 'grab',
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.focus({ preventScroll: true });
          cancelAnimation();
          dragRef.current = {
            active: true,
            moved: false,
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            vpStartX: viewportRef.current.x,
            vpStartY: viewportRef.current.y,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (dragRef.current.active && dragRef.current.pointerId === e.pointerId) {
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
          const h = hitTest(e.clientX, e.clientY);
          const next = h ? { kind: h.kind, id: h.id } : null;
          setHovered((prev) => (prev?.kind === next?.kind && prev?.id === next?.id ? prev : next));
          setHoverTooltip(buildTooltipTarget(h, e.clientX, e.clientY));
        }}
        onPointerUp={(e) => {
          if (e.button !== 0 || !dragRef.current.active || dragRef.current.pointerId !== e.pointerId) return;
          const wasMoved = dragRef.current.moved;
          dragRef.current.active = false;
          dragRef.current.moved = false;
          dragRef.current.pointerId = -1;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          if (!wasMoved) {
            const h = hitTest(e.clientX, e.clientY);
            if (h?.kind === 'area') {
              setSelectedAggEdgeId(null);
              if (!h.isFocused) {
                setFocusedArea(h.areaId);
              }
              onSelectArea?.(h.areaId);
            } else if (h?.kind === 'node') {
              setSelectedAggEdgeId(null);
              onSelectNode(h.node);
            } else if (h?.kind === 'edge') {
              if (h.edge.kind === 'file' && h.edge.rawEdge) {
                setSelectedAggEdgeId(null);
                onSelectEdge?.(h.edge.rawEdge);
              } else {
                setSelectedAggEdgeId(h.edge.id);
                const aggregate = effectiveStructure.areaEdges.find(a=>a.id===h.edge.id);
                if (aggregate) onSelectAreaEdge?.(aggregate);
              }
            } else {
              setSelectedAggEdgeId(null);
              onSelectNode(null);
            }
          }
        }}
        onDoubleClick={(e) => {
          const h = hitTest(e.clientX, e.clientY);
          if (h?.kind === 'node' && onRefocusNodeInRelationships) {
            onRefocusNodeInRelationships(h.node);
          }
        }}
        onPointerCancel={(e) => {
          if (dragRef.current.pointerId === e.pointerId) {
            dragRef.current.active = false;
            dragRef.current.moved = false;
            dragRef.current.pointerId = -1;
          }
          setHovered(null);
          setHoverTooltip(null);
        }}
        onPointerLeave={() => {
          setHovered(null);
          setHoverTooltip(null);
        }}
      />
      <GraphHoverTooltip
        target={hoverTooltip}
        stageWidth={metricsRef.current.cssWidth}
        stageHeight={metricsRef.current.cssHeight}
      />
      </div>
    </div>
  );
};
