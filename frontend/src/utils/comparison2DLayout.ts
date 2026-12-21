import { ArchitectureComparison, ArchitectureStatus } from '../types/architecture';
import { FileNode } from '../types/graph';
import { ComparisonFileEntry, ComparisonFileStatus } from '../types/temporal';
import { ComparisonGraphModel } from './comparisonGraph';
import { computeDisambiguatedLabels } from './pathDisambiguation';
import { getAreaIdForPath } from './repositoryAreas';
import { placeAreaHubs, placeSatellitesAroundHub } from './areaHubTopology';
import { Bounds2D, disambiguateAreaTitles } from './viewport2DMath';

export const MAX_2D_COMPARISON_NODES = 160;
export const MAX_2D_COMPARISON_EDGES = 320;
export const OVERVIEW_FULL_NODE_THRESHOLD = 42;
export const OVERVIEW_MAX_PREVIEW_PER_AREA = 5;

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

export interface Comparison2DAreaHub extends Comparison2DAreaSummary {
  id: string;
  cx: number;
  cy: number;
  radius: number;
  orbitRadius: number;
  visibleNodeCount: number;
  collapsedCount: number;
  isFocused: boolean;
  isExternalContext: boolean;
}

export type Comparison2DEdgeStatus = ArchitectureStatus | 'context';

export interface Comparison2DEdge {
  id: string;
  kind: 'membership' | 'file' | 'area_aggregate';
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
  isBidirectional?: boolean;
  label: string;
}

