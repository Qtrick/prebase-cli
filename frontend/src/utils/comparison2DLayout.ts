import { ArchitectureComparison, ArchitectureStatus } from '../types/architecture';
import { FileNode } from '../types/graph';
import { ComparisonFileEntry, ComparisonFileStatus } from '../types/temporal';
import { ComparisonGraphModel } from './comparisonGraph';
import { computeDisambiguatedLabels } from './pathDisambiguation';
import { getAreaIdForPath } from './repositoryAreas';

export const MAX_2D_COMPARISON_NODES = 160;
export const MAX_2D_COMPARISON_EDGES = 320;
export const OVERVIEW_FULL_NODE_THRESHOLD = 42;
export const OVERVIEW_MAX_PREVIEW_PER_AREA = 6;

export type Comparison2DAppearance = 'compact' | 'detailed';

export interface Comparison2DNode {
  id: string;
  node: FileNode;
  label: string;
  relativePath: string;
  areaId: string;
  status: ComparisonFileStatus | 'unchanged';
  entry: ComparisonFileEntry | null;
  /** Shared world center X (invariant between compact and detailed) */
  cx: number;
  /** Shared world center Y (invariant between compact and detailed) */
  cy: number;
  /** Circle radius in compact mode */
  radius: number;
  /** Bounding box in current appearance */
  x: number;
  y: number;
  width: number;
  height: number;
  isSelected: boolean;
}

export interface Comparison2DAreaSummary {
  areaId: string;
  title: string;
  totalCount: number;
  changedCount: number;
  matchingCount: number;
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  renamedCount: number;
  knownAdditions: number;
  knownDeletions: number;
  hasUnknownStats: boolean;
  hasBinary: boolean;
}

export interface Comparison2DAreaBox extends Comparison2DAreaSummary {
  x: number;
  y: number;
  width: number;
  height: number;
  headerHeight: number;
  visibleNodeCount: number;
  collapsedCount: number;
  isFocused: boolean;
  isExternalContext: boolean;
}

export type Comparison2DEdgeStatus = ArchitectureStatus | 'context';

export interface Comparison2DEdge {
  id: string;
  kind: 'file' | 'area_aggregate';
  sourceId: string;
  targetId: string;
  sourceAreaId: string;
  targetAreaId: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  status: Comparison2DEdgeStatus;
  uncertain: boolean;
  count: number;
  label: string;
}

export interface Comparison2DLayout {
  appearance: Comparison2DAppearance;
  focusedAreaId: string | null;
  allAreas: Comparison2DAreaSummary[];
  areas: Comparison2DAreaBox[];
  nodes: Comparison2DNode[];
  edges: Comparison2DEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
  counts: {
    totalNodes: number;
    totalChanged: number;
    matchingNodes: number;
    visibleNodes: number;
    collapsedInAreas: number;
    hiddenUnchanged: number;
    filteredOut: number;
    omittedNodes: number;
    edgeCount: number;
    omittedEdges: number;
    edgeDeltaAvailable: boolean;
  };
}

export function areaTitle(areaId: string): string {
  const parts = areaId.split('/').filter(Boolean);
  return parts.length > 0 ? parts.slice(-2).join('/') : areaId;
}

export function formatLineStatsLabel(entry: ComparisonFileEntry | null): {
  kind: 'counts' | 'binary' | 'unavailable' | 'none';
  additions: number | null;
  deletions: number | null;
  text: string;
} {
  if (!entry) {
    return { kind: 'none', additions: null, deletions: null, text: '' };
  }
  if (entry.is_binary) {
    return { kind: 'binary', additions: null, deletions: null, text: 'Binary' };
  }
  if (entry.additions != null && entry.deletions != null) {
    return {
      kind: 'counts',
      additions: entry.additions,
      deletions: entry.deletions,
      text: `+${entry.additions} −${entry.deletions}`,
    };
  }
  return { kind: 'unavailable', additions: null, deletions: null, text: '—' };
}

