import { ArchitectureComparison, ArchitectureStatus } from '../types/architecture';
import { FileNode } from '../types/graph';
import { ComparisonFileEntry, ComparisonFileStatus } from '../types/temporal';
import { ComparisonGraphModel } from './comparisonGraph';
import { computeDisambiguatedLabels } from './pathDisambiguation';
import { getAreaIdForPath } from './repositoryAreas';

export const MAX_2D_COMPARISON_NODES = 160;
export const MAX_2D_COMPARISON_EDGES = 320;

export interface Comparison2DNode {
  id: string;
  node: FileNode;
  label: string;
  relativePath: string;
  areaId: string;
  status: ComparisonFileStatus | 'unchanged';
  entry: ComparisonFileEntry | null;
  x: number;
  y: number;
  width: number;
  height: number;
  isSelected: boolean;
}

export interface Comparison2DAreaBox {
  areaId: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  totalCount: number;
  changedCount: number;
}

export type Comparison2DEdgeStatus = ArchitectureStatus | 'context';

export interface Comparison2DEdge {
  id: string;
  sourceId: string;
  targetId: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  status: Comparison2DEdgeStatus;
  uncertain: boolean;
  label: string;
}

export interface Comparison2DLayout {
  areas: Comparison2DAreaBox[];
  nodes: Comparison2DNode[];
  edges: Comparison2DEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
  counts: {
    totalNodes: number;
    totalChanged: number;
    visibleNodes: number;
    hiddenUnchanged: number;
    omittedNodes: number;
    edgeCount: number;
    edgeDeltaAvailable: boolean;
  };
}

function areaTitle(areaId: string): string {
  const parts = areaId.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : areaId;
}