export interface Comparison2DLayout {
  appearance: Comparison2DAppearance;
  focusedAreaId: string | null;
  allAreas: Comparison2DAreaSummary[];
  areas: Comparison2DAreaHub[];
  nodes: Comparison2DNode[];
  edges: Comparison2DEdge[];
  bounds: Bounds2D;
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
  if (areaId === '(root)') return 'Root';
  const parts = areaId.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : areaId;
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
    viewportAspect = 1.25,
  } = params;

  const { snapshot, nodeStatusMap, entryByNodeId, matchingIds, filterActive } = model;
  const normQuery = searchQuery.trim().toLowerCase().replace(/\\/g, '/');

  // 1. Full-scope indexing before any display cap
  const changedIds = new Set<string>();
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

  // Disambiguate area titles across all active areas
  const activeAccs = Array.from(areaAccMap.values()).filter(
    (a) => a.matchingCount > 0 || a.changedCount > 0
  );
  const disambiguatedTitles = disambiguateAreaTitles(activeAccs.map((a) => a.areaId));
  for (const acc of activeAccs) {
    acc.title = disambiguatedTitles.get(acc.areaId) ?? acc.title;
  }

  // Deterministic area ordering (changed prominence, then alphabetical areaId)
  const sortedAreaAccs = activeAccs.sort((a, b) => {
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
    focusedAreaId && sortedAreaAccs.some((a) => a.areaId === focusedAreaId)
      ? focusedAreaId
      : null;

  // 2. Determine visible nodes per area (semantic satellite cap in overview; full up to cap in focused)
  const compactRadius = 11;
  const detailedWidth = 148;
  const detailedHeight = 38;

  const visibleNodesByArea = new Map<string, FileNode[]>();
  const externalNeighborAreas = new Set<string>();
  let collapsedInAreas = 0;
  let omittedNodes = 0;

  // Collect canonical inter-area edge weights for dependency-aware hub placement
  const interAreaWeights = new Map<string, number>();
  const addAreaWeight = (src: string, tgt: string) => {
    if (src === tgt) return;
    const key = `${src}->${tgt}`;
    interAreaWeights.set(key, (interAreaWeights.get(key) ?? 0) + 1);
    if (validFocusedArea) {
      if (src === validFocusedArea) externalNeighborAreas.add(tgt);
      if (tgt === validFocusedArea) externalNeighborAreas.add(src);
    }
  };

  const areaOfPath = (p: string | null | undefined) => (p ? getAreaIdForPath(p) : null);
  const snapshotNodeById = new Map(snapshot.nodes.map((n) => [n.id, n]));

  if (architectureData?.delta) {
    const fileById = new Map<number, { base: string | null; target: string | null }>();
    for (const f of architectureData.delta.files) {
      fileById.set(f.id, { base: f.base_path, target: f.target_path });
    }
    for (const rel of architectureData.delta.relationships) {
      const sf = fileById.get(rel.source);
      const tf = fileById.get(rel.target);
      const sArea = areaOfPath(sf?.target ?? sf?.base);
      const tArea = areaOfPath(tf?.target ?? tf?.base);
      if (sArea && tArea) addAreaWeight(sArea, tArea);
    }
  } else {
    for (const e of snapshot.edges) {
      const sRaw = snapshotNodeById.get(e.source_file_id);
      const tRaw = snapshotNodeById.get(e.target_file_id);
      if (sRaw && tRaw) {
        addAreaWeight(getAreaIdForPath(sRaw.relative_path), getAreaIdForPath(tRaw.relative_path));
      }
    }
  }

  let totalVisibleFiles = 0;
  const displayedAreas: typeof sortedAreaAccs = [];

  if (validFocusedArea) {
    const focusedAcc = sortedAreaAccs.find((a) => a.areaId === validFocusedArea)!;
    const kept = focusedAcc.eligibleNodes.slice(0, MAX_2D_COMPARISON_NODES);
    omittedNodes = Math.max(0, focusedAcc.eligibleNodes.length - kept.length);
    visibleNodesByArea.set(focusedAcc.areaId, kept);
    totalVisibleFiles = kept.length;
    displayedAreas.push(focusedAcc);

    for (const acc of sortedAreaAccs) {
      if (acc.areaId !== validFocusedArea && externalNeighborAreas.has(acc.areaId)) {
        visibleNodesByArea.set(acc.areaId, []);
        collapsedInAreas += acc.eligibleNodes.length;
        displayedAreas.push(acc);
      }
    }
  } else {
    const usePreviewCap = allMatchingCandidates.length > OVERVIEW_FULL_NODE_THRESHOLD;
    for (const acc of sortedAreaAccs) {
      const maxPerArea = usePreviewCap ? OVERVIEW_MAX_PREVIEW_PER_AREA : acc.eligibleNodes.length;
      const budget = Math.max(0, MAX_2D_COMPARISON_NODES - totalVisibleFiles);
      const takeCount = Math.min(acc.eligibleNodes.length, maxPerArea, budget);
      const kept = acc.eligibleNodes.slice(0, takeCount);
      const collapsed = acc.eligibleNodes.length - kept.length;
      if (usePreviewCap && collapsed > 0) {
        collapsedInAreas += collapsed;
      } else if (collapsed > 0) {
        omittedNodes += collapsed;
      }
      visibleNodesByArea.set(acc.areaId, kept);
      totalVisibleFiles += kept.length;
      displayedAreas.push(acc);
    }
  }

  // 3. Place Area Hubs deterministically
  const hubEdgesInput = Array.from(interAreaWeights.entries()).map(([k, weight]) => {
    const [sourceAreaId, targetAreaId] = k.split('->');
    return { sourceAreaId, targetAreaId, weight };
  });

  const { hubs: placedHubs } = placeAreaHubs({
    areas: displayedAreas.map((acc) => ({
      areaId: acc.areaId,
      totalCount: acc.matchingCount,
      visibleFileCount: (visibleNodesByArea.get(acc.areaId) ?? []).length,
      isFocused: acc.areaId === validFocusedArea,
    })),
    edges: hubEdgesInput,
    viewportAspect,
  });

  const accByAreaId = new Map(displayedAreas.map((a) => [a.areaId, a]));
  const areaHubs: Comparison2DAreaHub[] = [];
  const hubByAreaId = new Map<string, Comparison2DAreaHub>();

  for (const ph of placedHubs) {
    const acc = accByAreaId.get(ph.areaId)!;
    const isExt = Boolean(validFocusedArea && ph.areaId !== validFocusedArea);
    const hub: Comparison2DAreaHub = {
      id: ph.id,
      areaId: acc.areaId,
      title: acc.title,
      totalCount: acc.totalCount,
      changedCount: acc.changedCount,
      matchingCount: acc.matchingCount,
      addedCount: acc.addedCount,
      removedCount: acc.removedCount,
      modifiedCount: acc.modifiedCount,
      renamedCount: acc.renamedCount,
      knownAdditions: acc.knownAdditions,
      knownDeletions: acc.knownDeletions,
      hasUnknownStats: acc.hasUnknownStats,
      hasBinary: acc.hasBinary,
      cx: ph.cx,
      cy: ph.cy,
      radius: ph.radius,
      orbitRadius: ph.orbitRadius,
      visibleNodeCount: ph.visibleFileCount,
      collapsedCount: isExt ? acc.eligibleNodes.length : Math.max(0, acc.eligibleNodes.length - ph.visibleFileCount),
      isFocused: ph.isFocused,
      isExternalContext: isExt,
    };
    areaHubs.push(hub);
    hubByAreaId.set(hub.areaId, hub);
  }

  // 4. Place File Satellites around their owning Area Hub & emit membership spokes
  const allVisibleFileNodes = displayedAreas.flatMap((a) => visibleNodesByArea.get(a.areaId) ?? []);
  const labelsMap = computeDisambiguatedLabels(allVisibleFileNodes);

  const laidOutNodes: Comparison2DNode[] = [];
  const laidOutEdges: Comparison2DEdge[] = [];
  const nodeById = new Map<string, Comparison2DNode>();
  const nodeByPath = new Map<string, Comparison2DNode>();

  for (const hub of areaHubs) {
    const files = visibleNodesByArea.get(hub.areaId) ?? [];
    const slots = placeSatellitesAroundHub(
      hub.cx,
      hub.cy,
      hub.orbitRadius,
      files.length,
      84
    );

    files.forEach((file, idx) => {
      const slot = slots[idx];
      const w = appearance === 'compact' ? compactRadius * 2 : detailedWidth;
      const h = appearance === 'compact' ? compactRadius * 2 : detailedHeight;
      const placed: Comparison2DNode = {
        id: file.id,
        node: file,
        label: labelsMap.get(file.id) ?? file.filename,
        relativePath: file.relative_path,
        areaId: hub.areaId,
        status: nodeStatusMap.get(file.id) ?? 'unchanged',
        entry: entryByNodeId.get(file.id) ?? null,
        cx: slot.cx,
        cy: slot.cy,
        radius: compactRadius,
        x: slot.cx - w / 2,
        y: slot.cy - h / 2,
        width: w,
        height: h,
        isSelected: file.id === selectedNodeId,
      };
      laidOutNodes.push(placed);
      nodeById.set(placed.id, placed);
      nodeByPath.set(placed.relativePath, placed);

      // Subordinate membership spoke (hub -> file)
      const startPt = intersectShapeBoundary(hub.cx, hub.cy, placed.cx, placed.cy, {
        kind: 'circle',
        radius: hub.radius,
      });
      const endPt = intersectShapeBoundary(
        placed.cx,
        placed.cy,
        hub.cx,
        hub.cy,
        appearance === 'compact'
          ? { kind: 'circle', radius: placed.radius }
          : { kind: 'rect', width: placed.width, height: placed.height }
      );
      laidOutEdges.push({
        id: `spoke:${hub.areaId}->${placed.id}`,
        kind: 'membership',
        sourceId: hub.id,
        targetId: placed.id,
        sourceAreaId: hub.areaId,
        targetAreaId: hub.areaId,
        sourceX: startPt.x,
        sourceY: startPt.y,
        targetX: endPt.x,
        targetY: endPt.y,
        status: 'context',
        uncertain: false,
        count: 1,
        label: `${hub.title} contains ${placed.label}`,
      });
    });
  }

  // 5. Dependency Edges (Area-to-Area aggregate in overview; File-to-File + external hub in focus)
  const edgeDeltaAvailable = Boolean(architectureData?.delta);
  const aggMap = new Map<string, Comparison2DEdge>();
  let omittedEdges = 0;
  let depEdgeCount = 0;

  const pushDependencyEdge = (
    id: string,
    srcNode: Comparison2DNode | undefined,
    tgtNode: Comparison2DNode | undefined,
    srcAreaId: string | null,
    tgtAreaId: string | null,
    status: Comparison2DEdgeStatus,
    uncertain: boolean
  ) => {
    // In area focus: draw file-to-file edges within focused area or to selected node
    if (validFocusedArea && srcNode && tgtNode) {
      if (depEdgeCount >= MAX_2D_COMPARISON_EDGES) {
        omittedEdges += 1;
        return;
      }
      const start = intersectShapeBoundary(
        srcNode.cx,
        srcNode.cy,
        tgtNode.cx,
        tgtNode.cy,
        appearance === 'compact'
          ? { kind: 'circle', radius: srcNode.radius }
          : { kind: 'rect', width: srcNode.width, height: srcNode.height }
      );
      const end = intersectShapeBoundary(
        tgtNode.cx,
        tgtNode.cy,
        srcNode.cx,
        srcNode.cy,
        appearance === 'compact'
          ? { kind: 'circle', radius: tgtNode.radius }
          : { kind: 'rect', width: tgtNode.width, height: tgtNode.height }
      );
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
      depEdgeCount += 1;
      return;
    }

    // Cross-area aggregate edge between area hubs
    if (srcAreaId && tgtAreaId && srcAreaId !== tgtAreaId) {
      const srcHub = hubByAreaId.get(srcAreaId);
      const tgtHub = hubByAreaId.get(tgtAreaId);
      if (!srcHub || !tgtHub) return;
      const aggKey = `${srcAreaId}->${tgtAreaId}`;
      const existing = aggMap.get(aggKey);
      if (existing) {
        existing.count += 1;
        if (uncertain) existing.uncertain = true;
        if (status !== existing.status) existing.status = 'context';
        existing.label = `${srcHub.title} → ${tgtHub.title} (${existing.count})`;
      } else {
        const start = intersectShapeBoundary(srcHub.cx, srcHub.cy, tgtHub.cx, tgtHub.cy, {
          kind: 'circle',
          radius: srcHub.radius,
        });
        const end = intersectShapeBoundary(tgtHub.cx, tgtHub.cy, srcHub.cx, srcHub.cy, {
          kind: 'circle',
          radius: tgtHub.radius,
        });
        aggMap.set(aggKey, {
          id: `agg:${aggKey}`,
          kind: 'area_aggregate',
          sourceId: srcHub.id,
          targetId: tgtHub.id,
          sourceAreaId: srcAreaId,
          targetAreaId: tgtAreaId,
          sourceX: start.x,
          sourceY: start.y,
          targetX: end.x,
          targetY: end.y,
          status,
          uncertain,
          count: 1,
          label: `${srcHub.title} → ${tgtHub.title} (1)`,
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
      if (rel.status === 'unchanged' && !showUnchanged) {
        // Still show genuine cross-area connectivity between displayed hubs in overview
        // and between visible changed files in focus
        const bothVisibleInFocus = Boolean(validFocusedArea && srcNode && tgtNode);
        const bothHubsVisible = Boolean(!validFocusedArea && srcArea && tgtArea && srcArea !== tgtArea && hubByAreaId.has(srcArea) && hubByAreaId.has(tgtArea));
        if (!bothVisibleInFocus && !bothHubsVisible) continue;
      }
      pushDependencyEdge(
        `arch:${rel.id}`,
        srcNode,
        tgtNode,
        srcArea,
        tgtArea,
        rel.status === 'unchanged' ? 'context' : rel.status,
        Boolean(rel.uncertain)
      );
    }
  } else {
    for (const e of snapshot.edges) {
      const srcNode = nodeById.get(e.source_file_id);
      const tgtNode = nodeById.get(e.target_file_id);
      const srcRaw = snapshotNodeById.get(e.source_file_id);
      const tgtRaw = snapshotNodeById.get(e.target_file_id);
      pushDependencyEdge(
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

  // Mark bidirectional area pairs so Canvas curves them cleanly without overlap
  for (const agg of aggMap.values()) {
    if (aggMap.has(`${agg.targetAreaId}->${agg.sourceAreaId}`)) {
      agg.isBidirectional = true;
    }
    if (depEdgeCount >= MAX_2D_COMPARISON_EDGES) {
      omittedEdges += 1;
      continue;
    }
    laidOutEdges.push(agg);
    depEdgeCount += 1;
  }

  // 6. Compute strict world bounds including hub labels and satellite labels/line-stats
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const hub of areaHubs) {
    const labelMarginX = Math.max(hub.radius + 36, Math.min(90, hub.title.length * 4 + 24));
    const labelMarginBottom = hub.radius + 34;
    const labelMarginTop = hub.radius + 16;
    minX = Math.min(minX, hub.cx - labelMarginX);
    maxX = Math.max(maxX, hub.cx + labelMarginX);
    minY = Math.min(minY, hub.cy - labelMarginTop);
    maxY = Math.max(maxY, hub.cy + labelMarginBottom);
  }

  // Paint acceptance reserves a shared readable footprint for both appearances.
  // Fit must reserve that same footprint or Compact can fit a file that is always culled.
  for (const node of laidOutNodes) {
    const halfW = Math.max(148, node.width) / 2 + 12;
    const topPad = Math.max(38, node.height) / 2 + 30;
    const bottomPad = Math.max(38, node.height) / 2 + 26;
    minX = Math.min(minX, node.cx - halfW);
    maxX = Math.max(maxX, node.cx + halfW);
    minY = Math.min(minY, node.cy - topPad);
    maxY = Math.max(maxY, node.cy + bottomPad);
  }

  if (!Number.isFinite(minX)) {
    minX = -160;
    minY = -120;
    maxX = 160;
    maxY = 120;
  }

  return {
    appearance,
    focusedAreaId: validFocusedArea,
    allAreas,
    areas: areaHubs,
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
      edgeCount: depEdgeCount,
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
  | { kind: 'area'; area: Comparison2DAreaHub }
  | { kind: 'edge'; edge: Comparison2DEdge }
  | null {
  const minHitRadius = Math.max(13, 13 / Math.max(0.35, scale));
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

  for (let i = layout.areas.length - 1; i >= 0; i--) {
    const a = layout.areas[i];
    const r = Math.max(a.radius, minHitRadius + 4);
    if (Math.hypot(worldX - a.cx, worldY - a.cy) <= r) {
      return { kind: 'area', area: a };
    }
  }

  let bestEdge: Comparison2DEdge | null = null;
  let bestDist = 8 / Math.max(0.35, scale);
  for (const edge of layout.edges) {
    if (edge.kind === 'membership') continue;
    const dx=edge.targetX-edge.sourceX, dy=edge.targetY-edge.sourceY;
    const length=Math.hypot(dx,dy)||1;
    const offset=edge.isBidirectional?Math.min(26,length*0.14):0;
    const cx=(edge.sourceX+edge.targetX)/2-dy/length*offset;
    const cy=(edge.sourceY+edge.targetY)/2+dx/length*offset;
    let d=Infinity;
    let previous={x:edge.sourceX,y:edge.sourceY};
    const steps=offset?16:1;
    for(let i=1;i<=steps;i++) {
      const t=i/steps,u=1-t;
      const point={x:u*u*edge.sourceX+2*u*t*cx+t*t*edge.targetX,y:u*u*edge.sourceY+2*u*t*cy+t*t*edge.targetY};
      d=Math.min(d,pointToSegmentDist(worldX,worldY,previous.x,previous.y,point.x,point.y));
      previous=point;
    }
    if (d <= bestDist) {
      bestDist = d;
      bestEdge = edge;
    }
  }
  return bestEdge ? { kind: 'edge', edge: bestEdge } : null;
}

/** Draw-only acceptance; comparison topology, status counts and revision entries stay authoritative. */
export function projectComparisonPaint(
  layout: Comparison2DLayout,
  viewport: {x:number;y:number;k:number},
  width: number,
  height: number,
  detail: boolean,
): Comparison2DLayout {
  const {x,y,k} = viewport;
  const widthViewport = width-8, heightViewport = height-8;
  const occupied = layout.areas.map(h=>({x:x+h.cx*k-90,y:y+(h.cy-h.radius)*k-8,width:180,height:(h.radius*2+40)*k+12}));
  const nodes: Comparison2DNode[] = [];
  if (detail) for (const node of layout.nodes) {
    // Reserve the same detailed footprint in Compact, including line-change text above.
    const width = Math.max(148,node.width), height = Math.max(38,node.height);
    const r = {x:x+(node.cx-width/2)*k-6,y:y+(node.cy-height/2-24)*k-6,width:width*k+12,height:(height+44)*k+12};
    if (r.x<8 || r.y<8 || r.x+r.width>widthViewport || r.y+r.height>heightViewport) continue;
    if (occupied.some(o=>r.x<o.x+o.width && r.x+r.width>o.x && r.y<o.y+o.height && r.y+r.height>o.y)) continue;
    occupied.push(r); nodes.push(node);
  }
  const ids = new Set(nodes.map(n=>n.id));
  return {...layout,nodes,edges:layout.edges.filter(e=>e.kind==='area_aggregate' || (e.kind==='membership' ? ids.has(e.targetId) : ids.has(e.sourceId)&&ids.has(e.targetId)))};
}
