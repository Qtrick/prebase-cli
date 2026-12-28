import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CochangeAssociation, DependencyEdge, FileNode, GraphSnapshot } from '../../types/graph';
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
  useDocumentMotionEnabled,
} from '../../utils/motionPolicy';
import {
  buildNormal2DOverviewModel,
  type Normal2DOverviewModel,
  type OverviewEdge,
  type OverviewFileNode,
  type OverviewHub,
} from './normal2DOverviewModel';
import {
  buildAreaFocusTransitionPlan,
  buildPresentedAreaScene,
  sampleAreaFocusTransition,
  type AreaFocusTransitionPlan,
  type PresentedAreaScene,
  type PresentedMark,
} from './areaFocusTransition';
import { GraphHoverTooltip, type GraphHoverTooltipTarget } from './GraphHoverTooltip';
import {
  getEdgeSemanticCategory,
  summarizeEdgesSemantics,
} from '../../utils/graphPresentation';
import { resolveSemanticEdgeStyle } from '../network/render/networkEdgeVisual';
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
  cochangeAssociations?: CochangeAssociation[];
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
  cochangeAssociations = [],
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
  const [showLegend, setShowLegend] = useState(false);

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
  const transitionRafRef = useRef<number | null>(null);
  const transitionGenRef = useRef(0);
  const prevRevisionKeyRef = useRef<string | null>(null);
  const lastPaintedSceneRef = useRef<PresentedAreaScene<
    OverviewHub,
    OverviewFileNode,
    OverviewEdge
  > | null>(null);
  const activeTransitionRef = useRef<{
    plan: AreaFocusTransitionPlan<OverviewHub, OverviewFileNode, OverviewEdge>;
    startTime: number;
    durationMs: number;
    generation: number;
  } | null>(null);
  const presentedFrameRef = useRef<Record<string, unknown> | null>(null);
  const lastHubLabelChoiceRef = useRef<Map<string, { drawn: boolean; dyCss: number }>>(new Map());
  const documentMotionEnabled = useDocumentMotionEnabled();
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
    (immediate = true) => {
      cancelTransition();
      const target = computeTargetViewport();
      animateToViewport(target, immediate);
    },
    [animateToViewport, cancelTransition, computeTargetViewport]
  );
  const fitToViewRef = useRef(fitToView);
  fitToViewRef.current = fitToView;

  const selectTargetEdges = useCallback(
    (
      model: Normal2DOverviewModel,
      hoveredNodeId: string | null,
      hoveredAreaId: string | null
    ): OverviewEdge[] => {
      let autoFocusedLiteralBudget =
        validFocusedAreaId && !selectedNodeId && !hoveredNodeId ? 32 : 0;
      return model.edges.filter((e) => {
        if (e.kind === 'membership') return nodeAppearance === 'detailed';
        if (e.kind === 'file') {
          if (nodeAppearance !== 'detailed') return false;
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
    },
    [
      highlightedPathEdgeIds,
      links,
      nodeAppearance,
      selectedAreaId,
      selectedEdgeId,
      selectedNodeId,
      validFocusedAreaId,
    ]
  );

  const buildTargetScene = useCallback(
    (
      targetVp: { x: number; y: number; k: number },
      cssWidth: number,
      cssHeight: number
    ): PresentedAreaScene<OverviewHub, OverviewFileNode, OverviewEdge> => {
      const hoveredNodeId = hovered?.kind === 'node' ? hovered.id : null;
      const hoveredAreaId = hovered?.kind === 'area' ? hovered.id : null;
      const targetEdges = selectTargetEdges(overview, hoveredNodeId, hoveredAreaId);
      const revisionKey = `${snapshot.repository_id}:${snapshot.revision}`;
      const scopeKey = `${validFocusedAreaId ?? '__all__'}:${nodeAppearance}`;
      return buildPresentedAreaScene<OverviewHub, OverviewFileNode, OverviewEdge>({
        revisionKey,
        scopeKey,
        appearance: nodeAppearance,
        cssWidth,
        cssHeight,
        viewport: targetVp,
        hubs: overview.hubs.map((h) => ({
          id: h.id,
          areaId: h.areaId,
          title: h.title,
          cx: h.cx,
          cy: h.cy,
          radius: h.radius,
          isFocused: h.isFocused,
          isExternalContext: h.isExternalContext,
          totalCount: h.totalCount,
          visibleCount: h.visibleCount,
          collapsedCount: h.collapsedCount,
          meta: h,
        })),
        files: overview.nodes.map((n) => ({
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
    [
      hovered,
      nodeAppearance,
      overview,
      selectTargetEdges,
      snapshot.repository_id,
      snapshot.revision,
      validFocusedAreaId,
    ]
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
    detailRef.current = nodeAppearance === 'detailed';

    let scene: PresentedAreaScene<OverviewHub, OverviewFileNode, OverviewEdge>;
    let activePlan: AreaFocusTransitionPlan<OverviewHub, OverviewFileNode, OverviewEdge> | null =
      null;
    let activeTransitionGen = transitionGenRef.current;

    const activeTr = activeTransitionRef.current;
    if (activeTr) {
      if (!isDocumentMotionEnabled() || document.hidden) {
        activeTransitionRef.current = null;
        if (transitionRafRef.current !== null) {
          cancelAnimationFrame(transitionRafRef.current);
          transitionRafRef.current = null;
        }
        scene = buildTargetScene(vp, live.cssWidth, live.cssHeight);
      } else {
        const rawP = Math.min(1, Math.max(0, (performance.now() - activeTr.startTime) / activeTr.durationMs));
        scene = sampleAreaFocusTransition(activeTr.plan, rawP, vp);
        activePlan = activeTr.plan;
        activeTransitionGen = activeTr.generation;
        if (rawP >= 1) {
          activeTransitionRef.current = null;
          if (transitionRafRef.current !== null) {
            cancelAnimationFrame(transitionRafRef.current);
            transitionRafRef.current = null;
          }
          // Rebuild target scene from current props/state so mid-flight hover/selection/filter updates land cleanly.
          scene = buildTargetScene(vp, live.cssWidth, live.cssHeight);
        }
      }
    } else {
      scene = buildTargetScene(vp, live.cssWidth, live.cssHeight);
    }

    lastPaintedSceneRef.current = scene;

    const paintedLabels: Array<{
      id: string;
      x: number;
      y: number;
      width: number;
      height: number;
      fontSize: number;
    }> = [];
    const hoveredNodeId = hovered?.kind === 'node' ? hovered.id : null;
    const hoveredAreaId = hovered?.kind === 'area' ? hovered.id : null;
    const hoveredEdgeId = hovered?.kind === 'edge' ? hovered.id : null;
    const hoveredEdgeObj = hoveredEdgeId ? scene.edges.get(hoveredEdgeId) ?? null : null;
    const hoveredEdgeEndpoints = new Set<string>(
      hoveredEdgeObj
        ? [hoveredEdgeObj.sourceId, hoveredEdgeObj.targetId, hoveredEdgeObj.sourceAreaId, hoveredEdgeObj.targetAreaId].filter(
            (x): x is string => Boolean(x)
          )
        : []
    );
    const hasPathHighlight = Boolean(highlightedPathEdgeIds && highlightedPathEdgeIds.size > 0);
    const activeEdgeId = selectedEdgeId ?? selectedAggEdgeId;
    const hoverAlpha = hoverProgressRef.current;
    const hasHoverContext = hovered !== null;

    // Cull offscreen file marks in CSS coordinates while keeping logical target identity intact
    const visibleFileMarks: PresentedMark<OverviewFileNode>[] = [];
    const visibleFileIds = new Set<string>();
    if (nodeAppearance === 'detailed') {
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
    const edgeById = new Map<string, OverviewEdge>();
    const presentedEdgesDiag: Array<Record<string, unknown>> = [];

    // 1. Dependency edges (area-to-area aggregates and file-to-file edges) in CSS space
    for (const edge of scene.edges.values()) {
      if (edge.kind === 'membership' || edge.alpha <= 0.01) continue;
      if (
        edge.kind === 'file' &&
        !visibleFileIds.has(edge.sourceId) &&
        !visibleFileIds.has(edge.targetId)
      ) {
        continue;
      }

      const isEdgeSel = activeEdgeId === edge.id;
      const isEdgeHov = hovered?.kind === 'edge' && hovered.id === edge.id;
      const rawEdge = edge.meta?.rawEdge;
      const areaEdge =
        edge.kind === 'area_aggregate'
          ? effectiveStructure.areaEdges.find(
              (ae) => ae.sourceAreaId === edge.sourceAreaId && ae.targetAreaId === edge.targetAreaId
            )
          : undefined;
      const edgeSemCategory = rawEdge
        ? getEdgeSemanticCategory(rawEdge)
        : areaEdge
          ? summarizeEdgesSemantics(areaEdge.contributingEdges).category
          : 'import';
      const semStyle = resolveSemanticEdgeStyle(edgeSemCategory, theme);
      const isPathEdge = Boolean(rawEdge && highlightedPathEdgeIds?.has(rawEdge.id));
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
            : semStyle.color;

      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      if (semStyle.dash.length > 0) {
        ctx.setLineDash(semStyle.dash);
      }
      const baseWidth =
        edge.kind === 'area_aggregate'
          ? Math.min(2.6, 1.2 + Math.log2(edge.count + 1) * 0.4)
          : 1.25;
      const hovBoost = isEdgeHov ? 1.4 * Math.max(0.35, hoverAlpha) : 0;
      ctx.lineWidth =
        ((isPathEdge || isEdgeSel
          ? baseWidth + 1.4
          : isEdgeHov
            ? baseWidth + hovBoost
            : isIncidentToHov || isIncidentToSel
              ? baseWidth + 0.6
              : baseWidth) /
          screenScale) *
        vp.k;

      const dimOthers =
        (selectedNodeId !== null || hasHoverContext || hasPathHighlight) &&
        !isPathEdge &&
        !isEdgeSel &&
        !isEdgeHov &&
        !isIncidentToSel &&
        !isIncidentToHov &&
        !isIncidentToHovArea;
      const baseAlpha =
        isPathEdge || isEdgeSel || isEdgeHov || isIncidentToSel || isIncidentToHov
          ? 0.98
          : dimOthers
            ? 0.16
            : edge.kind === 'area_aggregate'
              ? validFocusedAreaId
                ? 0.56
                : 0.68
              : 0.62;
      ctx.globalAlpha = baseAlpha * edge.alpha;

      ctx.beginPath();
      ctx.moveTo(edge.q0x, edge.q0y);
      ctx.quadraticCurveTo(edge.q1x, edge.q1y, edge.q2x, edge.q2y);
      ctx.stroke();

      if (edge.hasArrow) {
        const headLen =
          ((edge.kind === 'area_aggregate' ? 8 : 6.5) / arrowScale) * vp.k;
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

      if (edge.pickable) {
        pickableEdges.push({ id: edge.id, points: edge.points });
        if (edge.meta) edgeById.set(edge.id, edge.meta);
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

    // 2. Subordinate membership spokes (faint containment cue, never dependency)
    for (const edge of scene.edges.values()) {
      if (edge.kind !== 'membership' || edge.alpha <= 0.01) continue;
      if (!visibleFileIds.has(edge.targetId)) continue;
      ctx.save();
      ctx.strokeStyle = isLight ? 'rgba(100, 116, 139, 0.14)' : 'rgba(148, 163, 184, 0.14)';
      ctx.globalAlpha = edge.alpha;
      ctx.lineWidth = (0.85 / arrowScale) * vp.k;
      ctx.beginPath();
      ctx.moveTo(edge.q0x, edge.q0y);
      ctx.lineTo(edge.q2x, edge.q2y);
      ctx.stroke();
      ctx.restore();
    }

    // 2b. Opt-in Historical Co-change overlay (undirected dashed-dotted violet; never a static dependency)
    if (cochangeAssociations.length > 0) {
      const staticPairKeys = new Set<string>();
      for (const edge of scene.edges.values()) {
        if (edge.kind === 'membership') continue;
        const a = edge.sourceAreaId ?? edge.sourceId;
        const b = edge.targetAreaId ?? edge.targetId;
        staticPairKeys.add(a <= b ? `${a}|${b}` : `${b}|${a}`);
      }
      ctx.save();
      ctx.strokeStyle = isLight ? '#6d28d9' : '#a78bfa';
      ctx.lineWidth = (1.6 / screenScale) * vp.k;
      ctx.setLineDash([6, 4, 2, 4]);
      for (const assoc of cochangeAssociations.slice(0, 30)) {
        const hubA = scene.hubs.get(assoc.entity_a);
        const hubB = scene.hubs.get(assoc.entity_b);
        if (!hubA || !hubB || hubA.alpha <= 0.05 || hubB.alpha <= 0.05) continue;
        const key = assoc.entity_a <= assoc.entity_b
          ? `${assoc.entity_a}|${assoc.entity_b}`
          : `${assoc.entity_b}|${assoc.entity_a}`;
        const hasStatic = staticPairKeys.has(key);
        const dx = hubB.sx - hubA.sx;
        const dy = hubB.sy - hubA.sy;
        const len = Math.hypot(dx, dy) || 1;
        const offset = hasStatic ? 12 : 0;
        const cx = (hubA.sx + hubB.sx) / 2 - (dy / len) * offset;
        const cy = (hubA.sy + hubB.sy) / 2 + (dx / len) * offset;
        const isIncident =
          !selectedAreaId ||
          selectedAreaId === assoc.entity_a ||
          selectedAreaId === assoc.entity_b;
        ctx.globalAlpha = (isIncident ? 0.78 : 0.22) * Math.min(hubA.alpha, hubB.alpha);
        ctx.beginPath();
        ctx.moveTo(hubA.sx, hubA.sy);
        ctx.quadraticCurveTo(cx, cy, hubB.sx, hubB.sy);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.restore();
    }

    // 3. Area Hub Nodes (drawn in CSS coordinates; exiting hubs fade stationary, non-pickable)
    const nodeScreenRects = (nodeAppearance === 'detailed' ? visibleFileMarks : []).map((m) => {
      if (m.shape.kind === 'circle') {
        const r = m.shape.radiusPx;
        return { x: m.sx - r, y: m.sy - r, width: r * 2, height: r * 2 };
      }
      return {
        x: m.sx - m.shape.widthPx / 2,
        y: m.sy - m.shape.heightPx / 2,
        width: m.shape.widthPx,
        height: m.shape.heightPx,
      };
    });

    const pickableHubs: PickableGlyph[] = [];
    const hubById = new Map<string, OverviewHub>();
    const presentedHubsDiag: Array<Record<string, unknown>> = [];
    const hubList = Array.from(scene.hubs.values());

    // Paint exiting hubs beneath shared/entering hubs so surviving marks sit cleanly on top
    hubList.sort((a, b) => (a.phase === 'exiting' ? 0 : 1) - (b.phase === 'exiting' ? 0 : 1));

    for (let hIdx = 0; hIdx < hubList.length; hIdx++) {
      const hubMark = hubList[hIdx];
      if (hubMark.alpha <= 0.01) continue;
      const radiusCss = hubMark.shape.kind === 'circle' ? hubMark.shape.radiusPx : 18;
      const areaColor = getAreaColor(hubMark.areaId, theme);
      const isExiting = hubMark.phase === 'exiting';
      const isSel = !isExiting && (selectedAreaId === hubMark.areaId || Boolean(hubMark.isFocused));
      const isEdgeEndpointHov = !isExiting && hoveredEdgeEndpoints.has(hubMark.areaId);
      const isHov = (hubMark.pickable && hovered?.kind === 'area' && hovered.id === hubMark.areaId) || isEdgeEndpointHov;

      if (hubMark.pickable) {
        pickableHubs.push({
          id: hubMark.areaId,
          shape: 'circle',
          sx: hubMark.sx,
          sy: hubMark.sy,
          rx: radiusCss,
          ry: radiusCss,
          order: hIdx,
        });
        if (hubMark.meta) hubById.set(hubMark.areaId, hubMark.meta);
      }

      ctx.save();
      ctx.globalAlpha = hubMark.alpha;

      if (isSel || isHov) {
        const haloAlpha = isHov && !isSel ? Math.max(0.25, hoverAlpha) : 0.85;
        ctx.save();
        ctx.globalAlpha = hubMark.alpha * haloAlpha;
        ctx.beginPath();
        ctx.arc(hubMark.sx, hubMark.sy, radiusCss + 5, 0, Math.PI * 2);
        ctx.strokeStyle = isSel ? (isLight ? '#4f46e5' : '#818cf8') : areaColor;
        ctx.lineWidth = (2.2 / Math.max(0.4, vp.k)) * vp.k;
        ctx.stroke();
        ctx.restore();
      }

      ctx.beginPath();
      ctx.arc(hubMark.sx, hubMark.sy, radiusCss, 0, Math.PI * 2);
      ctx.fillStyle = isLight ? '#ffffff' : '#0f172a';
      ctx.fill();
      ctx.save();
      ctx.globalAlpha =
        hubMark.alpha * (hubMark.isExternalContext ? 0.16 : isSel || isHov ? 0.34 : 0.24);
      ctx.fillStyle = areaColor;
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = isSel ? (isLight ? '#4f46e5' : '#818cf8') : areaColor;
      ctx.lineWidth = ((isSel || isHov ? 2.4 : 1.8) / Math.max(0.4, vp.k)) * vp.k;
      ctx.stroke();

      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      const title = fitTextMiddle(hubMark.label, 180, (s) => ctx.measureText(s).width, ctx.font);
      const tw = ctx.measureText(title).width;
      const lblW = tw + 10;
      const lblH = 18;
      const offsetCss = radiusCss + 6;
      const collidesLabelOrHub = (rx: number, ry: number, rw: number, rh: number) =>
        paintedLabels.some(
          (l) =>
            rx < l.x + l.width + 2 &&
            rx + rw + 2 > l.x &&
            ry < l.y + l.height + 2 &&
            ry + rh + 2 > l.y
        ) ||
        (nodeAppearance === 'detailed' &&
          nodeScreenRects.some(
            (c) =>
              rx < c.x + c.width + 1 &&
              rx + rw + 1 > c.x &&
              ry < c.y + c.height + 1 &&
              ry + rh + 1 > c.y
          ));

      const candidatesY = [
        hubMark.sy + offsetCss,
        hubMark.sy - offsetCss - lblH,
        hubMark.sy + offsetCss + 20,
        hubMark.sy - offsetCss - 38,
      ];
      let chosenCssY = candidatesY[0];
      let shouldDrawLabel = false;
      if (!isExiting) {
        let placed = false;
        for (const cyCss of candidatesY) {
          const sx = hubMark.sx - lblW / 2;
          if (!collidesLabelOrHub(sx, cyCss, lblW, lblH)) {
            chosenCssY = cyCss;
            placed = true;
            break;
          }
        }
        shouldDrawLabel = placed || nodeAppearance === 'compact' || isSel || isHov;
        lastHubLabelChoiceRef.current.set(hubMark.id, {
          drawn: shouldDrawLabel,
          dyCss: chosenCssY - hubMark.sy,
        });
      } else {
        const priorLabel = lastHubLabelChoiceRef.current.get(hubMark.id);
        if (priorLabel) {
          chosenCssY = hubMark.sy + priorLabel.dyCss;
          shouldDrawLabel = priorLabel.drawn;
        } else {
          shouldDrawLabel = nodeAppearance === 'compact' || isSel || isHov;
        }
      }
      if (shouldDrawLabel) {
        const sx = hubMark.sx - lblW / 2;
        if (!isExiting) {
          paintedLabels.push({
            id: hubMark.id,
            x: sx,
            y: chosenCssY,
            width: lblW,
            height: lblH,
            fontSize: 12,
          });
        }
        ctx.fillStyle = isLight ? 'rgba(248, 250, 252, 0.92)' : 'rgba(11, 17, 32, 0.88)';
        roundRect2D(ctx, hubMark.sx - tw / 2 - 5, chosenCssY, tw + 10, lblH, 4);
        ctx.fill();
        ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(title, hubMark.sx, chosenCssY + 2.5);
      }

      ctx.restore();

      presentedHubsDiag.push({
        id: hubMark.id,
        areaId: hubMark.areaId,
        title: hubMark.label,
        phase: hubMark.phase,
        alpha: hubMark.alpha,
        sx: hubMark.sx,
        sy: hubMark.sy,
        radiusPx: radiusCss,
        labelAnchorX: hubMark.sx,
        labelAnchorY: chosenCssY,
        pickable: hubMark.pickable,
        isFocused: Boolean(hubMark.isFocused),
      });
    }

    // 4. File Satellites (drawn in Detailed mode; exiting files fade stationary, non-pickable)
    const showFileLabels = vp.k >= 0.62 || Boolean(validFocusedAreaId);
    const occupiedFileLabels: Array<{ x: number; y: number; w: number; h: number }> = hubList
      .filter((h) => h.phase !== 'exiting')
      .map((h) => {
        const r = h.shape.kind === 'circle' ? h.shape.radiusPx : 24;
        return {
          x: h.sx - 70,
          y: h.sy - r - 4,
          w: 140,
          h: r * 2 + 28 * vp.k,
        };
      });
    const pickableNodes: PickableGlyph[] = [];
    const nodeById = new Map<string, OverviewFileNode>();
    const presentedNodesDiag: Array<Record<string, unknown>> = [];

    for (let nIdx = 0; nIdx < visibleFileMarks.length; nIdx++) {
      const fMark = visibleFileMarks[nIdx];
      const isExiting = fMark.phase === 'exiting';
      const isSel = !isExiting && selectedNodeId === fMark.id;
      const isEdgeEndpointHov = !isExiting && hoveredEdgeEndpoints.has(fMark.id);
      const isHov = (fMark.pickable && hovered?.kind === 'node' && hovered.id === fMark.id) || isEdgeEndpointHov;
      const isPathNode = !isExiting && Boolean(highlightedPathNodeIds?.has(fMark.id));
      const col = getAreaColor(fMark.areaId, theme);

      ctx.save();
      ctx.globalAlpha = fMark.alpha;

      if (fMark.shape.kind === 'circle') {
        const dotR = fMark.shape.radiusPx;
        if (fMark.pickable) {
          pickableNodes.push({
            id: fMark.id,
            shape: 'circle',
            sx: fMark.sx,
            sy: fMark.sy,
            rx: dotR,
            ry: dotR,
            order: nIdx,
          });
          if (fMark.meta) nodeById.set(fMark.id, fMark.meta);
        }
        if (isSel || isHov || isPathNode) {
          ctx.save();
          ctx.globalAlpha =
            fMark.alpha * (isHov && !isSel && !isPathNode ? Math.max(0.25, hoverAlpha) : 0.95);
          ctx.beginPath();
          ctx.arc(fMark.sx, fMark.sy, dotR + 3.5, 0, Math.PI * 2);
          ctx.strokeStyle =
            isPathNode || isSel
              ? isLight
                ? '#4f46e5'
                : '#818cf8'
              : isLight
                ? '#0f172a'
                : '#f8fafc';
          ctx.lineWidth = 2.2;
          ctx.stroke();
          ctx.restore();
        }
        ctx.beginPath();
        ctx.arc(fMark.sx, fMark.sy, dotR, 0, Math.PI * 2);
        ctx.fillStyle = col;
        const dimOpacity =
          (selectedNodeId !== null || hasPathHighlight) && !isSel && !isHov && !isPathNode
            ? 0.42
            : 0.92;
        ctx.globalAlpha = fMark.alpha * dimOpacity;
        ctx.fill();
        ctx.strokeStyle =
          isSel || isPathNode
            ? isLight
              ? '#4f46e5'
              : '#f8fafc'
            : isHov
              ? isLight
                ? '#0f172a'
                : '#f8fafc'
              : isLight
                ? 'rgba(15, 23, 42, 0.28)'
                : 'rgba(15, 23, 42, 0.65)';
        ctx.lineWidth = (isSel || isHov || isPathNode ? 2 : 1) * Math.min(1, vp.k / Math.max(0.2, vp.k));
        ctx.stroke();
      } else {
        const { widthPx, heightPx, cornerRadiusPx } = fMark.shape;
        const x = fMark.sx - widthPx / 2;
        const y = fMark.sy - heightPx / 2;
        const cardScale = widthPx / 128;
        if (fMark.pickable) {
          pickableNodes.push({
            id: fMark.id,
            shape: 'rect',
            sx: fMark.sx,
            sy: fMark.sy,
            rx: widthPx / 2,
            ry: heightPx / 2,
            order: nIdx,
          });
          if (fMark.meta) nodeById.set(fMark.id, fMark.meta);
        }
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
        ctx.lineWidth = (isSel || isPathNode ? 2 : isHov ? 1.6 : 1) * cardScale;
        roundRect2D(ctx, x, y, widthPx, heightPx, cornerRadiusPx);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = col;
        roundRect2D(
          ctx,
          x + 2 * cardScale,
          y + 4 * cardScale,
          4 * cardScale,
          Math.max(2, heightPx - 8 * cardScale),
          2 * cardScale
        );
        ctx.fill();

        ctx.save();
        ctx.translate(x, y);
        ctx.scale(cardScale, cardScale);
        ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const lbl = fitTextMiddle(
          fMark.label,
          128 - 18,
          (s) => ctx.measureText(s).width,
          ctx.font
        );
        const labelBox = {
          x: x + 12 * cardScale,
          y: fMark.sy - 6 * cardScale,
          w: Math.min(128 - 14, ctx.measureText(lbl).width) * cardScale,
          h: 12 * cardScale,
        };
        const overlapsLabel =
          !isSel &&
          !isHov &&
          occupiedFileLabels.some(
            (o) =>
              labelBox.x < o.x + o.w &&
              labelBox.x + labelBox.w > o.x &&
              labelBox.y < o.y + o.h &&
              labelBox.y + labelBox.h > o.y
          );
        if ((showFileLabels && !overlapsLabel) || isSel || isHov) {
          if (!isExiting) occupiedFileLabels.push(labelBox);
          ctx.fillText(lbl, 12, 16);
        }
        ctx.restore();
      }

      ctx.restore();

      presentedNodesDiag.push({
        id: fMark.id,
        areaId: fMark.areaId,
        label: fMark.label,
        phase: fMark.phase,
        alpha: fMark.alpha,
        sx: fMark.sx,
        sy: fMark.sy,
        shape: fMark.shape.kind,
        widthPx:
          fMark.shape.kind === 'circle' ? fMark.shape.radiusPx * 2 : fMark.shape.widthPx,
        heightPx:
          fMark.shape.kind === 'circle' ? fMark.shape.radiusPx * 2 : fMark.shape.heightPx,
        pickable: fMark.pickable,
      });
    }

    // Logical target edge representation & ledger (strictly excludes exiting ghosts)
    const targetVisibleEdges = selectTargetEdges(overview, hoveredNodeId, hoveredAreaId);
    const represented = new Set<string>();
    const edgeMarks = targetVisibleEdges
      .filter((e) => e.kind !== 'membership')
      .map((e) => {
        const ids = e.rawEdge
          ? [e.rawEdge.id]
          : effectiveStructure.areaEdges
              .find((a) => a.id === e.id)
              ?.contributingEdges.map((c) => c.id) ?? [];
        ids.forEach((id) => represented.add(id));
        const presented = scene.edges.get(`${e.kind}:${e.id}`);
        const pts =
          presented && presented.points.length >= 2
            ? presented.points
            : edgePoints(e).map((p) => ({ x: vp.x + p.x * vp.k, y: vp.y + p.y * vp.k }));
        return { id: e.id, contributorIds: ids, points: pts };
      });

    const visibleNodes = visibleFileMarks
      .filter((m) => m.phase !== 'exiting' && m.meta)
      .map((m) => m.meta!);

    paintedRef.current = {
      nodes: visibleNodes,
      edges: targetVisibleEdges,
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

    const isAnimating =
      activeTransitionRef.current !== null || animRafRef.current !== null;

    presentedFrameRef.current = {
      frameGeneration: frameGenRef.current,
      transitionGeneration: activeTransitionGen,
      fromScopeKey: activePlan ? activePlan.fromScopeKey : scene.scopeKey,
      toScopeKey: scene.scopeKey,
      appearance: nodeAppearance,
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

    (window as unknown as Record<string, unknown>).__prebaseGraphPresentation = {
      view: 'areas',
      scopeKey: validFocusedAreaId,
      revisionKey: `${snapshot.repository_id}:${snapshot.revision}`,
      appearance: nodeAppearance,
      lod: detailRef.current ? 'detail' : 'overview',
      transitionPhase: isAnimating ? 'animating' : 'settled',
      frameGeneration: frameGenRef.current,
      viewport: { ...vp },
      safeBounds: {
        x: 12,
        y: 12,
        width: live.cssWidth - 24,
        height: live.cssHeight - 24,
      },
      cards: visibleFileMarks
        .filter((m) => m.phase !== 'exiting')
        .map((m) => {
          if (m.shape.kind === 'circle') {
            const r = Math.max(3.5, m.shape.radiusPx);
            return { id: m.id, x: m.sx - r, y: m.sy - r, width: r * 2, height: r * 2 };
          }
          return {
            id: m.id,
            x: m.sx - m.shape.widthPx / 2,
            y: m.sy - m.shape.heightPx / 2,
            width: m.shape.widthPx,
            height: m.shape.heightPx,
            fontSize: 11,
          };
        }),
      labels: paintedLabels,
      edges: edgeMarks,
      ledger: {
        eligible: snapshot.edges.length,
        individual: targetVisibleEdges.filter((e) => e.kind === 'file').length,
        aggregate: targetVisibleEdges.filter((e) => e.kind === 'area_aggregate').length,
        represented: represented.size,
        deferred: Math.max(0, snapshot.edges.length - represented.size),
        omitted: 0,
      },
    };
  }, [
    buildTargetScene,
    computeTargetViewport,
    effectiveStructure,
    highlightedPathEdgeIds,
    hovered,
    links,
    nodeAppearance,
    overview,
    selectTargetEdges,
    selectedAggEdgeId,
    selectedAreaId,
    selectedEdgeId,
    selectedNodeId,
    cochangeAssociations,
    snapshot.edges.length,
    snapshot.repository_id,
    snapshot.revision,
    theme,
    validFocusedAreaId,
  ]);

  drawRef.current = drawFrame;

  const startRearrangeTransition = useCallback(
    (
      sourceScene: PresentedAreaScene<OverviewHub, OverviewFileNode, OverviewEdge>,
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
      const targetScene = buildTargetScene(targetVp, m.cssWidth, m.cssHeight);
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
      // Paint exact t=0 frame immediately so frame 1 never flashes destination layout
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
    [buildTargetScene, cancelAnimation, cancelTransition, requestDraw]
  );

  const computeTargetViewportRef = useRef(computeTargetViewport);
  computeTargetViewportRef.current = computeTargetViewport;
  const startRearrangeTransitionRef = useRef(startRearrangeTransition);
  startRearrangeTransitionRef.current = startRearrangeTransition;

  useLayoutEffect(() => {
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
          fitToViewRef.current(true);
        } else if (sizeChanged && activeTransitionRef.current && lastPaintedSceneRef.current) {
          const rebasedTarget = computeTargetViewportRef.current();
          startRearrangeTransitionRef.current(lastPaintedSceneRef.current, rebasedTarget);
          return;
        }
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        drawRef.current();
      }
    };
    measureAndDraw();
    const ro = new ResizeObserver(measureAndDraw);
    ro.observe(container);
    const onVisibilityChange = () => {
      if (document.hidden) {
        cancelAnimation();
        cancelTransition();
        if (hoverAnimRafRef.current !== null) {
          cancelAnimationFrame(hoverAnimRafRef.current);
          hoverAnimRafRef.current = null;
        }
      } else {
        requestDraw();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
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

  const prevAppearanceRef = useRef(nodeAppearance);
  const prevFocusedAreaRef = useRef<string | null>(validFocusedAreaId);
  // Continuity-preserving keyed rearrangement on area focus changes;
  // appearance-only toggles preserve Campaign 31's immediate all-mark fit flight,
  // and revision switches invalidate all ghosts cleanly.
  useLayoutEffect(() => {
    const revisionKey = `${snapshot.repository_id}:${snapshot.revision}`;
    const nextScope = `${validFocusedAreaId ?? '__all__'}:${nodeAppearance}`;
    if (prevScopeKeyRef.current === null || prevRevisionKeyRef.current === null) {
      prevScopeKeyRef.current = nextScope;
      prevRevisionKeyRef.current = revisionKey;
      prevAppearanceRef.current = nodeAppearance;
      prevFocusedAreaRef.current = validFocusedAreaId;
      return;
    }

    const revisionChanged = prevRevisionKeyRef.current !== revisionKey;
    if (revisionChanged) {
      prevRevisionKeyRef.current = revisionKey;
      prevScopeKeyRef.current = nextScope;
      prevAppearanceRef.current = nodeAppearance;
      prevFocusedAreaRef.current = validFocusedAreaId;
      cancelTransition();
      lastPaintedSceneRef.current = null;
      viewportByScopeRef.current.clear();
      lastHubLabelChoiceRef.current.clear();
      fitToView(true);
      return;
    }

    const focusedAreaChanged = prevFocusedAreaRef.current !== validFocusedAreaId;
    const appearanceChanged = prevAppearanceRef.current !== nodeAppearance;
    prevFocusedAreaRef.current = validFocusedAreaId;
    prevAppearanceRef.current = nodeAppearance;
    if (prevScopeKeyRef.current !== nextScope || appearanceChanged) {
      viewportByScopeRef.current.set(prevScopeKeyRef.current, { ...viewportRef.current });
      prevScopeKeyRef.current = nextScope;

      const saved = !appearanceChanged ? viewportByScopeRef.current.get(nextScope) : undefined;
      const computed = computeTargetViewport();
      const targetVp = saved && nextScope.startsWith('__all__:') ? saved : computed;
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
        cancelTransition();
        viewportRef.current = targetVp;
        hasFittedRef.current = true;
        requestDraw();
      }
    } else {
      requestDraw();
    }
  }, [
    snapshot.repository_id,
    snapshot.revision,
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
    cancelTransition,
    computeTargetViewport,
    fitToView,
    requestDraw,
    startRearrangeTransition,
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
          transitionRafRef.current === null && activeTransitionRef.current === null &&
          painted.vp.x === vp.x && painted.vp.y === vp.y && painted.vp.k === vp.k ? painted : null;
      };
      (window as unknown as Record<string, unknown>).__prebaseNormal2DOverviewDebug = {
        getFrameGeneration: () => frameGenRef.current,
        getViewport: () => ({ ...viewportRef.current }),
        getBounds: () => ({ ...overview.bounds }),
        getFitZoom: () => fitZoomRef.current,
        getFocusedAreaId: () => validFocusedAreaId,
        getPresentedFrame: () =>
          presentedFrameRef.current ? structuredClone(presentedFrameRef.current) : null,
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
      if (!isVisibleRef.current || document.hidden) {
        hoverAnimRafRef.current = null;
        return;
      }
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
        const matchedAreaEdge = effectiveStructure.areaEdges.find(
          (ae) => ae.sourceAreaId === edge.sourceAreaId && ae.targetAreaId === edge.targetAreaId
        );
        const sem = matchedAreaEdge
          ? summarizeEdgesSemantics(matchedAreaEdge.contributingEdges)
          : null;
        const semStyle = resolveSemanticEdgeStyle(sem?.category ?? 'import', theme);
        const kindParts: string[] = [];
        if (sem) {
          if (sem.kindCounts.Import > 0) kindParts.push(`${sem.kindCounts.Import} import`);
          if (sem.kindCounts.Export > 0) kindParts.push(`${sem.kindCounts.Export} re-export`);
          if (sem.kindCounts.DynamicImport > 0) kindParts.push(`${sem.kindCounts.DynamicImport} dynamic`);
          if (sem.kindCounts.TypeOnly > 0) kindParts.push(`${sem.kindCounts.TypeOnly} type-only`);
        }
        return {
          id: edge.id,
          kind: 'edge',
          screenX: sx,
          screenY: sy,
          radiusX: 6,
          radiusY: 6,
          title: `${edge.sourceAreaId} → ${edge.targetAreaId}`,
          subtitle: `${semStyle.label} · ${edge.count} ${edge.count === 1 ? 'file pair' : 'file pairs'}${sem && sem.totalOccurrences !== edge.count ? ` (${sem.totalOccurrences} refs)` : ''}`,
          meta: kindParts.length > 0 ? `${kindParts.join(' · ')} · Click to inspect` : 'Click to inspect evidence',
          accentColor: semStyle.color,
        };
      }
      const srcName = edge.rawEdge
        ? snapshot.nodes.find((n) => n.id === edge.rawEdge?.source_file_id)?.filename ?? edge.sourceId
        : edge.sourceId;
      const tgtName = edge.rawEdge
        ? snapshot.nodes.find((n) => n.id === edge.rawEdge?.target_file_id)?.filename ?? edge.targetId
        : edge.targetId;
      const rawSem = edge.rawEdge ? getEdgeSemanticCategory(edge.rawEdge) : 'import';
      const rawStyle = resolveSemanticEdgeStyle(rawSem, theme);
      const occCount = edge.rawEdge?.evidence.length ?? 0;
      return {
        id: edge.id,
        kind: 'edge',
        screenX: sx,
        screenY: sy,
        radiusX: 6,
        radiusY: 6,
        title: `${srcName} → ${tgtName}`,
        subtitle: `${rawStyle.label}${occCount > 0 ? ` · ${occCount} ${occCount === 1 ? 'ref' : 'refs'}` : ''}`,
        meta: edge.rawEdge?.resolution_status ? `${edge.rawEdge.resolution_status} · Click to inspect` : 'Click to inspect evidence',
        accentColor: rawStyle.color,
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
        <div style={{ position: 'relative', display: 'inline-flex' }}>
          <button
            type="button"
            className={`comparison-seg-btn ${showLegend ? 'active' : ''}`}
            aria-expanded={showLegend}
            onClick={() => setShowLegend((v) => !v)}
            data-testid="edge-legend-toggle"
            title="Show connection color & pattern legend"
          >
            Edge key
          </button>
          {showLegend && (
            <div
              role="region"
              aria-label="Connection semantics legend"
              data-testid="edge-legend-popover"
              style={{
                position: 'absolute',
                top: 'calc(100% + 6px)',
                left: 0,
                zIndex: 30,
                minWidth: 210,
                padding: '8px 10px',
                borderRadius: 8,
                background: theme === 'light' ? 'rgba(255,255,255,0.98)' : 'rgba(15,23,42,0.97)',
                border: `1px solid ${theme === 'light' ? 'rgba(23,34,56,0.14)' : 'rgba(216,226,248,0.16)'}`,
                boxShadow: '0 8px 24px rgba(0,0,0,0.22)',
                fontSize: 11,
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              {(['import', 'export', 'dynamic', 'type_only', 'mixed'] as const).map((cat) => {
                const st = resolveSemanticEdgeStyle(cat, theme);
                return (
                  <div key={cat} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <svg width="24" height="8" aria-hidden="true">
                      <line
                        x1="0"
                        y1="4"
                        x2="24"
                        y2="4"
                        stroke={st.color}
                        strokeWidth="2.2"
                        strokeDasharray={st.dash.length ? st.dash.join(' ') : undefined}
                      />
                    </svg>
                    <span style={{ color: theme === 'light' ? '#172238' : '#eef1fa' }}>{st.label}</span>
                  </div>
                );
              })}
              {cochangeAssociations.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 3, borderTop: `1px solid ${theme === 'light' ? 'rgba(23,34,56,0.1)' : 'rgba(216,226,248,0.12)'}` }}>
                  <svg width="24" height="8" aria-hidden="true">
                    <line
                      x1="0"
                      y1="4"
                      x2="24"
                      y2="4"
                      stroke={theme === 'light' ? '#6d28d9' : '#a78bfa'}
                      strokeWidth="2.2"
                      strokeDasharray="6 4 2 4"
                    />
                  </svg>
                  <span style={{ color: theme === 'light' ? '#172238' : '#eef1fa' }}>Co-change (Git history; not a dependency)</span>
                </div>
              )}
            </div>
          )}
        </div>
        <span className="graph-context-hint">
          {nodeAppearance === 'compact'
            ? validFocusedAreaId
              ? `${overview.hubs.length} of ${overview.totalAreaCount} areas · ${overview.eligibleFileCount} files in scope`
              : `${overview.totalAreaCount} areas · ${overview.eligibleFileCount} files`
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