/** Compute boundary point on circle or axis-aligned box along direction from center toward (tx, ty). */
export function intersectShapeBoundary(
  cx: number,
  cy: number,
  tx: number,
  ty: number,
  shape: { kind: 'circle'; radius: number } | { kind: 'rect'; width: number; height: number }
): { x: number; y: number } {
  const dx = tx - cx;
  const dy = ty - cy;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return { x: cx, y: cy };
  const ux = dx / len;
  const uy = dy / len;

  if (shape.kind === 'circle') {
    return { x: cx + ux * shape.radius, y: cy + uy * shape.radius };
  }

  const hw = shape.width / 2;
  const hh = shape.height / 2;
  const sx = Math.abs(ux) > 1e-6 ? hw / Math.abs(ux) : Infinity;
  const sy = Math.abs(uy) > 1e-6 ? hh / Math.abs(uy) : Infinity;
  const t = Math.min(sx, sy);
  return { x: cx + ux * t, y: cy + uy * t };
}

export function buildComparison2DLayout(params: {
  model: ComparisonGraphModel;
  architectureData?: ArchitectureComparison | null;
  appearance?: Comparison2DAppearance;
  focusedAreaId?: string | null;
  showUnchanged?: boolean;
  showLineChanges?: boolean;
  selectedNodeId?: string | null;
  searchQuery?: string;
  viewportAspect?: number;
}): Comparison2DLayout {
  const {
    model,
    architectureData = null,
    appearance = 'compact',
    focusedAreaId = null,
    showUnchanged = false,
    selectedNodeId = null,
    searchQuery = '',
    viewportAspect = 1.1,
  } = params;

  const { snapshot, nodeStatusMap, entryByNodeId, matchingIds, filterActive } = model;
  const normQuery = searchQuery.trim().toLowerCase().replace(/\\/g, '/');

  // 1. Full-scope indexing before any display cap
  const changedIds = new Set<string>();
  const neighborIds = new Set<string>();
  const areaAccMap = new Map<
    string,
    Comparison2DAreaSummary & { eligibleNodes: FileNode[] }
  >();

  let hiddenUnchanged = 0;
  let filteredOut = 0;

  const ensureAreaAcc = (areaId: string) => {
    let acc = areaAccMap.get(areaId);
    if (!acc) {
      acc = {
        areaId,
        title: areaTitle(areaId),
        totalCount: 0,
        changedCount: 0,
        matchingCount: 0,
        addedCount: 0,
        removedCount: 0,
        modifiedCount: 0,
        renamedCount: 0,
        knownAdditions: 0,
        knownDeletions: 0,
        hasUnknownStats: false,
        hasBinary: false,
        eligibleNodes: [],
      };
      areaAccMap.set(areaId, acc);
    }
    return acc;
  };

  for (const node of snapshot.nodes) {
    const st = nodeStatusMap.get(node.id) ?? 'unchanged';
    if (st !== 'unchanged') {
      changedIds.add(node.id);
    }
  }

  for (const edge of snapshot.edges) {
    if (changedIds.has(edge.source_file_id)) neighborIds.add(edge.target_file_id);
    if (changedIds.has(edge.target_file_id)) neighborIds.add(edge.source_file_id);
  }

  const allMatchingCandidates: FileNode[] = [];

  for (const node of snapshot.nodes) {
    const st = nodeStatusMap.get(node.id) ?? 'unchanged';
    const isChanged = st !== 'unchanged';
    const isSelected = node.id === selectedNodeId;
    const entry = entryByNodeId.get(node.id) ?? null;
    const areaId = getAreaIdForPath(node.relative_path);
    const acc = ensureAreaAcc(areaId);

    acc.totalCount += 1;
    if (isChanged) {
      acc.changedCount += 1;
      if (st === 'Added') acc.addedCount += 1;
      else if (st === 'Removed') acc.removedCount += 1;
      else if (st === 'Renamed') acc.renamedCount += 1;
      else acc.modifiedCount += 1;
    }

    if (entry) {
      if (entry.is_binary) {
        acc.hasBinary = true;
      } else if (entry.additions != null && entry.deletions != null) {
        acc.knownAdditions += entry.additions;
        acc.knownDeletions += entry.deletions;
      } else {
        acc.hasUnknownStats = true;
      }
    }

    const matchesSearch =
      !normQuery ||
      node.relative_path.toLowerCase().includes(normQuery) ||
      node.filename.toLowerCase().includes(normQuery) ||
      (entry?.old_path?.toLowerCase().includes(normQuery) ?? false);

    if (!matchesSearch && !isSelected) {
      filteredOut += 1;
      continue;
    }

    const passesStatusFilter = filterActive
      ? matchingIds.has(node.id) || isSelected
      : isChanged || isSelected || showUnchanged;

    if (!passesStatusFilter) {
      if (!isChanged && !filterActive) hiddenUnchanged += 1;
      else filteredOut += 1;
      continue;
    }

    acc.matchingCount += 1;
    acc.eligibleNodes.push(node);
    allMatchingCandidates.push(node);
  }

  // Deterministic area ordering (changed prominence, then alphabetical areaId)
  const sortedAreaAccs = Array.from(areaAccMap.values())
    .filter((a) => a.matchingCount > 0 || a.changedCount > 0)
    .sort((a, b) => {
      if (a.changedCount !== b.changedCount) return b.changedCount - a.changedCount;
      return a.areaId.localeCompare(b.areaId);
    });

  const allAreas: Comparison2DAreaSummary[] = sortedAreaAccs.map(
    ({ eligibleNodes: _unused, ...summary }) => summary
  );

  // Node priority comparator within an area
  const sortNodesInArea = (list: FileNode[]) => {
    list.sort((a, b) => {
      const aSel = a.id === selectedNodeId ? 1 : 0;
      const bSel = b.id === selectedNodeId ? 1 : 0;
      if (aSel !== bSel) return bSel - aSel;
      const aChanged = (nodeStatusMap.get(a.id) ?? 'unchanged') !== 'unchanged' ? 1 : 0;
      const bChanged = (nodeStatusMap.get(b.id) ?? 'unchanged') !== 'unchanged' ? 1 : 0;
      if (aChanged !== bChanged) return bChanged - aChanged;
      const aEntry = entryByNodeId.get(a.id);
      const bEntry = entryByNodeId.get(b.id);
      const aChurn = (aEntry?.additions ?? 0) + (aEntry?.deletions ?? 0);
      const bChurn = (bEntry?.additions ?? 0) + (bEntry?.deletions ?? 0);
      if (aChurn !== bChurn) return bChurn - aChurn;
      return a.relative_path.localeCompare(b.relative_path);
    });
  };

  for (const acc of sortedAreaAccs) {
    sortNodesInArea(acc.eligibleNodes);
  }

  const validFocusedArea =
    focusedAreaId && areaAccMap.has(focusedAreaId) ? focusedAreaId : null;

  // Shared cell extents so Compact <-> Detailed preserves world centers (cx, cy)
  const COMPACT_RADIUS = 13;
  const DETAILED_W = 166;
  const DETAILED_H = 44;
  const CELL_W = appearance === 'detailed' || validFocusedArea ? 182 : 96;
  const CELL_H = appearance === 'detailed' || validFocusedArea ? 78 : 66;
  const AREA_PAD_X = 16;
  const AREA_HEADER_H = 32;
  const AREA_PAD_BOTTOM = 16;
  const AREA_GAP_X = 28;
  const AREA_GAP_Y = 26;

  const areaBoxes: Comparison2DAreaBox[] = [];
  const laidOutNodes: Comparison2DNode[] = [];
  const nodeById = new Map<string, Comparison2DNode>();
  const nodeByPath = new Map<string, Comparison2DNode>();
  const areaBoxById = new Map<string, Comparison2DAreaBox>();

  let collapsedInAreas = 0;
  let omittedNodes = 0;

  if (validFocusedArea) {
    // FOCUSED AREA VIEW: show all eligible files in this area (up to MAX_2D_COMPARISON_NODES)
    const acc = areaAccMap.get(validFocusedArea)!;
    const totalMatchingInArea = acc.eligibleNodes.length;
    const cappedNodes = acc.eligibleNodes.slice(0, MAX_2D_COMPARISON_NODES);
    omittedNodes = Math.max(0, totalMatchingInArea - cappedNodes.length);
    const labels = computeDisambiguatedLabels(cappedNodes);

    const innerCols =
      cappedNodes.length <= 1
        ? 1
        : cappedNodes.length <= 4
          ? 2
          : cappedNodes.length <= 18
            ? 3
            : 4;
    const innerRows = Math.max(1, Math.ceil(cappedNodes.length / innerCols));
    const width = Math.max(240, AREA_PAD_X * 2 + innerCols * CELL_W);
    const height = AREA_HEADER_H + 14 + innerRows * CELL_H + AREA_PAD_BOTTOM;
    const ax = 24;
    const ay = 24;

    const { eligibleNodes: _unused, ...summary } = acc;
    const focusedBox: Comparison2DAreaBox = {
      ...summary,
      x: ax,
      y: ay,
      width,
      height,
      headerHeight: AREA_HEADER_H,
      visibleNodeCount: cappedNodes.length,
      collapsedCount: omittedNodes,
      isFocused: true,
      isExternalContext: false,
    };
    areaBoxes.push(focusedBox);
    areaBoxById.set(focusedBox.areaId, focusedBox);

    cappedNodes.forEach((n, idx) => {
      const col = idx % innerCols;
      const row = Math.floor(idx / innerCols);
      const cx = ax + AREA_PAD_X + col * CELL_W + CELL_W / 2;
      const cy = ay + AREA_HEADER_H + 14 + row * CELL_H + CELL_H / 2 + 4;
      const w = appearance === 'compact' ? COMPACT_RADIUS * 2 : DETAILED_W;
      const h = appearance === 'compact' ? COMPACT_RADIUS * 2 : DETAILED_H;
      const laid: Comparison2DNode = {
        id: n.id,
        node: n,
        label: labels.get(n.id) ?? n.filename,
        relativePath: n.relative_path,
        areaId: acc.areaId,
        status: nodeStatusMap.get(n.id) ?? 'unchanged',
        entry: entryByNodeId.get(n.id) ?? null,
        cx,
        cy,
        radius: COMPACT_RADIUS,
        x: cx - w / 2,
        y: cy - h / 2,
        width: w,
        height: h,
        isSelected: n.id === selectedNodeId,
      };
      laidOutNodes.push(laid);
      nodeById.set(n.id, laid);
      nodeByPath.set(n.relative_path, laid);
      if (laid.entry?.old_path) nodeByPath.set(laid.entry.old_path, laid);
    });
  } else {
    // OVERVIEW: all matching areas, progressive disclosure per area when dense
    const activeAreas = sortedAreaAccs.filter((a) => a.matchingCount > 0);
    const totalEligible = allMatchingCandidates.length;
    const isDenseOverview =
      totalEligible > OVERVIEW_FULL_NODE_THRESHOLD || activeAreas.length > 9;

    const previewPerArea = isDenseOverview ? OVERVIEW_MAX_PREVIEW_PER_AREA : MAX_2D_COMPARISON_NODES;
    const allDisplayedNodes: FileNode[] = [];
    const areaSlices = activeAreas.map((acc) => {
      const shown = acc.eligibleNodes.slice(0, previewPerArea);
      const collapsed = Math.max(0, acc.eligibleNodes.length - shown.length);
      collapsedInAreas += collapsed;
      for (const n of shown) allDisplayedNodes.push(n);
      return { acc, shown, collapsed };
    });

    // Global render cap protection
    if (allDisplayedNodes.length > MAX_2D_COMPARISON_NODES) {
      omittedNodes = allDisplayedNodes.length - MAX_2D_COMPARISON_NODES;
    }

    const labels = computeDisambiguatedLabels(allDisplayedNodes);
    const gridCols =
      activeAreas.length <= 1
        ? 1
        : viewportAspect < 0.95
          ? 2
          : Math.min(3, Math.max(2, Math.ceil(Math.sqrt(activeAreas.length))));

    const sizedAreas = areaSlices.map(({ acc, shown, collapsed }) => {
      const innerCols =
        shown.length <= 1 ? 1 : appearance === 'detailed' ? Math.min(2, shown.length) : Math.min(3, shown.length);
      const innerRows = Math.max(1, Math.ceil(shown.length / innerCols));
      const minW = collapsed > 0 ? 220 : 184;
      const width = Math.max(minW, AREA_PAD_X * 2 + innerCols * CELL_W);
      const footerH = collapsed > 0 ? 20 : 0;
      const height = AREA_HEADER_H + 10 + innerRows * CELL_H + footerH + AREA_PAD_BOTTOM;
      return { acc, shown, collapsed, innerCols, width, height };
    });

    let curY = 24;
    let remainingBudget = MAX_2D_COMPARISON_NODES;
    for (let i = 0; i < sizedAreas.length; i += gridCols) {
      const rowSlice = sizedAreas.slice(i, i + gridCols);
      let curX = 24;
      let rowMaxH = 0;
      for (const item of rowSlice) {
        const { acc, shown, collapsed, innerCols, width, height } = item;
        const ax = curX;
        const ay = curY;
        const actualShown = shown.slice(0, remainingBudget);
        remainingBudget = Math.max(0, remainingBudget - actualShown.length);
        const { eligibleNodes: _unused, ...summary } = acc;
        const box: Comparison2DAreaBox = {
          ...summary,
          x: ax,
          y: ay,
          width,
          height,
          headerHeight: AREA_HEADER_H,
          visibleNodeCount: actualShown.length,
          collapsedCount: collapsed + (shown.length - actualShown.length),
          isFocused: false,
          isExternalContext: false,
        };
        areaBoxes.push(box);
        areaBoxById.set(box.areaId, box);

        actualShown.forEach((n, idx) => {
          const col = idx % innerCols;
          const row = Math.floor(idx / innerCols);
          const cx = ax + AREA_PAD_X + col * CELL_W + CELL_W / 2;
          const cy = ay + AREA_HEADER_H + 10 + row * CELL_H + CELL_H / 2 + 2;
          const w = appearance === 'compact' ? COMPACT_RADIUS * 2 : DETAILED_W;
          const h = appearance === 'compact' ? COMPACT_RADIUS * 2 : DETAILED_H;
          const laid: Comparison2DNode = {
            id: n.id,
            node: n,
            label: labels.get(n.id) ?? n.filename,
            relativePath: n.relative_path,
            areaId: acc.areaId,
            status: nodeStatusMap.get(n.id) ?? 'unchanged',
            entry: entryByNodeId.get(n.id) ?? null,
            cx,
            cy,
            radius: COMPACT_RADIUS,
            x: cx - w / 2,
            y: cy - h / 2,
            width: w,
            height: h,
            isSelected: n.id === selectedNodeId,
          };
          laidOutNodes.push(laid);
          nodeById.set(n.id, laid);
          nodeByPath.set(n.relative_path, laid);
          if (laid.entry?.old_path) nodeByPath.set(laid.entry.old_path, laid);
        });

        curX += width + AREA_GAP_X;
        rowMaxH = Math.max(rowMaxH, height);
      }
      curY += rowMaxH + AREA_GAP_Y;
    }
  }

  // 3. Canonical & context edges with boundary intersection
  const laidOutEdges: Comparison2DEdge[] = [];
  let omittedEdges = 0;
  const edgeDeltaAvailable = Boolean(architectureData?.delta);

  const areaOfPath = (p: string | null | undefined) => (p ? getAreaIdForPath(p) : null);
  const aggMap = new Map<string, Comparison2DEdge>();

  const pushFileOrAggregateEdge = (
    id: string,
    srcNode: Comparison2DNode | undefined,
    tgtNode: Comparison2DNode | undefined,
    srcAreaId: string | null,
    tgtAreaId: string | null,
    status: Comparison2DEdgeStatus,
    uncertain: boolean
  ) => {
    if (srcNode && tgtNode && srcNode.id !== tgtNode.id) {
      if (laidOutEdges.length >= MAX_2D_COMPARISON_EDGES) {
        omittedEdges += 1;
        return;
      }
      const srcShape =
        appearance === 'compact'
          ? ({ kind: 'circle', radius: srcNode.radius } as const)
          : ({ kind: 'rect', width: srcNode.width, height: srcNode.height } as const);
      const tgtShape =
        appearance === 'compact'
          ? ({ kind: 'circle', radius: tgtNode.radius } as const)
          : ({ kind: 'rect', width: tgtNode.width, height: tgtNode.height } as const);
      const start = intersectShapeBoundary(srcNode.cx, srcNode.cy, tgtNode.cx, tgtNode.cy, srcShape);
      const end = intersectShapeBoundary(tgtNode.cx, tgtNode.cy, srcNode.cx, srcNode.cy, tgtShape);
      laidOutEdges.push({
        id,
        kind: 'file',
        sourceId: srcNode.id,
        targetId: tgtNode.id,
        sourceAreaId: srcNode.areaId,
        targetAreaId: tgtNode.areaId,
        sourceX: start.x,
        sourceY: start.y,
        targetX: end.x,
        targetY: end.y,
        status,
        uncertain,
        count: 1,
        label: `${srcNode.label} → ${tgtNode.label}`,
      });
      return;
    }

    // Overview cross-area aggregate when endpoints are in different areas and not both visible
    if (!validFocusedArea && srcAreaId && tgtAreaId && srcAreaId !== tgtAreaId) {
      const srcBox = areaBoxById.get(srcAreaId);
      const tgtBox = areaBoxById.get(tgtAreaId);
      if (!srcBox || !tgtBox) return;
      const key = `${srcAreaId}->${tgtAreaId}:${status}:${uncertain ? 1 : 0}`;
      const existing = aggMap.get(key);
      if (existing) {
        existing.count += 1;
        existing.label = `${srcBox.title} → ${tgtBox.title} (${existing.count} ${status})`;
      } else {
        const scx = srcBox.x + srcBox.width / 2;
        const scy = srcBox.y + srcBox.height / 2;
        const tcx = tgtBox.x + tgtBox.width / 2;
        const tcy = tgtBox.y + tgtBox.height / 2;
        const start = intersectShapeBoundary(scx, scy, tcx, tcy, {
          kind: 'rect',
          width: srcBox.width,
          height: srcBox.height,
        });
        const end = intersectShapeBoundary(tcx, tcy, scx, scy, {
          kind: 'rect',
          width: tgtBox.width,
          height: tgtBox.height,
        });
        aggMap.set(key, {
          id: `agg:${key}`,
          kind: 'area_aggregate',
          sourceId: srcAreaId,
          targetId: tgtAreaId,
          sourceAreaId: srcAreaId,
          targetAreaId: tgtAreaId,
          sourceX: start.x,
          sourceY: start.y,
          targetX: end.x,
          targetY: end.y,
          status,
          uncertain,
          count: 1,
          label: `${srcBox.title} → ${tgtBox.title} (1 ${status})`,
        });
      }
    }
  };

  if (architectureData?.delta) {
    const fileById = new Map<number, { base: string | null; target: string | null }>();
    for (const f of architectureData.delta.files) {
      fileById.set(f.id, { base: f.base_path, target: f.target_path });
    }
    for (const rel of architectureData.delta.relationships) {
      if (rel.status === 'unchanged' && !showUnchanged) continue;
      const sf = fileById.get(rel.source);
      const tf = fileById.get(rel.target);
      if (!sf || !tf) continue;
      const srcNode =
        (sf.target ? nodeByPath.get(sf.target) ?? nodeById.get(sf.target) : undefined) ??
        (sf.base ? nodeByPath.get(sf.base) ?? nodeById.get(sf.base) : undefined);
      const tgtNode =
        (tf.target ? nodeByPath.get(tf.target) ?? nodeById.get(tf.target) : undefined) ??
        (tf.base ? nodeByPath.get(tf.base) ?? nodeById.get(tf.base) : undefined);
      const srcArea = srcNode?.areaId ?? areaOfPath(sf.target ?? sf.base);
      const tgtArea = tgtNode?.areaId ?? areaOfPath(tf.target ?? tf.base);
      pushFileOrAggregateEdge(
        `arch:${rel.id}`,
        srcNode,
        tgtNode,
        srcArea,
        tgtArea,
        rel.status,
        Boolean(rel.uncertain)
      );
    }
  } else {
    const nodeMapAll = new Map(snapshot.nodes.map((n) => [n.id, n]));
    for (const e of snapshot.edges) {
      const srcNode = nodeById.get(e.source_file_id);
      const tgtNode = nodeById.get(e.target_file_id);
      const srcRaw = nodeMapAll.get(e.source_file_id);
      const tgtRaw = nodeMapAll.get(e.target_file_id);
      pushFileOrAggregateEdge(
        e.id,
        srcNode,
        tgtNode,
        srcRaw ? getAreaIdForPath(srcRaw.relative_path) : null,
        tgtRaw ? getAreaIdForPath(tgtRaw.relative_path) : null,
        'context',
        false
      );
    }
  }

  for (const agg of aggMap.values()) {
    if (laidOutEdges.length >= MAX_2D_COMPARISON_EDGES) {
      omittedEdges += 1;
      continue;
    }
    laidOutEdges.push(agg);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of areaBoxes) {
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.width);
    maxY = Math.max(maxY, box.y + box.height);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 400;
    maxY = 240;
  }

  return {
    appearance,
    focusedAreaId: validFocusedArea,
    allAreas,
    areas: areaBoxes,
    nodes: laidOutNodes,
    edges: laidOutEdges,
    bounds: {
      minX,
      minY,
      maxX,
      maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    },
    counts: {
      totalNodes: snapshot.nodes.length,
      totalChanged: changedIds.size,
      matchingNodes: allMatchingCandidates.length,
      visibleNodes: laidOutNodes.length,
      collapsedInAreas,
      hiddenUnchanged,
      filteredOut,
      omittedNodes,
      edgeCount: laidOutEdges.length,
      omittedEdges,
      edgeDeltaAvailable,
    },
  };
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

