import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { CommitMembershipStatus, CommitSummary } from '../../types/temporal';
import { Transform, Point2D } from '../../types/graph';
import {
  computeTemporalLayout,
  formatRelativeTime,
  getLaneColor,
  MARGIN_LEFT,
  MARGIN_TOP,
  ROW_HEIGHT,
  LANE_WIDTH,
} from './temporalLayout';
import {
  buildEvolutionLayout,
  EvolutionItem,
  EvolutionSegmentItem,
} from './evolutionLayout';
import { computeTemporalTextLayout } from './temporalTextLayout';
import {
  BoundedTextLayoutCache,
  filterCrossingEdges,
  findVisibleNodeRange,
  hitTestIndexedNodes,
} from './temporalVirtualization';
import {
  CanvasFrameMetrics,
  measureCanvasFrameMetrics,
  subscribeDprChange,
  syncCanvasBackingStore,
} from '../../utils/canvasFrameMetrics';
import { isDocumentMotionEnabled } from '../../utils/motionPolicy';

interface TemporalCanvasProps {
  commits: CommitSummary[];
  selectedCommitHash: string | null;
  onSelectCommit: (commit: CommitSummary | null) => void;
  isFiltered?: boolean;
  fitViewTrigger?: number;
  resetViewTrigger?: number;
  theme?: 'dark' | 'light';
  isVisible?: boolean;
  comparisonBaseHash?: string | null;
  comparisonTargetHash?: string | null;
  pendingBaseHash?: string | null;
  pendingTargetHash?: string | null;
  isPairSelecting?: boolean;
  membershipByHash?: Record<string, CommitMembershipStatus> | null;
  mergeBaseHashes?: Set<string> | null;
  activeThemeMemberHashes?: Set<string> | null;
  initialScrollTop?: number;
  onScrollTopChange?: (scrollTop: number) => void;
  revealCommitRequest?: { hash: string; timestamp: number } | null;
  viewMode?: 'commits' | 'evolution';
  expandedSegmentIds?: ReadonlySet<string> | null;
  selectedSegmentId?: string | null;
  onSelectSegment?: (segment: EvolutionSegmentItem | null) => void;
  onToggleSegment?: (segmentId: string) => void;
  protectedHashes?: ReadonlySet<string> | null;
  searchRevealHashes?: ReadonlySet<string> | null;
  hasMoreOlderCommits?: boolean;
  onAnnounce?: (msg: string) => void;
}

interface DisplayRow {
  x: number;
  y: number;
  lane: number;
  kind: 'commit' | 'segment' | 'boundary';
  commit: CommitSummary | null;
  evolutionItem?: EvolutionItem;
}

interface DisplayEdge {
  fromHash: string;
  toHash: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  lane: number;
  isDashed?: boolean;
  isStub?: boolean;
}

