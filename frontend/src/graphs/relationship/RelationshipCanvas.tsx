import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DependencyEdge, FileNode, GraphSnapshot } from '../../types/graph';
import { getFileTypeInfo } from '../network/fileTypeColors';
import { getLanguageFilterOpacity, matchesLanguageFilter, LanguageFilterType } from '../../utils/languageFilter';
import { deriveRelationshipGraph } from './deriveRelationshipGraph';
import {
  computeRelationshipLayout,
  LayoutBounds,
  LayoutEdge,
  LayoutNode,
  RelationshipLayoutResult,
} from './relationshipLayout';
import {
  RelationshipDepth,
  RelationshipDirection,
  RelationshipGraphData,
} from './relationshipTypes';
import {
  fitViewportToBounds,
  frameFocusReadable,
  recenterViewportForResize,
  type Viewport2D,
} from './relationshipViewport';
import { computeRelationshipLayoutKey } from './relationshipLayoutKey';
import {
  applyFocusedNetworkPreset,
  computeFocusedNetworkSeed,
  FocusedNetworkLayoutPreset,
  reconcileFocusedNetworkSimulation,
  RelationshipLayoutMode,
  resetFocusedNetworkSimulation,
  SimNode,
  SimState,
  stepFocusedNetworkSimulation,
} from './focusedNetworkPhysics';
import { useMotionPolicy } from '../../utils/motionPolicy';
import {
  createHoverHysteresisController,
  HoverHysteresisController,
  HOVER_RELEASE_GRACE_PERIOD_MS,
} from '../network/hoverHysteresis';
import {
  ArrowLeft,
  Search,
  AlertCircle,
  FileCode,
  Layers,
  Maximize2,
  RotateCcw,
} from 'lucide-react';
import { fitTextEnd, fitTextPrefix, fitTextMiddle } from '../../utils/textFitting';
import './RelationshipCanvas.css';

export type { Viewport2D } from './relationshipViewport';

