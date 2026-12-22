import type { DependencyEdge, FileNode, GraphSnapshot } from '../../types/graph';
import type { DerivedRepositoryStructure } from '../../utils/repositoryAreas';
import { matchesLanguageFilter, type LanguageFilterType } from '../../utils/languageFilter';
import {
  placeAreaHubs,
  placeSatellitesAroundHub,
} from '../../utils/areaHubTopology';
import { disambiguateAreaTitles } from '../../utils/viewport2DMath';
import { intersectShapeBoundary } from '../../utils/comparison2DLayout';
import { computeDisambiguatedLabels } from '../../utils/pathDisambiguation';
import type { LinkLedger, LinkVisibility } from '../../utils/graphPresentation';

export interface OverviewHub {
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

export interface OverviewFileNode {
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

export interface OverviewEdge {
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

export interface Normal2DOverviewModel {
  hubs: OverviewHub[];
  nodes: OverviewFileNode[];
  edges: OverviewEdge[];
  totalAreaCount: number;
  eligibleFileCount: number;
  /** Bounds across all hubs and file nodes */
  bounds: { minX: number; maxX: number; minY: number; maxY: number; width: number; height: number };
}

/**
 * Pure model builder for the 2D Area map.
 * Contract:
 * - `compact`: models area hubs and aggregate area-to-area edges only (0 file marks).
 * - `detailed`: models every eligible file in every displayed area (focused area + direct
 *   neighbor hubs when focused, or all areas when unfocused), plus membership spokes and
 *   all real file-to-file dependency edges between modeled files.
 */
export function buildNormal2DOverviewModel(params: {
  snapshot: GraphSnapshot;
  structure: DerivedRepositoryStructure;
  focusedAreaId: string | null;
  nodeAppearance: 'compact' | 'detailed';
  languageFilter: LanguageFilterType;
}): Normal2DOverviewModel {
  const { snapshot, structure, focusedAreaId, nodeAppearance, languageFilter } = params;
  const allAreas = structure.areas.filter((a) => a.nodes.length > 0);
  const validFocusedAreaId =
    focusedAreaId && structure.areaMap.has(focusedAreaId) ? focusedAreaId : null;
  const titles = disambiguateAreaTitles(allAreas.map((a) => a.id));

  const neighborAreaIds = new Set<string>();
  if (validFocusedAreaId) {
    for (const ae of structure.areaEdges) {
      if (ae.sourceAreaId === validFocusedAreaId) neighborAreaIds.add(ae.targetAreaId);
      if (ae.targetAreaId === validFocusedAreaId) neighborAreaIds.add(ae.sourceAreaId);
    }
  }

  const displayedAreas = validFocusedAreaId
    ? allAreas.filter((a) => a.id === validFocusedAreaId || neighborAreaIds.has(a.id))
    : allAreas;

  const visibleFilesByArea = new Map<string, FileNode[]>();
  let eligibleFileCount = 0;

  for (const area of displayedAreas) {
    const eligible = area.nodes
      .filter((n) => matchesLanguageFilter(n, languageFilter))
      .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
    eligibleFileCount += eligible.length;
    if (nodeAppearance === 'compact') {
      visibleFilesByArea.set(area.id, []);
    } else {
      visibleFilesByArea.set(area.id, eligible);
    }
  }

  const { hubs: placedHubs } = placeAreaHubs({
    areas: displayedAreas.map((a) => ({
      areaId: a.id,
      totalCount: a.fileCount,
      visibleFileCount: (visibleFilesByArea.get(a.id) ?? []).length,
      isFocused: a.id === validFocusedAreaId,
    })),
    edges: structure.areaEdges.map((ae) => ({
      sourceAreaId: ae.sourceAreaId,
      targetAreaId: ae.targetAreaId,
      weight: ae.edgeCount,
    })),
    viewportAspect: 1.35,
  });

  const hubs: OverviewHub[] = [];
  const hubByAreaId = new Map<string, OverviewHub>();
  const areaMap = structure.areaMap;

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
      collapsedCount: Math.max(0, area.fileCount - ph.visibleFileCount),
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
  const compactR = 9;
  const detW = 128;
  const detH = 32;

  for (const ph of placedHubs) {
    const files = visibleFilesByArea.get(ph.areaId) ?? [];
    if (files.length === 0) continue;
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
        width: detW,
        height: detH,
      };
      nodes.push(placed);
      nodeById.set(placed.id, placed);

      const sPt = intersectShapeBoundary(ph.cx, ph.cy, placed.cx, placed.cy, {
        kind: 'circle',
        radius: ph.radius,
      });
      const ePt = intersectShapeBoundary(placed.cx, placed.cy, ph.cx, ph.cy, {
        kind: 'rect',
        width: placed.width,
        height: placed.height,
      });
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
    structure.areaEdges.map((ae) => `${ae.sourceAreaId}->${ae.targetAreaId}`)
  );
  for (const ae of structure.areaEdges) {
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

  // In Detailed mode, include all actual file-to-file dependency edges between modeled files.
  if (nodeAppearance === 'detailed') {
    const seenEdges = new Set<string>();
    const filePairKeys = new Set<string>();
    for (const e of snapshot.edges) {
      if (nodeById.has(e.source_file_id) && nodeById.has(e.target_file_id)) {
        filePairKeys.add(`${e.source_file_id}->${e.target_file_id}`);
      }
    }
    for (const e of snapshot.edges) {
      if (seenEdges.has(e.id)) continue;
      const srcNode = nodeById.get(e.source_file_id);
      const tgtNode = nodeById.get(e.target_file_id);
      if (!srcNode || !tgtNode || srcNode.id === tgtNode.id) continue;
      seenEdges.add(e.id);
      const sPt = intersectShapeBoundary(srcNode.cx, srcNode.cy, tgtNode.cx, tgtNode.cy, {
        kind: 'rect',
        width: srcNode.width,
        height: srcNode.height,
      });
      const ePt = intersectShapeBoundary(tgtNode.cx, tgtNode.cy, srcNode.cx, srcNode.cy, {
        kind: 'rect',
        width: tgtNode.width,
        height: tgtNode.height,
      });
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
        isBidirectional: filePairKeys.has(`${e.target_file_id}->${e.source_file_id}`),
        rawEdge: e,
      });
    }
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const h of hubs) {
    minX = Math.min(minX, h.cx - h.radius - 48);
    maxX = Math.max(maxX, h.cx + h.radius + 48);
    minY = Math.min(minY, h.cy - h.radius - 20);
    maxY = Math.max(maxY, h.cy + h.radius + 36);
  }
  for (const n of nodes) {
    minX = Math.min(minX, n.cx - n.width / 2 - 12);
    maxX = Math.max(maxX, n.cx + n.width / 2 + 12);
    minY = Math.min(minY, n.cy - n.height / 2 - 12);
    maxY = Math.max(maxY, n.cy + n.height / 2 + 18);
  }
  if (!Number.isFinite(minX)) {
    minX = -200;
    maxX = 200;
    minY = -150;
    maxY = 150;
  }