export function hitTestComparison2D(
  layout: Comparison2DLayout,
  worldX: number,
  worldY: number,
  scale = 1
):
  | { kind: 'node'; node: Comparison2DNode }
  | { kind: 'area'; area: Comparison2DAreaBox }
  | { kind: 'edge'; edge: Comparison2DEdge }
  | null {
  const minHitRadius = Math.max(14, 14 / Math.max(0.4, scale));
  for (let i = layout.nodes.length - 1; i >= 0; i--) {
    const n = layout.nodes[i];
    if (layout.appearance === 'compact') {
      const r = Math.max(n.radius, minHitRadius);
      if (Math.hypot(worldX - n.cx, worldY - n.cy) <= r) {
        return { kind: 'node', node: n };
      }
    } else if (
      worldX >= n.x &&
      worldX <= n.x + n.width &&
      worldY >= n.y &&
      worldY <= n.y + n.height
    ) {
      return { kind: 'node', node: n };
    }
  }

  // Area headers (and area contour in overview when not focused)
  for (let i = layout.areas.length - 1; i >= 0; i--) {
    const a = layout.areas[i];
    const inHeader =
      worldX >= a.x &&
      worldX <= a.x + a.width &&
      worldY >= a.y &&
      worldY <= a.y + a.headerHeight;
    const inBody =
      !a.isFocused &&
      worldX >= a.x &&
      worldX <= a.x + a.width &&
      worldY >= a.y &&
      worldY <= a.y + a.height;
    if (inHeader || inBody) {
      return { kind: 'area', area: a };
    }
  }

  let bestEdge: Comparison2DEdge | null = null;
  let bestDist = 7 / Math.max(0.4, scale);
  for (const edge of layout.edges) {
    const d = pointToSegmentDist(
      worldX,
      worldY,
      edge.sourceX,
      edge.sourceY,
      edge.targetX,
      edge.targetY
    );
    if (d <= bestDist) {
      bestDist = d;
      bestEdge = edge;
    }
  }
  return bestEdge ? { kind: 'edge', edge: bestEdge } : null;
}