declare global {
  interface Window {
    __prebaseRelationshipDebug?: {
      mode: RelationshipLayoutMode;
      preset: FocusedNetworkLayoutPreset;
      frameGeneration: number;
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
  focusNodeId: string | null;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  languageFilter?: LanguageFilterType;
  onSelectNode: (node: FileNode | null) => void;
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
  layoutMode?: RelationshipLayoutMode;
  onLayoutModeChange?: (mode: RelationshipLayoutMode) => void;
  networkPreset?: FocusedNetworkLayoutPreset;
  layoutResetCounter?: number;
  onResetNetworkLayout?: () => void;
}

export const RelationshipCanvas: React.FC<RelationshipCanvasProps> = ({
  snapshot,
  focusNodeId,
  selectedNodeId,
  selectedEdgeId,
  languageFilter = 'all',
  onSelectNode,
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
  layoutMode = 'layered',
  onLayoutModeChange,
  networkPreset = 'balanced',
  layoutResetCounter = 0,
  onResetNetworkLayout,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { systemReducedMotion } = useMotionPolicy(false);
  const prefersReducedMotion =
    systemReducedMotion ||
    (typeof document !== 'undefined' && document.documentElement.getAttribute('data-motion') === 'disabled');
  const layoutModeRef = useRef<RelationshipLayoutMode>(layoutMode);
  layoutModeRef.current = layoutMode;
  const networkPresetRef = useRef<FocusedNetworkLayoutPreset>(networkPreset);
  networkPresetRef.current = networkPreset;
  const simRef = useRef<SimState | null>(null);
  const draggedSimNodeIdRef = useRef<string | null>(null);
  const dragNodeOffsetRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const simLastTimeRef = useRef<number | null>(null);
  const frameGenerationRef = useRef<number>(0);
  const modeViewportsRef = useRef<{
    layered: { key: string; viewport: Viewport2D } | null;
    network: { key: string; viewport: Viewport2D } | null;
  }>({ layered: null, network: null });

  // Layout & Traversal Configuration
  const [depth, setDepth] = useState<RelationshipDepth>(1);
  const [direction, setDirection] = useState<RelationshipDirection>('both');
  const [searchFilter, setSearchFilter] = useState('');

  // 2D Viewport Camera State
  const [viewport, setViewport] = useState<Viewport2D>(() => {
    return initialViewport || { panX: 0, panY: 0, zoom: 1.0 };
  });

  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  // Track dragging state & active pointer
  const isDraggingRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const dragStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const hasDraggedRef = useRef(false);

  // Hover state
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const hoveredNodeIdRef = useRef<string | null>(null);
  hoveredNodeIdRef.current = hoveredNodeId;
  const hoveredEdgeIdRef = useRef<string | null>(null);
  hoveredEdgeIdRef.current = hoveredEdgeId;

  // Keyboard navigation focus state
  const [keyboardNodeId, setKeyboardNodeId] = useState<string | null>(null);

  // 1. Derive Relationship Graph
  const graphData: RelationshipGraphData = useMemo(() => {
    return deriveRelationshipGraph(snapshot, focusNodeId, {
      depth,
      direction,
      maxNodes: 120,
      maxEdges: 240,
    });
  }, [snapshot, focusNodeId, depth, direction]);

  // Dimensions
  const [dimensions, setDimensions] = useState({ width: 800, height: 600 });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setDimensions({ width, height });
        }
      }
    });

    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 2. Compute Layout
  const layout: RelationshipLayoutResult = useMemo(() => {
    return computeRelationshipLayout(graphData, dimensions);
  }, [graphData, dimensions]);

  // Keep layout in ref for event handlers & RAF loop
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const computeSimBounds = useCallback((sim: SimState | null): LayoutBounds => {
    if (!sim || sim.nodes.length === 0) {
      return { minX: -200, maxX: 200, minY: -150, maxY: 150, width: 400, height: 300, centerX: 0, centerY: 0 };
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of sim.nodes) {
      const pad = n.radius + 40;
      minX = Math.min(minX, n.x - pad);
      maxX = Math.max(maxX, n.x + pad);
      minY = Math.min(minY, n.y - pad);
      maxY = Math.max(maxY, n.y + pad);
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
    }
  }, [networkPreset, graphData, prefersReducedMotion]);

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
    }
    if (layoutModeRef.current === 'network' && containerRef.current) {
      const w = containerRef.current.clientWidth || dimensions.width;
      const h = containerRef.current.clientHeight || dimensions.height;
      const rootNode = simRef.current?.nodesById.get(focusNodeId || '');
      const focusPos = rootNode ? { x: rootNode.x, y: rootNode.y } : { x: 0, y: 0 };
      const nextVp = frameFocusReadable(computeSimBounds(simRef.current), focusPos, w, h);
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
      applyViewport(fitViewportToBounds(bounds, width, height));
    },
    [applyViewport]
  );

  const fitToReadableFocus = useCallback(
    (bounds: LayoutBounds, focusNode: LayoutNode | undefined, width: number, height: number) => {
      const focusPos = focusNode ? { x: focusNode.x, y: focusNode.y } : { x: 0, y: 0 };
      applyViewport(frameFocusReadable(bounds, focusPos, width, height));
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

  // Save/restore independent per-mode viewport when switching between layered and network
  const prevModeRef = useRef<RelationshipLayoutMode>(layoutMode);
  useEffect(() => {
    if (prevModeRef.current === layoutMode) return;
    const prevMode = prevModeRef.current;
    prevModeRef.current = layoutMode;
    const ctxKey = `${focusNodeId ?? ''}:${depth}:${direction}`;
    modeViewportsRef.current[prevMode] = { key: ctxKey, viewport: { ...viewportRef.current } };
    draggedSimNodeIdRef.current = null;
    isDraggingRef.current = false;
    activePointerIdRef.current = null;
    simLastTimeRef.current = null;

    const saved = modeViewportsRef.current[layoutMode];
    if (saved && saved.key === ctxKey) {
      applyViewport(saved.viewport);
    } else if (layoutMode === 'network') {
      if (!simRef.current) {
        simRef.current = computeFocusedNetworkSeed(graphData, networkPresetRef.current);
      }
      const simBounds = computeSimBounds(simRef.current);
      applyViewport(frameFocusReadable(simBounds, { x: simRef.current.rootX, y: simRef.current.rootY }, dimensions.width, dimensions.height));
    } else {
      const fNode = layout.nodes.find((n) => n.isFocus);
      fitToReadableFocus(layout.bounds, fNode, dimensions.width, dimensions.height);
    }
  }, [layoutMode, focusNodeId, depth, direction, applyViewport, graphData, computeSimBounds, dimensions.width, dimensions.height, layout.nodes, layout.bounds, fitToReadableFocus]);

  // Auto-fit on focus change, and refit (or recenter) when the container is
  // measured/resized or when layout bounds change under live updates.
  const lastAutoFitRef = useRef<{
    focusNodeId: string | null;
    width: number;
    height: number;
    boundsKey: string;
  } | null>(null);

  useEffect(() => {
    if (!focusNodeId || layout.nodes.length === 0) return;

    const previous = lastAutoFitRef.current;
    const focusChanged = !previous || previous.focusNodeId !== focusNodeId;
    const sizeChanged =
      previous !== null &&
      (previous.width !== dimensions.width || previous.height !== dimensions.height);
    const boundsKey = computeRelationshipLayoutKey(layout);
    const layoutChanged = previous !== null && previous.boundsKey !== boundsKey;

    if (!focusChanged && !sizeChanged && !layoutChanged) return;

    lastAutoFitRef.current = {
      focusNodeId,
      width: dimensions.width,
      height: dimensions.height,
      boundsKey,
    };

    if (layoutModeRef.current === 'network') {
      if (focusChanged) {
        hasUserAdjustedViewRef.current = false;
        const simBounds = computeSimBounds(simRef.current);
        applyViewport(frameFocusReadable(simBounds, { x: 0, y: 0 }, dimensions.width, dimensions.height));
      } else if (sizeChanged && previous) {
        applyViewport(recenterViewportForResize(viewportRef.current, previous, dimensions));
      }
      return;
    }

    if (focusChanged) {
      // A new focus is always framed at readable scale, discarding previous camera state.
      hasUserAdjustedViewRef.current = false;
      const fNode = layout.nodes.find((n) => n.isFocus);
      fitToReadableFocus(layout.bounds, fNode, dimensions.width, dimensions.height);
    } else if (hasUserAdjustedViewRef.current && previous) {
      // If the user has manually adjusted the view, preserve their custom framing during live updates
      if (sizeChanged) {
        applyViewport(recenterViewportForResize(viewportRef.current, previous, dimensions));
      }
    } else {
      // If the user has not manually adjusted, re-frame at readable scale
      const fNode = layout.nodes.find((n) => n.isFocus);
      fitToReadableFocus(layout.bounds, fNode, dimensions.width, dimensions.height);
    }
  }, [focusNodeId, layout, dimensions, fitToReadableFocus, applyViewport]);

  // Handle external fit view trigger
  const lastFitTriggerRef = useRef(fitViewTrigger);
  useEffect(() => {
    if (fitViewTrigger > 0 && fitViewTrigger !== lastFitTriggerRef.current) {
      lastFitTriggerRef.current = fitViewTrigger;
      hasUserAdjustedViewRef.current = false;
      fitToGraph(layout.bounds, dimensions.width, dimensions.height);
    }
  }, [fitViewTrigger, layout.bounds, dimensions, fitToGraph]);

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
  const rafIdRef = useRef<number | null>(null);

  const renderFrame = useCallback(() => {
    if (!isVisible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const { width, height } = dimensions;

    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    // Apply viewport camera transform
    const { panX, panY, zoom } = viewportRef.current;
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);

    const curLayout = layoutRef.current;
    const curSelectedNode = selectedNodeId;
    const curSelectedEdge = selectedEdgeId;
    const curHoveredNode = hoveredNodeIdRef.current;
    const curHoveredEdge = hoveredEdgeIdRef.current;
    const curKeyNode = keyboardNodeId;

    if (layoutModeRef.current === 'network') {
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
          const isExport = sEdge.edge.relationship_kind === 'Export';

          ctx.save();
          if (isSelected) {
            ctx.strokeStyle = palette.edgeSelected;
            ctx.lineWidth = 2.6;
            ctx.globalAlpha = 1;
          } else if (isHovered) {
            ctx.strokeStyle = palette.edgeHovered;
            ctx.lineWidth = 2.2;
            ctx.globalAlpha = 0.95;
          } else if (isConnected) {
            ctx.strokeStyle = palette.edgeConnectedSelected;
            ctx.lineWidth = 1.8;
            ctx.globalAlpha = 0.85;
          } else {
            ctx.strokeStyle = isExport ? palette.edgeExport : palette.edgeDefault;
            ctx.lineWidth = 1.25;
            ctx.globalAlpha = sim.nodes.length > 32 ? 0.35 : 0.72;
          }

          if (sEdge.edge.relationship_kind === 'DynamicImport' || sEdge.edge.relationship_kind === 'TypeOnly') {
            ctx.setLineDash([4, 4]);
          }

          if (sEdge.isSelfLoop) {
            const loopY = src.y - src.radius;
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
          const sx = src.x + ux * (src.radius + 1);
          const sy = src.y + uy * (src.radius + 1);
          const ex = tgt.x - ux * (tgt.radius + 3);
          const ey = tgt.y - uy * (tgt.radius + 3);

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

        // 2. Draw circular nodes (non-focus first, root topmost)
        const orderedNodes = [...sim.nodes].sort((a, b) => (a.isFocus ? 1 : 0) - (b.isFocus ? 1 : 0));
        for (const sNode of orderedNodes) {
          const isFocus = sNode.isFocus;
          const isSelected = curSelectedNode === sNode.id;
          const isHovered = curHoveredNode === sNode.id;
          const isKeyFocused = curKeyNode === sNode.id;
          const matchesFilter = matchesLanguageFilter(sNode.node, languageFilter);

          ctx.save();
          ctx.globalAlpha = matchesFilter ? 1.0 : 0.2;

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

          ctx.restore();
        }

        // 3. Draw collision-aware labels (root, selected, hovered prioritized)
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

      frameGenerationRef.current += 1;
      if (typeof window !== 'undefined') {
        window.__prebaseRelationshipDebug = {
          mode: 'network',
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
          nodes: sim
            ? sim.nodes.map((n) => ({
                id: n.id,
                role: n.role,
                x: n.x,
                y: n.y,
                width: n.radius * 2,
                height: n.radius * 2,
                screenX: viewportRef.current.panX + n.x * viewportRef.current.zoom,
                screenY: viewportRef.current.panY + n.y * viewportRef.current.zoom,
              }))
            : [],
        };
      }
      ctx.restore();
      if (simNeedsMoreFrames && isVisible && rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(() => {
          rafIdRef.current = null;
          renderFrame();
        });
      }
      return;
    }

    // 1. Draw Column Headers with distinct grounding badge and strict containment
    for (const header of curLayout.headers) {
      const headerW = header.width;
      const headerH = header.height || (header.omittedCount > 0 ? 54 : 40);
      const headerLeft = header.x - headerW / 2;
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

      const maxInnerW = Math.max(30, headerW - 20);

      // 1. Column Title
      const titleFont = '600 11.5px system-ui, -apple-system, sans-serif';
      ctx.font = titleFont;
      ctx.fillStyle = palette.headerTitle;
      const titleY = header.omittedCount > 0 ? headerTop + 14 : headerTop + 13;
      const displayTitle = fitTextEnd(
        header.title.toUpperCase(),
        maxInnerW,
        (s) => ctx.measureText(s).width,
        titleFont
      );
      ctx.fillText(displayTitle, header.x, titleY);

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
      ctx.fillText(displaySubtitle, header.x, subtitleY);

      // 3. Omitted files count badge
      if (header.omittedCount > 0) {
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
        ctx.fillText(displayOmitted, header.x, omittedY);
      }

      ctx.restore(); // clip
      ctx.restore(); // header
    }

    // 2. Draw Edges
    for (const edge of curLayout.edges) {
      const isSelected = edge.id === curSelectedEdge;
      const isHovered = edge.id === curHoveredEdge;
      const isConnectedToHoveredNode =
        curHoveredNode && (edge.sourceId === curHoveredNode || edge.targetId === curHoveredNode);
      const isConnectedToSelectedNode =
        curSelectedNode && (edge.sourceId === curSelectedNode || edge.targetId === curSelectedNode);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(edge.startX, edge.startY);
      ctx.bezierCurveTo(edge.cp1X, edge.cp1Y, edge.cp2X, edge.cp2Y, edge.endX, edge.endY);

      // Line stroke style based on relationship kind
      if (edge.relationshipKind === 'TypeOnly') {
        ctx.setLineDash([5, 4]);
      } else if (edge.relationshipKind === 'DynamicImport') {
        ctx.setLineDash([2, 3]);
      } else {
        ctx.setLineDash([]);
      }

      // Colors
      if (isSelected) {
        ctx.strokeStyle = palette.edgeSelected;
        ctx.lineWidth = 2.8;
        ctx.shadowColor = isLight ? 'rgba(13, 148, 136, 0.35)' : 'rgba(45, 212, 191, 0.4)';
        ctx.shadowBlur = 8;
      } else if (isHovered || isConnectedToHoveredNode) {
        ctx.strokeStyle = palette.edgeHovered;
        ctx.lineWidth = 2.2;
        ctx.shadowColor = isLight ? 'rgba(2, 132, 199, 0.3)' : 'rgba(56, 189, 248, 0.3)';
        ctx.shadowBlur = 6;
      } else if (isConnectedToSelectedNode) {
        ctx.strokeStyle = palette.edgeConnectedSelected;
        ctx.lineWidth = 1.8;
      } else {
        ctx.strokeStyle =
          edge.relationshipKind === 'Export' ? palette.edgeExport : palette.edgeDefault;
        ctx.lineWidth = 1.4;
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
      const arrowAngle = edge.arrowAngle;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(edge.endX, edge.endY);
      ctx.lineTo(
        edge.endX - arrowLen * Math.cos(arrowAngle - Math.PI / 6),
        edge.endY - arrowLen * Math.sin(arrowAngle - Math.PI / 6)
      );
      ctx.lineTo(
        edge.endX - arrowLen * Math.cos(arrowAngle + Math.PI / 6),
        edge.endY - arrowLen * Math.sin(arrowAngle + Math.PI / 6)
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

      ctx.save();
      const langOpacity = getLanguageFilterOpacity(node.node, languageFilter);
      ctx.globalAlpha = langOpacity;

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
        const statsFont = '600 10.5px system-ui, -apple-system, sans-serif';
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
      const nameY = top + (isFocus ? 23 : isGlyphOverview ? 28 : 20);
      const displayFilename = fitTextMiddle(
        node.node.filename,
        maxTextW,
        (s) => ctx.measureText(s).width,
        filenameFont
      );
      ctx.fillText(displayFilename, textX, nameY);

      // Relative Path (omitted in semantic glyph overview for non-focused cards)
      if (!isGlyphOverview) {
        const pathFont = isFocus ? '400 11.5px monospace' : '400 11px monospace';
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
      }

      // Badges for Focus Node (dependencies and dependents counts in clear, plain language)
      if (isFocus) {
        ctx.font = '600 10.5px system-ui, -apple-system, sans-serif';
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
    if (typeof window !== 'undefined') {
      window.__prebaseRelationshipDebug = {
        mode: 'layered',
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
        renderedEdgeCount: curLayout.edges.length,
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
  }, [dimensions, selectedNodeId, selectedEdgeId, keyboardNodeId, palette, isLight, isVisible, layoutMode, networkPreset, layoutResetCounter, prefersReducedMotion, computeSimBounds, focusNodeId, languageFilter]);

  const requestRender = useCallback(() => {
    if (!isVisible || rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      renderFrame();
    });
  }, [isVisible, renderFrame]);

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

  useEffect(() => {
    if (isVisible && containerRef.current) {
      const w = containerRef.current.clientWidth;
      const h = containerRef.current.clientHeight;
      if (w > 0 && h > 0 && (w !== dimensions.width || h !== dimensions.height)) {
        setDimensions({ width: w, height: h });
      }
    }
    requestRender();
  }, [
    isVisible,
    dimensions.width,
    dimensions.height,
    requestRender,
    viewport,
    layout,
    selectedNodeId,
    selectedEdgeId,
    hoveredNodeId,
    hoveredEdgeId,
    keyboardNodeId,
    palette,
  ]);

  useEffect(() => {
    if (!isVisible && rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, [isVisible]);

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
    // Check root first so focus node has topmost hit priority
    const ordered = [...sim.nodes].sort((a, b) => (b.isFocus ? 1 : 0) - (a.isFocus ? 1 : 0));
    for (const sNode of ordered) {
      const hitR = sNode.radius + 4;
      if (Math.hypot(worldX - sNode.x, worldY - sNode.y) <= hitR) {
        return sNode;
      }
    }
    return null;
  }, []);

  const findNodeAt = useCallback(
    (worldX: number, worldY: number): LayoutNode | null => {
      if (layoutModeRef.current === 'network') {
        const sNode = findSimNodeAt(worldX, worldY);
        if (!sNode) return null;
        return {
          id: sNode.id,
          role: sNode.role,
          x: sNode.x,
          y: sNode.y,
          width: sNode.radius * 2,
          height: sNode.radius * 2,
          node: sNode.node,
          isFocus: sNode.isFocus,
          columnIndex: 0,
          rowIndex: 0,
          inPort: { x: sNode.x, y: sNode.y },
          outPort: { x: sNode.x, y: sNode.y },
        };
      }
      for (const node of layoutRef.current.nodes) {
        const left = node.x - node.width / 2;
        const right = node.x + node.width / 2;
        const top = node.y - node.height / 2;
        const bottom = node.y + node.height / 2;

        if (worldX >= left && worldX <= right && worldY >= top && worldY <= bottom) {
          return node;
        }
      }
      return null;
    },
    [findSimNodeAt]
  );

  const findEdgeAt = useCallback(
    (worldX: number, worldY: number): LayoutEdge | null => {
      const HIT_THRESHOLD = 6;
      if (layoutModeRef.current === 'network') {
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
      for (const edge of layoutRef.current.edges) {
        // Approximate distance to cubic bezier curve by sampling 10 points
        for (let t = 0; t <= 1; t += 0.1) {
          const invT = 1 - t;
          const px =
            invT * invT * invT * edge.startX +
            3 * invT * invT * t * edge.cp1X +
            3 * invT * t * t * edge.cp2X +
            t * t * t * edge.endX;
          const py =
            invT * invT * invT * edge.startY +
            3 * invT * invT * t * edge.cp1Y +
            3 * invT * t * t * edge.cp2Y +
            t * t * t * edge.endY;

          const distSq = (worldX - px) * (worldX - px) + (worldY - py) * (worldY - py);
          if (distSq <= HIT_THRESHOLD * HIT_THRESHOLD) {
            return edge;
          }
        }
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
    isDraggingRef.current = false;
    draggedSimNodeIdRef.current = null;
    activePointerIdRef.current = null;
    hoverControllerRef.current?.handleGestureEnd();
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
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

    if (e.button === 0 && layoutModeRef.current === 'network') {
      const rect = e.currentTarget.getBoundingClientRect();
      const world = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const hitSim = findSimNodeAt(world.x, world.y);
      if (hitSim) {
        draggedSimNodeIdRef.current = hitSim.id;
        dragNodeOffsetRef.current = { dx: hitSim.x - world.x, dy: hitSim.y - world.y };
      }
    }

    try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // ignored
    }
  }, [screenToWorld, findSimNodeAt]);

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

        if (layoutModeRef.current === 'network' && draggedSimNodeIdRef.current && simRef.current) {
          if (hasDraggedRef.current) {
            const world = screenToWorld(screenX, screenY);
            const sim = simRef.current;
            const node = sim.nodesById.get(draggedSimNodeIdRef.current);
            if (node) {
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

      // Hit test hover
      const world = screenToWorld(screenX, screenY);
      const hitNode = findNodeAt(world.x, world.y);
      if (hitNode) {
        hoverControllerRef.current?.handlePointerMoveOverNode(hitNode.id);
        if (hoveredEdgeIdRef.current !== null) {
          setHoveredEdgeId(null);
          requestRender();
        }
        return;
      }

      hoverControllerRef.current?.handlePointerMoveOverEmpty();

      const hitEdge = findEdgeAt(world.x, world.y);
      if (hitEdge) {
        if (hoveredEdgeIdRef.current !== hitEdge.id) {
          setHoveredEdgeId(hitEdge.id);
          requestRender();
        }
      } else if (hoveredEdgeIdRef.current !== null) {
        setHoveredEdgeId(null);
        requestRender();
      }
    },
    [screenToWorld, findNodeAt, findEdgeAt, onViewportChange, requestRender]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!isDraggingRef.current) return;
      const wasDragging = hasDraggedRef.current;
      cleanUpPointerGesture(e);

      if (!wasDragging) {
        // Single Click -> Selection
        const rect = e.currentTarget.getBoundingClientRect();
        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;
        const world = screenToWorld(screenX, screenY);

        const hitNode = findNodeAt(world.x, world.y);
        if (hitNode) {
          hoverControllerRef.current?.handleClickNode(hitNode.id);
          onSelectNode(hitNode.node);
          onSelectEdge(null);
          setKeyboardNodeId(hitNode.id);
          onAnnounce?.(`Selected file ${hitNode.node.filename}`);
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
    [cleanUpPointerGesture, screenToWorld, findNodeAt, findEdgeAt, onSelectNode, onSelectEdge, onAnnounce]
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      cleanUpPointerGesture(e);
    },
    [cleanUpPointerGesture]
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
    (e: { clientX: number; clientY: number; deltaY: number }) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      const zoomFactor = Math.exp(-e.deltaY * 0.0018);
      const cur = viewportRef.current;
      const nextZoom = Math.min(2.5, Math.max(0.15, cur.zoom * zoomFactor));

      const nextPanX = mouseX - (mouseX - cur.panX) * (nextZoom / cur.zoom);
      const nextPanY = mouseY - (mouseY - cur.panY) * (nextZoom / cur.zoom);

      const next = { panX: nextPanX, panY: nextPanY, zoom: nextZoom };
      hasUserAdjustedViewRef.current = true;
      setViewport(next);
      onViewportChange?.(next);
      requestRender();
    },
    [onViewportChange, requestRender]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onNativeWheel = (e: WheelEvent) => {
      if (e.cancelable) {
        e.preventDefault();
      }
      applyWheelZoom(e);
    };

    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onNativeWheel);
    };
  }, [applyWheelZoom]);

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
  if (!focusNodeId || !graphData.focusNode) {
    return (
      <div className="relationship-empty-state" tabIndex={0} onKeyDown={handleKeyDown}>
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
    <div
      ref={containerRef}
      className="relationship-container"
      tabIndex={0}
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

          {onLayoutModeChange && (
            <div className="hud-segmented-group" title="2D Layout Mode" role="radiogroup" aria-label="2D Layout Mode">
              <button
                className={`hud-segment ${layoutMode === 'layered' ? 'active' : ''}`}
                onClick={() => onLayoutModeChange('layered')}
                role="radio"
                aria-checked={layoutMode === 'layered'}
              >
                Layered
              </button>
              <button
                className={`hud-segment ${layoutMode === 'network' ? 'active' : ''}`}
                onClick={() => onLayoutModeChange('network')}
                role="radio"
                aria-checked={layoutMode === 'network'}
              >
                Network
              </button>
            </div>
          )}
        </div>

        {/* Right Toolbar: Omission badge & Local View fit */}
        <div className="hud-right-group">
          {graphData.omission.isCapped && (
            <div
              className="hud-omission-badge"
              title={`Showing ${layout.nodes.length} files (${graphData.omission.omittedDirectDependents +
                graphData.omission.omittedDirectDependencies +
                graphData.omission.omittedSecondHopDependents +
                graphData.omission.omittedSecondHopDependencies
                } omitted). Showing ${layout.edges.length} edges (${graphData.omission.omittedEdges} omitted).`}
            >
              <AlertCircle size={13} color="#f59e0b" />
              <span>
                {layout.nodes.length} files visible (+
                {graphData.omission.omittedDirectDependents +
                  graphData.omission.omittedDirectDependencies +
                  graphData.omission.omittedSecondHopDependents +
                  graphData.omission.omittedSecondHopDependencies}{' '}
                omitted)
              </span>
            </div>
          )}

          {layoutMode === 'network' && onResetNetworkLayout && (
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
              const targetBounds = layoutMode === 'network' ? computeSimBounds(simRef.current) : layout.bounds;
              fitToGraph(targetBounds, dimensions.width, dimensions.height);
              onAnnounce?.('Fitted 2D relationship view to all visible nodes');
            }}
            title="Fit 2D Relationship View"
            aria-label="Fit 2D Relationship View"
          >
            <Maximize2 size={14} />
          </button>
          <button
            className="hud-icon-btn"
            onClick={() => {
              resetToCenter(dimensions.width, dimensions.height);
              onAnnounce?.('Reset 2D relationship camera to center');
            }}
            title="Reset 2D Camera"
            aria-label="Reset 2D Camera"
          >
            <RotateCcw size={14} />
          </button>
        </div>
      </div>

      {/* Main Canvas Element */}
      <canvas
        ref={canvasRef}
        className="relationship-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={() => hoverControllerRef.current?.handlePointerLeaveCanvas()}
        onLostPointerCapture={cleanUpPointerGesture}
        onDoubleClick={handleDoubleClick}
      />
    </div>
  );
};
