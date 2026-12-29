import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CochangeAssociation, DependencyEdge, FileNode, GraphSnapshot } from '../../types/graph';
import { getAreaColor, getFileTypeInfo } from '../network/fileTypeColors';
import { getAreaIdForPath, type AreaEdge, type DerivedRepositoryStructure } from '../../utils/repositoryAreas';
import { getLanguageFilterOpacity, matchesLanguageFilter, LanguageFilterType } from '../../utils/languageFilter';
import {
  deriveFocusedRelationshipGraph,
} from './deriveRelationshipGraph';
import {
  CanvasFrameMetrics,
  measureCanvasFrameMetrics,
  subscribeDprChange,
  syncCanvasBackingStore,
} from '../../utils/canvasFrameMetrics';
import {
  getReservedHalfExtents,
  NETWORK_CARD_FOCUS_H as NET_CARD_FOCUS_H,
  NETWORK_CARD_FOCUS_W as NET_CARD_FOCUS_W,
  NETWORK_CARD_NEIGHBOR_H as NET_CARD_NEIGHBOR_H,
  NETWORK_CARD_NEIGHBOR_W as NET_CARD_NEIGHBOR_W,
} from './relationshipGeometry';
import {
  computeRelationshipLayout,
  LayoutBounds,
  LayoutEdge,
  LayoutNode,
  RelationshipLayoutResult,
  selectEffectiveArrangement,
} from './relationshipLayout';
import {
  RelationshipArrangement,
  RelationshipDepth,
  RelationshipDirection,
  RelationshipFocus,
  RelationshipGraphData,
  RelationshipNodeAppearance,
} from './relationshipTypes';
import {
  fitViewportToBounds,
  frameFocusReadable,
  fitGroupedLayoutToViewport,
  computeGroupedHeaderMetrics,
  groupedCardScreenSize,
  GROUPED_HEADER_HEIGHT,
  recenterViewportForResize,
  type Viewport2D,
} from './relationshipViewport';
import { computeRelationshipLayoutKey } from './relationshipLayoutKey';
import {
  applyFocusedNetworkPreset,
  computeFocusedNetworkSeed,
  FocusedNetworkLayoutPreset,
  reconcileFocusedNetworkSimulation,
  resetFocusedNetworkSimulation,
  SimNode,
  SimState,
  stepFocusedNetworkSimulation,
} from './focusedNetworkPhysics';
import { useSystemReducedMotion } from '../../utils/motionPolicy';
import {
  createHoverHysteresisController,
  HoverHysteresisController,
  HOVER_RELEASE_GRACE_PERIOD_MS,
} from '../network/hoverHysteresis';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Search,
  AlertCircle,
  FileCode,
  Layers,
  Maximize2,
  RotateCcw,
  X,
} from 'lucide-react';
import type { SpatialSourceFrame, SpatialSourceMark } from './spatialTransition';
import { fitTextEnd, fitTextPrefix, fitTextMiddle } from '../../utils/textFitting';
import { computeNormalizedWheelZoom } from '../../utils/viewport2DMath';
import { Normal2DOverview } from './Normal2DOverview';
import {
  chooseDetailLevel,
  getEdgeSemanticCategory,
  projectLinks,
  limitLiteralLinks,
  summarizeEdgesSemantics,
  type DetailLevel,
  type LinkVisibility,
  type LinkLedger,
  type PresentationFrame,
} from '../../utils/graphPresentation';
import { resolveSemanticEdgeStyle } from '../network/render/networkEdgeVisual';
import { groupRelationshipLayout, type RelationshipGroup } from './relationshipPresentation';
import { routeLayeredEdges } from './relationshipRouting';
import { ProductSelect } from '../../components/ProductSelect';
import { GraphHoverTooltip, type GraphHoverTooltipTarget } from './GraphHoverTooltip';
import { pickEdgeAtScreenPoint, pickGlyphAtScreenPoint } from './graphPicking';
import './RelationshipCanvas.css';

export type { Viewport2D } from './relationshipViewport';

declare global {
  interface Window {
    __prebaseRelationshipDebug?: {
      mode: RelationshipArrangement;
      appearance: RelationshipNodeAppearance;
      focusKind: 'file' | 'area' | null;
      focusAreaId: string | null;
      preset: FocusedNetworkLayoutPreset;
      frameGeneration: number;
      gesture?: { hitId: string | null; phase: string; pointerId: number | null; captured: boolean };
      cssRect?: { left: number; top: number; width: number; height: number };
      simSettled: boolean;
      simAlpha: number;
      simNodeCount: number;
      simNodes: Array<{
        id: string;
        role: string;
        x: number;
        y: number;
        vx: number;
        vy: number;
        isFocus: boolean;
        pinned: boolean;
      }>;
      layout: {
        focusNodeId: string | null;
        nodesCount: number;
        edgesCount: number;
        bounds: LayoutBounds;
      };
      dimensions: { width: number; height: number };
      viewport: Viewport2D;
      canvas: { width: number; height: number };
      renderedNodeCount: number;
      renderedEdgeCount: number;
      nodes: Array<{
        id: string;
        role: string;
        x: number;
        y: number;
        width: number;
        height: number;
        screenX: number;
        screenY: number;
      }>;
    };
  }
}

interface RelationshipCanvasProps {
  snapshot: GraphSnapshot | null;
  focus?: RelationshipFocus;
  focusNodeId: string | null;
  repoStructure?: DerivedRepositoryStructure | null;
  selectedNodeId: string | null;
  selectedAreaId?: string | null;
  selectedEdgeId: string | null;
  highlightedPathNodeIds?: ReadonlySet<string>;
  highlightedPathEdgeIds?: ReadonlySet<string>;
  languageFilter?: LanguageFilterType;
  onSelectNode: (node: FileNode | null) => void;
  onSelectArea?: (areaId: string) => void;
  onSelectAreaEdge?: (edge: AreaEdge) => void;
  onSelectEdge: (edge: DependencyEdge | null) => void;
  onRefocusNode: (nodeId: string) => void;
  onBackFocus?: () => void;
  canGoBack?: boolean;
  backTargetName?: string | null;
  fitViewTrigger?: number;
  resetViewTrigger?: number;
  zoomInTrigger?: number;
  zoomOutTrigger?: number;
  initialViewport?: Viewport2D;
  onViewportChange?: (viewport: Viewport2D) => void;
  missingFocusPath?: string | null;
  theme?: 'dark' | 'light';
  onAnnounce?: (message: string) => void;
  isVisible?: boolean;
  nodeAppearance?: RelationshipNodeAppearance;
  onNodeAppearanceChange?: (appearance: RelationshipNodeAppearance) => void;
  onEffectiveArrangementChange?: (arrangement: RelationshipArrangement) => void;
  networkPreset?: FocusedNetworkLayoutPreset;
  layoutResetCounter?: number;
  onResetNetworkLayout?: () => void;
  onExit2D?: () => void;
  captureFrameRef?: React.MutableRefObject<(() => SpatialSourceFrame | null) | null>;
  network2DView?: 'areas' | 'relationships';
  onSelectNetwork2DView?: (next: 'areas' | 'relationships') => void;
  areaMapFocusedAreaId?: string | null;
  onAreaMapFocusedAreaChange?: (areaId: string | null) => void;
  cochangeAssociations?: CochangeAssociation[];
}

function intersectCardBoundary(
  cx: number,
  cy: number,
  w: number,
  h: number,
  tx: number,
  ty: number,
  pad = 0
): { x: number; y: number } {
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const hw = w / 2 + pad;
  const hh = h / 2 + pad;
  const scaleX = dx !== 0 ? hw / Math.abs(dx) : Infinity;
  const scaleY = dy !== 0 ? hh / Math.abs(dy) : Infinity;
  const t = Math.min(scaleX, scaleY);
  return { x: cx + dx * t, y: cy + dy * t };
}

