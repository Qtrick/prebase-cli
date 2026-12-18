import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DependencyEdge, FileNode, GraphSnapshot } from '../../types/graph';
import { deriveRepositoryStructure, DerivedRepositoryStructure } from '../../utils/repositoryAreas';
import { placeAreaHubs, placeSatellitesAroundHub } from '../../utils/areaHubTopology';
import {
  ABS_MIN_FIT_ZOOM_2D,
  Bounds2D,
  computeNormalizedWheelZoom,
  DEFAULT_MAX_ZOOM_2D,
  disambiguateAreaTitles,
  fitBoundsToViewport,
} from '../../utils/viewport2DMath';
import { intersectShapeBoundary } from '../../utils/comparison2DLayout';
import { computeDisambiguatedLabels } from '../../utils/pathDisambiguation';
import { getFileTypeInfo } from '../network/fileTypeColors';
import { LanguageFilterType, matchesLanguageFilter } from '../../utils/languageFilter';
import { fitTextMiddle } from '../../utils/textFitting';
import {
  CanvasFrameMetrics,
  measureCanvasFrameMetrics,
  syncCanvasBackingStore,
} from '../../utils/canvasFrameMetrics';
import { ArrowLeft, X } from 'lucide-react';
import type { RelationshipNodeAppearance } from './relationshipTypes';

