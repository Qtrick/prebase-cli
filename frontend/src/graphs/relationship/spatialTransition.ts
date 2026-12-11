import type { FileNode, GraphSnapshot } from '../../types/graph';
import type { DerivedRepositoryStructure } from '../../utils/repositoryAreas';
import { deriveFocusedRelationshipGraph } from './deriveRelationshipGraph';
import {
  computeFocusedNetworkSeed,
  FocusedNetworkLayoutPreset,
} from './focusedNetworkPhysics';
import { getReservedHalfExtents } from './relationshipGeometry';
import {
  computeRelationshipLayout,
  selectEffectiveArrangement,
} from './relationshipLayout';
import type {
  RelationshipArrangement,
  RelationshipFocus,
  RelationshipNodeAppearance,
} from './relationshipTypes';
import { frameFocusReadable, HUD_SAFE_TOP_INSET, type Viewport2D } from './relationshipViewport';

export type SpatialMorphDirection = '3d-to-2d' | '2d-to-3d';

export interface SpatialSourceMark {
  id: string;
  kind: 'file' | 'area';
  screenX: number;
  screenY: number;
  radius: number;
  alpha: number;
  color?: string;
  label?: string;
  isFocus?: boolean;
  cardWidth?: number;
  cardHeight?: number;
}

export interface SpatialSourceFrame {
  revisionKey: string;
  frameGeneration: number;
  stageWidth: number;
  stageHeight: number;
  marksById: Map<string, SpatialSourceMark>;
}

export interface SpatialActivationIntent {
  target:
    | { kind: 'file'; node: FileNode }
    | { kind: 'area'; areaId: string; areaName: string };
  sourceFrame: SpatialSourceFrame;
}

export interface SpatialTargetMark {
  id: string;
  kind: 'file' | 'area';
  label: string;
  targetX: number;
  targetY: number;
  targetRadius: number;
  isFocus: boolean;
  color: string;
}

export interface SpatialTargetEdge {
  sourceId: string;
  targetId: string;
}

export interface SpatialMorphPlan {
  focusKey: string;
  focusId: string;
  arrangement: RelationshipArrangement;
  viewport: Viewport2D;
  marks: SpatialTargetMark[];
  edges: SpatialTargetEdge[];
  stageWidth: number;
  stageHeight: number;
}

/**
 * Computes the deterministic 2D target screen coordinates for a drill-down
 * intent so the spatial morph lands within <= 1px of the mounted 2D frame.
 */
export function buildSpatialMorphPlan(
  intent: SpatialActivationIntent,
  snapshot: GraphSnapshot,
  repoStructure: DerivedRepositoryStructure | null,
  preset: FocusedNetworkLayoutPreset,
  appearance: RelationshipNodeAppearance
): SpatialMorphPlan | null {
  const { stageWidth, stageHeight } = intent.sourceFrame;
  if (stageWidth <= 0 || stageHeight <= 0) return null;

  const focus: RelationshipFocus =
    intent.target.kind === 'file'
      ? { kind: 'file', nodeId: intent.target.node.id }
      : { kind: 'area', areaId: intent.target.areaId };

  const graphData = deriveFocusedRelationshipGraph(snapshot, focus, repoStructure, {
    depth: 1,
    direction: 'both',
    maxNodes: 120,
    maxEdges: 240,
  });

  if (!graphData.focusNode && !graphData.focusArea) return null;

  const arrangement = selectEffectiveArrangement(graphData, {
    width: stageWidth,
    height: stageHeight,
  });

  const focusId =
    graphData.focusNode?.id ??
    (graphData.focusArea ? `__area_focus__:${graphData.focusArea.id}` : '');
  const focusKey =
    intent.target.kind === 'file'
      ? `file:${intent.target.node.id}`
      : `area:${intent.target.areaId}`;

  const marks: SpatialTargetMark[] = [];
  const edges: SpatialTargetEdge[] = graphData.edges.map((e) => ({
    sourceId: e.edge.source_file_id,
    targetId: e.edge.target_file_id,
  }));

  let viewport: Viewport2D;

  if (arrangement === 'network') {
    const sim = computeFocusedNetworkSeed(graphData, preset);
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
    const bounds =
      sim.nodes.length > 0 || sim.hasAreaAnchor
        ? {
            minX,
            maxX,
            minY,
            maxY,
            width: maxX - minX,
            height: maxY - minY,
            centerX: (minX + maxX) / 2,
            centerY: (minY + maxY) / 2,
          }
        : { minX: -200, maxX: 200, minY: -150, maxY: 150, width: 400, height: 300, centerX: 0, centerY: 0 };

    viewport = frameFocusReadable(bounds, { x: sim.rootX, y: sim.rootY }, stageWidth, stageHeight, HUD_SAFE_TOP_INSET);

    if (graphData.focusKind === 'area' && graphData.focusArea) {
      marks.push({
        id: graphData.focusArea.id,
        kind: 'area',
        label: graphData.focusArea.name,
        targetX: viewport.panX + sim.rootX * viewport.zoom,
        targetY: viewport.panY + sim.rootY * viewport.zoom,
        targetRadius: 22 * viewport.zoom,
        isFocus: true,
        color: '#2dd4bf',
      });
    }

    for (const n of sim.nodes) {
      marks.push({
        id: n.id,
        kind: 'file',
        label: n.node.filename,
        targetX: viewport.panX + n.x * viewport.zoom,
        targetY: viewport.panY + n.y * viewport.zoom,
        targetRadius: (appearance === 'detailed' ? 18 : n.radius) * viewport.zoom,
        isFocus: n.isFocus,
        color: n.isFocus ? '#2dd4bf' : n.role.startsWith('dependent') ? '#38bdf8' : '#2dd4bf',
      });
    }
  } else {
    const layout = computeRelationshipLayout(graphData, { width: stageWidth, height: stageHeight });
    const fNode = layout.nodes.find((n) => n.isFocus);
    viewport = frameFocusReadable(
      layout.bounds,
      fNode ? { x: fNode.x, y: fNode.y } : { x: 0, y: 0 },
      stageWidth,
      stageHeight,
      HUD_SAFE_TOP_INSET
    );

    if (graphData.focusKind === 'area' && graphData.focusArea) {
      marks.push({
        id: graphData.focusArea.id,
        kind: 'area',
        label: graphData.focusArea.name,
        targetX: viewport.panX,
        targetY: viewport.panY,
        targetRadius: 20 * viewport.zoom,
        isFocus: true,
        color: '#2dd4bf',
      });
    }

    for (const n of layout.nodes) {
      marks.push({
        id: n.id,
        kind: 'file',
        label: n.node.filename,
        targetX: viewport.panX + n.x * viewport.zoom,
        targetY: viewport.panY + n.y * viewport.zoom,
        targetRadius: (n.isFocus ? 18 : 11) * viewport.zoom,
        isFocus: n.isFocus,
        color: n.isFocus ? '#2dd4bf' : n.role.startsWith('dependent') ? '#38bdf8' : '#2dd4bf',
      });
    }
  }

  return {
    focusKey,
    focusId,
    arrangement,
    viewport,
    marks,
    edges,
    stageWidth,
    stageHeight,
  };
}