  return {
    hubs,
    nodes,
    edges,
    totalAreaCount: allAreas.length,
    eligibleFileCount,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    },
  };
}

/**
 * Computes the LinkLedger for the 2D Area map so Compact and Detailed modes
 * report truthful represented/deferred/omitted counts.
 */
export function computeAreaMapLedger(params: {
  edges: readonly OverviewEdge[];
  visibleEdges: readonly OverviewEdge[];
  nodeAppearance: 'compact' | 'detailed';
  linksPolicy: LinkVisibility;
}): LinkLedger {
  const { edges, visibleEdges, nodeAppearance } = params;
  const semanticEdges = edges.filter((e) =>
    nodeAppearance === 'compact' ? e.kind === 'area_aggregate' : e.kind === 'file'
  );
  const visibleSemantic = visibleEdges.filter((e) =>
    nodeAppearance === 'compact' ? e.kind === 'area_aggregate' : e.kind === 'file'
  );
  const represented = visibleSemantic.length;
  const eligible = semanticEdges.length;
  const aggregate = nodeAppearance === 'compact' ? represented : 0;
  const individual = nodeAppearance === 'detailed' ? represented : 0;
  return {
    eligible,
    individual,
    aggregate,
    represented,
    deferred: Math.max(0, eligible - represented),
    omitted: 0,
  };
}