export const TemporalCanvas: React.FC<TemporalCanvasProps> = ({
  commits,
  selectedCommitHash,
  onSelectCommit,
  isFiltered,
  fitViewTrigger,
  resetViewTrigger,
  theme = 'dark',
  isVisible = true,
  comparisonBaseHash = null,
  comparisonTargetHash = null,
  pendingBaseHash = null,
  pendingTargetHash = null,
  isPairSelecting = false,
  membershipByHash = null,
  mergeBaseHashes = null,
  activeThemeMemberHashes = null,
  initialScrollTop,
  onScrollTopChange,
  revealCommitRequest,
  viewMode = 'commits',
  expandedSegmentIds = null,
  selectedSegmentId = null,
  onSelectSegment,
  onToggleSegment,
  protectedHashes = null,
  searchRevealHashes = null,
  hasMoreOlderCommits = false,
  onAnnounce,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const transformRef = useRef<Transform>({ x: 0, y: 0, k: 1 });
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const scrollAnchorRef = useRef<{ rowKey: string; viewportOffsetY: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 600,
  });
  const metricsRef = useRef<CanvasFrameMetrics>({
    cssWidth: 800,
    cssHeight: 600,
    backingWidth: 800,
    backingHeight: 600,
    dpr: 1,
    valid: false,
  });
  const frameGenRef = useRef(0);
  const rafIdRef = useRef<number | null>(null);
  const drawFrameRef = useRef<() => void>(() => {});
  const textCacheRef = useRef(new BoundedTextLayoutCache(600));
  const layoutComputeCountRef = useRef(0);
  const lastDrawStatsRef = useRef({ visibleRowsDrawn: 0, candidateEdgesDrawn: 0 });
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;

  const isDraggingRef = useRef(false);
  const dragStartRef = useRef<Point2D>({ x: 0, y: 0 });
  const initialTransformRef = useRef<Transform>({ x: 0, y: 0, k: 1 });
  const initialScrollTopRef = useRef<number>(0);
  const didDragRef = useRef(false);

  const layout = useMemo(() => {
    layoutComputeCountRef.current += 1;
    return computeTemporalLayout(commits, isFiltered);
  }, [commits, isFiltered]);

  const membershipMap = useMemo(() => {
    if (!membershipByHash) return null;
    return new Map<string, CommitMembershipStatus>(Object.entries(membershipByHash));
  }, [membershipByHash]);

  const evolution = useMemo(() => {
    if (viewMode !== 'evolution') return null;
    // Reuse continuous topological lanes computed by computeTemporalLayout
    const laneCommits = layout.nodes.map((n) => n.commit);
    return buildEvolutionLayout(laneCommits, {
      selectedCommitHash,
      comparisonBaseHash,
      comparisonTargetHash,
      pendingBaseHash: pendingBaseHash ?? pendingTargetHash,
      mergeBaseHashes,
      protectedHashes,
      searchRevealHashes,
      membershipByHash: membershipMap,
      expandedSegmentIds,
      hasMoreOlderCommits,
      isFiltered,
    });
  }, [
    viewMode,
    layout.nodes,
    selectedCommitHash,
    comparisonBaseHash,
    comparisonTargetHash,
    pendingBaseHash,
    pendingTargetHash,
    mergeBaseHashes,
    protectedHashes,
    searchRevealHashes,
    membershipMap,
    expandedSegmentIds,
    hasMoreOlderCommits,
    isFiltered,
  ]);

  const activeDisplay = useMemo((): {
    rows: DisplayRow[];
    edges: DisplayEdge[];
    segmentCount: number;
    collapsedCommitCount: number;
  } => {
    if (viewMode !== 'evolution' || !evolution) {
      return {
        rows: layout.nodes.map((n) => ({
          x: n.x,
          y: n.y,
          lane: n.lane,
          kind: 'commit',
          commit: n.commit,
        })),
        edges: layout.edges,
        segmentCount: 0,
        collapsedCommitCount: 0,
      };
    }

    let segmentCount = 0;
    let collapsedCommitCount = 0;
    const rows: DisplayRow[] = evolution.items.map((item) => {
      const y = MARGIN_TOP + item.rowIndex * ROW_HEIGHT;
      const lane =
        item.kind === 'commit'
          ? item.commit.lane
          : item.kind === 'segment'
            ? item.lane
            : 0;
      const x = MARGIN_LEFT + lane * LANE_WIDTH;
      if (item.kind === 'segment') {
        segmentCount += 1;
        collapsedCommitCount += item.members.length;
      }
      return {
        x,
        y,
        lane,
        kind: item.kind,
        commit: item.kind === 'commit' ? item.commit : null,
        evolutionItem: item,
      };
    });

    const edges: DisplayEdge[] = evolution.edges.map((e) => {
      const fromRow = rows[e.fromRow];
      const toRow = rows[e.toRow];
      return {
        fromHash: e.fromHash,
        toHash: e.toHash,
        fromX: fromRow.x,
        fromY: fromRow.y,
        toX: toRow.x,
        toY: toRow.y,
        lane: fromRow.lane,
        isDashed: e.isSegmentBridge,
        isStub: false,
      };
    });

    return { rows, edges, segmentCount, collapsedCommitCount };
  }, [viewMode, evolution, layout]);

  const maxLane = useMemo(
    () => activeDisplay.rows.reduce((max, n) => Math.max(max, n.lane), 0),
    [activeDisplay.rows]
  );

  const totalContentHeight = useMemo(() => {
    if (activeDisplay.rows.length === 0) return 0;
    const lastNode = activeDisplay.rows[activeDisplay.rows.length - 1];
    const rowBottom = lastNode.y + ROW_HEIGHT / 2;
    const maxEdgeY = activeDisplay.edges.reduce((acc, e) => Math.max(acc, e.fromY, e.toY), 0);
    const paintedBottom = Math.max(rowBottom, maxEdgeY + 8);
    return Math.ceil(paintedBottom + 24);
  }, [activeDisplay]);

  // Preserve visual scroll anchor across segment expand/collapse
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    const sc = scrollContainerRef.current;
    if (!anchor || !sc) return;
    scrollAnchorRef.current = null;
    const matched = activeDisplay.rows.find((r) => {
      if (r.kind === 'segment' && r.evolutionItem?.kind === 'segment') {
        return r.evolutionItem.segmentId === anchor.rowKey;
      }
      if (r.kind === 'commit' && r.evolutionItem?.kind === 'commit') {
        return r.evolutionItem.expandedFromSegmentId === anchor.rowKey;
      }
      return false;
    });
    if (matched) {
      const maxScroll = Math.max(0, totalContentHeight - sc.clientHeight);
      const nextTop = Math.max(0, Math.min(maxScroll, matched.y - anchor.viewportOffsetY));
      sc.scrollTop = nextTop;
      onScrollTopChange?.(nextTop);
      transformRef.current = { x: transformRef.current.x, y: -nextTop, k: 1.0 };
    }
  }, [activeDisplay.rows, totalContentHeight, onScrollTopChange]);

  const requestDraw = useCallback(() => {
    if (!isVisibleRef.current) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      drawFrameRef.current();
    });
  }, []);

  // Fit View helper: aligns view to top without squishing vertical timeline or altering scale
  const fitView = useCallback(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({
        top: 0,
        behavior: isDocumentMotionEnabled() ? 'smooth' : 'auto',
      });
    }
    transformRef.current = { x: 0, y: 0, k: 1.0 };
    requestDraw();
  }, [requestDraw]);

  // Track container dimensions & DPR changes cleanly without continuous rAF
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleMetrics = (m: CanvasFrameMetrics) => {
      if (!m.valid) return;
      const prev = metricsRef.current;
      metricsRef.current = m;
      const intW = Math.round(m.cssWidth);
      const intH = Math.round(m.cssHeight);
      if (
        prev.valid &&
        (prev.cssWidth !== m.cssWidth ||
          prev.cssHeight !== m.cssHeight ||
          prev.backingWidth !== m.backingWidth ||
          prev.backingHeight !== m.backingHeight)
      ) {
        if (isVisibleRef.current && !(typeof document !== 'undefined' && document.hidden)) {
          drawFrameRef.current();
        }
      }
      setViewportSize((cur) =>
        cur.width === intW && cur.height === intH ? cur : { width: intW, height: intH }
      );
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

  // Cancel pending rAF when tab/document goes hidden and paint latest state on return
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.hidden) {
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
      } else if (isVisibleRef.current) {
        requestDraw();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [requestDraw]);

  // Initial fit view ONLY on first commits load (preserve scroll position during pagination or restoration!)
  const hasInitializedViewRef = useRef(false);
  useEffect(() => {
    if (commits.length > 0 && !hasInitializedViewRef.current) {
      hasInitializedViewRef.current = true;
      if (initialScrollTop && initialScrollTop > 0 && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = initialScrollTop;
        transformRef.current = { x: 0, y: -initialScrollTop, k: 1.0 };
        requestDraw();
      } else {
        fitView();
      }
    }
  }, [commits, fitView, initialScrollTop, requestDraw]);

  // Clamp native scrollTop when content shrinks (e.g. file filter or branch switch)
  useEffect(() => {
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const maxScroll = Math.max(0, totalContentHeight - sc.clientHeight);
    if (sc.scrollTop > maxScroll) {
      sc.scrollTop = maxScroll;
      onScrollTopChange?.(maxScroll);
      transformRef.current = { x: 0, y: -maxScroll, k: 1.0 };
      requestDraw();
    }
  }, [totalContentHeight, viewportSize.height, onScrollTopChange, requestDraw]);

  // Reveal requested commit (works cleanly in both Commits and Evolution modes!)
  const lastHandledRevealTsRef = useRef<number>(0);
  useEffect(() => {
    if (!revealCommitRequest?.hash) return;
    if (revealCommitRequest.timestamp === lastHandledRevealTsRef.current) return;
    const targetNorm = revealCommitRequest.hash.toLowerCase();
    let targetYValue: number | null = null;
    if (viewMode === 'evolution' && evolution) {
      const rowIdx = evolution.commitRowByHash.get(targetNorm);
      if (rowIdx !== undefined && activeDisplay.rows[rowIdx]) {
        targetYValue = activeDisplay.rows[rowIdx].y;
      }
    } else {
      const targetNode = layout.nodes.find((n) => n.commit.hash.toLowerCase() === targetNorm);
      if (targetNode) targetYValue = targetNode.y;
    }
    if (targetYValue !== null && scrollContainerRef.current) {
      lastHandledRevealTsRef.current = revealCommitRequest.timestamp;
      const height = scrollContainerRef.current.clientHeight || viewportSize.height || 600;
      const maxScroll = Math.max(0, totalContentHeight - height);
      const targetY = Math.max(0, Math.min(maxScroll, targetYValue - height / 2));
      scrollContainerRef.current.scrollTo({
        top: targetY,
        behavior: isDocumentMotionEnabled() ? 'smooth' : 'auto',
      });
    }
  }, [revealCommitRequest, viewMode, evolution, activeDisplay.rows, layout.nodes, totalContentHeight, viewportSize.height]);

  // External trigger for fit view
  useEffect(() => {
    if (fitViewTrigger && fitViewTrigger > 0) {
      fitView();
    }
  }, [fitViewTrigger, fitView]);

  // External trigger for reset view
  useEffect(() => {
    if (resetViewTrigger && resetViewTrigger > 0) {
      fitView();
    }
  }, [resetViewTrigger, fitView]);

  // Synchronize native vertical scrolling with coalesced rAF canvas draw (zero React re-render per scroll tick)
  const handleNativeScroll = useCallback(() => {
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const scrollTop = sc.scrollTop;
    onScrollTopChange?.(scrollTop);
    transformRef.current = {
      x: transformRef.current.x,
      y: -scrollTop,
      k: 1.0, // Strict scale invariance (zero wheel-based zoom scaling)
    };
    requestDraw();
  }, [onScrollTopChange, requestDraw]);

  // Expose deterministic debug API for automated browser verification (parity with NetworkCanvas)
  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as any).__prebaseTemporalDebug = {
        getLayout: () => layout,
        getTransform: () => ({ ...transformRef.current }),
        getFrameGeneration: () => frameGenRef.current,
        getMetrics: () => ({
          viewMode,
          loadedCommits: commits.length,
          displayedRows: activeDisplay.rows.length,
          segmentCount: activeDisplay.segmentCount,
          collapsedCommitCount: activeDisplay.collapsedCommitCount,
          visibleRowsDrawn: lastDrawStatsRef.current.visibleRowsDrawn,
          candidateEdgesDrawn: lastDrawStatsRef.current.candidateEdgesDrawn,
          totalEdges: activeDisplay.edges.length,
          layoutComputeCount: layoutComputeCountRef.current,
          pendingFrames: rafIdRef.current !== null ? 1 : 0,
          frameGeneration: frameGenRef.current,
          textCacheHits: textCacheRef.current.hits,
          textCacheMisses: textCacheRef.current.misses,
        }),
        getComparisonState: () => ({
          baseHash: comparisonBaseHash,
          targetHash: comparisonTargetHash,
          pendingBaseHash,
          pendingTargetHash,
          membershipCount: membershipByHash ? Object.keys(membershipByHash).length : 0,
          activeThemeCount: activeThemeMemberHashes ? activeThemeMemberHashes.size : 0,
        }),
        getScreenPosition: (rowIndex: number) => {
          if (rowIndex < 0 || rowIndex >= activeDisplay.rows.length) return null;
          const row = activeDisplay.rows[rowIndex];
          const t = transformRef.current;
          return {
            x: t.x + row.x * t.k,
            y: t.y + row.y * t.k,
            node: row,
          };
        },
        getDisplayRows: () => activeDisplay.rows,
      };
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as any).__prebaseTemporalDebug;
      }
    };
  }, [layout, activeDisplay, commits.length, viewMode, comparisonBaseHash, comparisonTargetHash, pendingBaseHash, pendingTargetHash, membershipByHash, activeThemeMemberHashes]);

  const drawFrame = useCallback(() => {
    if (!isVisibleRef.current) return;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const liveMetrics = metricsRef.current.valid
      ? metricsRef.current
      : measureCanvasFrameMetrics(container);
    if (!liveMetrics.valid) return;
    metricsRef.current = liveMetrics;

    if (!syncCanvasBackingStore(canvas, ctx, liveMetrics)) return;

    const width = liveMetrics.cssWidth;
    const height = liveMetrics.cssHeight;
    const t = transformRef.current;

    const viewMinY = -t.y / t.k;
    const viewMaxY = (-t.y + height) / t.k;

    const visibleEdges = filterCrossingEdges(activeDisplay.edges, viewMinY, viewMaxY, 16);
    const { startIdx, endIdx } = findVisibleNodeRange(
      activeDisplay.rows,
      viewMinY,
      viewMaxY,
      ROW_HEIGHT,
      ROW_HEIGHT * 2
    );

    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.scale(t.k, t.k);

    // 1. Draw crossing and visible commit edges (branch, merge lines, and stubs)
    for (let i = 0; i < visibleEdges.length; i++) {
      const edge = visibleEdges[i];
      ctx.beginPath();
      ctx.strokeStyle = getLaneColor(edge.lane);
      ctx.lineWidth = 2.5;
      ctx.lineCap = 'round';

      const isHighlighted =
        edge.fromHash === selectedCommitHash ||
        edge.toHash === selectedCommitHash ||
        edge.fromHash === hoveredKey ||
        edge.toHash === hoveredKey;

      ctx.globalAlpha = isHighlighted ? 1.0 : 0.65;
      if (isHighlighted) {
        ctx.lineWidth = 3.5;
      }

      if (edge.isDashed) {
        ctx.setLineDash([4, 4]);
      } else {
        ctx.setLineDash([]);
      }

      if (edge.isStub) {
        ctx.moveTo(edge.fromX, edge.fromY);
        ctx.lineTo(edge.toX, edge.toY);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(edge.toX, edge.toY, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = getLaneColor(edge.lane);
        ctx.fill();
      } else if (Math.abs(edge.fromX - edge.toX) < 1) {
        ctx.moveTo(edge.fromX, edge.fromY);
        ctx.lineTo(edge.toX, edge.toY);
        ctx.stroke();
      } else {
        ctx.moveTo(edge.fromX, edge.fromY);
        const cpY1 = edge.fromY + (edge.toY - edge.fromY) * 0.5;
        const cpY2 = edge.fromY + (edge.toY - edge.fromY) * 0.5;
        ctx.bezierCurveTo(edge.fromX, cpY1, edge.toX, cpY2, edge.toX, edge.toY);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    ctx.globalAlpha = 1.0;

    const isLight = theme === 'light';
    const hasComparisonOverlay = Boolean(
      comparisonBaseHash || comparisonTargetHash || pendingBaseHash || pendingTargetHash
    );
    const hasThemeOverlay = Boolean(activeThemeMemberHashes && activeThemeMemberHashes.size > 0);
    const roleSlotWidth = hasComparisonOverlay ? 56 : 0;

    // 2. Draw visible commit nodes & labels only
    const laneAreaWidth = (maxLane + 1) * LANE_WIDTH;
    const textStartX = MARGIN_LEFT + laneAreaWidth + 14;
    const containerWidth = Math.round(width);
    const widthBucket = containerWidth;
    const textCache = textCacheRef.current;

    let visibleRowsDrawn = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      const row = activeDisplay.rows[i];
      visibleRowsDrawn += 1;

      if (row.kind === 'boundary' && row.evolutionItem?.kind === 'boundary') {
        ctx.save();
        ctx.strokeStyle = isLight ? 'rgba(100, 116, 139, 0.35)' : 'rgba(148, 163, 184, 0.28)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(textStartX, row.y);
        ctx.lineTo(Math.max(textStartX + 40, width - 24), row.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = isLight ? '#64748b' : '#94a3b8';
        ctx.font = 'italic 11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(row.evolutionItem.label, textStartX, row.y);
        ctx.restore();
        continue;
      }

      if (row.kind === 'segment' && row.evolutionItem?.kind === 'segment') {
        const seg = row.evolutionItem;
        const isSegSelected = seg.segmentId === selectedSegmentId;
        const isSegHovered = seg.segmentId === hoveredKey;
        const color = getLaneColor(row.lane);
        const themeMatchCount = hasThemeOverlay
          ? seg.members.filter((m) => activeThemeMemberHashes?.has(m.hash)).length
          : 0;

        if (seg.membershipMix.baseOnly > 0 && seg.membershipMix.targetOnly === 0) {
          ctx.fillStyle = isLight ? 'rgba(2, 132, 199, 0.05)' : 'rgba(56, 189, 248, 0.055)';
          ctx.fillRect(0, row.y - ROW_HEIGHT / 2, width, ROW_HEIGHT);
          ctx.fillStyle = isLight ? '#0284c7' : '#38bdf8';
          ctx.fillRect(0, row.y - ROW_HEIGHT / 2 + 5, 3, ROW_HEIGHT - 10);
        } else if (seg.membershipMix.targetOnly > 0 && seg.membershipMix.baseOnly === 0) {
          ctx.fillStyle = isLight ? 'rgba(109, 40, 217, 0.05)' : 'rgba(167, 139, 250, 0.06)';
          ctx.fillRect(0, row.y - ROW_HEIGHT / 2, width, ROW_HEIGHT);
          ctx.fillStyle = isLight ? '#6d28d9' : '#a78bfa';
          ctx.fillRect(0, row.y - ROW_HEIGHT / 2 + 5, 3, ROW_HEIGHT - 10);
        }
        if (isSegSelected || isSegHovered) {
          ctx.fillStyle = isLight ? 'rgba(79, 70, 229, 0.05)' : 'rgba(129, 140, 248, 0.07)';
          ctx.fillRect(0, row.y - ROW_HEIGHT / 2, width, ROW_HEIGHT);
        }

        ctx.save();
        if (hasThemeOverlay && themeMatchCount === 0 && !isSegSelected) {
          ctx.globalAlpha = 0.55;
        }
        // Capsule badge on lane
        ctx.fillStyle = isSegSelected ? (isLight ? '#4f46e5' : '#818cf8') : color;
        ctx.strokeStyle = isLight ? '#ffffff' : '#0e1526';
        ctx.lineWidth = 1.5;
        roundRect(ctx, row.x - 10, row.y - 10, 20, 20, 7);
        ctx.fill();
        ctx.stroke();

        ctx.font = '700 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(seg.members.length), row.x, row.y);

        // Expand pill (+ Expand · N)
        const pillX = textStartX + roleSlotWidth;
        const pillW = 92;
        const pillH = 20;
        ctx.fillStyle = isSegSelected
          ? (isLight ? 'rgba(79, 70, 229, 0.14)' : 'rgba(129, 140, 248, 0.22)')
          : (isLight ? '#f1f5f9' : '#141d33');
        ctx.strokeStyle = isSegSelected
          ? (isLight ? '#4f46e5' : '#818cf8')
          : (isLight ? '#cbd5e1' : '#2d3b59');
        ctx.lineWidth = 1;
        roundRect(ctx, pillX, row.y - pillH / 2, pillW, pillH, 5);
        ctx.fill();
        ctx.stroke();

        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isSegSelected
          ? (isLight ? '#4338ca' : '#a5b4fc')
          : (isLight ? '#334155' : '#cbd5e1');
        ctx.fillText(`+ ${seg.members.length} commits`, pillX + pillW / 2, row.y);

        const segLabelX = pillX + pillW + 10;
        const rangeLabel = `${seg.oldestCommit.short_hash}..${seg.newestCommit.short_hash} · ${formatRelativeTime(seg.oldestCommit.author_timestamp)} – ${formatRelativeTime(seg.newestCommit.author_timestamp)}`;
        const segThemeNote = themeMatchCount > 0 ? ` · ${themeMatchCount} of ${seg.members.length} match theme` : '';
        const segText = `${rangeLabel}${segThemeNote}`;
        ctx.textAlign = 'left';
        ctx.font = '500 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        const segLayout = computeTemporalTextLayout({
          containerWidth: widthBucket,
          summaryX: segLabelX,
          summaryText: segText,
          metaText: '',
          measureText: (txt: string) => ctx.measureText(txt).width,
        });
        ctx.fillStyle = themeMatchCount > 0
          ? (isLight ? '#4338ca' : '#a5b4fc')
          : (isLight ? '#475569' : '#94a3b8');
        ctx.fillText(segLayout.displaySummary, segLayout.summaryX, row.y);
        ctx.restore();
        continue;
      }

      const item = {
        x: row.x,
        y: row.y,
        lane: row.lane,
        commit: row.commit!,
      };
      const hash = item.commit.hash;
      const norm = hash.toLowerCase();
      const isSelected = Boolean(selectedCommitHash && norm === selectedCommitHash.toLowerCase());
      const isHovered = hash === hoveredKey;
      const isBase = Boolean(comparisonBaseHash && norm === comparisonBaseHash.toLowerCase());
      const isTarget = Boolean(comparisonTargetHash && norm === comparisonTargetHash.toLowerCase());
      const isPendingBase = Boolean(pendingBaseHash && norm === pendingBaseHash.toLowerCase() && !isBase);
      const isPendingTarget = Boolean(pendingTargetHash && norm === pendingTargetHash.toLowerCase() && !isTarget);
      const isMergeBase = Boolean(mergeBaseHashes?.has(hash) || mergeBaseHashes?.has(norm));
      const membership = membershipByHash?.[hash];
      const isThemeMember = activeThemeMemberHashes?.has(hash) ?? false;
      const color = getLaneColor(item.lane);

      const isDimmedByOverlay =
        (hasThemeOverlay && !isThemeMember && !isSelected) ||
        (membership === 'outside' && !isBase && !isTarget && !isPendingBase && !isPendingTarget && !isSelected);

      if (membership === 'base_only' || isBase || isPendingBase) {
        ctx.fillStyle = isLight ? 'rgba(2, 132, 199, 0.06)' : 'rgba(56, 189, 248, 0.065)';
        ctx.fillRect(0, item.y - ROW_HEIGHT / 2, width, ROW_HEIGHT);
        ctx.fillStyle = isLight ? '#0284c7' : '#38bdf8';
        ctx.fillRect(0, item.y - ROW_HEIGHT / 2 + 4, 3, ROW_HEIGHT - 8);
      } else if (membership === 'target_only' || isTarget || isPendingTarget) {
        ctx.fillStyle = isLight ? 'rgba(109, 40, 217, 0.06)' : 'rgba(167, 139, 250, 0.075)';
        ctx.fillRect(0, item.y - ROW_HEIGHT / 2, width, ROW_HEIGHT);
        ctx.fillStyle = isLight ? '#6d28d9' : '#a78bfa';
        ctx.fillRect(0, item.y - ROW_HEIGHT / 2 + 4, 3, ROW_HEIGHT - 8);
      } else if (membership === 'shared') {
        ctx.fillStyle = isLight ? 'rgba(100, 116, 139, 0.25)' : 'rgba(148, 163, 184, 0.25)';
        ctx.fillRect(0, item.y - ROW_HEIGHT / 2 + 8, 2, ROW_HEIGHT - 16);
      } else if (membership === 'unknown') {
        ctx.save();
        ctx.strokeStyle = isLight ? '#94a3b8' : '#64748b';
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(2, item.y - ROW_HEIGHT / 2 + 6);
        ctx.lineTo(2, item.y + ROW_HEIGHT / 2 - 6);
        ctx.stroke();
        ctx.restore();
      }

      if (hasThemeOverlay && isThemeMember) {
        ctx.fillStyle = isLight ? 'rgba(69, 84, 177, 0.08)' : 'rgba(124, 138, 255, 0.11)';
        ctx.fillRect(0, item.y - ROW_HEIGHT / 2, width, ROW_HEIGHT);
        ctx.fillStyle = isLight ? '#4554b1' : '#7c8aff';
        ctx.fillRect(hasComparisonOverlay ? 4 : 0, item.y - ROW_HEIGHT / 2 + 4, 3, ROW_HEIGHT - 8);
      }

      if (isSelected) {
        ctx.fillStyle = isLight ? 'rgba(0, 0, 0, 0.04)' : 'rgba(255, 255, 255, 0.05)';
        ctx.fillRect(0, item.y - ROW_HEIGHT / 2, width, ROW_HEIGHT);
      }

      ctx.save();
      if (isDimmedByOverlay) {
        ctx.globalAlpha = 0.48;
      }

      const radius = isBase || isTarget || isSelected ? 7 : isHovered ? 6.5 : 5;

      if (isBase || isTarget || isPendingBase || isPendingTarget) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(item.x, item.y, radius + 4.5, 0, Math.PI * 2);
        if (isPendingBase || isPendingTarget) ctx.setLineDash([3, 2]);
        ctx.strokeStyle =
          isBase && isTarget
            ? (isLight ? '#4f46e5' : '#818cf8')
            : isBase || isPendingBase
              ? (isLight ? '#0284c7' : '#38bdf8')
              : (isLight ? '#6d28d9' : '#a78bfa');
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();
      } else if (isSelected || isHovered) {
        ctx.beginPath();
        ctx.arc(item.x, item.y, radius + 4, 0, Math.PI * 2);
        ctx.strokeStyle = isSelected
          ? (isLight ? '#4f46e5' : '#818cf8')
          : (isLight ? 'rgba(0, 0, 0, 0.15)' : 'rgba(255, 255, 255, 0.2)');
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(item.x, item.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = isBase && isTarget
        ? (isLight ? '#4f46e5' : '#818cf8')
        : isBase || isPendingBase
          ? (isLight ? '#0284c7' : '#38bdf8')
          : isTarget || isPendingTarget
            ? (isLight ? '#6d28d9' : '#a78bfa')
            : isSelected
              ? (isLight ? '#4f46e5' : '#818cf8')
              : color;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = isLight ? '#ffffff' : '#0e1526';
      ctx.stroke();

      if (hasComparisonOverlay) {
        const roleLabel =
          isBase && isTarget
            ? 'A=B'
            : isBase
              ? 'Base A'
              : isPendingBase
                ? 'Base?'
                : isTarget
                  ? 'Tgt B'
                  : isPendingTarget
                    ? 'Tgt?'
                    : isMergeBase
                      ? 'Anc'
                      : null;
        if (roleLabel) {
          const roleBg =
            isBase && isTarget
              ? (isLight ? 'rgba(79, 70, 229, 0.14)' : 'rgba(129, 140, 248, 0.22)')
              : isBase || isPendingBase
                ? (isLight ? 'rgba(2, 132, 199, 0.14)' : 'rgba(56, 189, 248, 0.20)')
                : isTarget || isPendingTarget
                  ? (isLight ? 'rgba(109, 40, 217, 0.14)' : 'rgba(167, 139, 250, 0.22)')
                  : (isLight ? 'rgba(100, 116, 139, 0.14)' : 'rgba(148, 163, 184, 0.18)');
          const roleFg =
            isBase && isTarget
              ? (isLight ? '#4338ca' : '#a5b4fc')
              : isBase || isPendingBase
                ? (isLight ? '#0369a1' : '#7dd3fc')
                : isTarget || isPendingTarget
                  ? (isLight ? '#5b21b6' : '#c4b5fd')
                  : (isLight ? '#475569' : '#cbd5e1');
          ctx.fillStyle = roleBg;
          ctx.strokeStyle = roleFg;
          ctx.lineWidth = 1;
          roundRect(ctx, textStartX, item.y - 9.5, 48, 19, 4);
          ctx.fill();
          ctx.stroke();
          ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
          ctx.fillStyle = roleFg;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(roleLabel, textStartX + 24, item.y);
        }
      }

      const badgeWidth = 60;
      const badgeHeight = 19;
      const badgeX = textStartX + roleSlotWidth;
      const badgeY = item.y - badgeHeight / 2;

      ctx.fillStyle = isSelected || isBase || isTarget
        ? (isLight ? 'rgba(79, 70, 229, 0.12)' : 'rgba(99, 102, 241, 0.20)')
        : (isLight ? '#f1f5f9' : '#141d33');
      ctx.strokeStyle = isSelected || isBase || isTarget
        ? (isLight ? 'rgba(79, 70, 229, 0.5)' : 'rgba(99, 102, 241, 0.55)')
        : (isLight ? '#e2e8f0' : '#232f48');
      ctx.lineWidth = 1;
      roundRect(ctx, badgeX, badgeY, badgeWidth, badgeHeight, 4);
      ctx.fill();
      ctx.stroke();

      ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
      ctx.fillStyle = isSelected || isBase || isTarget
        ? (isLight ? '#4f46e5' : '#818cf8')
        : (isLight ? '#334155' : '#94a3b8');
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      ctx.fillText(item.commit.short_hash, badgeX + badgeWidth / 2, item.y);

      const summaryX = badgeX + badgeWidth + 12;
      const isBold = isSelected || isBase || isTarget;
      ctx.textAlign = 'left';
      ctx.font = isBold
        ? '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
        : '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillStyle = isBold
        ? (isLight ? '#202023' : '#ededef')
        : (isLight ? '#38383e' : '#d4d4d8');

      const relTime = formatRelativeTime(item.commit.author_timestamp);
      const cacheKey = `${widthBucket}|${summaryX}|${isBold ? 1 : 0}|${hash}|${relTime}`;
      let textLayout = textCache.get(cacheKey);
      if (!textLayout) {
        const metaText = `${item.commit.author_name} • ${relTime}`;
        textLayout = computeTemporalTextLayout({
          containerWidth: widthBucket,
          summaryX,
          summaryText: item.commit.summary,
          metaText,
          measureText: (txt: string) => ctx.measureText(txt).width,
        });
        textCache.set(cacheKey, textLayout);
      }

      ctx.fillText(textLayout.displaySummary, textLayout.summaryX, item.y);

      if (textLayout.metaX !== null && textLayout.displayMeta) {
        ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isLight ? '#85858e' : '#71717a';
        ctx.fillText(textLayout.displayMeta, textLayout.metaX, item.y);
      }

      ctx.restore();
    }

    lastDrawStatsRef.current = {
      visibleRowsDrawn,
      candidateEdgesDrawn: visibleEdges.length,
    };
    frameGenRef.current += 1;
    ctx.restore();
  }, [
    activeDisplay,
    maxLane,
    selectedCommitHash,
    selectedSegmentId,
    hoveredKey,
    theme,
    comparisonBaseHash,
    comparisonTargetHash,
    pendingBaseHash,
    pendingTargetHash,
    membershipByHash,
    mergeBaseHashes,
    activeThemeMemberHashes,
  ]);
  drawFrameRef.current = drawFrame;

  // Trigger coalesced draw on prop/visibility changes, cancel pending rAF when hidden
  useEffect(() => {
    if (isVisible) {
      requestDraw();
    } else if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, [drawFrame, isVisible, viewportSize, requestDraw]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  // Coordinate projection from screen to world
  const toWorld = useCallback((screenX: number, screenY: number): Point2D => {
    const t = transformRef.current;
    return {
      x: (screenX - t.x) / t.k,
      y: (screenY - t.y) / t.k,
    };
  }, []);

  // Indexed O(log N) hit-testing for display rows (commits or segments)
  const hitTest = useCallback(
    (worldX: number, worldY: number): DisplayRow | null => {
      const row = hitTestIndexedNodes(activeDisplay.rows, worldX, worldY, ROW_HEIGHT);
      if (!row || row.kind === 'boundary') return null;
      return row;
    },
    [activeDisplay.rows]
  );

  // Mouse drag & pan
  const handleMouseDown = (e: React.MouseEvent) => {
    isDraggingRef.current = true;
    didDragRef.current = false;
    dragStartRef.current = { x: e.clientX, y: e.clientY };
    initialTransformRef.current = { ...transformRef.current };
    initialScrollTopRef.current = scrollContainerRef.current ? scrollContainerRef.current.scrollTop : 0;
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (isDraggingRef.current) {
      const dx = e.clientX - dragStartRef.current.x;
      const dy = e.clientY - dragStartRef.current.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        didDragRef.current = true;
      }
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = initialScrollTopRef.current - dy;
      }
      transformRef.current = {
        ...transformRef.current,
        x: initialTransformRef.current.x + dx,
      };
      requestDraw();
      return;
    }

    const rect = canvas.getBoundingClientRect();
    const screenX = e.clientX - rect.left;
    const screenY = e.clientY - rect.top;
    const world = toWorld(screenX, screenY);
    const hit = hitTest(world.x, world.y);

    if (hit) {
      const nextKey =
        hit.kind === 'segment' && hit.evolutionItem?.kind === 'segment'
          ? hit.evolutionItem.segmentId
          : hit.commit?.hash ?? null;
      setHoveredKey((prev) => (prev === nextKey ? prev : nextKey));
      canvas.style.cursor = 'pointer';
    } else {
      setHoveredKey((prev) => (prev === null ? prev : null));
      canvas.style.cursor = 'grab';
    }
  };

  const triggerToggleWithAnchor = useCallback(
    (segmentId: string, rowY: number) => {
      if (scrollContainerRef.current) {
        scrollAnchorRef.current = {
          rowKey: segmentId,
          viewportOffsetY: rowY - scrollContainerRef.current.scrollTop,
        };
      }
      onToggleSegment?.(segmentId);
    },
    [onToggleSegment],
  );

  const handleMouseUp = (e: React.MouseEvent) => {
    isDraggingRef.current = false;
    const canvas = canvasRef.current;
    if (canvas) canvas.style.cursor = 'default';

    if (!didDragRef.current) {
      const rect = canvas?.getBoundingClientRect();
      if (!rect) return;
      const screenX = e.clientX - rect.left;
      const screenY = e.clientY - rect.top;
      const world = toWorld(screenX, screenY);
      const hit = hitTest(world.x, world.y);

      if (hit) {
        if (hit.kind === 'segment' && hit.evolutionItem?.kind === 'segment') {
          const seg = hit.evolutionItem;
          const laneAreaWidth = (maxLane + 1) * LANE_WIDTH;
          const hasComparisonOverlay = Boolean(
            comparisonBaseHash || comparisonTargetHash || pendingBaseHash || pendingTargetHash
          );
          const roleSlotWidth = hasComparisonOverlay ? 56 : 0;
          const pillX = MARGIN_LEFT + laneAreaWidth + 14 + roleSlotWidth;
          // Clicking the "+ N commits" pill toggles expand/collapse directly; clicking row opens Segment Inspector
          if (world.x >= pillX - 4 && world.x <= pillX + 96) {
            triggerToggleWithAnchor(seg.segmentId, hit.y);
          } else {
            onSelectCommit(null);
            onSelectSegment?.(seg);
          }
        } else if (hit.commit) {
          onSelectSegment?.(null);
          onSelectCommit(hit.commit);
        }
      } else if (!isPairSelecting && !comparisonBaseHash && !comparisonTargetHash) {
        onSelectSegment?.(null);
        onSelectCommit(null);
      }
    }
  };

  const scrollRowIntoView = (targetRow: DisplayRow) => {
    if (!scrollContainerRef.current) return;
    const height = scrollContainerRef.current.clientHeight || 600;
    const targetY = Math.max(0, targetRow.y - height / 2);
    scrollContainerRef.current.scrollTo({
      top: targetY,
      behavior: isDocumentMotionEnabled() ? 'smooth' : 'auto',
    });
  };

  const selectDisplayRow = (row: DisplayRow) => {
    if (row.kind === 'segment' && row.evolutionItem?.kind === 'segment') {
      onSelectCommit(null);
      onSelectSegment?.(row.evolutionItem);
      onAnnounce?.(`Selected segment of ${row.evolutionItem.members.length} commits`);
      scrollRowIntoView(row);
    } else if (row.commit) {
      onSelectSegment?.(null);
      onSelectCommit(row.commit);
      onAnnounce?.(`Selected commit ${row.commit.short_hash}: ${row.commit.summary}`);
      scrollRowIntoView(row);
    }
  };

  // Keyboard navigation for accessible commit & segment selection
  const handleKeyDown = (e: React.KeyboardEvent) => {
    const navigableRows = activeDisplay.rows.filter((r) => r.kind !== 'boundary');
    if (navigableRows.length === 0) return;
    const currentIndex = navigableRows.findIndex((r) =>
      r.kind === 'segment' && r.evolutionItem?.kind === 'segment'
        ? r.evolutionItem.segmentId === selectedSegmentId
        : r.commit?.hash === selectedCommitHash,
    );

    const navigateRow = (row: DisplayRow) => {
      if (isPairSelecting) {
        const key =
          row.kind === 'segment' && row.evolutionItem?.kind === 'segment'
            ? row.evolutionItem.segmentId
            : row.commit?.hash ?? null;
        setHoveredKey(key);
        scrollRowIntoView(row);
        return;
      }
      selectDisplayRow(row);
    };

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (currentIndex === -1) {
        navigateRow(navigableRows[0]);
      } else if (currentIndex < navigableRows.length - 1) {
        navigateRow(navigableRows[currentIndex + 1]);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (currentIndex === -1) {
        navigateRow(navigableRows[navigableRows.length - 1]);
      } else if (currentIndex > 0) {
        navigateRow(navigableRows[currentIndex - 1]);
      }
    } else if (e.key === 'Home') {
      e.preventDefault();
      if (isPairSelecting && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
        transformRef.current = { ...transformRef.current, y: 0 };
        requestDraw();
        setHoveredKey(
          navigableRows[0].kind === 'segment' && navigableRows[0].evolutionItem?.kind === 'segment'
            ? navigableRows[0].evolutionItem.segmentId
            : navigableRows[0].commit?.hash ?? null
        );
      } else {
        navigateRow(navigableRows[0]);
      }
    } else if (e.key === 'End') {
      e.preventDefault();
      navigateRow(navigableRows[navigableRows.length - 1]);
    } else if ((e.key === 'Enter' || e.key === ' ') && currentIndex >= 0) {
      const activeRow = navigableRows[currentIndex];
      if (activeRow.kind === 'segment' && activeRow.evolutionItem?.kind === 'segment') {
        e.preventDefault();
        triggerToggleWithAnchor(activeRow.evolutionItem.segmentId, activeRow.y);
      } else if (activeRow.commit && isPairSelecting) {
        e.preventDefault();
        selectDisplayRow(activeRow);
      }
    } else if (e.key === 'Escape') {
      if (selectedCommitHash || selectedSegmentId) {
        e.preventDefault();
        onSelectSegment?.(null);
        onSelectCommit(null);
      }
    }
  };

  return (
    <div
      ref={containerRef}
      className="temporal-canvas-container"
      style={{
        width: '100%',
        height: '100%',
        flex: '1 1 0',
        minHeight: 0,
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <div
        ref={scrollContainerRef}
        className="temporal-scroll-container"
        style={{
          width: '100%',
          height: '100%',
          overflowY: 'auto',
          overflowX: 'hidden',
          overscrollBehaviorY: 'contain',
          position: 'relative',
        }}
        onScroll={handleNativeScroll}
      >
        <canvas
          ref={canvasRef}
          className="temporal-canvas"
          tabIndex={0}
          role="application"
          aria-label="Git commit history DAG"
          aria-description="Use ArrowUp and ArrowDown to navigate commits, Home and End to jump, Enter or Click to inspect commit details."
          style={{
            position: 'sticky',
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            display: 'block',
          }}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onKeyDown={handleKeyDown}
        />
        <div
          className="temporal-scroll-spacer"
          style={{
            height: Math.max(0, totalContentHeight - viewportSize.height),
            width: '100%',
            position: 'relative',
            pointerEvents: 'none',
          }}
        />
      </div>
    </div>
  );
};

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}