export function buildComparison2DLayout(params: {
  model: ComparisonGraphModel;
  architectureData?: ArchitectureComparison | null;
  showUnchanged?: boolean;
  selectedNodeId?: string | null;
  searchQuery?: string;
}): Comparison2DLayout {
  const {
    model,
    architectureData = null,
    showUnchanged = false,
    selectedNodeId = null,
    searchQuery = '',
  } = params;

  const { snapshot, nodeStatusMap, entryByNodeId, matchingIds, filterActive } = model;
  const normQuery = searchQuery.trim().toLowerCase().replace(/\\/g, '/');

  const changedIds = new Set<string>();
  const neighborIds = new Set<string>();
  for (const node of snapshot.nodes) {
    const st = nodeStatusMap.get(node.id) ?? 'unchanged';
    if (st !== 'unchanged') {
      changedIds.add(node.id);
    }
  }

  for (const edge of snapshot.edges) {
    if (changedIds.has(edge.source_file_id)) {
      neighborIds.add(edge.target_file_id);
    }
    if (changedIds.has(edge.target_file_id)) {
      neighborIds.add(edge.source_file_id);
    }
  }

  // Determine candidate visible nodes with deterministic priority:
  // 1) matching/changed nodes (plus selectedNodeId if set)
  // 2) 1-hop context neighbors when showUnchanged
  // 3) remaining unchanged nodes when showUnchanged
  const candidates: FileNode[] = [];
  let hiddenUnchanged = 0;

  for (const node of snapshot.nodes) {
    const st = nodeStatusMap.get(node.id) ?? 'unchanged';
    const isChanged = st !== 'unchanged';
    const isSelected = node.id === selectedNodeId;
    const matchesSearch =
      !normQuery ||
      node.relative_path.toLowerCase().includes(normQuery) ||
      node.filename.toLowerCase().includes(normQuery);

    if (!matchesSearch && !isSelected) continue;

    if (filterActive) {
      if (matchingIds.has(node.id) || isSelected) {
        candidates.push(node);
      } else if (!isChanged) {
        hiddenUnchanged += 1;
      }
      continue;
    }

    if (isChanged || isSelected || showUnchanged) {
      candidates.push(node);
    } else {
      hiddenUnchanged += 1;
    }
  }

  candidates.sort((a, b) => {
    const aChanged = (nodeStatusMap.get(a.id) ?? 'unchanged') !== 'unchanged' ? 1 : 0;
    const bChanged = (nodeStatusMap.get(b.id) ?? 'unchanged') !== 'unchanged' ? 1 : 0;
    if (aChanged !== bChanged) return bChanged - aChanged;
    const aNeighbor = neighborIds.has(a.id) ? 1 : 0;
    const bNeighbor = neighborIds.has(b.id) ? 1 : 0;
    if (aNeighbor !== bNeighbor) return bNeighbor - aNeighbor;
    return a.relative_path.localeCompare(b.relative_path);
  });

  const omittedNodes = Math.max(0, candidates.length - MAX_2D_COMPARISON_NODES);
  const visibleFileNodes = candidates.slice(0, MAX_2D_COMPARISON_NODES);
  const labels = computeDisambiguatedLabels(visibleFileNodes);

  // Group into deterministic repository areas
  const byArea = new Map<string, FileNode[]>();
  for (const node of visibleFileNodes) {
    const areaId = getAreaIdForPath(node.relative_path);
    const list = byArea.get(areaId) ?? [];
    list.push(node);
    byArea.set(areaId, list);
  }

  const areaEntries = Array.from(byArea.entries()).map(([areaId, list]) => {
    list.sort((a, b) => {
      const aChanged = (nodeStatusMap.get(a.id) ?? 'unchanged') !== 'unchanged' ? 1 : 0;
      const bChanged = (nodeStatusMap.get(b.id) ?? 'unchanged') !== 'unchanged' ? 1 : 0;
      if (aChanged !== bChanged) return bChanged - aChanged;
      return a.relative_path.localeCompare(b.relative_path);
    });
    const changedCount = list.filter(
      (n) => (nodeStatusMap.get(n.id) ?? 'unchanged') !== 'unchanged'
    ).length;
    return { areaId, nodes: list, changedCount };
  });

  areaEntries.sort((a, b) => {
    if (a.changedCount !== b.changedCount) return b.changedCount - a.changedCount;
    return a.areaId.localeCompare(b.areaId);
  });

  const CARD_W = 172;
  const CARD_H = 38;
  const CARD_GAP = 10;
  const AREA_PAD_X = 14;
  const AREA_HEADER_H = 30;
  const AREA_PAD_BOTTOM = 14;
  const AREA_GAP_X = 28;
  const AREA_GAP_Y = 26;

  const gridCols = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(areaEntries.length))));
  const areaBoxes: Comparison2DAreaBox[] = [];
  const laidOutNodes: Comparison2DNode[] = [];
  const nodeById = new Map<string, Comparison2DNode>();
  const nodeByPath = new Map<string, Comparison2DNode>();

  // Precompute dimensions of each area box
  const sizedAreas = areaEntries.map((entry) => {
    const innerCols = entry.nodes.length >= 6 ? 2 : 1;
    const innerRows = Math.ceil(entry.nodes.length / innerCols);
    const width = AREA_PAD_X * 2 + innerCols * CARD_W + (innerCols - 1) * CARD_GAP;
    const height = AREA_HEADER_H + innerRows * CARD_H + (innerRows - 1) * CARD_GAP + AREA_PAD_BOTTOM;
    return { ...entry, innerCols, width, height };
  });

  // Pack rows of areas cleanly
  let curY = 24;
  for (let i = 0; i < sizedAreas.length; i += gridCols) {
    const rowSlice = sizedAreas.slice(i, i + gridCols);
    let curX = 24;
    let rowMaxH = 0;
    for (const area of rowSlice) {
      const ax = curX;
      const ay = curY;
      areaBoxes.push({
        areaId: area.areaId,
        title: areaTitle(area.areaId),
        x: ax,
        y: ay,
        width: area.width,
        height: area.height,
        totalCount: area.nodes.length,
        changedCount: area.changedCount,
      });

      area.nodes.forEach((n, idx) => {
        const col = idx % area.innerCols;
        const row = Math.floor(idx / area.innerCols);
        const nx = ax + AREA_PAD_X + col * (CARD_W + CARD_GAP);
        const ny = ay + AREA_HEADER_H + row * (CARD_H + CARD_GAP);
        const laid: Comparison2DNode = {
          id: n.id,
          node: n,
          label: labels.get(n.id) ?? n.filename,
          relativePath: n.relative_path,
          areaId: area.areaId,
          status: nodeStatusMap.get(n.id) ?? 'unchanged',
          entry: entryByNodeId.get(n.id) ?? null,
          x: nx,
          y: ny,
          width: CARD_W,
          height: CARD_H,
          isSelected: n.id === selectedNodeId,
        };
        laidOutNodes.push(laid);
        nodeById.set(n.id, laid);
        nodeByPath.set(n.relative_path, laid);
        const entry = laid.entry;
        if (entry?.old_path) {
          nodeByPath.set(entry.old_path, laid);
        }
      });

      curX += area.width + AREA_GAP_X;
      rowMaxH = Math.max(rowMaxH, area.height);
    }
    curY += rowMaxH + AREA_GAP_Y;
  }

  // Canonical edges
  const laidOutEdges: Comparison2DEdge[] = [];
  const edgeDeltaAvailable = Boolean(architectureData);
  if (architectureData?.delta) {
    const fileById = new Map<number, { base: string | null; target: string | null }>();
    for (const f of architectureData.delta.files) {
      fileById.set(f.id, { base: f.base_path, target: f.target_path });
    }
    const resolveNode = (fileId: number) => {
      const f = fileById.get(fileId);
      if (!f) return undefined;
      return (
        (f.target ? nodeByPath.get(f.target) ?? nodeById.get(f.target) : undefined) ??
        (f.base ? nodeByPath.get(f.base) ?? nodeById.get(f.base) : undefined)
      );
    };
    for (const rel of architectureData.delta.relationships) {
      if (laidOutEdges.length >= MAX_2D_COMPARISON_EDGES) break;
      if (rel.status === 'unchanged' && !showUnchanged) continue;
      const src = resolveNode(rel.source);
      const tgt = resolveNode(rel.target);
      if (!src || !tgt || src.id === tgt.id) continue;
      laidOutEdges.push({
        id: `arch:${rel.id}`,
        sourceId: src.id,
        targetId: tgt.id,
        sourceX: src.x + src.width / 2,
        sourceY: src.y + src.height / 2,
        targetX: tgt.x + tgt.width / 2,
        targetY: tgt.y + tgt.height / 2,
        status: rel.status,
        uncertain: Boolean(rel.uncertain),
        label: `${src.label} → ${tgt.label}`,
      });
    }
  } else {
    for (const e of snapshot.edges) {
      if (laidOutEdges.length >= MAX_2D_COMPARISON_EDGES) break;
      const src = nodeById.get(e.source_file_id);
      const tgt = nodeById.get(e.target_file_id);
      if (!src || !tgt || src.id === tgt.id) continue;
      laidOutEdges.push({
        id: e.id,
        sourceId: src.id,
        targetId: tgt.id,
        sourceX: src.x + src.width / 2,
        sourceY: src.y + src.height / 2,
        targetX: tgt.x + tgt.width / 2,
        targetY: tgt.y + tgt.height / 2,
        status: 'context',
        uncertain: false,
        label: `${src.label} → ${tgt.label}`,
      });
    }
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
      visibleNodes: laidOutNodes.length,
      hiddenUnchanged,
      omittedNodes,
      edgeCount: laidOutEdges.length,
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
  worldY: number
): { kind: 'node'; node: Comparison2DNode } | { kind: 'edge'; edge: Comparison2DEdge } | null {
  for (let i = layout.nodes.length - 1; i >= 0; i--) {
    const n = layout.nodes[i];
    if (
      worldX >= n.x &&
      worldX <= n.x + n.width &&
      worldY >= n.y &&
      worldY <= n.y + n.height
    ) {
      return { kind: 'node', node: n };
    }
  }
  let bestEdge: Comparison2DEdge | null = null;
  let bestDist = 7;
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