interface Normal2DOverviewProps {
  snapshot: GraphSnapshot;
  repoStructure?: DerivedRepositoryStructure | null;
  selectedNodeId: string | null;
  selectedAreaId: string | null;
  selectedEdgeId?: string | null;
  focusedAreaId?: string | null;
  onFocusedAreaChange?: (areaId: string | null) => void;
  languageFilter: LanguageFilterType;
  nodeAppearance: RelationshipNodeAppearance;
  onNodeAppearanceChange?: (next: RelationshipNodeAppearance) => void;
  onSelectNode: (node: FileNode | null) => void;
  onSelectArea?: (areaId: string) => void;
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

interface OverviewHub {
  id: string;
  areaId: string;
  title: string;
  cx: number;
  cy: number;
  radius: number;
  totalCount: number;
  visibleCount: number;
  collapsedCount: number;
  isFocused: boolean;
  isExternalContext: boolean;
}

interface OverviewFileNode {
  id: string;
  node: FileNode;
  areaId: string;
  label: string;
  cx: number;
  cy: number;
  radius: number;
  width: number;
  height: number;
}

interface OverviewEdge {
  id: string;
  kind: 'membership' | 'area_aggregate' | 'file';
  sourceId: string;
  targetId: string;
  sourceAreaId: string;
  targetAreaId: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  count: number;
  isBidirectional?: boolean;
  rawEdge?: DependencyEdge;
}

const MAX_OVERVIEW_SATELLITES_PER_AREA = 5;
const MAX_OVERVIEW_TOTAL_SATELLITES = 160;
const MAX_FOCUSED_FILES = 160;
const MAX_FOCUSED_EDGES = 320;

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

function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function isReducedMotion(): boolean {
  if (typeof window === 'undefined') return true;
  if (document.documentElement.dataset.motion === 'reduced') return true;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

export const Normal2DOverview: React.FC<Normal2DOverviewProps> = ({
  snapshot,
  repoStructure,
  selectedNodeId,
  selectedAreaId,
  selectedEdgeId = null,
  focusedAreaId: controlledFocusedAreaId,
  onFocusedAreaChange,
  languageFilter,
  nodeAppearance,
  onNodeAppearanceChange,
  onSelectNode,
  onSelectArea,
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
  const prevScopeKeyRef = useRef<string>('__all__');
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
    startX: 0,
    startY: 0,
    vpStartX: 0,
    vpStartY: 0,
  });
  const [hovered, setHovered] = useState<{ kind: 'node' | 'area' | 'edge'; id: string } | null>(null);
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

  const overview = useMemo(() => {
    const allAreas = effectiveStructure.areas.filter((a) => a.nodes.length > 0);
    const titles = disambiguateAreaTitles(allAreas.map((a) => a.id));

    const neighborAreaIds = new Set<string>();
    if (validFocusedAreaId) {
      for (const ae of effectiveStructure.areaEdges) {
        if (ae.sourceAreaId === validFocusedAreaId) neighborAreaIds.add(ae.targetAreaId);
        if (ae.targetAreaId === validFocusedAreaId) neighborAreaIds.add(ae.sourceAreaId);
      }
    }

    const displayedAreas = validFocusedAreaId
      ? allAreas.filter((a) => a.id === validFocusedAreaId || neighborAreaIds.has(a.id))
      : allAreas;

    const visibleFilesByArea = new Map<string, FileNode[]>();
    let satBudget = validFocusedAreaId ? MAX_FOCUSED_FILES : MAX_OVERVIEW_TOTAL_SATELLITES;

    for (const area of displayedAreas) {
      if (validFocusedAreaId && area.id !== validFocusedAreaId) {
        visibleFilesByArea.set(area.id, []);
        continue;
      }
      const sorted = [...area.nodes].sort((a, b) => {
        const aSel = a.id === selectedNodeId ? 1 : 0;
        const bSel = b.id === selectedNodeId ? 1 : 0;
        if (aSel !== bSel) return bSel - aSel;
        const aMatch = matchesLanguageFilter(a, languageFilter) ? 1 : 0;
        const bMatch = matchesLanguageFilter(b, languageFilter) ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
        const aDeg = a.direct_dependency_count + a.direct_dependent_count;
        const bDeg = b.direct_dependency_count + b.direct_dependent_count;
        if (aDeg !== bDeg) return bDeg - aDeg;
        return a.relative_path.localeCompare(b.relative_path);
      });
      const maxForArea = validFocusedAreaId ? MAX_FOCUSED_FILES : MAX_OVERVIEW_SATELLITES_PER_AREA;
      const take = Math.min(sorted.length, maxForArea, satBudget);
      visibleFilesByArea.set(area.id, sorted.slice(0, take));
      satBudget -= take;
    }

    const { hubs: placedHubs } = placeAreaHubs({
      areas: displayedAreas.map((a) => ({
        areaId: a.id,
        totalCount: a.fileCount,
        visibleFileCount: (visibleFilesByArea.get(a.id) ?? []).length,
        isFocused: a.id === validFocusedAreaId,
      })),
      edges: effectiveStructure.areaEdges.map((ae) => ({
        sourceAreaId: ae.sourceAreaId,
        targetAreaId: ae.targetAreaId,
        weight: ae.edgeCount,
      })),
      viewportAspect: 1.35,
    });

    const hubs: OverviewHub[] = [];
    const hubByAreaId = new Map<string, OverviewHub>();
    const areaMap = effectiveStructure.areaMap;

    for (const ph of placedHubs) {
      const area = areaMap.get(ph.areaId)!;
      const isExt = Boolean(validFocusedAreaId && ph.areaId !== validFocusedAreaId);
      const hub: OverviewHub = {
        id: ph.id,
        areaId: ph.areaId,
        title: titles.get(ph.areaId) ?? area.name,
        cx: ph.cx,
        cy: ph.cy,
        radius: ph.radius,
        totalCount: area.fileCount,
        visibleCount: ph.visibleFileCount,
        collapsedCount: isExt ? area.fileCount : Math.max(0, area.fileCount - ph.visibleFileCount),
        isFocused: ph.isFocused,
        isExternalContext: isExt,
      };
      hubs.push(hub);
      hubByAreaId.set(hub.areaId, hub);
    }

    const allSatFiles = displayedAreas.flatMap((a) => visibleFilesByArea.get(a.id) ?? []);
    const fileLabels = computeDisambiguatedLabels(allSatFiles);
    const nodes: OverviewFileNode[] = [];
    const nodeById = new Map<string, OverviewFileNode>();
    const edges: OverviewEdge[] = [];
    const compactR = 11;
    const detW = 142;
    const detH = 36;

    for (const ph of placedHubs) {
      const files = visibleFilesByArea.get(ph.areaId) ?? [];
      const slots = placeSatellitesAroundHub(ph.cx, ph.cy, ph.orbitRadius, files.length, 84);
      files.forEach((file, idx) => {
        const slot = slots[idx];
        const placed: OverviewFileNode = {
          id: file.id,
          node: file,
          areaId: ph.areaId,
          label: fileLabels.get(file.id) ?? file.filename,
          cx: slot.cx,
          cy: slot.cy,
          radius: compactR,
          width: nodeAppearance === 'compact' ? compactR * 2 : detW,
          height: nodeAppearance === 'compact' ? compactR * 2 : detH,
        };
        nodes.push(placed);
        nodeById.set(placed.id, placed);

        const sPt = intersectShapeBoundary(ph.cx, ph.cy, placed.cx, placed.cy, {
          kind: 'circle',
          radius: ph.radius,
        });
        const ePt = intersectShapeBoundary(
          placed.cx,
          placed.cy,
          ph.cx,
          ph.cy,
          nodeAppearance === 'compact'
            ? { kind: 'circle', radius: placed.radius }
            : { kind: 'rect', width: placed.width, height: placed.height }
        );
        edges.push({
          id: `spoke:${ph.areaId}->${placed.id}`,
          kind: 'membership',
          sourceId: ph.id,
          targetId: placed.id,
          sourceAreaId: ph.areaId,
          targetAreaId: ph.areaId,
          sourceX: sPt.x,
          sourceY: sPt.y,
          targetX: ePt.x,
          targetY: ePt.y,
          count: 1,
        });
      });
    }

    // Area-to-area directed aggregate edges
    const pairKeys = new Set(
      effectiveStructure.areaEdges.map((ae) => `${ae.sourceAreaId}->${ae.targetAreaId}`)
    );
    for (const ae of effectiveStructure.areaEdges) {
      const src = hubByAreaId.get(ae.sourceAreaId);
      const tgt = hubByAreaId.get(ae.targetAreaId);
      if (!src || !tgt || src.areaId === tgt.areaId) continue;
      if (
        validFocusedAreaId &&
        src.areaId !== validFocusedAreaId &&
        tgt.areaId !== validFocusedAreaId
      ) {
        continue;
      }
      const sPt = intersectShapeBoundary(src.cx, src.cy, tgt.cx, tgt.cy, {
        kind: 'circle',
        radius: src.radius,
      });
      const ePt = intersectShapeBoundary(tgt.cx, tgt.cy, src.cx, src.cy, {
        kind: 'circle',
        radius: tgt.radius,
      });
      edges.push({
        id: ae.id,
        kind: 'area_aggregate',
        sourceId: src.id,
        targetId: tgt.id,
        sourceAreaId: ae.sourceAreaId,
        targetAreaId: ae.targetAreaId,
        sourceX: sPt.x,
        sourceY: sPt.y,
        targetX: ePt.x,
        targetY: ePt.y,
        count: ae.edgeCount,
        isBidirectional: pairKeys.has(`${ae.targetAreaId}->${ae.sourceAreaId}`),
      });
    }

    // In focused area mode, also draw real within-area file-to-file dependency edges
    if (validFocusedAreaId) {
      let fileEdgeCount = 0;
      for (const e of snapshot.edges) {
        if (fileEdgeCount >= MAX_FOCUSED_EDGES) break;
        const srcNode = nodeById.get(e.source_file_id);
        const tgtNode = nodeById.get(e.target_file_id);
        if (!srcNode || !tgtNode || srcNode.id === tgtNode.id) continue;
        const sPt = intersectShapeBoundary(
          srcNode.cx,
          srcNode.cy,
          tgtNode.cx,
          tgtNode.cy,
          nodeAppearance === 'compact'
            ? { kind: 'circle', radius: srcNode.radius }
            : { kind: 'rect', width: srcNode.width, height: srcNode.height }
        );
        const ePt = intersectShapeBoundary(
          tgtNode.cx,
          tgtNode.cy,
          srcNode.cx,
          srcNode.cy,
          nodeAppearance === 'compact'
            ? { kind: 'circle', radius: tgtNode.radius }
            : { kind: 'rect', width: tgtNode.width, height: tgtNode.height }
        );
        edges.push({
          id: e.id,
          kind: 'file',
          sourceId: srcNode.id,
          targetId: tgtNode.id,
          sourceAreaId: srcNode.areaId,
          targetAreaId: tgtNode.areaId,
          sourceX: sPt.x,
          sourceY: sPt.y,
          targetX: ePt.x,
          targetY: ePt.y,
          count: 1,
          rawEdge: e,
        });
        fileEdgeCount += 1;
      }
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const hub of hubs) {
      const lx = Math.max(hub.radius + 36, Math.min(86, hub.title.length * 4 + 24));
      minX = Math.min(minX, hub.cx - lx);
      maxX = Math.max(maxX, hub.cx + lx);
      minY = Math.min(minY, hub.cy - hub.radius - 16);
      maxY = Math.max(maxY, hub.cy + hub.radius + 34);
    }
    for (const n of nodes) {
      const hw = nodeAppearance === 'compact' ? 44 : n.width / 2 + 10;
      const hh = nodeAppearance === 'compact' ? 26 : n.height / 2 + 10;
      minX = Math.min(minX, n.cx - hw);
      maxX = Math.max(maxX, n.cx + hw);
      minY = Math.min(minY, n.cy - hh);
      maxY = Math.max(maxY, n.cy + hh);
    }
    if (!Number.isFinite(minX)) {
      minX = -160;
      minY = -120;
      maxX = 160;
      maxY = 120;
    }

    const bounds: Bounds2D = {
      minX,
      minY,
      maxX,
      maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    };

    return { hubs, nodes, edges, bounds, totalAreaCount: allAreas.length };
  }, [effectiveStructure, validFocusedAreaId, selectedNodeId, languageFilter, nodeAppearance, snapshot.edges]);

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
      { top: 56, right: 16, bottom: 16, left: 16 },
      validFocusedAreaId ? 1.25 : 1.15,
      ABS_MIN_FIT_ZOOM_2D
    );
    fitZoomRef.current = cam.k;
    return cam;
  }, [overview.bounds, validFocusedAreaId]);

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
      const durationMs = 220;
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

  const fitToView = useCallback(
    (immediate = true) => {
      const target = computeTargetViewport();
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
      viewportRef.current = computeTargetViewport();
      hasFittedRef.current = true;
    }

    const isLight = theme === 'light';
    const vp = viewportRef.current;
    frameGenRef.current += 1;

    ctx.save();
    ctx.translate(vp.x, vp.y);
    ctx.scale(vp.k, vp.k);

    const activeEdgeId = selectedEdgeId ?? selectedAggEdgeId;

    // 1. Dependency edges (area-to-area aggregates and focused file-to-file edges)
    for (const edge of overview.edges) {
      if (edge.kind === 'membership') continue;
      const isEdgeSel = activeEdgeId === edge.id;
      const isEdgeHov = hovered?.kind === 'edge' && hovered.id === edge.id;
      const isIncidentToSel =
        selectedNodeId !== null &&
        (edge.sourceId === selectedNodeId || edge.targetId === selectedNodeId);
      const col =
        isEdgeSel || isEdgeHov
          ? isLight
            ? '#4f46e5'
            : '#818cf8'
          : isLight
            ? '#475569'
            : '#94a3b8';

      ctx.save();
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      const baseWidth =
        edge.kind === 'area_aggregate'
          ? Math.min(2.8, 1.35 + Math.log2(edge.count + 1) * 0.45)
          : 1.35;
      ctx.lineWidth = (isEdgeSel || isEdgeHov ? baseWidth + 1.1 : baseWidth) / Math.max(0.55, vp.k);
      ctx.globalAlpha =
        isEdgeSel || isEdgeHov || isIncidentToSel
          ? 0.96
          : edge.kind === 'area_aggregate'
            ? 0.62
            : 0.72;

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

    // 2. Subordinate membership spokes
    ctx.save();
    ctx.strokeStyle = isLight ? 'rgba(100, 116, 139, 0.30)' : 'rgba(148, 163, 184, 0.26)';
    ctx.lineWidth = 1 / Math.max(0.6, vp.k);
    ctx.beginPath();
    for (const edge of overview.edges) {
      if (edge.kind !== 'membership') continue;
      ctx.moveTo(edge.sourceX, edge.sourceY);
      ctx.lineTo(edge.targetX, edge.targetY);
    }
    ctx.stroke();
    ctx.restore();

    // 3. Area Hub Nodes (crisp parity with Comparison2DCanvas)
    const hubLabelScale = Math.max(1, 11.5 / Math.max(0.2, 12 * vp.k));
    for (const hub of overview.hubs) {
      const isSel = selectedAreaId === hub.areaId || hub.isFocused;
      const isHov = hovered?.kind === 'area' && hovered.id === hub.areaId;
      ctx.save();
      if (isSel || isHov) {
        ctx.beginPath();
        ctx.arc(hub.cx, hub.cy, hub.radius + 5, 0, Math.PI * 2);
        ctx.strokeStyle = isLight ? 'rgba(79, 70, 229, 0.45)' : 'rgba(129, 140, 248, 0.45)';
        ctx.lineWidth = 2 / Math.max(0.6, vp.k);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(hub.cx, hub.cy, hub.radius, 0, Math.PI * 2);
      ctx.fillStyle = hub.isFocused
        ? isLight
          ? '#eef2ff'
          : '#1e2b4d'
        : isHov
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
      ctx.strokeStyle =
        isSel || isHov
          ? isLight
            ? '#4f46e5'
            : '#818cf8'
          : hub.isExternalContext
            ? isLight
              ? '#94a3b8'
              : '#475569'
            : isLight
              ? '#4f46e5'
              : '#818cf8';
      ctx.lineWidth = (isSel || isHov ? 2.4 : 1.8) / Math.max(0.6, vp.k);
      ctx.stroke();

      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(hub.totalCount), hub.cx, hub.cy);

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

      ctx.save();
      ctx.translate(hub.cx, hub.cy + hub.radius + 6);
      ctx.scale(Math.min(3.2, hubLabelScale), Math.min(3.2, hubLabelScale));
      ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      const title = fitTextMiddle(hub.title, 120, (s) => ctx.measureText(s).width, ctx.font);
      const tw = ctx.measureText(title).width;
      ctx.fillStyle = isLight ? 'rgba(248, 250, 252, 0.88)' : 'rgba(11, 17, 32, 0.84)';
      roundRect2D(ctx, -tw / 2 - 4, 0, tw + 8, 16, 4);
      ctx.fill();
      ctx.fillStyle = isLight ? '#0f172a' : '#f1f5f9';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(title, 0, 2);
      ctx.restore();

      ctx.restore();
    }

    // 4. File Satellites
    const showFileLabels = vp.k >= 0.54 || Boolean(validFocusedAreaId);
    for (const item of overview.nodes) {
      const isSel = selectedNodeId === item.id;
      const isHov = hovered?.kind === 'node' && hovered.id === item.id;
      const col = getFileTypeInfo(item.node.language).color;
      ctx.save();
      if (nodeAppearance === 'compact') {
        if (isSel || isHov) {
          ctx.beginPath();
          ctx.arc(item.cx, item.cy, item.radius + 4, 0, Math.PI * 2);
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
        ctx.arc(item.cx, item.cy, item.radius, 0, Math.PI * 2);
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
        ctx.strokeStyle = isSel || isHov ? (isLight ? '#4f46e5' : '#818cf8') : col;
        ctx.lineWidth = isSel ? 2.2 : 1.5;
        ctx.stroke();

        if (showFileLabels || isSel || isHov) {
          ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
          ctx.fillStyle = isLight ? '#0f172a' : '#e2e8f0';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          const maxLabelW = validFocusedAreaId ? 148 : 88;
          const lbl = fitTextMiddle(item.label, maxLabelW, (s) => ctx.measureText(s).width, ctx.font);
          ctx.fillText(lbl, item.cx, item.cy + item.radius + 4);
        }
      } else {
        const x = item.cx - item.width / 2;
        const y = item.cy - item.height / 2;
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
          isSel || isHov
            ? isLight
              ? '#4f46e5'
              : '#818cf8'
            : isLight
              ? '#cbd5e1'
              : '#2a3752';
        ctx.lineWidth = isSel ? 2 : 1;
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
        ctx.fillText(lbl, x + 12, item.cy);
      }
      ctx.restore();
    }

    ctx.restore();
  }, [
    computeTargetViewport,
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

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measureAndDraw = () => {
      const next = measureCanvasFrameMetrics(container);
      if (next.valid) {
        const prevValid = metricsRef.current.valid;
        metricsRef.current = next;
        if (!prevValid || !hasFittedRef.current) {
          fitToView(true);
        } else {
          requestDraw();
        }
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
  }, [cancelAnimation, fitToView, requestDraw]);

  // Animate on area focus transitions and restore prior scope camera if saved
  useEffect(() => {
    const nextScope = validFocusedAreaId ?? '__all__';
    if (prevScopeKeyRef.current !== nextScope) {
      viewportByScopeRef.current.set(prevScopeKeyRef.current, { ...viewportRef.current });
      prevScopeKeyRef.current = nextScope;
      const saved = viewportByScopeRef.current.get(nextScope);
      if (saved && nextScope === '__all__') {
        animateToViewport(saved, false);
      } else {
        fitToView(false);
      }
    } else {
      requestDraw();
    }
  }, [
    validFocusedAreaId,
    overview,
    selectedNodeId,
    selectedAreaId,
    selectedEdgeId,
    selectedAggEdgeId,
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
      (window as unknown as Record<string, unknown>).__prebaseNormal2DOverviewDebug = {
        getFrameGeneration: () => frameGenRef.current,
        getViewport: () => ({ ...viewportRef.current }),
        getBounds: () => ({ ...overview.bounds }),
        getFitZoom: () => fitZoomRef.current,
        getFocusedAreaId: () => validFocusedAreaId,
        getAreas: () =>
          overview.hubs.map((h) => ({
            areaId: h.areaId,
            title: h.title,
            cx: h.cx,
            cy: h.cy,
            radius: h.radius,
            totalCount: h.totalCount,
            collapsedCount: h.collapsedCount,
            isFocused: h.isFocused,
            screenX: viewportRef.current.x + h.cx * viewportRef.current.k,
            screenY: viewportRef.current.y + h.cy * viewportRef.current.k,
          })),
        getEdges: () =>
          overview.edges
            .filter((e) => e.kind !== 'membership')
            .map((e) => ({
              id: e.id,
              kind: e.kind,
              sourceAreaId: e.sourceAreaId,
              targetAreaId: e.targetAreaId,
              count: e.count,
              screenMidX:
                viewportRef.current.x + ((e.sourceX + e.targetX) / 2) * viewportRef.current.k,
              screenMidY:
                viewportRef.current.y + ((e.sourceY + e.targetY) / 2) * viewportRef.current.k,
            })),
      };
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as unknown as Record<string, unknown>).__prebaseNormal2DOverviewDebug;
      }
    };
  }, [overview, validFocusedAreaId]);

  const hitTest = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const vp = viewportRef.current;
    const wx = (clientX - rect.left - vp.x) / vp.k;
    const wy = (clientY - rect.top - vp.y) / vp.k;
    const minHitR = Math.max(13, 13 / Math.max(0.35, vp.k));

    for (let i = overview.nodes.length - 1; i >= 0; i--) {
      const n = overview.nodes[i];
      if (nodeAppearance === 'compact') {
        if (Math.hypot(wx - n.cx, wy - n.cy) <= Math.max(n.radius, minHitR)) {
          return { kind: 'node' as const, node: n.node, id: n.id };
        }
      } else {
        const hw = n.width / 2;
        const hh = n.height / 2;
        if (wx >= n.cx - hw && wx <= n.cx + hw && wy >= n.cy - hh && wy <= n.cy + hh) {
          return { kind: 'node' as const, node: n.node, id: n.id };
        }
      }
    }
    for (let i = overview.hubs.length - 1; i >= 0; i--) {
      const h = overview.hubs[i];
      if (Math.hypot(wx - h.cx, wy - h.cy) <= Math.max(h.radius, minHitR + 4)) {
        return { kind: 'area' as const, areaId: h.areaId, isFocused: h.isFocused, id: h.areaId };
      }
    }

    let bestEdge: OverviewEdge | null = null;
    let bestDist = 8 / Math.max(0.35, vp.k);
    for (const e of overview.edges) {
      if (e.kind === 'membership') continue;
      const d = pointToSegmentDist(wx, wy, e.sourceX, e.sourceY, e.targetX, e.targetY);
      if (d <= bestDist) {
        bestDist = d;
        bestEdge = e;
      }
    }
    if (bestEdge) {
      return { kind: 'edge' as const, edge: bestEdge, id: bestEdge.id };
    }
    return null;
  };

  const focusedTitle = validFocusedAreaId
    ? overview.hubs.find((h) => h.areaId === validFocusedAreaId)?.title ?? validFocusedAreaId
    : null;

  return (
    <div
      ref={containerRef}
      className="relationship-canvas-container"
      data-testid="normal-2d-area-map"
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        cursor: dragRef.current.active ? 'grabbing' : hovered ? 'pointer' : 'grab',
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
          position: 'absolute',
          top: 12,
          left: 12,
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
        {onExit2D && (
          <button
            type="button"
            className="hud-icon-btn hud-exit-btn"
            onClick={onExit2D}
            title="Return to 3D overview"
            aria-label="Exit 2D relationships"
          >
            <X size={14} />
          </button>
        )}
      </div>

      <canvas
        ref={canvasRef}
        className="relationship-canvas"
        tabIndex={0}
        aria-label="Repository 2D area map"
        style={{ width: '100%', height: '100%', display: 'block' }}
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
            if (Math.hypot(dx, dy) > 4) dragRef.current.moved = true;
            viewportRef.current = {
              ...viewportRef.current,
              x: dragRef.current.vpStartX + dx,
              y: dragRef.current.vpStartY + dy,
            };
            requestDraw();
            return;
          }
          const h = hitTest(e.clientX, e.clientY);
          const next = h ? { kind: h.kind, id: h.id } : null;
          setHovered((prev) => (prev?.kind === next?.kind && prev?.id === next?.id ? prev : next));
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
                onSelectArea?.(h.edge.sourceAreaId);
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
        onPointerCancel={() => {
          dragRef.current.active = false;
          dragRef.current.moved = false;
        }}
        onPointerLeave={() => setHovered(null)}
      />
    </div>
  );
};