export const RelationshipCanvas: React.FC<RelationshipCanvasProps> = ({
  snapshot,
  focus,
  focusNodeId,
  repoStructure = null,
  selectedNodeId,
  selectedAreaId = null,
  selectedEdgeId,
  highlightedPathNodeIds,
  highlightedPathEdgeIds,
  languageFilter = 'all',
  onSelectNode,
  onSelectArea,
  onSelectAreaEdge,
  onSelectEdge,
  onRefocusNode,
  onBackFocus,
  canGoBack = false,
  backTargetName = null,
  fitViewTrigger = 0,
  resetViewTrigger = 0,
  zoomInTrigger = 0,
  zoomOutTrigger = 0,
  initialViewport,
  onViewportChange,
  missingFocusPath = null,
  theme = 'dark',
  onAnnounce,
  isVisible = true,
  nodeAppearance = 'compact',
  onNodeAppearanceChange,
  onEffectiveArrangementChange,
  networkPreset = 'balanced',
  layoutResetCounter = 0,
  onResetNetworkLayout,
  onExit2D,
  captureFrameRef,
  network2DView = 'areas',
  onSelectNetwork2DView,
  areaMapFocusedAreaId,
  onAreaMapFocusedAreaChange,
  cochangeAssociations = [],
}) => {
  const effectiveFocus: RelationshipFocus = useMemo(
    () => focus ?? (focusNodeId ? { kind: 'file', nodeId: focusNodeId } : null),
    [focus, focusNodeId]
  );
  const focusKey = useMemo(
    () =>
      effectiveFocus?.kind === 'file'
        ? `file:${effectiveFocus.nodeId}`
        : effectiveFocus?.kind === 'area'
          ? `area:${effectiveFocus.areaId}`
          : null,
    [effectiveFocus]
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const systemReducedMotion = useSystemReducedMotion();
  const prefersReducedMotion =
    systemReducedMotion ||
    (typeof document !== 'undefined' && document.documentElement.getAttribute('data-motion') === 'disabled');
  const nodeAppearanceRef = useRef<RelationshipNodeAppearance>(nodeAppearance);
  nodeAppearanceRef.current = nodeAppearance;
  const networkPresetRef = useRef<FocusedNetworkLayoutPreset>(networkPreset);
  networkPresetRef.current = networkPreset;
  const simRef = useRef<SimState | null>(null);
  const draggedSimNodeIdRef = useRef<string | null>(null);
  const dragNodeOffsetRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const simLastTimeRef = useRef<number | null>(null);
  const frameGenerationRef = useRef<number>(0);

  // Layout & Traversal Configuration
  const [depth, setDepth] = useState<RelationshipDepth>(1);
  const [direction, setDirection] = useState<RelationshipDirection>('both');
  const [searchFilter, setSearchFilter] = useState('');
  const [linkVisibility, setLinkVisibility] = useState<LinkVisibility>('auto');
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const [openLinkId, setOpenLinkId] = useState<string | null>(null);
  const [memberQuery, setMemberQuery] = useState('');
  const [dockOpen, setDockOpen] = useState(false);
  const [dockTab, setDockTab] = useState<'files' | 'connections'>('files');
  useEffect(() => {
    if (openLinkId) {
      setDockOpen(true);
      setDockTab('connections');
    } else if (openGroupId) {
      setDockOpen(true);
      setDockTab('files');
    }
  }, [openGroupId, openLinkId]);
  const detailLevelRef = useRef<DetailLevel>('overview');
  const denseFrameRef = useRef<PresentationFrame | null>(null);
  const denseGroupsRef = useRef<RelationshipGroup[]>([]);
  const denseDrawnEdgeIdsRef = useRef<Set<string>>(new Set());
  const denseInteractionFrameRef = useRef<PresentationFrame | null>(null);
  const paintedDenseLayoutRef = useRef<RelationshipLayoutResult | null>(null);
  const [paintLedger, setPaintLedger] = useState<LinkLedger | null>(null);
  const publishLedger = (ledger: LinkLedger) => setPaintLedger(previous =>
    previous && Object.keys(ledger).every(key => previous[key as keyof LinkLedger] === ledger[key as keyof LinkLedger]) ? previous : ledger);

  // 2D Viewport Camera State
  const [viewport, setViewport] = useState<Viewport2D>(() => {
    return initialViewport || { panX: 0, panY: 0, zoom: 1.0 };
  });

  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  // Track dragging state & active pointer
  const gestureDebugRef = useRef({ hitId: null as string | null, phase: 'idle', pointerId: null as number | null, captured: false });
  const isDraggingRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const dragStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const hasDraggedRef = useRef(false);

  // Hover state
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [hoveredCompactId, setHoveredCompactId] = useState<string | null>(null);
  const [hoverTooltip, setHoverTooltip] = useState<GraphHoverTooltipTarget | null>(null);
  const hoveredNodeIdRef = useRef<string | null>(null);
  hoveredNodeIdRef.current = hoveredNodeId;
  const hoveredEdgeIdRef = useRef<string | null>(null);
  hoveredEdgeIdRef.current = hoveredEdgeId;

  useEffect(() => {
    setHoveredNodeId(null);
    setHoveredEdgeId(null);
    setHoveredCompactId(null);
    setHoverTooltip(null);
  }, [focusNodeId, network2DView, nodeAppearance, isVisible]);

  // Keyboard navigation focus state
  const [keyboardNodeId, setKeyboardNodeId] = useState<string | null>(null);

  // 1. Derive Relationship Graph
  const graphData: RelationshipGraphData = useMemo(() => {
    return deriveFocusedRelationshipGraph(snapshot, effectiveFocus, repoStructure, {
      depth,
      direction,
      maxNodes: 120,
      maxEdges: 240,
    });
  }, [snapshot, effectiveFocus, repoStructure, depth, direction]);

  // Dimensions & live frame metrics
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const liveMetricsRef = useRef<CanvasFrameMetrics>({
    cssWidth: 800,
    cssHeight: 600,
    backingWidth: 800,
    backingHeight: 600,
    dpr: 1,
    valid: false,
  });
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const rafIdRef = useRef<number | null>(null);
  const renderFrameRef = useRef<() => void>(() => { });

  const requestRender = useCallback(() => {
    if (!isVisibleRef.current || rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      renderFrameRef.current();
    });
  }, []);

  const hasActiveCanvas =
    network2DView === 'relationships' &&
    Boolean(focusKey && (graphData.focusNode || graphData.focusArea));

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || !hasActiveCanvas) return;

    const handleMetrics = (metrics: CanvasFrameMetrics) => {
      if (!metrics.valid) return;
      const prev = liveMetricsRef.current;
      liveMetricsRef.current = metrics;
      const intW = Math.round(metrics.cssWidth);
      const intH = Math.round(metrics.cssHeight);
      if (
        prev.valid &&
        (prev.cssWidth !== metrics.cssWidth ||
          prev.cssHeight !== metrics.cssHeight ||
          prev.backingWidth !== metrics.backingWidth ||
          prev.backingHeight !== metrics.backingHeight)
      ) {
        // Always schedule a repaint when logical CSS or backing dimensions change,
        // even if rounded integer `dimensions` stays unchanged across fractional steps.
        requestRender();
      }
      setDimensions((cur) => (cur.width === intW && cur.height === intH ? cur : { width: intW, height: intH }));
    };

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        handleMetrics(measureCanvasFrameMetrics(el, entry));
      }
    });

    try {
      ro.observe(el, { box: 'device-pixel-content-box' } as ResizeObserverOptions);
    } catch {
      ro.observe(el);
    }

    const unsubDpr = subscribeDprChange(() => {
      handleMetrics(measureCanvasFrameMetrics(el));
    });

    const handleTransitionSettle = (ev: TransitionEvent) => {
      if (ev.propertyName === 'width' || ev.propertyName === 'flex-basis' || ev.propertyName === 'max-width') {
        handleMetrics(measureCanvasFrameMetrics(el));
      }
    };
    const workspaceRoot = el.closest('.workspace-container') ?? document;
    workspaceRoot.addEventListener('transitionend', handleTransitionSettle as EventListener);
    workspaceRoot.addEventListener('transitioncancel', handleTransitionSettle as EventListener);

    // Initial measurement
    handleMetrics(measureCanvasFrameMetrics(el));

    return () => {
      ro.disconnect();
      unsubDpr();
      workspaceRoot.removeEventListener('transitionend', handleTransitionSettle as EventListener);
      workspaceRoot.removeEventListener('transitioncancel', handleTransitionSettle as EventListener);
    };
  }, [requestRender, hasActiveCanvas]);

  // Layout family is an explicit choice, never a density fallback.
  const [spatialLayout, setSpatialLayout] = useState(false);
  const effectiveArrangement: RelationshipArrangement = spatialLayout
    ? 'network' : selectEffectiveArrangement(graphData, dimensions);
  const effectiveArrangementRef = useRef<RelationshipArrangement>(effectiveArrangement);
  effectiveArrangementRef.current = effectiveArrangement;

  useEffect(() => {
    onEffectiveArrangementChange?.(effectiveArrangement);
  }, [effectiveArrangement, onEffectiveArrangementChange]);

  // 3. Compute Dense Layout
  const layout: RelationshipLayoutResult = useMemo(() => {
    return computeRelationshipLayout(graphData, dimensions);
  }, [graphData, dimensions]);

  // Keep layout in ref for event handlers & RAF loop
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const groupedLayout = useMemo(() => groupRelationshipLayout(layout, nodeAppearance), [layout, nodeAppearance]);
  const groupedLayoutRef = useRef(groupedLayout);
  groupedLayoutRef.current = groupedLayout;
  const linkVisibilityRef = useRef(linkVisibility);
  linkVisibilityRef.current = linkVisibility;
  const denseFitBounds = useMemo<LayoutBounds>(() => {
    if (groupedLayout.isLiteral) return layout.bounds;
    const groups = groupedLayout.groups;
    if (!groups.length) return layout.bounds;
    const minX = Math.min(...groups.map(g => g.x - 130));
    const maxX = Math.max(...groups.map(g => g.x + 130));
    const minY = Math.min(...groups.map(g => g.y - 90));
    const maxY = Math.max(...groups.map(g => g.y + 50));
    return {
      minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY,
      centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2
    };
  }, [layout.bounds, layout.nodes.length, groupedLayout]);
  const denseProjection = useMemo(() => projectLinks(
    graphData.edges.map(e => e.edge), groupedLayout.groupByFile, linkVisibility,
    new Set([selectedNodeId, focusNodeId, openGroupId].filter((id): id is string => Boolean(id))),
    nodeAppearance === 'compact', graphData.omission.omittedEdges,
  ), [graphData, groupedLayout, linkVisibility, selectedNodeId, focusNodeId, openGroupId, nodeAppearance]);
  const denseProjectionRef = useRef(denseProjection);
  denseProjectionRef.current = denseProjection;
  useEffect(() => { setOpenGroupId(null); setOpenLinkId(null); setMemberQuery(''); setLinkVisibility('auto'); }, [focusKey]);
  useEffect(() => { setOpenGroupId(null); setOpenLinkId(null); }, [snapshot]);

  const computeSimBounds = useCallback((sim: SimState | null): LayoutBounds => {
    if (!sim || (sim.nodes.length === 0 && !sim.hasAreaAnchor)) {
      return { minX: -200, maxX: 200, minY: -150, maxY: 150, width: 400, height: 300, centerX: 0, centerY: 0 };
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const focusExt = getReservedHalfExtents(true, 'network');
    const neighborExt = getReservedHalfExtents(false, 'network');
    const margin = 24;
    if (sim.hasAreaAnchor) {
      minX = Math.min(minX, sim.rootX - focusExt.halfW - margin);
      maxX = Math.max(maxX, sim.rootX + focusExt.halfW + margin);
      minY = Math.min(minY, sim.rootY - focusExt.halfH - margin);
      maxY = Math.max(maxY, sim.rootY + focusExt.halfH + margin + 16);
    }
    for (const n of sim.nodes) {
      const ext = n.isFocus ? focusExt : neighborExt;
      const padX = Math.max(n.radius + 40, ext.halfW + margin);
      const padY = Math.max(n.radius + 40, ext.halfH + margin + 12);
      minX = Math.min(minX, n.x - padX);
      maxX = Math.max(maxX, n.x + padX);
      minY = Math.min(minY, n.y - padY);
      maxY = Math.max(maxY, n.y + padY);
    }
    return {
      minX,
      maxX,
      minY,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
      centerX: (minX + maxX) / 2,
      centerY: (minY + maxY) / 2,
    };
  }, []);

  // Reconcile local physics simulation with authoritative graphData
  useEffect(() => {
    simRef.current = reconcileFocusedNetworkSimulation(simRef.current, graphData, networkPresetRef.current);
  }, [graphData]);

  // Smoothly transition preset when preset changes
  const prevPresetRef = useRef<FocusedNetworkLayoutPreset>(networkPreset);
  useEffect(() => {
    if (prevPresetRef.current === networkPreset) return;
    prevPresetRef.current = networkPreset;
    if (simRef.current) {
      applyFocusedNetworkPreset(simRef.current, graphData, networkPreset, prefersReducedMotion);
      simLastTimeRef.current = null;
      requestRender();
    }
  }, [networkPreset, graphData, prefersReducedMotion, requestRender]);

  // Reset layout when layoutResetCounter increments
  const prevResetCounterRef = useRef(layoutResetCounter);
  useEffect(() => {
    if (prevResetCounterRef.current === layoutResetCounter) return;
    prevResetCounterRef.current = layoutResetCounter;
    draggedSimNodeIdRef.current = null;
    isDraggingRef.current = false;
    activePointerIdRef.current = null;
    if (simRef.current) {
      resetFocusedNetworkSimulation(simRef.current, prefersReducedMotion);
      simLastTimeRef.current = null;
      requestRender();
    }
    if (effectiveArrangementRef.current === 'network' && containerRef.current) {
      const w = containerRef.current.clientWidth || dimensions.width;
      const h = containerRef.current.clientHeight || dimensions.height;
      const rootNode = simRef.current?.nodesById.get(focusNodeId || '');
      const focusPos = rootNode
        ? { x: rootNode.x, y: rootNode.y }
        : { x: simRef.current?.rootX ?? 0, y: simRef.current?.rootY ?? 0 };
      const nextVp = frameFocusReadable(computeSimBounds(simRef.current), focusPos, w, h, 0);
      setViewport(nextVp);
      onViewportChange?.(nextVp);
    }
  }, [layoutResetCounter, prefersReducedMotion, dimensions.width, dimensions.height, focusNodeId, computeSimBounds, onViewportChange]);

  // Fit view helper
  const applyViewport = useCallback(
    (next: Viewport2D) => {
      setViewport(next);
      onViewportChange?.(next);
    },
    [onViewportChange]
  );

  // Track whether the user has deliberately moved the camera, so a container
  // resize preserves their framing instead of snapping back to a global fit.
  const hasUserAdjustedViewRef = useRef(false);

  const fitToGraph = useCallback(
    (bounds: LayoutBounds, width: number, height: number) => {
      if (
        effectiveArrangementRef.current !== 'network' &&
        nodeAppearanceRef.current === 'compact' &&
        groupedLayoutRef.current.groups.length > 0
      ) {
        applyViewport(
          fitGroupedLayoutToViewport(
            groupedLayoutRef.current.groups,
            layoutRef.current.headers,
            width,
            height,
            0
          )
        );
        return;
      }
      applyViewport(fitViewportToBounds(bounds, width, height, 0));
    },
    [applyViewport]
  );

  const fitToReadableFocus = useCallback(
    (bounds: LayoutBounds, focusNode: LayoutNode | undefined, width: number, height: number) => {
      void focusNode;
      if (
        effectiveArrangementRef.current !== 'network' &&
        nodeAppearanceRef.current === 'compact' &&
        groupedLayoutRef.current.groups.length > 0
      ) {
        applyViewport(
          fitGroupedLayoutToViewport(
            groupedLayoutRef.current.groups,
            layoutRef.current.headers,
            width,
            height,
            0
          )
        );
        return;
      }
      applyViewport(fitViewportToBounds(bounds, width, height, 0));
    },
    [applyViewport]
  );

  // Reset view helper
  const resetToCenter = useCallback(
    (width: number, height: number) => {
      hasUserAdjustedViewRef.current = true;
      applyViewport({ panX: width / 2, panY: height / 2, zoom: 1.0 });
    },
    [applyViewport]
  );

  // Auto-fit on focus or arrangement change, and refit (or recenter) when the container is
  // measured/resized or when layout bounds change under live updates.
  const lastAutoFitRef = useRef<{
    focusKey: string | null;
    arrangement: RelationshipArrangement;
    appearance: RelationshipNodeAppearance;
    width: number;
    height: number;
    boundsKey: string;
  } | null>(null);

  useLayoutEffect(() => {
    if (dimensions.width <= 0 || dimensions.height <= 0 || !focusKey || (layout.nodes.length === 0 && !graphData.focusArea)) return;

    const previous = lastAutoFitRef.current;
    const focusChanged = !previous || previous.focusKey !== focusKey;
    const arrangementChanged = !previous || previous.arrangement !== effectiveArrangement;
    const appearanceChanged = !previous || previous.appearance !== nodeAppearance;
    const sizeChanged =
      previous !== null &&
      (previous.width !== dimensions.width || previous.height !== dimensions.height);
    const boundsKey = computeRelationshipLayoutKey(layout);
    const layoutChanged = previous !== null && previous.boundsKey !== boundsKey;

    if (!focusChanged && !arrangementChanged && !appearanceChanged && !sizeChanged && !layoutChanged) return;

    lastAutoFitRef.current = {
      focusKey,
      arrangement: effectiveArrangement,
      appearance: nodeAppearance,
      width: dimensions.width,
      height: dimensions.height,
      boundsKey,
    };

    if (effectiveArrangement === 'network') {
      if (focusChanged || arrangementChanged) {
        hasUserAdjustedViewRef.current = false;
        if (!simRef.current) {
          simRef.current = computeFocusedNetworkSeed(graphData, networkPresetRef.current);
        }
        const simBounds = computeSimBounds(simRef.current);
        applyViewport(
          frameFocusReadable(
            simBounds,
            { x: simRef.current.rootX, y: simRef.current.rootY },
            dimensions.width,
            dimensions.height,
            0
          )
        );
      } else if (sizeChanged && previous) {
        applyViewport(recenterViewportForResize(viewportRef.current, previous, dimensions));
      }
      return;
    }

    if (focusChanged || arrangementChanged || appearanceChanged) {
      hasUserAdjustedViewRef.current = false;
      const fNode = layout.nodes.find((n) => n.isFocus);
      fitToReadableFocus(denseFitBounds, fNode, dimensions.width, dimensions.height);
    } else if (sizeChanged && previous) {
      applyViewport(recenterViewportForResize(viewportRef.current, previous, dimensions));
    } else if (layoutChanged) {
      const fNode = layout.nodes.find((n) => n.isFocus);
      fitToReadableFocus(denseFitBounds, fNode, dimensions.width, dimensions.height);
    }
  }, [focusKey, effectiveArrangement, nodeAppearance, graphData, layout, denseFitBounds, dimensions, fitToReadableFocus, applyViewport, computeSimBounds]);

  // Handle external fit view trigger
  const lastFitTriggerRef = useRef(fitViewTrigger);
  useEffect(() => {
    if (fitViewTrigger > 0 && fitViewTrigger !== lastFitTriggerRef.current) {
      lastFitTriggerRef.current = fitViewTrigger;
      hasUserAdjustedViewRef.current = false;
      const targetBounds =
        effectiveArrangementRef.current === 'network'
          ? computeSimBounds(simRef.current)
          : denseFitBounds;
      fitToGraph(targetBounds, dimensions.width, dimensions.height);
    }
  }, [fitViewTrigger, denseFitBounds, dimensions, fitToGraph, computeSimBounds]);

  // Handle external reset view trigger
  const lastResetTriggerRef = useRef(resetViewTrigger);
  useEffect(() => {
    if (resetViewTrigger > 0 && resetViewTrigger !== lastResetTriggerRef.current) {
      lastResetTriggerRef.current = resetViewTrigger;
      resetToCenter(dimensions.width, dimensions.height);
    }
  }, [resetViewTrigger, dimensions, resetToCenter]);

  // Palette tokens for dark and light themes
  const isLight = theme === 'light';
  const palette = useMemo(() => {
    if (isLight) {
      return {
        headerTitle: '#475569',
        headerSubtitle: '#64748b',
        headerOmitted: '#d97706',
        cardBgFocus: '#ffffff',
        cardBgSelected: '#f0f9ff',
        cardBgHover: '#f8fafc',
        cardBgNormal: '#ffffff',
        cardBorderFocus: '#0d9488',
        cardBorderSelected: '#0284c7',
        cardBorderHover: '#94a3b8',
        cardBorderNormal: '#cbd5e1',
        cardShadowFocus: 'rgba(13, 148, 136, 0.2)',
        cardShadowSelected: 'rgba(2, 132, 199, 0.2)',
        cardShadowHover: 'rgba(0, 0, 0, 0.08)',
        textFocus: '#0f172a',
        textSelected: '#0284c7',
        textNormal: '#1e293b',
        textMuted: '#64748b',
        edgeSelected: '#0d9488',
        edgeHovered: '#0284c7',
        edgeConnectedSelected: '#6366f1',
        edgeExport: '#8b5cf6',
        edgeDefault: 'rgba(100, 116, 139, 0.45)',
      };
    }
    return {
      headerTitle: '#94a3b8',
      headerSubtitle: '#64748b',
      headerOmitted: '#f59e0b',
      cardBgFocus: '#111827',
      cardBgSelected: '#1e293b',
      cardBgHover: '#1e293b',
      cardBgNormal: '#0f172a',
      cardBorderFocus: '#2dd4bf',
      cardBorderSelected: '#38bdf8',
      cardBorderHover: '#94a3b8',
      cardBorderNormal: '#334155',
      cardShadowFocus: 'rgba(45, 212, 191, 0.25)',
      cardShadowSelected: 'rgba(56, 189, 248, 0.3)',
      cardShadowHover: 'rgba(255, 255, 255, 0.12)',
      textFocus: '#f8fafc',
      textSelected: '#38bdf8',
      textNormal: '#e2e8f0',
      textMuted: '#64748b',
      edgeSelected: '#2dd4bf',
      edgeHovered: '#38bdf8',
      edgeConnectedSelected: '#818cf8',
      edgeExport: '#a78bfa',
      edgeDefault: 'rgba(100, 116, 139, 0.55)',
    };
  }, [isLight]);

  // ---------------------------------------------------------------------------
  // CANVAS RENDERING (ON-DEMAND RAF SCHEDULER)
  // ---------------------------------------------------------------------------
  const renderFrame = useCallback(() => {
    if (!isVisibleRef.current) return;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const liveMetrics = measureCanvasFrameMetrics(container);
    if (!liveMetrics.valid) return;
    liveMetricsRef.current = liveMetrics;

    if (!syncCanvasBackingStore(canvas, ctx, liveMetrics)) return;
    const width = liveMetrics.cssWidth;
    const height = liveMetrics.cssHeight;

    ctx.save();

    // Apply viewport camera transform
    const { panX, panY, zoom } = viewportRef.current;
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);

    const curLayout = layoutRef.current;
    const curSelectedNode = selectedNodeId;
    const curSelectedArea = selectedAreaId;
    const curSelectedEdge = selectedEdgeId;
    const curHoveredNode = hoveredNodeIdRef.current;
    const curHoveredEdge = hoveredEdgeIdRef.current;
    const curKeyNode = keyboardNodeId;
    const isDetailed = nodeAppearanceRef.current === 'detailed';

    if (effectiveArrangementRef.current === 'network') {
      denseInteractionFrameRef.current = null;
      if (window.__prebaseGraphPresentation?.view === 'relationships') delete window.__prebaseGraphPresentation;
      const sim = simRef.current;
      let simNeedsMoreFrames = false;
      if (sim) {
        const now = performance.now();
        const dtSec = simLastTimeRef.current !== null ? (now - simLastTimeRef.current) / 1000 : 1 / 60;
        simLastTimeRef.current = now;
        if (!sim.settled) {
          stepFocusedNetworkSimulation(sim, dtSec, prefersReducedMotion);
          simNeedsMoreFrames = !sim.settled;
        } else {
          simLastTimeRef.current = null;
        }

        // 0. Draw subtle dashed 'Contains' guides for Area focus (non-dependency visual grouping)
        if (graphData.focusKind === 'area' && graphData.focusArea) {
          ctx.save();
          ctx.strokeStyle = isLight ? 'rgba(13, 148, 136, 0.25)' : 'rgba(45, 212, 191, 0.22)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 5]);
          for (const sNode of sim.nodes) {
            if (sNode.role !== 'area-member') continue;
            ctx.beginPath();
            ctx.moveTo(sim.rootX, sim.rootY);
            ctx.lineTo(sNode.x, sNode.y);
            ctx.stroke();
          }
          ctx.setLineDash([]);
          ctx.restore();
        }

        // 1. Draw network edges behind nodes
        for (const sEdge of sim.edges) {
          const src = sim.nodesById.get(sEdge.sourceId);
          const tgt = sim.nodesById.get(sEdge.targetId);
          if (!src || !tgt) continue;

          const isSelected = curSelectedEdge === sEdge.id;
          const isHovered = curHoveredEdge === sEdge.id;
          const isConnected =
            curSelectedNode === sEdge.sourceId ||
            curSelectedNode === sEdge.targetId ||
            curHoveredNode === sEdge.sourceId ||
            curHoveredNode === sEdge.targetId;
          const semStyle = resolveSemanticEdgeStyle(getEdgeSemanticCategory(sEdge.edge), theme);

          ctx.save();
          if (isSelected) {
            ctx.strokeStyle = palette.edgeSelected;
            ctx.lineWidth = 2.6;
            ctx.globalAlpha = 1;
          } else if (isHovered) {
            ctx.strokeStyle = palette.edgeHovered;
            ctx.lineWidth = 2.4;
            ctx.globalAlpha = 0.98;
          } else if (isConnected) {
            ctx.strokeStyle = palette.edgeConnectedSelected;
            ctx.lineWidth = 1.8;
            ctx.globalAlpha = 0.88;
          } else {
            ctx.strokeStyle = semStyle.color;
            ctx.lineWidth = 1.25;
            ctx.globalAlpha = curHoveredEdge ? 0.2 : sim.nodes.length > 32 ? 0.55 : 0.78;
          }

          if (semStyle.dash.length > 0) {
            ctx.setLineDash(semStyle.dash);
          }

          if (sEdge.isSelfLoop) {
            const loopY = isDetailed
              ? src.y - (src.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H) / 2
              : src.y - src.radius;
            ctx.beginPath();
            ctx.moveTo(src.x - 10, loopY);
            ctx.bezierCurveTo(src.x - 24, loopY - 34, src.x + 24, loopY - 34, src.x + 10, loopY);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = ctx.strokeStyle;
            ctx.beginPath();
            ctx.arc(src.x + 10, loopY, 2.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
            continue;
          }

          const dx = tgt.x - src.x;
          const dy = tgt.y - src.y;
          const dist = Math.hypot(dx, dy) || 1;
          const ux = dx / dist;
          const uy = dy / dist;
          let sx: number;
          let sy: number;
          let ex: number;
          let ey: number;
          if (isDetailed) {
            const sw = src.isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W;
            const sh = src.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H;
            const tw = tgt.isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W;
            const th = tgt.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H;
            const startPt = intersectCardBoundary(src.x, src.y, sw, sh, tgt.x, tgt.y, 1);
            const endPt = intersectCardBoundary(tgt.x, tgt.y, tw, th, src.x, src.y, 3);
            sx = startPt.x;
            sy = startPt.y;
            ex = endPt.x;
            ey = endPt.y;
          } else {
            sx = src.x + ux * (src.radius + 1);
            sy = src.y + uy * (src.radius + 1);
            ex = tgt.x - ux * (tgt.radius + 3);
            ey = tgt.y - uy * (tgt.radius + 3);
          }

          const curveOffset = sEdge.isMutual ? (src.id < tgt.id ? 18 : -18) : 0;
          const nx = -uy;
          const ny = ux;
          const mx = (sx + ex) / 2 + nx * curveOffset;
          const my = (sy + ey) / 2 + ny * curveOffset;

          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.quadraticCurveTo(mx, my, ex, ey);
          ctx.stroke();
          ctx.setLineDash([]);

          const angle = Math.atan2(ey - my, ex - mx);
          const arrowLen = isSelected || isHovered ? 7.5 : 6;
          ctx.fillStyle = ctx.strokeStyle;
          ctx.beginPath();
          ctx.moveTo(ex, ey);
          ctx.lineTo(ex - arrowLen * Math.cos(angle - Math.PI / 6), ey - arrowLen * Math.sin(angle - Math.PI / 6));
          ctx.lineTo(ex - arrowLen * Math.cos(angle + Math.PI / 6), ey - arrowLen * Math.sin(angle + Math.PI / 6));
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }

        // 2. Draw nodes (compact circles or detailed cards at the exact same world centers)
        const orderedNodes = [...sim.nodes].sort((a, b) => (a.isFocus ? 1 : 0) - (b.isFocus ? 1 : 0));
        for (const sNode of orderedNodes) {
          const isFocus = sNode.isFocus;
          const isSelected = curSelectedNode === sNode.id;
          const isHovered = curHoveredNode === sNode.id;
          const isKeyFocused = curKeyNode === sNode.id;
          const matchesFilter = matchesLanguageFilter(sNode.node, languageFilter);

          ctx.save();
          ctx.globalAlpha = matchesFilter ? 1.0 : 0.2;

          if (isDetailed) {
            const cw = isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W;
            const ch = isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H;
            const left = sNode.x - cw / 2;
            const top = sNode.y - ch / 2;
            const r = 6;

            ctx.beginPath();
            ctx.roundRect(left, top, cw, ch, r);
            ctx.fillStyle = isFocus
              ? palette.cardBgFocus
              : isSelected
                ? palette.cardBgSelected
                : isHovered
                  ? palette.cardBgHover
                  : palette.cardBgNormal;
            ctx.fill();
            ctx.lineWidth = isFocus || isSelected ? 2 : 1;
            ctx.strokeStyle = isFocus
              ? palette.cardBorderFocus
              : isSelected
                ? palette.cardBorderSelected
                : isHovered
                  ? palette.cardBorderHover
                  : sNode.role.startsWith('dependent')
                    ? (isLight ? '#0284c7' : '#38bdf8')
                    : (isLight ? '#0d9488' : '#2dd4bf');
            ctx.stroke();

            if (isKeyFocused && !isSelected) {
              ctx.lineWidth = 1.5;
              ctx.strokeStyle = isLight ? '#d97706' : '#f59e0b';
              ctx.setLineDash([3, 3]);
              ctx.beginPath();
              ctx.roundRect(left - 3, top - 3, cw + 6, ch + 6, r + 2);
              ctx.stroke();
              ctx.setLineDash([]);
            }

            ctx.save();
            ctx.beginPath();
            ctx.roundRect(left, top, cw, ch, r);
            ctx.clip();
            const typeInfo = getFileTypeInfo(sNode.node.relative_path);
            ctx.fillStyle = typeInfo.color;
            ctx.beginPath();
            ctx.arc(left + 12, top + ch / 2, isFocus ? 4.5 : 3.5, 0, Math.PI * 2);
            ctx.fill();

            const textX = left + 22;
            const maxTextW = Math.max(24, cw - 30);
            const nameFont = isFocus
              ? '600 12.5px system-ui, -apple-system, sans-serif'
              : '500 11.5px system-ui, -apple-system, sans-serif';
            ctx.font = nameFont;
            ctx.fillStyle = isFocus
              ? palette.textFocus
              : isSelected
                ? palette.textSelected
                : palette.textNormal;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
            const showSub = zoom >= 0.45 || isFocus || isSelected || isHovered;
            const dispName = fitTextMiddle(
              sNode.node.filename,
              maxTextW,
              (s) => ctx.measureText(s).width,
              nameFont
            );
            ctx.fillText(dispName, textX, top + (showSub ? (isFocus ? 18 : 16) : ch / 2 + 4));
            if (showSub) {
              const pathFont = '400 10px monospace';
              ctx.font = pathFont;
              ctx.fillStyle = palette.textMuted;
              const dispPath = fitTextPrefix(
                sNode.node.relative_path,
                maxTextW,
                (s) => ctx.measureText(s).width,
                pathFont
              );
              ctx.fillText(dispPath, textX, top + (isFocus ? 33 : 30));
            }
            ctx.restore();
          } else {
            if (isFocus || isSelected || isHovered || isKeyFocused) {
              ctx.beginPath();
              ctx.arc(sNode.x, sNode.y, sNode.radius + (isFocus ? 5 : 4), 0, Math.PI * 2);
              ctx.strokeStyle = isFocus
                ? palette.cardBorderFocus
                : isSelected
                  ? palette.cardBorderSelected
                  : palette.cardBorderHover;
              ctx.lineWidth = isFocus ? 2.5 : 2;
              ctx.stroke();
            }

            ctx.beginPath();
            ctx.arc(sNode.x, sNode.y, sNode.radius, 0, Math.PI * 2);
            ctx.fillStyle = isFocus
              ? palette.cardBgFocus
              : isSelected
                ? palette.cardBgSelected
                : palette.cardBgNormal;
            ctx.fill();
            ctx.strokeStyle = isFocus
              ? palette.cardBorderFocus
              : isSelected
                ? palette.cardBorderSelected
                : sNode.role.startsWith('dependent')
                  ? (isLight ? '#0284c7' : '#38bdf8')
                  : (isLight ? '#0d9488' : '#2dd4bf');
            ctx.lineWidth = isFocus ? 2 : 1.5;
            ctx.stroke();
          }

          ctx.restore();
        }

        // 2b. Draw central Area Focus Anchor when in area focus
        if (graphData.focusKind === 'area' && graphData.focusArea) {
          const area = graphData.focusArea;
          const isAreaSelected = curSelectedArea === area.id && !curSelectedNode;
          ctx.save();
          if (isDetailed) {
            const aw = NET_CARD_FOCUS_W;
            const ah = NET_CARD_FOCUS_H;
            const left = sim.rootX - aw / 2;
            const top = sim.rootY - ah / 2;
            ctx.beginPath();
            ctx.roundRect(left, top, aw, ah, 8);
            ctx.fillStyle = palette.cardBgFocus;
            ctx.fill();
            ctx.lineWidth = isAreaSelected ? 2.5 : 2;
            ctx.strokeStyle = isAreaSelected ? palette.cardBorderSelected : palette.cardBorderFocus;
            ctx.stroke();
            ctx.font = '600 12.5px system-ui, -apple-system, sans-serif';
            ctx.fillStyle = palette.textFocus;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
              fitTextMiddle(area.name, aw - 20, (s) => ctx.measureText(s).width, ctx.font),
              sim.rootX,
              sim.rootY - 7
            );
            ctx.font = '500 10.5px system-ui, -apple-system, sans-serif';
            ctx.fillStyle = palette.textMuted;
            ctx.fillText(
              `${area.fileCount} ${area.fileCount === 1 ? 'file' : 'files'} · Area`,
              sim.rootX,
              sim.rootY + 10
            );
          } else {
            ctx.beginPath();
            ctx.arc(sim.rootX, sim.rootY, 27, 0, Math.PI * 2);
            ctx.strokeStyle = isAreaSelected ? palette.cardBorderSelected : palette.cardBorderFocus;
            ctx.lineWidth = 2.5;
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(sim.rootX, sim.rootY, 22, 0, Math.PI * 2);
            ctx.fillStyle = palette.cardBgFocus;
            ctx.fill();
            ctx.strokeStyle = palette.cardBorderFocus;
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.font = '600 12.5px system-ui, -apple-system, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillStyle = palette.textFocus;
            ctx.fillText(area.name, sim.rootX, sim.rootY + 28);
          }
          ctx.restore();
        }

        // 3. Draw collision-aware labels (root, selected, hovered prioritized) in Compact mode
        if (!isDetailed) {
          const placedRects: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
          const labelPriority = [...sim.nodes].sort((a, b) => {
            const pA = (a.isFocus ? 4 : 0) + (curSelectedNode === a.id ? 2 : 0) + (curHoveredNode === a.id ? 1 : 0);
            const pB = (b.isFocus ? 4 : 0) + (curSelectedNode === b.id ? 2 : 0) + (curHoveredNode === b.id ? 1 : 0);
            return pB - pA;
          });

          for (const sNode of labelPriority) {
            const isPri = sNode.isFocus || curSelectedNode === sNode.id || curHoveredNode === sNode.id;
            if (!isPri && zoom < 0.48) continue;
            const font = sNode.isFocus
              ? '600 12.5px system-ui, -apple-system, sans-serif'
              : '500 11px system-ui, -apple-system, sans-serif';
            ctx.font = font;
            const label = fitTextMiddle(sNode.node.filename, 140, (s) => ctx.measureText(s).width, font);
            const w = ctx.measureText(label).width + 8;
            const h = 16;
            const lx = sNode.x;
            const ly = sNode.y + sNode.radius + 5;
            const rect = { x1: lx - w / 2, y1: ly, x2: lx + w / 2, y2: ly + h };
            if (!isPri && placedRects.some((r) => !(rect.x2 < r.x1 || rect.x1 > r.x2 || rect.y2 < r.y1 || rect.y1 > r.y2))) {
              continue;
            }
            placedRects.push(rect);
            ctx.save();
            ctx.font = font;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.strokeStyle = isLight ? 'rgba(255,255,255,0.92)' : 'rgba(8,11,17,0.92)';
            ctx.lineWidth = 3;
            ctx.strokeText(label, lx, ly);
            ctx.fillStyle = sNode.isFocus
              ? palette.textFocus
              : curSelectedNode === sNode.id
                ? palette.textSelected
                : palette.textNormal;
            ctx.fillText(label, lx, ly);
            ctx.restore();
          }
        }
      }

      frameGenerationRef.current += 1;
      if (typeof window !== 'undefined') {
        window.__prebaseRelationshipDebug = {
          gesture: { ...gestureDebugRef.current },
          cssRect: (() => { const r = canvas.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })(),
          mode: 'network',
          appearance: nodeAppearanceRef.current,
          focusKind: graphData.focusKind,
          focusAreaId: graphData.focusArea?.id ?? null,
          preset: networkPresetRef.current,
          frameGeneration: frameGenerationRef.current,
          simSettled: sim ? sim.settled : true,
          simAlpha: sim ? sim.alpha : 0,
          simNodeCount: sim ? sim.nodes.length : 0,
          simNodes: sim
            ? sim.nodes.map((n) => ({
              id: n.id,
              role: n.role,
              x: n.x,
              y: n.y,
              vx: n.vx,
              vy: n.vy,
              isFocus: n.isFocus,
              pinned: n.pinned,
            }))
            : [],
          layout: {
            focusNodeId,
            nodesCount: sim ? sim.nodes.length : 0,
            edgesCount: sim ? sim.edges.length : 0,
            bounds: computeSimBounds(sim),
          },
          dimensions: { width, height },
          viewport: { ...viewportRef.current },
          canvas: { width: canvas.width, height: canvas.height },
          renderedNodeCount: sim ? sim.nodes.length : 0,
          renderedEdgeCount: sim ? sim.edges.length : 0,
          nodes: (() => {
            const list = sim
              ? sim.nodes.map((n) => ({
                id: n.id,
                kind: 'file' as const,
                role: n.role,
                x: n.x,
                y: n.y,
                width: isDetailed ? (n.isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W) : n.radius * 2,
                height: isDetailed ? (n.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H) : n.radius * 2,
                screenX: viewportRef.current.panX + n.x * viewportRef.current.zoom,
                screenY: viewportRef.current.panY + n.y * viewportRef.current.zoom,
              }))
              : [];
            if (sim && sim.hasAreaAnchor && sim.focusId) {
              list.unshift({
                id: sim.focusId,
                kind: 'area-anchor' as unknown as 'file',
                role: 'focus' as typeof list[number]['role'],
                x: sim.rootX,
                y: sim.rootY,
                width: isDetailed ? NET_CARD_FOCUS_W : 44,
                height: isDetailed ? NET_CARD_FOCUS_H : 44,
                screenX: viewportRef.current.panX + sim.rootX * viewportRef.current.zoom,
                screenY: viewportRef.current.panY + sim.rootY * viewportRef.current.zoom,
              });
            }
            return list;
          })(),
        };
        const simNodeById = new Map((sim ? sim.nodes : []).map((n) => [n.id, n]));
        const seenSimEdgeIds = new Set<string>();
        const paintedNetworkEdges: PresentationFrame['edges'] = [];
        for (const sEdge of sim ? sim.edges : []) {
          if (seenSimEdgeIds.has(sEdge.edge.id)) continue;
          const src = simNodeById.get(sEdge.sourceId);
          const tgt = simNodeById.get(sEdge.targetId);
          if (!src || !tgt) continue;
          seenSimEdgeIds.add(sEdge.edge.id);
          paintedNetworkEdges.push({
            id: sEdge.id,
            contributorIds: [sEdge.edge.id],
            points: [
              { x: panX + src.x * zoom, y: panY + src.y * zoom },
              { x: panX + tgt.x * zoom, y: panY + tgt.y * zoom },
            ],
          });
        }
        const netOmitted = graphData.omission.omittedEdges;
        window.__prebaseGraphPresentation = {
          view: 'relationships',
          lod: 'detail',
          frameGeneration: frameGenerationRef.current,
          viewport: { x: panX, y: panY, k: zoom },
          safeBounds: { x: 16, y: 0, width: width - 32, height: height - 0 - 16 },
          cards: isDetailed && sim
            ? sim.nodes.map((n) => {
              const w = (n.isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W) * zoom;
              const h = (n.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H) * zoom;
              return { id: n.id, x: panX + n.x * zoom - w / 2, y: panY + n.y * zoom - h / 2, width: w, height: h };
            })
            : [],
          labels: [],
          edges: paintedNetworkEdges,
          ledger: {
            eligible: seenSimEdgeIds.size + netOmitted,
            individual: paintedNetworkEdges.length,
            aggregate: 0,
            represented: seenSimEdgeIds.size,
            deferred: 0,
            omitted: netOmitted,
          },
        };
      }
      ctx.restore();
      if (simNeedsMoreFrames && isVisibleRef.current) {
        requestRender();
      }
      return;
    }

    detailLevelRef.current = chooseDetailLevel(zoom, detailLevelRef.current);
    if (nodeAppearanceRef.current === 'compact') {
      const { groups } = groupedLayoutRef.current;
      const projection = denseProjectionRef.current;
      denseGroupsRef.current = groups;
      const frame: PresentationFrame = {
        view: 'relationships', scopeKey: focusKey, revisionKey: `${snapshot?.repository_id}:${snapshot?.revision}`, appearance: nodeAppearanceRef.current, depth, lod: 'overview', frameGeneration: ++frameGenerationRef.current,
        viewport: { x: panX, y: panY, k: zoom },
        safeBounds: { x: 16, y: 0, width: width - 32, height: height - 0 - 16 },
        cards: [], labels: [], edges: [], ledger: projection.ledger,
      };
      const { width: cardScreenW, height: cardScreenH } = groupedCardScreenSize(zoom);
      const compactFiles = groupedLayoutRef.current.isLiteral && nodeAppearanceRef.current === 'compact';
      const boxW = compactFiles ? 24 / zoom : cardScreenW / zoom;
      const boxH = compactFiles ? 24 / zoom : cardScreenH / zoom;
      const pairKeys = new Set(projection.links.map((l) => `${l.sourceId}->${l.targetId}`));
      const routedEdges = routeLayeredEdges(
        groups.map((g) => ({
          id: g.id,
          columnIndex: g.columnIndex,
          x: g.x,
          y: g.y,
          width: boxW,
          height: boxH,
          isFocus: g.nodes.some((n) => n.isFocus),
        })),
        projection.links.map((l) => ({
          id: l.id,
          sourceId: l.sourceId,
          targetId: l.targetId,
          isReciprocal: pairKeys.has(`${l.targetId}->${l.sourceId}`),
        }))
      );
      const routedById = new Map(routedEdges.map((r) => [r.id, r]));
      const hasActiveSelection = Boolean(selectedNodeId || selectedEdgeId || openGroupId || openLinkId);

      // Draw muted edges first, then active edges on top for crisp traceability.
      const orderedLinks = [...projection.links].sort((a, b) => {
        const aAct = a.contributors.some(e => e.id === selectedEdgeId || e.source_file_id === selectedNodeId || e.target_file_id === selectedNodeId) || a.id === openLinkId ? 1 : 0;
        const bAct = b.contributors.some(e => e.id === selectedEdgeId || e.source_file_id === selectedNodeId || e.target_file_id === selectedNodeId) || b.id === openLinkId ? 1 : 0;
        return aAct - bAct;
      });

      for (const link of orderedLinks) {
        const routed = routedById.get(link.id);
        if (!routed || routed.points.length < 2) continue;
        const pts = routed.points;
        const active = link.contributors.some(e => e.id === selectedEdgeId || e.source_file_id === selectedNodeId || e.target_file_id === selectedNodeId) || link.id === openLinkId;
        ctx.save();
        ctx.globalAlpha = active ? 0.96 : hasActiveSelection ? 0.35 : 0.78;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x, pts[i].y);
        }
        ctx.strokeStyle = active ? (isLight ? '#4f46e5' : '#a5b4fc') : (isLight ? '#475569' : '#64748b');
        ctx.lineWidth = (active ? 2.1 : 1.25) / zoom;
        ctx.stroke();

        const endPt = pts[pts.length - 1];
        const angle = routed.endAngle;
        const head = 6 / zoom;
        ctx.beginPath();
        ctx.moveTo(endPt.x, endPt.y);
        ctx.lineTo(endPt.x - head * Math.cos(angle - 0.5), endPt.y - head * Math.sin(angle - 0.5));
        ctx.lineTo(endPt.x - head * Math.cos(angle + 0.5), endPt.y - head * Math.sin(angle + 0.5));
        ctx.closePath();
        ctx.fillStyle = ctx.strokeStyle;
        ctx.fill();
        ctx.restore();

        frame.edges.push({
          id: link.id,
          contributorIds: link.contributors.map(e => e.id),
          points: pts.map(p => ({ x: panX + p.x * zoom, y: panY + p.y * zoom })),
        });
      }
      for (const group of groups) {
        const x = group.x, y = group.y;
        const selected = group.nodes.some(n => n.id === selectedNodeId) || group.id === openGroupId;
        const isGroupCard = group.nodes.length > 1;
        const isFocusCard = group.nodes.some(n => n.isFocus);
        const compactFile = groupedLayoutRef.current.isLiteral && nodeAppearanceRef.current === 'compact';
        if (compactFile) {
          const radius = group.nodes[0].isFocus ? 16 : 10;
          ctx.beginPath(); ctx.arc(x, y, radius / zoom, 0, Math.PI * 2);
          ctx.fillStyle = isLight ? '#f8fafc' : '#141c2b'; ctx.fill();
          ctx.strokeStyle = selected ? (isLight ? '#4f46e5' : '#a5b4fc') : (isLight ? '#0f766e' : '#2dd4bf');
          ctx.lineWidth = (selected ? 2 : 1) / zoom; ctx.stroke();
          ctx.font = `${12 / zoom}px system-ui`; ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
          const text = fitTextMiddle(group.nodes[0].node.filename, Math.max(70, 200 * zoom) / zoom, t => ctx.measureText(t).width, ctx.font);
          ctx.fillText(text, x, y + (radius + 5) / zoom);
          frame.cards.push({ id: group.id, x: panX + x * zoom - radius, y: panY + y * zoom - radius, width: radius * 2, height: radius * 2 });
          frame.labels.push({ id: group.id, x: panX + x * zoom - ctx.measureText(text).width * zoom / 2, y: panY + y * zoom + radius + 5, width: ctx.measureText(text).width * zoom, height: 14, fontSize: 12 });
          continue;
        }
        const { width: screenW, height: screenH } = groupedCardScreenSize(zoom);
        const w = screenW / zoom, h = screenH / zoom;
        if (isGroupCard) {
          // Stacked backing card visually distinguishes a folder group from a single file.
          ctx.beginPath();
          ctx.roundRect(x - w / 2 + 3 / zoom, y - h / 2 + 3 / zoom, w, h, 5 / zoom);
          ctx.fillStyle = isLight ? '#e2e8f0' : '#0f172a';
          ctx.fill();
          ctx.strokeStyle = isLight ? '#cbd5e1' : '#334155';
          ctx.lineWidth = 1 / zoom;
          ctx.stroke();
        }
        ctx.beginPath(); ctx.roundRect(x - w / 2, y - h / 2, w, h, 5 / zoom);
        ctx.fillStyle = isFocusCard
          ? (isLight ? '#eef2ff' : '#1b2645')
          : (isLight ? '#f8fafc' : '#141c2b');
        ctx.fill();
        ctx.strokeStyle = selected || isFocusCard
          ? (isLight ? '#4f46e5' : '#a5b4fc')
          : isGroupCard
            ? (isLight ? '#0f766e' : '#2dd4bf')
            : (isLight ? '#94a3b8' : '#475569');
        ctx.lineWidth = (selected || isFocusCard ? 2 : 1) / zoom; ctx.stroke();

        // Left semantic accent bar (teal for folder group, indigo/sky for file)
        ctx.fillStyle = isGroupCard
          ? (isLight ? '#0f766e' : '#2dd4bf')
          : isFocusCard
            ? (isLight ? '#4f46e5' : '#818cf8')
            : (isLight ? '#0284c7' : '#38bdf8');
        ctx.beginPath();
        ctx.roundRect(x - w / 2 + 2 / zoom, y - h / 2 + 4 / zoom, 3 / zoom, h - 8 / zoom, 1.5 / zoom);
        ctx.fill();

        const padLeft = 10 / zoom;
        let reservedRight = 10 / zoom;
        if (isGroupCard) {
          const countText = `${group.nodes.length}`;
          ctx.font = `600 ${11 / zoom}px ui-monospace, SFMono-Regular, Menlo, monospace`;
          const countW = ctx.measureText(countText).width;
          const pillW = countW + 10 / zoom;
          const pillH = 16 / zoom;
          const pillX = x + w / 2 - pillW - 7 / zoom;
          const pillY = y - (screenH >= 40 ? 7 / zoom : 0) - pillH / 2;
          ctx.fillStyle = isLight ? 'rgba(15, 118, 110, 0.12)' : 'rgba(45, 212, 191, 0.16)';
          ctx.beginPath();
          ctx.roundRect(pillX, pillY, pillW, pillH, 4 / zoom);
          ctx.fill();
          ctx.fillStyle = isLight ? '#0f766e' : '#5eead4';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(countText, pillX + pillW / 2, pillY + pillH / 2);
          reservedRight = pillW + 14 / zoom;
        }

        ctx.font = `500 ${12 / zoom}px system-ui`; ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        const title = isGroupCard ? group.title : group.nodes[0].node.filename;
        const maxTitleScreenW = Math.max(28, screenW - (padLeft + reservedRight) * zoom);
        const label = fitTextMiddle(title, maxTitleScreenW / zoom, text => ctx.measureText(text).width, ctx.font);
        ctx.fillText(label, x - w / 2 + padLeft, y - (screenH >= 40 ? 7 : 0) / zoom);
        const tw = ctx.measureText(label).width * zoom;
        frame.labels.push({ id: group.id, x: panX + x * zoom - screenW / 2 + 10, y: panY + y * zoom - (screenH >= 40 ? 14 : 7), width: tw, height: 14, fontSize: 12 });
        if (screenH >= 40) {
          ctx.font = `${11 / zoom}px system-ui`; ctx.fillStyle = isLight ? '#475569' : '#a8b2c5';
          const secondary = isGroupCard
            ? (group.subtitle ? `${group.subtitle} · ${group.nodes.length} files` : `${group.nodes.length} files`)
            : group.nodes[0].node.relative_path;
          const text = fitTextMiddle(secondary, (screenW - 20) / zoom, t => ctx.measureText(t).width, ctx.font);
          ctx.fillText(text, x - w / 2 + 10 / zoom, y + 10 / zoom);
          frame.labels.push({ id: group.id, x: panX + x * zoom - screenW / 2 + 10, y: panY + y * zoom + 3, width: ctx.measureText(text).width * zoom, height: 14, fontSize: 11 });
        }
        frame.cards.push({ id: group.id, x: panX + x * zoom - screenW / 2, y: panY + y * zoom - screenH / 2, width: screenW, height: screenH });
      }
      const headerMetrics = computeGroupedHeaderMetrics(
        groups,
        curLayout.headers,
        width,
        zoom,
        (_font, text) => {
          ctx.font = `600 ${12 / zoom}px system-ui, -apple-system, sans-serif`;
          return ctx.measureText(text).width * zoom;
        }
      );
      for (const hm of headerMetrics) {
        const drawY = hm.y - hm.bottomOffset / zoom;
        ctx.font = `600 ${12 / zoom}px system-ui, -apple-system, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = isLight ? '#475569' : '#a8b2c5';
        ctx.fillText(hm.title, hm.x, drawY);
        frame.labels.push({
          id: `role:${hm.role}`,
          x: panX + hm.x * zoom - hm.width / 2,
          y: panY + hm.y * zoom - hm.topOffset,
          width: hm.width,
          height: GROUPED_HEADER_HEIGHT,
          fontSize: 12,
        });
      }
      denseFrameRef.current = frame;
      denseInteractionFrameRef.current = frame;
      paintedDenseLayoutRef.current = curLayout;
      publishLedger(frame.ledger);
      window.__prebaseGraphPresentation = frame;
      // Compatibility data distinguishes topology from the completed paint projection above.
      window.__prebaseRelationshipDebug = {
        mode: 'dense', appearance: nodeAppearanceRef.current, focusKind: graphData.focusKind,
        focusAreaId: graphData.focusArea?.id ?? null, preset: networkPresetRef.current,
        frameGeneration: frameGenerationRef.current, simSettled: true, simAlpha: 0, simNodeCount: 0, simNodes: [],
        layout: { focusNodeId, nodesCount: curLayout.nodes.length, edgesCount: curLayout.edges.length, bounds: curLayout.bounds },
        dimensions: { width, height }, viewport: { ...viewportRef.current }, canvas: { width: canvas.width, height: canvas.height },
        renderedNodeCount: curLayout.nodes.length, renderedEdgeCount: frame.edges.length,
        nodes: curLayout.nodes.map(n => ({
          id: n.id, role: n.role, x: n.x, y: n.y, width: n.width, height: n.height,
          screenX: panX + n.x * zoom, screenY: panY + n.y * zoom
        })),
      };
      ctx.restore();
      return;
    }
    denseGroupsRef.current = [];
    denseFrameRef.current = null;
    const selectedRelation = curLayout.edges.find(e => e.id === selectedEdgeId);
    const focusSet = new Set([selectedNodeId, focusNodeId, selectedRelation?.sourceId, selectedRelation?.targetId].filter((id): id is string => Boolean(id)));
    const areaPrioritySet = new Set(curLayout.nodes.filter(n => n.isFocus || n.role === 'area-member').map(n => n.id));
    for (const id of focusSet) areaPrioritySet.add(id);
    const rawProjection = projectLinks(curLayout.edges.map(e => e.edge),
      new Map(curLayout.nodes.map(n => [n.id, n.id])),
      linkVisibility,
      focusSet, false,
      graphData.omission.omittedEdges);
    const literalProjection = linkVisibility === 'all' ? rawProjection : limitLiteralLinks(rawProjection, 48, selectedEdgeId, areaPrioritySet);
    const literalIds = new Set(literalProjection.links.map(l => l.id));
    denseDrawnEdgeIdsRef.current = literalIds;
    const literalFrame: PresentationFrame = {
      view: 'relationships', scopeKey: focusKey, revisionKey: `${snapshot?.repository_id}:${snapshot?.revision}`, appearance: nodeAppearanceRef.current, depth, lod: isDetailed ? 'detail' : 'overview', frameGeneration: frameGenerationRef.current + 1,
      viewport: { x: panX, y: panY, k: zoom },
      safeBounds: { x: 16, y: 0, width: width - 32, height: height - 0 - 16 },
      cards: [], labels: [], edges: [], ledger: literalProjection.ledger,
    };

    // 1. Draw Column Headers with distinct grounding badge and strict containment
    for (const header of curLayout.headers) {
      const titleFont = `600 ${11.5 / Math.min(1, zoom)}px system-ui, -apple-system, sans-serif`;
      ctx.font = titleFont;
      const fullTitleText = header.title.toUpperCase();
      const measuredTitleW = ctx.measureText(fullTitleText).width;
      const maxSafeWorldW = Math.max(header.width, (width - 48) / Math.max(0.15, zoom) * 0.42);
      const headerW = zoom < 0.7
        ? Math.min(maxSafeWorldW, Math.max(header.width, measuredTitleW + 24 / Math.min(1, zoom)))
        : header.width;
      const headerH = header.height || (header.omittedCount > 0 ? 54 : 40);
      const rawLeft = header.x - headerW / 2;
      const minWorldX = (18 - panX) / Math.max(0.1, zoom);
      const maxWorldRight = (width - 18 - panX) / Math.max(0.1, zoom);
      const headerLeft = Math.max(minWorldX, Math.min(rawLeft, maxWorldRight - headerW));
      const headerCenterX = headerLeft + headerW / 2;
      const headerTop = header.y - headerH / 2;
      const radius = 6;

      ctx.save();
      ctx.fillStyle = isLight ? 'rgba(241, 245, 249, 0.90)' : 'rgba(15, 23, 42, 0.85)';
      ctx.strokeStyle = isLight ? 'rgba(203, 213, 225, 0.85)' : 'rgba(51, 65, 85, 0.7)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(headerLeft, headerTop, headerW, headerH, radius);
      ctx.fill();
      ctx.stroke();

      // Defensive clipping to ensure zero text bleeding outside the header badge
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(headerLeft + 1, headerTop + 1, headerW - 2, headerH - 2, radius);
      ctx.clip();

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const maxInnerW = Math.max(30, headerW - 16);

      // 1. Column Title
      ctx.font = titleFont;
      ctx.fillStyle = palette.headerTitle;
      const titleY = header.omittedCount > 0 ? headerTop + 14 : headerTop + 13;
      const displayTitle = fitTextEnd(
        fullTitleText,
        maxInnerW,
        (s) => ctx.measureText(s).width,
        titleFont
      );
      ctx.fillText(displayTitle, headerCenterX, titleY);
      literalFrame.labels.push({
        id: `role:${header.role}`, x: panX + (headerCenterX - ctx.measureText(displayTitle).width / 2) * zoom,
        y: panY + (titleY - 6 / Math.min(1, zoom)) * zoom, width: ctx.measureText(displayTitle).width * zoom, height: 12, fontSize: 11.5 * Math.max(1, zoom)
      });

      // 2. Subtitle (for focus node, it's a file path: use prefix ellipsis to preserve filename & directory)
      const subtitleFont =
        header.role === 'focus'
          ? '500 10.5px monospace'
          : '500 10.5px system-ui, -apple-system, sans-serif';
      ctx.font = subtitleFont;
      ctx.fillStyle = palette.headerSubtitle;
      const subtitleY = header.omittedCount > 0 ? headerTop + 28 : headerTop + 27;

      const displaySubtitle =
        header.role === 'focus'
          ? fitTextPrefix(header.subtitle, maxInnerW, (s) => ctx.measureText(s).width, subtitleFont)
          : fitTextEnd(header.subtitle, maxInnerW, (s) => ctx.measureText(s).width, subtitleFont);
      if (zoom >= 1.05) ctx.fillText(displaySubtitle, headerCenterX, subtitleY);

      // 3. Omitted files count badge
      if (header.omittedCount > 0 && zoom >= 1.16) {
        const omittedFont = '500 9.5px monospace';
        ctx.font = omittedFont;
        ctx.fillStyle = palette.headerOmitted;
        const omittedY = headerTop + 42;
        const displayOmitted = fitTextEnd(
          `+${header.omittedCount} omitted`,
          maxInnerW,
          (s) => ctx.measureText(s).width,
          omittedFont
        );
        ctx.fillText(displayOmitted, headerCenterX, omittedY);
      }

      ctx.restore(); // clip
      ctx.restore(); // header
    }

    // 2. Draw Edges
    const drawAsDot = !isDetailed || zoom < 0.62;
    for (const edge of curLayout.edges) {
      if (!literalIds.has(edge.id)) continue;
      const isSelected = edge.id === curSelectedEdge;
      const isHovered = edge.id === curHoveredEdge;
      const isPathEdge = Boolean(highlightedPathEdgeIds?.has(edge.id));
      const isConnectedToHoveredNode =
        curHoveredNode && (edge.sourceId === curHoveredNode || edge.targetId === curHoveredNode);
      const isConnectedToSelectedNode =
        curSelectedNode && (edge.sourceId === curSelectedNode || edge.targetId === curSelectedNode);

      ctx.save();
      ctx.beginPath();
      const srcNodeLayout = curLayout.nodes.find((n) => n.id === edge.sourceId);
      const tgtNodeLayout = curLayout.nodes.find((n) => n.id === edge.targetId);
      let drawStartX = edge.startX;
      let drawStartY = edge.startY;
      let drawEndX = edge.endX;
      let drawEndY = edge.endY;
      let drawArrowAngle = edge.arrowAngle;
      if (drawAsDot && !edge.isSelfLoop && srcNodeLayout && tgtNodeLayout) {
        const sr = srcNodeLayout.isFocus ? 18 : 11;
        const tr = tgtNodeLayout.isFocus ? 18 : 11;
        const dx = tgtNodeLayout.x - srcNodeLayout.x;
        const dy = tgtNodeLayout.y - srcNodeLayout.y;
        const dist = Math.hypot(dx, dy) || 1;
        const ux = dx / dist;
        const uy = dy / dist;
        drawStartX = srcNodeLayout.x + ux * (sr + 1);
        drawStartY = srcNodeLayout.y + uy * (sr + 1);
        drawEndX = tgtNodeLayout.x - ux * (tr + 2);
        drawEndY = tgtNodeLayout.y - uy * (tr + 2);
        const curveSign = edge.isMutual ? (edge.sourceId < edge.targetId ? 1 : -1) : 0;
        const curveAmp = curveSign * Math.min(28, dist * 0.14);
        const ctrlX = (drawStartX + drawEndX) / 2 - uy * curveAmp;
        const ctrlY = (drawStartY + drawEndY) / 2 + ux * curveAmp;
        drawArrowAngle = curveAmp !== 0
          ? Math.atan2(drawEndY - ctrlY, drawEndX - ctrlX)
          : Math.atan2(drawEndY - drawStartY, drawEndX - drawStartX);
        ctx.moveTo(drawStartX, drawStartY);
        if (curveAmp !== 0) {
          ctx.quadraticCurveTo(ctrlX, ctrlY, drawEndX, drawEndY);
        } else {
          ctx.lineTo(drawEndX, drawEndY);
        }
        literalFrame.edges.push({
          id: edge.id,
          contributorIds: [edge.id],
          points: Array.from({ length: 17 }, (_, i) => {
            const t = i / 16, u = 1 - t;
            const wx = curveAmp !== 0
              ? u * u * drawStartX + 2 * u * t * ctrlX + t * t * drawEndX
              : drawStartX + t * (drawEndX - drawStartX);
            const wy = curveAmp !== 0
              ? u * u * drawStartY + 2 * u * t * ctrlY + t * t * drawEndY
              : drawStartY + t * (drawEndY - drawStartY);
            return { x: panX + wx * zoom, y: panY + wy * zoom };
          }),
        });
      } else {
        ctx.moveTo(edge.startX, edge.startY);
        ctx.bezierCurveTo(edge.cp1X, edge.cp1Y, edge.cp2X, edge.cp2Y, edge.endX, edge.endY);
        literalFrame.edges.push({
          id: edge.id,
          contributorIds: [edge.id],
          points: Array.from({ length: 25 }, (_, i) => {
            const t = i / 24, u = 1 - t;
            return {
              x: panX + (u * u * u * edge.startX + 3 * u * u * t * edge.cp1X + 3 * u * t * t * edge.cp2X + t * t * t * edge.endX) * zoom,
              y: panY + (u * u * u * edge.startY + 3 * u * u * t * edge.cp1Y + 3 * u * t * t * edge.cp2Y + t * t * t * edge.endY) * zoom,
            };
          }),
        });
      }

      // Line stroke style based on canonical semantic category
      const litSemStyle = resolveSemanticEdgeStyle(getEdgeSemanticCategory(edge.edge), theme);
      ctx.setLineDash(litSemStyle.dash);

      // Colors
      if (isPathEdge) {
        ctx.strokeStyle = isLight ? '#4f46e5' : '#818cf8';
        ctx.lineWidth = 2.8;
        ctx.shadowColor = isLight ? 'rgba(79, 70, 229, 0.35)' : 'rgba(129, 140, 248, 0.4)';
        ctx.shadowBlur = 8;
      } else if (isSelected) {
        ctx.strokeStyle = palette.edgeSelected;
        ctx.lineWidth = 2.8;
        ctx.shadowColor = isLight ? 'rgba(13, 148, 136, 0.35)' : 'rgba(45, 212, 191, 0.4)';
        ctx.shadowBlur = 8;
      } else if (isHovered || isConnectedToHoveredNode) {
        ctx.strokeStyle = palette.edgeHovered;
        ctx.lineWidth = 2.4;
        ctx.shadowColor = isLight ? 'rgba(2, 132, 199, 0.3)' : 'rgba(56, 189, 248, 0.3)';
        ctx.shadowBlur = 6;
      } else if (isConnectedToSelectedNode) {
        ctx.strokeStyle = palette.edgeConnectedSelected;
        ctx.lineWidth = 1.8;
      } else {
        ctx.strokeStyle = litSemStyle.color;
        ctx.lineWidth = 1.4;
        if (curHoveredEdge) {
          ctx.globalAlpha = 0.22;
        }
      }

      if (languageFilter && languageFilter !== 'all') {
        const srcRelNode = graphData.nodesById.get(edge.sourceId);
        const tgtRelNode = graphData.nodesById.get(edge.targetId);
        if (srcRelNode && tgtRelNode) {
          const srcMatch = matchesLanguageFilter(srcRelNode.node, languageFilter);
          const tgtMatch = matchesLanguageFilter(tgtRelNode.node, languageFilter);
          if (!srcMatch && !tgtMatch) {
            ctx.globalAlpha = 0.15;
          }
        }
      }

      ctx.stroke();

      // Arrowhead at target
      const arrowLen = isSelected ? 9 : 7;
      const arrowAngle = drawArrowAngle;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(drawEndX, drawEndY);
      ctx.lineTo(
        drawEndX - arrowLen * Math.cos(arrowAngle - Math.PI / 6),
        drawEndY - arrowLen * Math.sin(arrowAngle - Math.PI / 6)
      );
      ctx.lineTo(
        drawEndX - arrowLen * Math.cos(arrowAngle + Math.PI / 6),
        drawEndY - arrowLen * Math.sin(arrowAngle + Math.PI / 6)
      );
      ctx.closePath();
      ctx.fill();

      ctx.restore();
    }

    // 3. Draw Nodes
    for (const node of curLayout.nodes) {
      const isFocus = node.isFocus;
      const isSelected = node.id === curSelectedNode;
      const isHovered = node.id === curHoveredNode;
      const isKeyFocused = node.id === curKeyNode;

      const left = node.x - node.width / 2;
      const top = node.y - node.height / 2;
      const radius = 6;
      const drawDot = !isDetailed || zoom < 0.62;
      const glyphR = isFocus ? 18 : 11;
      const paintedW = !drawDot ? node.width : glyphR * 2;
      const paintedH = !drawDot ? node.height : glyphR * 2;
      const areaColor = getAreaColor(getAreaIdForPath(node.node.relative_path), theme);
      const isPathNode = Boolean(highlightedPathNodeIds?.has(node.id));
      literalFrame.cards.push({
        id: node.id, x: panX + (node.x - paintedW / 2) * zoom,
        y: panY + (node.y - paintedH / 2) * zoom, width: paintedW * zoom, height: paintedH * zoom
      });

      ctx.save();
      const langOpacity = getLanguageFilterOpacity(node.node, languageFilter);
      ctx.globalAlpha = langOpacity;

      if (drawDot) {
        if (isFocus || isSelected || isHovered || isKeyFocused || isPathNode) {
          ctx.beginPath();
          ctx.arc(node.x, node.y, glyphR + 4, 0, Math.PI * 2);
          ctx.strokeStyle = isFocus
            ? palette.cardBorderFocus
            : isSelected || isPathNode
              ? palette.cardBorderSelected
              : palette.cardBorderHover;
          ctx.lineWidth = isFocus ? 2.5 : 2;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(node.x, node.y, glyphR, 0, Math.PI * 2);
        ctx.fillStyle = areaColor;
        ctx.fill();
        ctx.strokeStyle = isFocus
          ? palette.cardBorderFocus
          : isSelected || isPathNode
            ? palette.cardBorderSelected
            : isHovered
              ? (isLight ? '#0f172a' : '#f8fafc')
              : (isLight ? 'rgba(15, 23, 42, 0.28)' : 'rgba(15, 23, 42, 0.65)');
        ctx.lineWidth = isFocus || isSelected || isPathNode ? 2.2 : 1.3;
        ctx.stroke();

        if (isFocus || isSelected) {
          ctx.font = `${isFocus ? 600 : 500} ${Math.max(11 / zoom, 11)}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillStyle = isFocus ? palette.textFocus : palette.textSelected;
          const label = fitTextMiddle(node.node.filename, 130, (s) => ctx.measureText(s).width, ctx.font);
          ctx.fillText(label, node.x, node.y + glyphR + 4);
          const textW = ctx.measureText(label).width * zoom;
          literalFrame.labels.push({
            id: node.id, x: panX + node.x * zoom - textW / 2,
            y: panY + (node.y + glyphR + 4) * zoom, width: textW, height: 13 * Math.max(1, zoom), fontSize: 11 * Math.max(1, zoom)
          });
        }
        ctx.restore();
        continue;
      }

      ctx.save();

      // Outer Glow & Shadow
      if (isFocus) {
        ctx.shadowColor = palette.cardShadowFocus;
        ctx.shadowBlur = 14;
      } else if (isSelected) {
        ctx.shadowColor = palette.cardShadowSelected;
        ctx.shadowBlur = 10;
      } else if (isHovered) {
        ctx.shadowColor = palette.cardShadowHover;
        ctx.shadowBlur = 6;
      }

      // Card Background
      ctx.beginPath();
      ctx.roundRect(left, top, node.width, node.height, radius);
      ctx.fillStyle = isFocus
        ? palette.cardBgFocus
        : isSelected
          ? palette.cardBgSelected
          : isHovered
            ? palette.cardBgHover
            : palette.cardBgNormal;
      ctx.fill();

      // Card Border
      ctx.lineWidth = isFocus ? 2 : isSelected ? 2 : 1;
      ctx.strokeStyle = isFocus
        ? palette.cardBorderFocus
        : isSelected
          ? palette.cardBorderSelected
          : isHovered
            ? palette.cardBorderHover
            : palette.cardBorderNormal;
      ctx.stroke();

      // Keyboard navigation focus ring
      if (isKeyFocused && !isSelected) {
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = isLight ? '#d97706' : '#f59e0b';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.roundRect(left - 3, top - 3, node.width + 6, node.height + 6, radius + 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.restore();

      // Defensive clipping for the entire card content to guarantee zero text spill
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(left, top, node.width, node.height, radius);
      ctx.clip();

      // Card Content (Color Dot, Filename, Path)
      const typeInfo = getFileTypeInfo(node.node.relative_path);
      const dotX = left + 14;
      const dotY = top + node.height / 2;

      // Dot
      ctx.fillStyle = typeInfo.color;
      ctx.beginPath();
      ctx.arc(dotX, dotY, isFocus ? 5 : 4, 0, Math.PI * 2);
      ctx.fill();

      // Reserve space for focus stats on the right so filename/path never collide
      let reservedRightW = 12;
      if (isFocus) {
        const statsFont = '600 11px system-ui, -apple-system, sans-serif';
        ctx.font = statsFont;
        const usedByW = ctx.measureText(`Used by: ${node.node.direct_dependent_count}`).width;
        const usesW = ctx.measureText(`Uses: ${node.node.direct_dependency_count}`).width;
        const maxStatsW = Math.max(usedByW, usesW);
        reservedRightW = Math.max(76, Math.ceil(maxStatsW) + 26);
      }

      const textX = dotX + (isFocus ? 12 : 10);
      const maxTextW = Math.max(30, node.width - (textX - left) - reservedRightW);

      // Filename
      const filenameFont = isFocus
        ? '600 13.5px system-ui, -apple-system, sans-serif'
        : '500 12.5px system-ui, -apple-system, sans-serif';
      ctx.font = filenameFont;
      ctx.fillStyle = isFocus
        ? palette.textFocus
        : isSelected
          ? palette.textSelected
          : palette.textNormal;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';

      const isGlyphOverview = viewport.zoom < 0.50 && !isFocus && !isSelected && !isHovered;
      const nameScreenPx = Math.max(11, (isFocus ? 13.5 : 12.5) * zoom);
      const nameWorldPx = nameScreenPx / zoom;
      const nameFont = `${isFocus ? 600 : 500} ${nameWorldPx}px system-ui, -apple-system, sans-serif`;
      ctx.font = nameFont;
      const nameY = top + (isFocus ? 23 : isGlyphOverview ? 28 : 20);
      const displayFilename = fitTextMiddle(
        node.node.filename,
        maxTextW,
        (s) => ctx.measureText(s).width,
        nameFont
      );
      ctx.fillText(displayFilename, textX, nameY);
      literalFrame.labels.push({
        id: node.id, x: panX + textX * zoom, y: panY + nameY * zoom - nameScreenPx,
        width: ctx.measureText(displayFilename).width * zoom, height: nameScreenPx, fontSize: nameScreenPx
      });

      // Relative Path (omitted when too small for >=11px CSS readability)
      if (!isGlyphOverview && 11 * zoom >= 10.5) {
        const pathScreenPx = Math.max(11, (isFocus ? 11.5 : 11) * zoom);
        const pathFont = `400 ${pathScreenPx / zoom}px monospace`;
        ctx.font = pathFont;
        ctx.fillStyle = palette.textMuted;
        const pathY = top + (isFocus ? 40 : 35);

        const displayPath = fitTextPrefix(
          node.node.relative_path,
          maxTextW,
          (s) => ctx.measureText(s).width,
          pathFont
        );
        ctx.fillText(displayPath, textX, pathY);
        literalFrame.labels.push({
          id: node.id, x: panX + textX * zoom, y: panY + pathY * zoom - pathScreenPx,
          width: ctx.measureText(displayPath).width * zoom, height: pathScreenPx, fontSize: pathScreenPx
        });
      }

      // Badges for Focus Node (dependencies and dependents counts in clear, plain language)
      if (isFocus) {
        ctx.font = '600 11px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillStyle = isLight ? '#0284c7' : '#38bdf8';
        ctx.fillText(`Used by: ${node.node.direct_dependent_count}`, left + node.width - 12, top + 22);
        ctx.fillStyle = isLight ? '#0d9488' : '#2dd4bf';
        ctx.fillText(`Uses: ${node.node.direct_dependency_count}`, left + node.width - 12, top + 40);
      }

      ctx.restore(); // clip

      ctx.restore();
    }

    frameGenerationRef.current += 1;
    denseInteractionFrameRef.current = literalFrame;
    paintedDenseLayoutRef.current = curLayout;
    publishLedger(literalFrame.ledger);
    window.__prebaseGraphPresentation = literalFrame;
    if (typeof window !== 'undefined') {
      window.__prebaseRelationshipDebug = {
        mode: 'dense',
        appearance: nodeAppearanceRef.current,
        focusKind: graphData.focusKind,
        focusAreaId: graphData.focusArea?.id ?? null,
        preset: networkPresetRef.current,
        frameGeneration: frameGenerationRef.current,
        simSettled: true,
        simAlpha: 0,
        simNodeCount: 0,
        simNodes: [],
        layout: {
          focusNodeId,
          nodesCount: curLayout.nodes.length,
          edgesCount: curLayout.edges.length,
          bounds: curLayout.bounds,
        },
        dimensions: { width, height },
        viewport: { ...viewportRef.current },
        canvas: { width: canvas.width, height: canvas.height },
        renderedNodeCount: curLayout.nodes.length,
        renderedEdgeCount: literalIds.size,
        nodes: curLayout.nodes.map((n) => {
          const screenX = viewportRef.current.panX + n.x * viewportRef.current.zoom;
          const screenY = viewportRef.current.panY + n.y * viewportRef.current.zoom;
          return {
            id: n.node.id,
            role: n.role,
            x: n.x,
            y: n.y,
            width: n.width,
            height: n.height,
            screenX,
            screenY,
          };
        }),
      };
    }

    ctx.restore();
  }, [dimensions, focusKey, snapshot?.repository_id, snapshot?.revision, depth, selectedNodeId, selectedAreaId, selectedEdgeId, keyboardNodeId, palette, isLight, isVisible, nodeAppearance, effectiveArrangement, networkPreset, layoutResetCounter, prefersReducedMotion, computeSimBounds, focusNodeId, languageFilter, graphData.focusKind, graphData.focusArea, graphData.omission.omittedEdges, requestRender, linkVisibility, openGroupId, openLinkId, denseProjection]);

  renderFrameRef.current = renderFrame;

  // Hover hysteresis controller to eliminate visual hover strobing on fast cursor traversal
  const hoverControllerRef = useRef<HoverHysteresisController | null>(null);
  useEffect(() => {
    const ctrl = createHoverHysteresisController({
      thresholdMs: 100,
      gracePeriodMs: HOVER_RELEASE_GRACE_PERIOD_MS,
      onCommitHover: (id) => {
        setHoveredNodeId(id);
        requestRender();
      },
    });
    hoverControllerRef.current = ctrl;
    return () => {
      ctrl.dispose();
      hoverControllerRef.current = null;
    };
  }, [requestRender]);

  useLayoutEffect(() => {
    if (isVisible && containerRef.current) {
      const metrics = measureCanvasFrameMetrics(containerRef.current);
      if (metrics.valid) {
        liveMetricsRef.current = metrics;
        const intW = Math.round(metrics.cssWidth);
        const intH = Math.round(metrics.cssHeight);
        if (intW !== dimensions.width || intH !== dimensions.height) {
          setDimensions({ width: intW, height: intH });
        }
      }
    }
    if (liveMetricsRef.current.valid && dimensions.width > 0 && dimensions.height > 0) renderFrameRef.current();
  }, [
    isVisible,
    dimensions.width,
    dimensions.height,
    requestRender,
    viewport,
    layout,
    nodeAppearance,
    effectiveArrangement,
    selectedNodeId,
    selectedAreaId,
    selectedEdgeId,
    hoveredNodeId,
    hoveredEdgeId,
    keyboardNodeId,
    palette,
    renderFrame,
  ]);

  // Populate imperative 2D frame capture for reverse spatial transition
  useEffect(() => {
    if (!captureFrameRef) return;
    captureFrameRef.current = () => {
      const metrics = containerRef.current
        ? measureCanvasFrameMetrics(containerRef.current)
        : liveMetricsRef.current;
      const stageWidth = metrics.valid ? metrics.cssWidth : dimensions.width;
      const stageHeight = metrics.valid ? metrics.cssHeight : dimensions.height;
      const vp = viewportRef.current;
      const marksById = new Map<string, SpatialSourceMark>();
      const isDet = nodeAppearanceRef.current === 'detailed';

      if (effectiveArrangementRef.current === 'network') {
        const sim = simRef.current;
        if (sim) {
          if (sim.hasAreaAnchor && graphData.focusArea) {
            const area = graphData.focusArea;
            marksById.set(area.id, {
              id: area.id,
              kind: 'area',
              screenX: vp.panX + sim.rootX * vp.zoom,
              screenY: vp.panY + sim.rootY * vp.zoom,
              radius: 22 * vp.zoom,
              alpha: 1,
              color: '#2dd4bf',
              label: area.name,
              isFocus: true,
              cardWidth: isDet ? NET_CARD_FOCUS_W * vp.zoom : undefined,
              cardHeight: isDet ? NET_CARD_FOCUS_H * vp.zoom : undefined,
            });
          }
          for (const n of sim.nodes) {
            const screenX = vp.panX + n.x * vp.zoom;
            const screenY = vp.panY + n.y * vp.zoom;
            marksById.set(n.id, {
              id: n.id,
              kind: 'file',
              screenX,
              screenY,
              radius: Math.max(4, n.radius * vp.zoom),
              alpha: 1,
              color: n.isFocus ? '#2dd4bf' : n.role.startsWith('dependent') ? '#38bdf8' : '#2dd4bf',
              label: n.node.filename,
              isFocus: n.isFocus,
              cardWidth: isDet ? (n.isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W) * vp.zoom : undefined,
              cardHeight: isDet ? (n.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H) * vp.zoom : undefined,
            });
          }
        }
      } else {
        const curLayout = layoutRef.current;
        for (const n of curLayout.nodes) {
          marksById.set(n.node.id, {
            id: n.node.id,
            kind: 'file',
            screenX: vp.panX + n.x * vp.zoom,
            screenY: vp.panY + n.y * vp.zoom,
            radius: Math.max(6, (n.isFocus ? 20 : 10) * vp.zoom),
            alpha: 1,
            color: n.isFocus ? '#2dd4bf' : n.role.startsWith('dependent') ? '#38bdf8' : '#2dd4bf',
            label: n.node.filename,
            isFocus: n.isFocus,
            cardWidth: n.width * vp.zoom,
            cardHeight: n.height * vp.zoom,
          });
        }
      }

      return {
        revisionKey: `${snapshot?.repository_id ?? ''}:${snapshot?.revision ?? 0}`,
        frameGeneration: frameGenerationRef.current,
        stageWidth,
        stageHeight,
        marksById,
      };
    };
    return () => {
      captureFrameRef.current = null;
    };
  }, [captureFrameRef, dimensions.width, dimensions.height, graphData.focusArea, snapshot?.repository_id, snapshot?.revision]);

  useEffect(() => {
    if (!isVisible || !hasActiveCanvas) {
      if (typeof window !== 'undefined') {
        window.__prebaseRelationshipDebug = undefined;
      }
    }
    if (!isVisible && rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, [isVisible, hasActiveCanvas]);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined') {
        delete window.__prebaseRelationshipDebug;
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  // ---------------------------------------------------------------------------
  // INTERACTION HANDLERS (PAN, ZOOM, SELECTION, REFOCUS WITH POINTER CAPTURE)
  // ---------------------------------------------------------------------------
  const screenToWorld = useCallback((screenX: number, screenY: number) => {
    const { panX, panY, zoom } = viewportRef.current;
    return {
      x: (screenX - panX) / zoom,
      y: (screenY - panY) / zoom,
    };
  }, []);

  const findSimNodeAt = useCallback((worldX: number, worldY: number): SimNode | null => {
    const sim = simRef.current;
    if (!sim) return null;
    const isDet = nodeAppearanceRef.current === 'detailed';
    // Check root first so focus node has topmost hit priority
    const ordered = [...sim.nodes].sort((a, b) => (b.isFocus ? 1 : 0) - (a.isFocus ? 1 : 0));
    for (const sNode of ordered) {
      if (isDet) {
        const hw = (sNode.isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W) / 2;
        const hh = (sNode.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H) / 2;
        if (Math.abs(worldX - sNode.x) <= hw && Math.abs(worldY - sNode.y) <= hh) {
          return sNode;
        }
      } else {
        const hitR = sNode.radius + 4;
        if (Math.hypot(worldX - sNode.x, worldY - sNode.y) <= hitR) {
          return sNode;
        }
      }
    }
    return null;
  }, []);

  const isAreaAnchorHit = useCallback((worldX: number, worldY: number): boolean => {
    if (graphData.focusKind !== 'area' || !graphData.focusArea) return false;
    if (effectiveArrangementRef.current !== 'network') return false;
    const sim = simRef.current;
    const rx = sim?.rootX ?? 0;
    const ry = sim?.rootY ?? 0;
    if (nodeAppearanceRef.current === 'detailed') {
      return (
        Math.abs(worldX - rx) <= NET_CARD_FOCUS_W / 2 &&
        Math.abs(worldY - ry) <= NET_CARD_FOCUS_H / 2
      );
    }
    return Math.hypot(worldX - rx, worldY - ry) <= 26;
  }, [graphData.focusKind, graphData.focusArea]);

  const findNodeAt = useCallback(
    (worldX: number, worldY: number): LayoutNode | null => {
      if (effectiveArrangementRef.current === 'network') {
        const sNode = findSimNodeAt(worldX, worldY);
        if (!sNode) return null;
        const isDet = nodeAppearanceRef.current === 'detailed';
        return {
          id: sNode.id,
          role: sNode.role,
          x: sNode.x,
          y: sNode.y,
          width: isDet ? (sNode.isFocus ? NET_CARD_FOCUS_W : NET_CARD_NEIGHBOR_W) : sNode.radius * 2,
          height: isDet ? (sNode.isFocus ? NET_CARD_FOCUS_H : NET_CARD_NEIGHBOR_H) : sNode.radius * 2,
          node: sNode.node,
          isFocus: sNode.isFocus,
          columnIndex: 0,
          rowIndex: 0,
          inPort: { x: sNode.x, y: sNode.y },
          outPort: { x: sNode.x, y: sNode.y },
        };
      }
      const frame = denseInteractionFrameRef.current;
      if (denseFrameRef.current || !frame || paintedDenseLayoutRef.current !== layoutRef.current) return null;
      const sx = worldX * frame.viewport.k + frame.viewport.x;
      const sy = worldY * frame.viewport.k + frame.viewport.y;
      const drawAsDot = nodeAppearanceRef.current !== 'detailed' || frame.viewport.k < 0.62;
      const pick = pickGlyphAtScreenPoint(
        sx,
        sy,
        frame.cards.map((mark, idx) => ({
          id: mark.id,
          shape: drawAsDot ? 'circle' : 'rect',
          sx: mark.x + mark.width / 2,
          sy: mark.y + mark.height / 2,
          rx: mark.width / 2,
          ry: mark.height / 2,
          order: idx,
        })),
        6,
      );
      if (pick) return layoutRef.current.nodes.find((node) => node.id === pick.id) ?? null;
      return null;
    },
    [findSimNodeAt]
  );

  const findEdgeAt = useCallback(
    (worldX: number, worldY: number): LayoutEdge | null => {
      const HIT_THRESHOLD = 6;
      if (effectiveArrangementRef.current === 'network') {
        const sim = simRef.current;
        if (!sim) return null;
        for (const sEdge of sim.edges) {
          if (sEdge.isSelfLoop) continue;
          const src = sim.nodesById.get(sEdge.sourceId);
          const tgt = sim.nodesById.get(sEdge.targetId);
          if (!src || !tgt) continue;
          const dx = tgt.x - src.x;
          const dy = tgt.y - src.y;
          const dist = Math.hypot(dx, dy) || 1;
          const ux = dx / dist;
          const uy = dy / dist;
          const sx = src.x + ux * (src.radius + 1);
          const sy = src.y + uy * (src.radius + 1);
          const ex = tgt.x - ux * (tgt.radius + 3);
          const ey = tgt.y - uy * (tgt.radius + 3);
          const curveOffset = sEdge.isMutual ? (src.id < tgt.id ? 18 : -18) : 0;
          const mx = (sx + ex) / 2 + -uy * curveOffset;
          const my = (sy + ey) / 2 + ux * curveOffset;
          for (let t = 0; t <= 1; t += 0.1) {
            const invT = 1 - t;
            const px = invT * invT * sx + 2 * invT * t * mx + t * t * ex;
            const py = invT * invT * sy + 2 * invT * t * my + t * t * ey;
            if ((worldX - px) * (worldX - px) + (worldY - py) * (worldY - py) <= HIT_THRESHOLD * HIT_THRESHOLD) {
              return {
                id: sEdge.id,
                sourceId: sEdge.sourceId,
                targetId: sEdge.targetId,
                edge: sEdge.edge,
                startX: sx,
                startY: sy,
                cp1X: mx,
                cp1Y: my,
                cp2X: mx,
                cp2Y: my,
                endX: ex,
                endY: ey,
                arrowAngle: 0,
                isMutual: sEdge.isMutual,
                isSelfLoop: sEdge.isSelfLoop,
                relationshipKind: sEdge.edge.relationship_kind,
              };
            }
          }
        }
        return null;
      }
      const frame = denseInteractionFrameRef.current;
      if (!frame || paintedDenseLayoutRef.current !== layoutRef.current) return null;
      const sx = worldX * frame.viewport.k + frame.viewport.x;
      const sy = worldY * frame.viewport.k + frame.viewport.y;
      const pickedEdge = pickEdgeAtScreenPoint(sx, sy, frame.edges, 7);
      if (pickedEdge) {
        return layoutRef.current.edges.find((edge) => edge.id === pickedEdge.id) ?? null;
      }
      return null;
    },
    []
  );

  const cleanUpPointerGesture = useCallback((e?: React.PointerEvent<HTMLCanvasElement>) => {
    if (e && activePointerIdRef.current === e.pointerId) {
      try {
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {
        // ignored
      }
    }
    gestureDebugRef.current = { ...gestureDebugRef.current, phase: 'released', pointerId: null, captured: false };
    isDraggingRef.current = false;
    draggedSimNodeIdRef.current = null;
    activePointerIdRef.current = null;
    hoverControllerRef.current?.handleGestureEnd();
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!e.isPrimary || activePointerIdRef.current !== null) return;
    if (e.button !== 0 && e.button !== 1) return; // Only primary or middle drag
    containerRef.current?.focus();

    isDraggingRef.current = true;
    hasDraggedRef.current = false;
    activePointerIdRef.current = e.pointerId;
    draggedSimNodeIdRef.current = null;
    hoverControllerRef.current?.handleGestureStart();
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      panX: viewportRef.current.panX,
      panY: viewportRef.current.panY,
    };

    if (e.button === 0 && effectiveArrangementRef.current === 'network') {
      const rect = e.currentTarget.getBoundingClientRect();
      const world = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const hitSim = findSimNodeAt(world.x, world.y);
      if (hitSim) {
        draggedSimNodeIdRef.current = hitSim.id;
        dragNodeOffsetRef.current = { dx: hitSim.x - world.x, dy: hitSim.y - world.y };
      }
    }

    gestureDebugRef.current = { hitId: draggedSimNodeIdRef.current, phase: 'started', pointerId: e.pointerId, captured: false };
    try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
      gestureDebugRef.current.captured = e.currentTarget.hasPointerCapture(e.pointerId);
    } catch {
      // ignored
    }
    requestRender();
  }, [screenToWorld, findSimNodeAt, requestRender]);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const screenX = e.clientX - rect.left;
      const screenY = e.clientY - rect.top;

      if (isDraggingRef.current && activePointerIdRef.current === e.pointerId) {
        const dx = e.clientX - dragStartRef.current.x;
        const dy = e.clientY - dragStartRef.current.y;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
          hasDraggedRef.current = true;
        }

        if (effectiveArrangementRef.current === 'network' && draggedSimNodeIdRef.current && simRef.current) {
          if (hasDraggedRef.current) {
            const world = screenToWorld(screenX, screenY);
            const sim = simRef.current;
            const node = sim.nodesById.get(draggedSimNodeIdRef.current);
            if (node) {
              gestureDebugRef.current.phase = 'moving';
              node.x = world.x + dragNodeOffsetRef.current.dx;
              node.y = world.y + dragNodeOffsetRef.current.dy;
              node.vx = 0;
              node.vy = 0;
              node.pinned = true;
              if (node.isFocus) {
                sim.rootX = node.x;
                sim.rootY = node.y;
              }
              sim.alpha = Math.max(sim.alpha, 0.55);
              sim.settled = false;
              requestRender();
            }
          }
          return;
        }

        const next = {
          ...viewportRef.current,
          panX: dragStartRef.current.panX + dx,
          panY: dragStartRef.current.panY + dy,
        };
        hasUserAdjustedViewRef.current = true;
        setViewport(next);
        onViewportChange?.(next);
        requestRender();
        return;
      }

      // Compact grouped mode hover & tooltip
      const compactFrame = effectiveArrangementRef.current === 'dense' ? denseFrameRef.current : null;
      if (compactFrame) {
        const cardPick = pickGlyphAtScreenPoint(
          screenX,
          screenY,
          compactFrame.cards.map((c, idx) => ({
            id: c.id,
            shape: 'rect' as const,
            sx: c.x + c.width / 2,
            sy: c.y + c.height / 2,
            rx: c.width / 2,
            ry: c.height / 2,
            order: idx,
          })),
          5,
        );
        const labelHit = !cardPick
          ? compactFrame.labels.find((c) => screenX >= c.x && screenX <= c.x + c.width && screenY >= c.y && screenY <= c.y + c.height)
          : undefined;
        const groupId = cardPick?.id ?? labelHit?.id;
        const group = groupId ? denseGroupsRef.current.find((g) => g.id === groupId) : undefined;
        if (group) {
          hoverControllerRef.current?.handlePointerMoveOverEmpty();
          if (hoveredEdgeIdRef.current !== null) setHoveredEdgeId(null);
          setHoveredCompactId(group.id);
          const card = compactFrame.cards.find((c) => c.id === group.id);
          setHoverTooltip({
            id: group.id,
            kind: group.nodes.length === 1 ? 'node' : 'group',
            screenX: card ? card.x + card.width / 2 : screenX,
            screenY: card ? card.y + card.height / 2 : screenY,
            radiusX: card ? card.width / 2 : 12,
            radiusY: card ? card.height / 2 : 12,
            title: group.nodes.length === 1 ? group.nodes[0].node.filename : group.title,
            subtitle: group.nodes.length === 1 ? group.nodes[0].node.relative_path : group.role,
            meta: group.nodes.length === 1 ? undefined : `${group.nodes.length} files`,
          });
          return;
        }
        const edgePick = pickEdgeAtScreenPoint(screenX, screenY, compactFrame.edges, 7);
        if (edgePick) {
          hoverControllerRef.current?.handlePointerMoveOverEmpty();
          if (hoveredEdgeIdRef.current !== edgePick.id) setHoveredEdgeId(edgePick.id);
          setHoveredCompactId(edgePick.id);
          const link = denseProjectionRef.current.links.find((l) => l.id === edgePick.id);
          const srcGroup = link ? denseGroupsRef.current.find((g) => g.id === link.sourceId) : undefined;
          const tgtGroup = link ? denseGroupsRef.current.find((g) => g.id === link.targetId) : undefined;
          const sem = link ? summarizeEdgesSemantics(link.contributors) : null;
          const semStyle = resolveSemanticEdgeStyle(sem?.category ?? 'import', theme);
          setHoverTooltip({
            id: edgePick.id,
            kind: 'edge',
            screenX,
            screenY,
            radiusX: 6,
            radiusY: 6,
            title: `${srcGroup?.title ?? link?.sourceId ?? ''} → ${tgtGroup?.title ?? link?.targetId ?? ''}`,
            subtitle: link
              ? `${semStyle.label} · ${link.contributors.length} ${link.contributors.length === 1 ? 'file pair' : 'file pairs'}`
              : undefined,
            meta: 'Click to inspect evidence',
            accentColor: semStyle.color,
          });
          return;
        }
        if (hoveredCompactId !== null) setHoveredCompactId(null);
        if (hoveredEdgeIdRef.current !== null) setHoveredEdgeId(null);
        setHoverTooltip(null);
        return;
      }

      // Hit test hover (literal / network)
      const world = screenToWorld(screenX, screenY);
      const hitNode = findNodeAt(world.x, world.y);
      if (hitNode) {
        hoverControllerRef.current?.handlePointerMoveOverNode(hitNode.id);
        if (hoveredEdgeIdRef.current !== null) {
          setHoveredEdgeId(null);
          requestRender();
        }
        if (hoveredCompactId !== null) setHoveredCompactId(null);
        const rel = hitNode.node.relative_path;
        const slash = rel.lastIndexOf('/');
        const parent = slash > 0 ? rel.slice(0, slash) : getAreaIdForPath(hitNode.node.relative_path);
        const card = denseInteractionFrameRef.current?.cards.find((c) => c.id === hitNode.id);
        setHoverTooltip({
          id: hitNode.id,
          kind: 'node',
          screenX: card ? card.x + card.width / 2 : screenX,
          screenY: card ? card.y + card.height / 2 : screenY,
          radiusX: card ? card.width / 2 : 12,
          radiusY: card ? card.height / 2 : 12,
          title: hitNode.node.filename,
          subtitle: parent,
          accentColor: getAreaColor(getAreaIdForPath(hitNode.node.relative_path), theme),
        });
        return;
      }

      hoverControllerRef.current?.handlePointerMoveOverEmpty();
      if (hoveredCompactId !== null) setHoveredCompactId(null);

      const hitEdge = findEdgeAt(world.x, world.y);
      if (hitEdge) {
        if (hoveredEdgeIdRef.current !== hitEdge.id) {
          setHoveredEdgeId(hitEdge.id);
          requestRender();
        }
        const srcNode = graphData.nodesById.get(hitEdge.sourceId)?.node;
        const tgtNode = graphData.nodesById.get(hitEdge.targetId)?.node;
        const semStyle = resolveSemanticEdgeStyle(getEdgeSemanticCategory(hitEdge.edge), theme);
        const occCount = hitEdge.edge.evidence.length;
        setHoverTooltip({
          id: hitEdge.id,
          kind: 'edge',
          screenX,
          screenY,
          radiusX: 6,
          radiusY: 6,
          title: `${srcNode?.filename ?? hitEdge.sourceId} → ${tgtNode?.filename ?? hitEdge.targetId}`,
          subtitle: `${semStyle.label}${occCount > 0 ? ` · ${occCount} ${occCount === 1 ? 'ref' : 'refs'}` : ''}`,
          meta: `${hitEdge.edge.resolution_status} · Click to inspect`,
          accentColor: semStyle.color,
        });
      } else {
        if (hoveredEdgeIdRef.current !== null) {
          setHoveredEdgeId(null);
          requestRender();
        }
        setHoverTooltip(null);
      }
    },
    [screenToWorld, findNodeAt, findEdgeAt, onViewportChange, requestRender, hoveredCompactId, theme, graphData.nodesById]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!isDraggingRef.current || activePointerIdRef.current !== e.pointerId) return;
      const wasDragging = hasDraggedRef.current;
      cleanUpPointerGesture(e);
      requestRender();

      if (!wasDragging) {
        // Single Click -> Selection
        const rect = e.currentTarget.getBoundingClientRect();
        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;
        const world = screenToWorld(screenX, screenY);

        const frame = effectiveArrangementRef.current === 'dense' ? denseFrameRef.current : null;
        if (frame) {
          const camera = viewportRef.current;
          if (frame.viewport.x !== camera.panX || frame.viewport.y !== camera.panY || frame.viewport.k !== camera.zoom) return;
          const card = frame.cards.find(c => screenX >= c.x && screenX <= c.x + c.width && screenY >= c.y && screenY <= c.y + c.height);
          const label = frame.labels.find(c => screenX >= c.x && screenX <= c.x + c.width && screenY >= c.y && screenY <= c.y + c.height);
          const group = denseGroupsRef.current.find(g => g.id === (card?.id ?? label?.id));
          if (group) {
            setOpenGroupId(group.id); setOpenLinkId(null); setMemberQuery('');
            if (group.nodes.length === 1) onSelectNode(group.nodes[0].node);
            return;
          }
          const link = frame.edges.find(edge => edge.points.some((point, i) => {
            if (!i) return false;
            const prev = edge.points[i - 1], dx = point.x - prev.x, dy = point.y - prev.y;
            const t = Math.max(0, Math.min(1, ((screenX - prev.x) * dx + (screenY - prev.y) * dy) / (dx * dx + dy * dy || 1)));
            return Math.hypot(screenX - prev.x - t * dx, screenY - prev.y - t * dy) <= 6;
          }));
          if (link) { setOpenLinkId(link.id); setOpenGroupId(null); return; }
          setOpenGroupId(null); setOpenLinkId(null);
        }

        const hitNode = findNodeAt(world.x, world.y);
        if (hitNode) {
          hoverControllerRef.current?.handleClickNode(hitNode.id);
          onSelectNode(hitNode.node);
          onSelectEdge(null);
          setKeyboardNodeId(hitNode.id);
          onAnnounce?.(`Selected file ${hitNode.node.filename}`);
          return;
        }

        if (isAreaAnchorHit(world.x, world.y) && graphData.focusArea) {
          onSelectArea?.(graphData.focusArea.id);
          onSelectNode(null);
          onSelectEdge(null);
          onAnnounce?.(`Selected area ${graphData.focusArea.name}`);
          return;
        }

        const hitEdge = findEdgeAt(world.x, world.y);
        if (hitEdge) {
          onSelectEdge(hitEdge.edge);
          onSelectNode(null);
          onAnnounce?.(`Selected relationship ${hitEdge.relationshipKind}`);
          return;
        }

        // Clicked background -> clear selections
        onSelectNode(null);
        onSelectEdge(null);
      }
    },
    [requestRender, cleanUpPointerGesture, screenToWorld, findNodeAt, findEdgeAt, isAreaAnchorHit, graphData.focusArea, onSelectArea, onSelectNode, onSelectEdge, onAnnounce]
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (activePointerIdRef.current !== e.pointerId) return;
      cleanUpPointerGesture(e);
      requestRender();
    },
    [cleanUpPointerGesture, requestRender]
  );

  // Window blur / visibility cleanup
  useEffect(() => {
    const handleBlur = () => {
      isDraggingRef.current = false;
      draggedSimNodeIdRef.current = null;
      activePointerIdRef.current = null;
    };
    window.addEventListener('blur', handleBlur);
    return () => window.removeEventListener('blur', handleBlur);
  }, []);

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const screenX = e.clientX - rect.left;
      const screenY = e.clientY - rect.top;
      const world = screenToWorld(screenX, screenY);

      const hitNode = findNodeAt(world.x, world.y);
      if (hitNode && !hitNode.isFocus) {
        // Explicit intent: Double-click refocuses 2D neighborhood!
        onRefocusNode(hitNode.id);
        onAnnounce?.(`Refocused 2D relationship neighborhood on ${hitNode.node.filename}`);
      }
    },
    [screenToWorld, findNodeAt, onRefocusNode, onAnnounce]
  );

  const applyWheelZoom = useCallback(
    (e: { clientX: number; clientY: number; deltaY: number; deltaX?: number; deltaMode?: number }) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;
      const cur = viewportRef.current;
      const nextCam = computeNormalizedWheelZoom({
        deltaY: e.deltaY,
        deltaX: e.deltaX ?? 0,
        deltaMode: e.deltaMode ?? 0,
        viewportHeight: rect.height || dimensions.height || 600,
        camera: { x: cur.panX, y: cur.panY, k: cur.zoom },
        anchorX: mouseX,
        anchorY: mouseY,
        minZoom: 0.15,
        maxZoom: 2.5,
      });
      if (!nextCam) return;

      const next = { panX: nextCam.x, panY: nextCam.y, zoom: nextCam.k };
      hasUserAdjustedViewRef.current = true;
      setViewport(next);
      onViewportChange?.(next);
      requestRender();
    },
    [dimensions.height, onViewportChange, requestRender]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onNativeWheel = (e: WheelEvent) => {
      const cur = viewportRef.current;
      const rect = canvas.getBoundingClientRect();
      const testCam = computeNormalizedWheelZoom({
        deltaY: e.deltaY,
        deltaX: e.deltaX,
        deltaMode: e.deltaMode,
        viewportHeight: rect.height || dimensions.height || 600,
        camera: { x: cur.panX, y: cur.panY, k: cur.zoom },
        anchorX: e.clientX - rect.left,
        anchorY: e.clientY - rect.top,
        minZoom: 0.15,
        maxZoom: 2.5,
      });
      if (!testCam) return;
      if (e.cancelable) {
        e.preventDefault();
      }
      applyWheelZoom(e);
    };

    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onNativeWheel);
    };
  }, [applyWheelZoom, hasActiveCanvas]);

  useEffect(() => {
    if (zoomInTrigger && zoomInTrigger > 0 && containerRef.current) {
      const width = containerRef.current.clientWidth || 800;
      const height = containerRef.current.clientHeight || 600;
      const cur = viewportRef.current;
      const nextZoom = Math.min(2.5, Math.max(0.15, cur.zoom * 1.25));
      const centerX = width / 2;
      const centerY = height / 2;
      const nextPanX = centerX - (centerX - cur.panX) * (nextZoom / cur.zoom);
      const nextPanY = centerY - (centerY - cur.panY) * (nextZoom / cur.zoom);
      const next = { panX: nextPanX, panY: nextPanY, zoom: nextZoom };
      setViewport(next);
      onViewportChange?.(next);
      requestRender();
    }
  }, [zoomInTrigger, onViewportChange, requestRender]);

  useEffect(() => {
    if (zoomOutTrigger && zoomOutTrigger > 0 && containerRef.current) {
      const width = containerRef.current.clientWidth || 800;
      const height = containerRef.current.clientHeight || 600;
      const cur = viewportRef.current;
      const nextZoom = Math.min(2.5, Math.max(0.15, cur.zoom * 0.8));
      const centerX = width / 2;
      const centerY = height / 2;
      const nextPanX = centerX - (centerX - cur.panX) * (nextZoom / cur.zoom);
      const nextPanY = centerY - (centerY - cur.panY) * (nextZoom / cur.zoom);
      const next = { panX: nextPanX, panY: nextPanY, zoom: nextZoom };
      setViewport(next);
      onViewportChange?.(next);
      requestRender();
    }
  }, [zoomOutTrigger, onViewportChange, requestRender]);

  // Keyboard navigation & accessibility (strictly avoids WCAG 2.1.2 Tab traps)
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const targetTag = (e.target as HTMLElement)?.tagName?.toLowerCase();
      if (targetTag === 'input' || targetTag === 'textarea') return;

      if (e.key === 'Escape') {
        if (selectedEdgeId) {
          onSelectEdge(null);
        } else if (selectedNodeId) {
          onSelectNode(null);
        }
        return;
      }

      if (e.key === 'Enter') {
        const activeId = keyboardNodeId || selectedNodeId;
        if (activeId && activeId !== focusNodeId) {
          onRefocusNode(activeId);
          const n = layoutRef.current.nodes.find((item) => item.id === activeId);
          if (n) {
            onAnnounce?.(`Refocused 2D relationship neighborhood on ${n.node.filename}`);
          }
        }
        return;
      }

      // Keyboard Zoom
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        const cur = viewportRef.current;
        const nextZoom = Math.min(2.5, cur.zoom * 1.2);
        const next = { ...cur, zoom: nextZoom };
        hasUserAdjustedViewRef.current = true;
        setViewport(next);
        onViewportChange?.(next);
        requestRender();
        return;
      }

      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        const cur = viewportRef.current;
        const nextZoom = Math.max(0.15, cur.zoom / 1.2);
        const next = { ...cur, zoom: nextZoom };
        hasUserAdjustedViewRef.current = true;
        setViewport(next);
        onViewportChange?.(next);
        requestRender();
        return;
      }

      if (e.key === '0') {
        e.preventDefault();
        const cur = viewportRef.current;
        const next = { ...cur, zoom: 1.0 };
        hasUserAdjustedViewRef.current = true;
        setViewport(next);
        onViewportChange?.(next);
        requestRender();
        return;
      }

      const allNodes = layoutRef.current.nodes;
      if (allNodes.length === 0) return;

      const curIdx = allNodes.findIndex((n) => n.id === (keyboardNodeId || selectedNodeId));

      // Note: Tab is intentionally not intercepted to allow normal keyboard flow out of container
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIdx = (curIdx + 1) % allNodes.length;
        const nextNode = allNodes[nextIdx];
        setKeyboardNodeId(nextNode.id);
        onSelectNode(nextNode.node);
        onAnnounce?.(`Focused file ${nextNode.node.filename}`);
        requestRender();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        const prevIdx = (curIdx - 1 + allNodes.length) % allNodes.length;
        const prevNode = allNodes[prevIdx];
        setKeyboardNodeId(prevNode.id);
        onSelectNode(prevNode.node);
        onAnnounce?.(`Focused file ${prevNode.node.filename}`);
        requestRender();
      } else if (e.key === 'Home') {
        e.preventDefault();
        const firstNode = allNodes[0];
        setKeyboardNodeId(firstNode.id);
        onSelectNode(firstNode.node);
        onAnnounce?.(`Focused file ${firstNode.node.filename}`);
        requestRender();
      } else if (e.key === 'End') {
        e.preventDefault();
        const lastNode = allNodes[allNodes.length - 1];
        setKeyboardNodeId(lastNode.id);
        onSelectNode(lastNode.node);
        onAnnounce?.(`Focused file ${lastNode.node.filename}`);
        requestRender();
      }
    },
    [
      selectedEdgeId,
      selectedNodeId,
      keyboardNodeId,
      focusNodeId,
      onSelectEdge,
      onSelectNode,
      onRefocusNode,
      onViewportChange,
      requestRender,
      onAnnounce,
    ]
  );

  // Top connected candidate files for purposeful empty state
  const topCandidates = useMemo(() => {
    if (!snapshot) return [];
    return [...snapshot.nodes]
      .sort((a, b) => b.direct_dependent_count + b.direct_dependency_count - (a.direct_dependent_count + a.direct_dependency_count))
      .slice(0, 8);
  }, [snapshot]);

  const filteredCandidates = useMemo(() => {
    if (!searchFilter.trim() || !snapshot) return topCandidates;
    const q = searchFilter.toLowerCase();
    return snapshot.nodes.filter((n) => n.relative_path.toLowerCase().includes(q)).slice(0, 8);
  }, [snapshot, searchFilter, topCandidates]);

  // ---------------------------------------------------------------------------
  // PURPOSEFUL EMPTY & MISSING STATES
  // ---------------------------------------------------------------------------
  if (network2DView === 'areas' && !missingFocusPath && snapshot) {
    return (
      <Normal2DOverview
        snapshot={snapshot}
        repoStructure={repoStructure}
        selectedNodeId={selectedNodeId}
        selectedAreaId={selectedAreaId}
        selectedEdgeId={selectedEdgeId}
        highlightedPathNodeIds={highlightedPathNodeIds}
        highlightedPathEdgeIds={highlightedPathEdgeIds}
        focusedAreaId={areaMapFocusedAreaId}
        onFocusedAreaChange={onAreaMapFocusedAreaChange}
        languageFilter={languageFilter}
        nodeAppearance={nodeAppearance}
        onNodeAppearanceChange={onNodeAppearanceChange}
        onSelectNode={onSelectNode}
        onSelectArea={onSelectArea}
        onSelectAreaEdge={onSelectAreaEdge}
        onSelectEdge={onSelectEdge}
        onRefocusNodeInRelationships={(node) => {
          onSelectNetwork2DView?.('relationships');
          onRefocusNode(node.id);
        }}
        fitViewTrigger={fitViewTrigger ?? 0}
        resetViewTrigger={resetViewTrigger ?? 0}
        zoomInTrigger={zoomInTrigger ?? 0}
        zoomOutTrigger={zoomOutTrigger ?? 0}
        theme={theme}
        isVisible={isVisible}
        onExit2D={onExit2D}
        cochangeAssociations={cochangeAssociations}
      />
    );
  }

  if (!focusKey || (!graphData.focusNode && !graphData.focusArea)) {
    return (
      <div className="relationship-empty-state" tabIndex={0} onKeyDown={handleKeyDown}>
        {onExit2D && (
          <div className="relationship-empty-exit-bar">
            <button
              type="button"
              className="hud-icon-btn hud-exit-btn"
              onClick={onExit2D}
              title="Return to 2D overview"
              aria-label="Return to 2D overview"
            >
              <X size={14} />
            </button>
          </div>
        )}
        <div className="empty-card">
          {missingFocusPath ? (
            <>
              <AlertCircle size={36} color="#f59e0b" className="empty-icon" />
              <h3>File Not Found</h3>
              <p className="empty-desc">
                Could not locate file <code className="mono">{missingFocusPath}</code> in the indexed repository graph.
              </p>
            </>
          ) : (
            <>
              <Layers size={36} color={isLight ? '#0284c7' : '#38bdf8'} className="empty-icon" />
              <h3>Contextual 2D Relationship Explorer</h3>
              <p className="empty-desc">
                Select a file to examine its directed dependencies and dependents in a clean 2D layout.
              </p>
              {onSelectNetwork2DView && (
                <button
                  type="button"
                  className="workspace-button"
                  style={{ marginBottom: 10 }}
                  onClick={() => onSelectNetwork2DView('areas')}
                >
                  Browse repository Area map
                </button>
              )}
            </>
          )}

          <div className="empty-search-box">
            <Search size={15} color={isLight ? '#64748b' : '#94a3b8'} />
            <input
              type="text"
              placeholder="Search files to explore in 2D..."
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              autoFocus
              aria-label="Search files to explore in 2D"
            />
          </div>

          <div className="empty-candidate-list">
            <span className="candidate-title">Suggested files with high connections:</span>
            <div className="candidate-grid">
              {filteredCandidates.map((cand) => (
                <button
                  key={cand.id}
                  className="candidate-item"
                  onClick={() => {
                    onRefocusNode(cand.id);
                    onAnnounce?.(`Focused file ${cand.filename}`);
                  }}
                  title={`Focus on ${cand.relative_path}`}
                >
                  <FileCode size={13} color={isLight ? '#0d9488' : '#2dd4bf'} />
                  <span className="mono cand-path">{cand.relative_path}</span>
                  <span className="cand-badge">{cand.direct_dependent_count + cand.direct_dependency_count} conn</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // ACTIVE 2D RELATIONSHIP CANVAS VIEW
  // ---------------------------------------------------------------------------
  return (
    <div className="relationship-shell">
      <div
        className="relationship-toolbar-region"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        role="region"
        aria-label="2D Relationship Explorer"
      >
        {/* HUD Controls Overlay */}
        <div className="relationship-hud">
          {/* Left Toolbar: Back button & Navigation Depth */}
          <div className="hud-left-group">
            {canGoBack && onBackFocus && (
              <button
                className="hud-btn back-btn"
                onClick={() => {
                  onBackFocus();
                  onAnnounce?.(`Navigated back to ${backTargetName || 'previous file'}`);
                }}
                title={`Back to ${backTargetName || 'previous file'}`}
              >
                <ArrowLeft size={14} />
                <span>Back</span>
              </button>
            )}

            <div className="hud-segmented-group" title="Traversal Depth" role="radiogroup" aria-label="Traversal Depth">
              <button
                className={`hud-segment ${depth === 1 ? 'active' : ''}`}
                onClick={() => setDepth(1)}
                role="radio"
                aria-checked={depth === 1}
              >
                1 Hop
              </button>
              <button
                className={`hud-segment ${depth === 2 ? 'active' : ''}`}
                onClick={() => setDepth(2)}
                role="radio"
                aria-checked={depth === 2}
              >
                2 Hops
              </button>
            </div>

            <div className="hud-segmented-group" title="Direction Filter" role="radiogroup" aria-label="Direction Filter">
              <button
                className={`hud-segment ${direction === 'both' ? 'active' : ''}`}
                onClick={() => setDirection('both')}
                role="radio"
                aria-checked={direction === 'both'}
              >
                All
              </button>
              <button
                className={`hud-segment ${direction === 'dependents' ? 'active' : ''}`}
                onClick={() => setDirection('dependents')}
                role="radio"
                aria-checked={direction === 'dependents'}
              >
                Dependents
              </button>
              <button
                className={`hud-segment ${direction === 'dependencies' ? 'active' : ''}`}
                onClick={() => setDirection('dependencies')}
                role="radio"
                aria-checked={direction === 'dependencies'}
              >
                Dependencies
              </button>
            </div>

            {onNodeAppearanceChange && (
              <div className="hud-segmented-group" title="Node appearance" role="radiogroup" aria-label="Node appearance">
                <button
                  className={`hud-segment ${nodeAppearance === 'compact' ? 'active' : ''}`}
                  onClick={() => onNodeAppearanceChange('compact')}
                  role="radio"
                  aria-checked={nodeAppearance === 'compact'}
                >
                  Compact
                </button>
                <button
                  className={`hud-segment ${nodeAppearance === 'detailed' ? 'active' : ''}`}
                  onClick={() => onNodeAppearanceChange('detailed')}
                  role="radio"
                  aria-checked={nodeAppearance === 'detailed'}
                >
                  Detailed
                </button>
              </div>
            )}
            <ProductSelect ariaLabel="Link visibility" prefixLabel="Links" value={linkVisibility}
              options={[{ value: 'auto', label: 'Auto' }, { value: 'focused', label: 'Focused' }, { value: 'all', label: 'All links' }]}
              onChange={value => setLinkVisibility(value as LinkVisibility)} />
            <ProductSelect ariaLabel="Relationship layout" value={spatialLayout ? 'spatial' : 'directed'}
              options={[{ value: 'directed', label: 'Horizontal' }, { value: 'spatial', label: 'Spatial network' }]}
              onChange={value => setSpatialLayout(value === 'spatial')} />
          </div>

          {/* Right Toolbar: Dense hint, Omission badge & Local View fit */}
          <div className="hud-right-group">
            {graphData.omission.isCapped && (
              <div
                className="hud-omission-badge"
                title={`Showing ${layout.nodes.length} files (${(graphData.omission.omittedMembers ?? 0) +
                  graphData.omission.omittedDirectDependents +
                  graphData.omission.omittedDirectDependencies +
                  graphData.omission.omittedSecondHopDependents +
                  graphData.omission.omittedSecondHopDependencies
                  } omitted). Showing ${layout.edges.length} edges (${graphData.omission.omittedEdges} omitted).`}
              >
                <AlertCircle size={13} color="#f59e0b" />
                <span>
                  {layout.nodes.length} files
                  {((graphData.omission.omittedMembers ?? 0) +
                    graphData.omission.omittedDirectDependents +
                    graphData.omission.omittedDirectDependencies +
                    graphData.omission.omittedSecondHopDependents +
                    graphData.omission.omittedSecondHopDependencies) > 0
                    ? ` (+${(graphData.omission.omittedMembers ?? 0) +
                    graphData.omission.omittedDirectDependents +
                    graphData.omission.omittedDirectDependencies +
                    graphData.omission.omittedSecondHopDependents +
                    graphData.omission.omittedSecondHopDependencies
                    } files omitted)`
                    : ''}
                </span>
              </div>
            )}

            {effectiveArrangement === 'network' && onResetNetworkLayout && (
              <button
                className="hud-btn"
                onClick={() => {
                  onResetNetworkLayout();
                  onAnnounce?.('Reset 2D network layout to original preset arrangement');
                }}
                title="Reset network node positions to original layout"
                aria-label="Reset layout"
              >
                <RotateCcw size={13} />
                <span>Reset layout</span>
              </button>
            )}

            <button
              className="hud-icon-btn"
              onClick={() => {
                hasUserAdjustedViewRef.current = false;
                const targetBounds = effectiveArrangement === 'network' ? computeSimBounds(simRef.current) : denseFitBounds;
                fitToGraph(targetBounds, dimensions.width, dimensions.height);
                onAnnounce?.('Fitted 2D relationship view to all visible nodes');
              }}
              title="Fit 2D Relationship View"
              aria-label="Fit 2D Relationship View"
            >
              <Maximize2 size={14} />
            </button>
            <button
              type="button"
              className="hud-icon-btn hud-exit-btn"
              onClick={onExit2D}
              title="Return to 2D overview"
              aria-label="Return to 2D overview"
            >
              <RotateCcw size={14} />
            </button>
            {onExit2D && (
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
        </div>

      </div>
      <div ref={containerRef} className="relationship-container" tabIndex={0} onKeyDown={handleKeyDown}>
        {/* Main Canvas Element */}
        <canvas
          ref={canvasRef}
          className="relationship-canvas"
          style={{
            cursor: isDraggingRef.current
              ? 'grabbing'
              : hoveredNodeId || hoveredEdgeId || hoveredCompactId || hoverTooltip
                ? 'pointer'
                : 'grab',
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={() => {
            hoverControllerRef.current?.handlePointerLeaveCanvas();
            setHoveredEdgeId(null);
            setHoveredCompactId(null);
            setHoverTooltip(null);
          }}
          onLostPointerCapture={handlePointerCancel}
          onDoubleClick={handleDoubleClick}
        />
        <GraphHoverTooltip
          target={hoverTooltip}
          stageWidth={dimensions.width}
          stageHeight={dimensions.height}
          topSafePx={8}
          bottomSafePx={8}
        />
      </div>
      {effectiveArrangement === 'dense' && (() => {
        const activeLedger = paintLedger ?? denseProjection.ledger;
        const dockFiles = (openGroupId ? groupedLayout.groups.find(g => g.id === openGroupId)?.nodes ?? [] : layout.nodes)
          .filter(n => !memberQuery || n.node.relative_path.toLowerCase().includes(memberQuery.toLowerCase()));
        const baseEdges = openLinkId
          ? denseProjection.links.find(l => l.id === openLinkId)?.contributors ?? []
          : selectedNodeId
            ? graphData.edges.map(e => e.edge).filter(e => e.source_file_id === selectedNodeId || e.target_file_id === selectedNodeId)
            : graphData.edges.map(e => e.edge);
        const dockEdges = baseEdges.filter(e => {
          if (!memberQuery) return true;
          const q = memberQuery.toLowerCase();
          const sPath = graphData.nodesById.get(e.source_file_id)?.node.relative_path ?? e.source_file_id;
          const tPath = graphData.nodesById.get(e.target_file_id)?.node.relative_path ?? e.target_file_id;
          return sPath.toLowerCase().includes(q) || tPath.toLowerCase().includes(q) || e.relationship_kind.toLowerCase().includes(q);
        });
        const availableRelations = Math.max(0, activeLedger.eligible - activeLedger.omitted);
        return (
          <div className="graph-disclosure">
            <div className="graph-dock-bar">
              <span className="graph-dock-status" role="status">
                <strong className="mono">{graphData.nodes.length}</strong> files
                <span className="graph-dock-sep" aria-hidden="true">·</span>
                <strong className="mono">{availableRelations}</strong> available relations
                {activeLedger.omitted > 0 && (
                  <span className="graph-dock-warn"> ({activeLedger.omitted} beyond traversal limit)</span>
                )}
              </span>
              <button
                type="button"
                className="graph-dock-toggle"
                aria-expanded={dockOpen}
                aria-controls="relationship-dock-panel"
                onClick={() => setDockOpen(v => !v)}
              >
                <span>Files &amp; connections</span>
                {dockOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
              </button>
            </div>
            {dockOpen && (
              <div id="relationship-dock-panel" className="graph-dock-panel">
                <div className="graph-dock-controls">
                  <div className="comparison-segmented" role="tablist" aria-label="Inspector lists">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={dockTab === 'files'}
                      className={`comparison-seg-btn ${dockTab === 'files' ? 'active' : ''}`}
                      onClick={() => setDockTab('files')}
                    >
                      Files ({dockFiles.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={dockTab === 'connections'}
                      className={`comparison-seg-btn ${dockTab === 'connections' ? 'active' : ''}`}
                      onClick={() => setDockTab('connections')}
                    >
                      Connections ({dockEdges.length})
                    </button>
                  </div>
                  {(openGroupId || openLinkId) && (
                    <button
                      type="button"
                      className="graph-dock-reset-btn"
                      onClick={() => { setOpenGroupId(null); setOpenLinkId(null); }}
                    >
                      Show all
                    </button>
                  )}
                  <div className="graph-dock-search">
                    <Search size={13} className="graph-dock-search-icon" aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="Find relationship file"
                      placeholder={dockTab === 'files' ? 'Search files…' : 'Search connections…'}
                      value={memberQuery}
                      onChange={e => setMemberQuery(e.target.value)}
                    />
                    {memberQuery && (
                      <button
                        type="button"
                        className="graph-dock-search-clear"
                        aria-label="Clear search"
                        onClick={() => setMemberQuery('')}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
                <div className="graph-disclosure-list">
                  {dockTab === 'files' ? (
                    dockFiles.length === 0 ? (
                      <div className="graph-dock-empty">No matching files in this scope.</div>
                    ) : (
                      dockFiles.map(n => (
                        <button
                          key={n.id}
                          type="button"
                          className="graph-dock-row"
                          aria-pressed={n.id === selectedNodeId}
                          onClick={() => { onSelectNode(n.node); onSelectEdge(null); }}
                          aria-label={n.node.relative_path}
                          title={n.node.relative_path}
                        >
                          <span className="graph-dock-row-primary">{n.node.filename}</span>
                          <span className="graph-dock-row-path mono">{n.node.relative_path}</span>
                        </button>
                      ))
                    )
                  ) : dockEdges.length === 0 ? (
                    <div className="graph-dock-empty">
                      {linkVisibility === 'focused' && !selectedNodeId && !focusNodeId && !openLinkId
                        ? 'Select a file to inspect its focused connections.'
                        : 'No matching connections in this scope.'}
                    </div>
                  ) : (
                    dockEdges.map(e => {
                      const srcNode = graphData.nodesById.get(e.source_file_id)?.node;
                      const tgtNode = graphData.nodesById.get(e.target_file_id)?.node;
                      const srcLabel = srcNode?.filename ?? e.source_file_id;
                      const tgtLabel = tgtNode?.filename ?? e.target_file_id;
                      const fullTitle = `${srcNode?.relative_path ?? e.source_file_id} → ${tgtNode?.relative_path ?? e.target_file_id} · ${e.relationship_kind}`;
                      return (
                        <button
                          key={e.id}
                          type="button"
                          className="graph-dock-row graph-dock-edge-row"
                          aria-pressed={e.id === selectedEdgeId}
                          onClick={() => onSelectEdge(e)}
                          title={fullTitle}
                        >
                          <span className="graph-dock-row-primary">
                            {srcLabel} → {tgtLabel}
                          </span>
                          <span className="graph-dock-row-meta">
                            <span className="graph-dock-row-path mono">
                              {srcNode?.relative_path ?? e.source_file_id} → {tgtNode?.relative_path ?? e.target_file_id}
                            </span>
                            <span className="graph-dock-kind-badge">{e.relationship_kind}</span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })()}

    </div>
  );
};
