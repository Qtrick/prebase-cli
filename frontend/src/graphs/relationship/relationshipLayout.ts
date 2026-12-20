import { orderLaneSlots } from './laneOrdering';
import { DependencyEdge, FileNode, RelationshipKind } from '../../types/graph';
import {
  DENSE_CARD_FOCUS_H,
  DENSE_CARD_FOCUS_W,
  DENSE_CARD_NEIGHBOR_H,
  DENSE_CARD_NEIGHBOR_W,
} from './relationshipGeometry';
import {
  RelationshipArrangement,
  RelationshipGraphData,
  RelationshipRole,
} from './relationshipTypes';

export interface LayoutPort {
  x: number;
  y: number;
}

export interface LayoutNode {
  id: string;
  role: RelationshipRole;
  x: number; // center x
  y: number; // center y
  width: number;
  height: number;
  node: FileNode;
  isFocus: boolean;
  columnIndex: number;
  rowIndex: number;
  laneIndex?: number;
  laneCount?: number;
  inPort: LayoutPort;
  outPort: LayoutPort;
}

export interface LayoutEdge {
  id: string;
  sourceId: string;
  targetId: string;
  edge: DependencyEdge;
  startX: number;
  startY: number;
  cp1X: number;
  cp1Y: number;
  cp2X: number;
  cp2Y: number;
  endX: number;
  endY: number;
  arrowAngle: number;
  isMutual: boolean;
  isSelfLoop: boolean;
  relationshipKind: RelationshipKind;
}

export interface LayoutBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

export interface LayoutColumnHeader {
  role: RelationshipRole;
  columnIndex: number;
  title: string;
  subtitle: string;
  x: number;
  y: number;
  width: number;
  height: number;
  omittedCount: number;
  totalCount: number;
  laneCount?: number;
}

export interface RelationshipLayoutResult {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  bounds: LayoutBounds;
  headers: LayoutColumnHeader[];
  isVertical: boolean;
}

const FOCUS_WIDTH = DENSE_CARD_FOCUS_W;
const FOCUS_HEIGHT = DENSE_CARD_FOCUS_H;
const NEIGHBOR_WIDTH = DENSE_CARD_NEIGHBOR_W;
const NEIGHBOR_HEIGHT = DENSE_CARD_NEIGHBOR_H;
const COL_SPACING = 300;
const ROW_GAP = 14;
const LANE_GAP = 24;
const BAND_GUTTER = 68;
const HEADER_OFFSET_Y = 52;
const TARGET_READABLE_ZOOM = 0.85;

function computeMaxRowsPerLane(viewportHeight: number): number {
  const effectiveH = viewportHeight > 0 ? viewportHeight : 800;
  const usableWorldH = Math.max(360, (effectiveH - 140) / TARGET_READABLE_ZOOM);
  return Math.max(5, Math.min(12, Math.floor((usableWorldH + ROW_GAP) / (NEIGHBOR_HEIGHT + ROW_GAP))));
}

function computeLaneCount(count: number, maxRowsPerLane: number): number {
  if (count <= maxRowsPerLane) return 1;
  return Math.min(6, Math.max(1, Math.ceil(count / maxRowsPerLane)));
}

export function computeRelationshipLayout(
  graphData: RelationshipGraphData,
  viewport: { width: number; height: number }
): RelationshipLayoutResult {
  const isVertical = viewport.width > 0 && viewport.width < 640;

  if ((!graphData.focusNode && !graphData.focusArea) || graphData.nodes.length === 0) {
    return {
      nodes: [],
      edges: [],
      bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0, centerX: 0, centerY: 0 },
      headers: [],
      isVertical,
    };
  }

  const layoutNodes: LayoutNode[] = [];
  const nodesById = new Map<string, LayoutNode>();
  const headers: LayoutColumnHeader[] = [];

  if (!isVertical) {
    // -------------------------------------------------------------------------
    // ADAPTIVE HORIZONTAL BANDS (Dependents -> Focus -> Dependencies)
    // Preserves classic single-lane column spacing when all bands fit cleanly,
    // and packs dense bands into balanced multi-lane banks outward from focus.
    // -------------------------------------------------------------------------
    const effectiveColSpacing =
      viewport.width >= 1600
        ? Math.min(460, Math.round(COL_SPACING * (viewport.width / 1300)))
        : COL_SPACING;
    const maxRowsPerLane = computeMaxRowsPerLane(viewport.height);
    const anyMultiLane = graphData.columns.some(
      (col) => col.role !== 'focus' && computeLaneCount(col.nodes.length, maxRowsPerLane) > 1
    );

    const placeHorizontalBand = (
      col: (typeof graphData.columns)[number],
      bankRightEdgeX: number | null,
      bankLeftEdgeX: number | null
    ): { minX: number; maxX: number } => {
      const count = col.nodes.length;
      const isFocusCol = col.role === 'focus';
      const isCenterMemberCol = col.role === 'area-member';
      const cardWidth = isFocusCol ? FOCUS_WIDTH : NEIGHBOR_WIDTH;
      const cardHeight = isFocusCol ? FOCUS_HEIGHT : NEIGHBOR_HEIGHT;

      if (isFocusCol) {
        const colX = 0;
        const totalHeight = count > 0 ? count * cardHeight + (count - 1) * ROW_GAP : cardHeight;
        const startY = -totalHeight / 2 + cardHeight / 2;
        col.nodes.forEach((relNode, rIdx) => {
          const y = startY + rIdx * (cardHeight + ROW_GAP);
          const lNode: LayoutNode = {
            id: relNode.node.id,
            role: relNode.role,
            x: colX,
            y,
            width: cardWidth,
            height: cardHeight,
            node: relNode.node,
            isFocus: true,
            columnIndex: col.columnIndex,
            rowIndex: rIdx,
            laneIndex: 0,
            laneCount: 1,
            inPort: { x: colX - cardWidth / 2, y },
            outPort: { x: colX + cardWidth / 2, y },
          };
          layoutNodes.push(lNode);
          nodesById.set(lNode.id, lNode);
        });
        const headerH = col.omittedCount > 0 ? 54 : 40;
        const topY = count > 0 ? startY - cardHeight / 2 - HEADER_OFFSET_Y : -HEADER_OFFSET_Y;
        headers.push({
          role: col.role,
          columnIndex: col.columnIndex,
          title: col.title,
          subtitle: col.subtitle,
          x: colX,
          y: topY,
          width: cardWidth,
          height: headerH,
          omittedCount: col.omittedCount,
          totalCount: col.totalCount,
          laneCount: 1,
        });
        return { minX: -cardWidth / 2, maxX: cardWidth / 2 };
      }

      const laneCount = computeLaneCount(count, maxRowsPerLane);
      const laneStep = cardWidth + LANE_GAP;
      const bankWidth = laneCount * cardWidth + (laneCount - 1) * LANE_GAP;

      let bankMinX: number;
      let bankMaxX: number;
      if (isCenterMemberCol) {
        bankMinX = -bankWidth / 2;
        bankMaxX = bankWidth / 2;
      } else if (!anyMultiLane) {
        const centerX = col.columnIndex * effectiveColSpacing;
        bankMinX = centerX - bankWidth / 2;
        bankMaxX = centerX + bankWidth / 2;
      } else if (col.columnIndex < 0) {
        bankMaxX = bankRightEdgeX ?? -FOCUS_WIDTH / 2 - BAND_GUTTER;
        bankMinX = bankMaxX - bankWidth;
      } else {
        bankMinX = bankLeftEdgeX ?? FOCUS_WIDTH / 2 + BAND_GUTTER;
        bankMaxX = bankMinX + bankWidth;
      }

      const baseRows = laneCount > 0 ? Math.floor(count / laneCount) : 0;
      const extraRows = laneCount > 0 ? count % laneCount : 0;
      let nodeOffset = 0;
      let maxLaneHeight = cardHeight;
      let minTopNodeY = 0;

      for (let laneIdx = 0; laneIdx < laneCount; laneIdx++) {
        const rowsInLane = baseRows + (laneIdx < extraRows ? 1 : 0);
        // For dependents (left side), fill innermost lane (closest to focus) first
        const visualLaneFromLeft =
          col.columnIndex < 0 ? laneCount - 1 - laneIdx : laneIdx;
        const laneX = bankMinX + cardWidth / 2 + visualLaneFromLeft * laneStep;
        const totalHeight =
          rowsInLane > 0 ? rowsInLane * cardHeight + (rowsInLane - 1) * ROW_GAP : cardHeight;
        const startY = -totalHeight / 2 + cardHeight / 2;
        if (rowsInLane > 0) {
          maxLaneHeight = Math.max(maxLaneHeight, totalHeight);
          minTopNodeY = Math.min(minTopNodeY, startY - cardHeight / 2);
        }

        for (let rIdx = 0; rIdx < rowsInLane; rIdx++) {
          const relNode = col.nodes[nodeOffset++];
          const y = startY + rIdx * (cardHeight + ROW_GAP);
          const lNode: LayoutNode = {
            id: relNode.node.id,
            role: relNode.role,
            x: laneX,
            y,
            width: cardWidth,
            height: cardHeight,
            node: relNode.node,
            isFocus: false,
            columnIndex: col.columnIndex,
            rowIndex: rIdx,
            laneIndex: laneIdx,
            laneCount,
            inPort: { x: laneX - cardWidth / 2, y },
            outPort: { x: laneX + cardWidth / 2, y },
          };
          layoutNodes.push(lNode);
          nodesById.set(lNode.id, lNode);
        }
      }

      const headerH = col.omittedCount > 0 ? 54 : 40;
      const topY = count > 0 ? minTopNodeY - HEADER_OFFSET_Y : -HEADER_OFFSET_Y;
      headers.push({
        role: col.role,
        columnIndex: col.columnIndex,
        title: col.title,
        subtitle: laneCount > 1 ? `${col.subtitle} · ${laneCount} lanes` : col.subtitle,
        x: (bankMinX + bankMaxX) / 2,
        y: topY,
        width: Math.max(cardWidth, bankWidth),
        height: headerH,
        omittedCount: col.omittedCount,
        totalCount: col.totalCount,
        laneCount,
      });

      return { minX: bankMinX, maxX: bankMaxX };
    };

    const centerCol = graphData.columns.find((c) => c.columnIndex === 0);
    const centerExtent = centerCol
      ? placeHorizontalBand(centerCol, null, null)
      : { minX: -FOCUS_WIDTH / 2, maxX: FOCUS_WIDTH / 2 };

    const leftCols = graphData.columns
      .filter((c) => c.columnIndex < 0)
      .sort((a, b) => b.columnIndex - a.columnIndex); // -1 before -2
    let leftCursor = centerExtent.minX - BAND_GUTTER;
    for (const col of leftCols) {
      const extent = placeHorizontalBand(col, leftCursor, null);
      leftCursor = extent.minX - BAND_GUTTER;
    }

    const rightCols = graphData.columns
      .filter((c) => c.columnIndex > 0)
      .sort((a, b) => a.columnIndex - b.columnIndex); // 1 before 2
    let rightCursor = centerExtent.maxX + BAND_GUTTER;
    for (const col of rightCols) {
      const extent = placeHorizontalBand(col, null, rightCursor);
      rightCursor = extent.maxX + BAND_GUTTER;
    }
  } else {
    // -------------------------------------------------------------------------
    // COMPACT VERTICAL FALLBACK GRID (Dependents (top) -> Focus (mid) -> Dependencies (bot))
    // Wraps dense bands into bounded multi-column grids instead of one wide row.
    // -------------------------------------------------------------------------
    const HORIZONTAL_GAP = 14;
    const BAND_GAP_Y = 78;
    const usableW = Math.max(260, (viewport.width > 0 ? viewport.width : 480) - 48);
    const maxColsPerRow = Math.max(
      1,
      Math.min(3, Math.floor((usableW + HORIZONTAL_GAP) / (NEIGHBOR_WIDTH + HORIZONTAL_GAP)))
    );
    const anyMultiRow = graphData.columns.some(
      (col) => col.role !== 'focus' && col.nodes.length > maxColsPerRow
    );

    const placeVerticalBand = (
      col: (typeof graphData.columns)[number],
      anchorY: number,
      growUpward: boolean
    ): { minY: number; maxY: number } => {
      const count = col.nodes.length;
      const isFocusCol = col.role === 'focus';
      const cardWidth = isFocusCol ? FOCUS_WIDTH : NEIGHBOR_WIDTH;
      const cardHeight = isFocusCol ? FOCUS_HEIGHT : NEIGHBOR_HEIGHT;
      const cols = isFocusCol ? 1 : Math.min(maxColsPerRow, Math.max(1, count));
      const rows = count > 0 ? Math.ceil(count / cols) : 1;
      const totalGridH = rows * cardHeight + (rows - 1) * ROW_GAP;

      const gridTopY = isFocusCol
        ? -cardHeight / 2
        : !anyMultiRow
          ? col.columnIndex * 180 - cardHeight / 2
          : growUpward
            ? anchorY - totalGridH
            : anchorY;

      let maxRowW = cardWidth;
      for (let r = 0; r < rows; r++) {
        const startIdx = r * cols;
        const rowCount = Math.min(cols, Math.max(0, count - startIdx));
        const rowW =
          rowCount > 0 ? rowCount * cardWidth + (rowCount - 1) * HORIZONTAL_GAP : cardWidth;
        maxRowW = Math.max(maxRowW, rowW);
        const startX = -rowW / 2 + cardWidth / 2;
        const y = gridTopY + cardHeight / 2 + r * (cardHeight + ROW_GAP);

        for (let c = 0; c < rowCount; c++) {
          const relNode = col.nodes[startIdx + c];
          const x = startX + c * (cardWidth + HORIZONTAL_GAP);
          const lNode: LayoutNode = {
            id: relNode.node.id,
            role: relNode.role,
            x,
            y,
            width: cardWidth,
            height: cardHeight,
            node: relNode.node,
            isFocus: isFocusCol,
            columnIndex: col.columnIndex,
            rowIndex: r,
            laneIndex: c,
            laneCount: cols,
            inPort: { x, y: y - cardHeight / 2 },
            outPort: { x, y: y + cardHeight / 2 },
          };
          layoutNodes.push(lNode);
          nodesById.set(lNode.id, lNode);
        }
      }

      const headerH = col.omittedCount > 0 ? 54 : 40;
      const headerY = gridTopY - 32;
      headers.push({
        role: col.role,
        columnIndex: col.columnIndex,
        title: col.title,
        subtitle: col.subtitle,
        x: 0,
        y: headerY,
        width: Math.max(maxRowW, cardWidth),
        height: headerH,
        omittedCount: col.omittedCount,
        totalCount: col.totalCount,
        laneCount: cols,
      });

      return {
        minY: headerY - headerH / 2,
        maxY: gridTopY + totalGridH,
      };
    };

    const centerCol = graphData.columns.find((c) => c.columnIndex === 0);
    const centerExtent = centerCol
      ? placeVerticalBand(centerCol, 0, false)
      : { minY: -FOCUS_HEIGHT / 2, maxY: FOCUS_HEIGHT / 2 };

    const topCols = graphData.columns
      .filter((c) => c.columnIndex < 0)
      .sort((a, b) => b.columnIndex - a.columnIndex);
    let topCursor = centerExtent.minY - BAND_GAP_Y;
    for (const col of topCols) {
      const extent = placeVerticalBand(col, topCursor, true);
      topCursor = extent.minY - BAND_GAP_Y;
    }

    const botCols = graphData.columns
      .filter((c) => c.columnIndex > 0)
      .sort((a, b) => a.columnIndex - b.columnIndex);
    let botCursor = centerExtent.maxY + BAND_GAP_Y;
    for (const col of botCols) {
      const extent = placeVerticalBand(col, botCursor, false);
      botCursor = extent.maxY + BAND_GAP_Y;
    }
  }

  // Reuse fixed lane slots, preserving role constraints, header geometry and fit bounds.
  const orderedPositions = orderLaneSlots(layoutNodes, graphData.edges.map(e => ({
    source: e.edge.source_file_id, target: e.edge.target_file_id,
  })), isVertical);
  const slotRows = new Map(layoutNodes.map(n => [`${n.columnIndex}:${n.laneIndex ?? 0}:${n.x}:${n.y}`, n.rowIndex]));
  for (const node of layoutNodes) {
    const next = orderedPositions.get(node.id)!;
    const dx = next.x - node.x, dy = next.y - node.y;
    node.rowIndex = slotRows.get(`${node.columnIndex}:${node.laneIndex ?? 0}:${next.x}:${next.y}`) ?? node.rowIndex;
    node.x = next.x; node.y = next.y;
    node.inPort = { x: node.inPort.x + dx, y: node.inPort.y + dy };
    node.outPort = { x: node.outPort.x + dx, y: node.outPort.y + dy };
  }

  // ---------------------------------------------------------------------------
  // EDGE ROUTING WITH DIRECTION-AWARE BEZIER CURVES
  // ---------------------------------------------------------------------------
  const layoutEdges: LayoutEdge[] = [];

  for (const relEdge of graphData.edges) {
    const srcNode = nodesById.get(relEdge.edge.source_file_id);
    const tgtNode = nodesById.get(relEdge.edge.target_file_id);
    if (!srcNode || !tgtNode) continue;

    if (relEdge.isSelfLoop) {
      // Self loop above card
      const loopY = srcNode.y - srcNode.height / 2;
      const startX = srcNode.x - 24;
      const startY = loopY;
      const endX = srcNode.x + 24;
      const endY = loopY;
      const cp1X = srcNode.x - 48;
      const cp1Y = loopY - 40;
      const cp2X = srcNode.x + 48;
      const cp2Y = loopY - 40;

      layoutEdges.push({
        id: relEdge.edge.id,
        sourceId: srcNode.id,
        targetId: tgtNode.id,
        edge: relEdge.edge,
        startX,
        startY,
        cp1X,
        cp1Y,
        cp2X,
        cp2Y,
        endX,
        endY,
        arrowAngle: Math.PI / 2, // pointing down into the card
        isMutual: false,
        isSelfLoop: true,
        relationshipKind: relEdge.edge.relationship_kind,
      });
      continue;
    }

    if (!isVertical) {
      // Horizontal mode
      const isForward = srcNode.x < tgtNode.x;
      let startX: number, startY: number, endX: number, endY: number;
      let cp1X: number, cp1Y: number, cp2X: number, cp2Y: number;
      let arrowAngle = 0;

      if (isForward) {
        // Standard forward dependency: Left -> Right
        startX = srcNode.outPort.x;
        startY = srcNode.outPort.y;
        endX = tgtNode.inPort.x;
        endY = tgtNode.inPort.y;

        const dx = Math.max(30, (endX - startX) * 0.45);
        // Vertical curvature adjustment for mutual edges
        const yOffset = relEdge.isMutual ? (srcNode.id < tgtNode.id ? -16 : 16) : 0;

        cp1X = startX + dx;
        cp1Y = startY + yOffset;
        cp2X = endX - dx;
        cp2Y = endY + yOffset;
        arrowAngle = Math.atan2(endY - cp2Y, endX - cp2X);
      } else if (srcNode.x === tgtNode.x) {
        // Same column lateral edge (e.g. between two dependents)
        startX = srcNode.outPort.x;
        startY = srcNode.outPort.y;
        endX = tgtNode.outPort.x;
        endY = tgtNode.outPort.y;

        const loopOffset = 50 + Math.abs(srcNode.y - tgtNode.y) * 0.15;
        cp1X = startX + loopOffset;
        cp1Y = startY;
        cp2X = endX + loopOffset;
        cp2Y = endY;
        arrowAngle = Math.atan2(endY - cp2Y, endX - cp2X);
      } else {
        // Reverse edge: Right -> Left (Cycle or feedback loop)
        startX = srcNode.inPort.x;
        startY = srcNode.inPort.y;
        endX = tgtNode.outPort.x;
        endY = tgtNode.outPort.y;

        const arcY = Math.min(startY, endY) - 50;
        cp1X = startX - 40;
        cp1Y = arcY;
        cp2X = endX + 40;
        cp2Y = arcY;
        arrowAngle = Math.atan2(endY - cp2Y, endX - cp2X);
      }

      layoutEdges.push({
        id: relEdge.edge.id,
        sourceId: srcNode.id,
        targetId: tgtNode.id,
        edge: relEdge.edge,
        startX,
        startY,
        cp1X,
        cp1Y,
        cp2X,
        cp2Y,
        endX,
        endY,
        arrowAngle,
        isMutual: relEdge.isMutual,
        isSelfLoop: false,
        relationshipKind: relEdge.edge.relationship_kind,
      });
    } else {
      // Vertical mode
      const startX = srcNode.outPort.x;
      const startY = srcNode.outPort.y;
      const endX = tgtNode.inPort.x;
      const endY = tgtNode.inPort.y;

      const dy = Math.max(30, Math.abs(endY - startY) * 0.45);
      const cp1X = startX;
      const cp1Y = startY + (endY > startY ? dy : -dy);
      const cp2X = endX;
      const cp2Y = endY - (endY > startY ? dy : -dy);
      const arrowAngle = Math.atan2(endY - cp2Y, endX - cp2X);

      layoutEdges.push({
        id: relEdge.edge.id,
        sourceId: srcNode.id,
        targetId: tgtNode.id,
        edge: relEdge.edge,
        startX,
        startY,
        cp1X,
        cp1Y,
        cp2X,
        cp2Y,
        endX,
        endY,
        arrowAngle,
        isMutual: relEdge.isMutual,
        isSelfLoop: false,
        relationshipKind: relEdge.edge.relationship_kind,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // BOUNDS CALCULATION
  // ---------------------------------------------------------------------------
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const node of layoutNodes) {
    minX = Math.min(minX, node.x - node.width / 2);
    maxX = Math.max(maxX, node.x + node.width / 2);
    minY = Math.min(minY, node.y - node.height / 2);
    maxY = Math.max(maxY, node.y + node.height / 2);
  }

  for (const h of headers) {
    minX = Math.min(minX, h.x - h.width / 2);
    maxX = Math.max(maxX, h.x + h.width / 2);
    minY = Math.min(minY, h.y - h.height / 2 - 8);
    maxY = Math.max(maxY, h.y + h.height / 2 + 8);
  }

  if (minX === Infinity) {
    minX = 0;
    maxX = 0;
    minY = 0;
    maxY = 0;
  }

  const bounds: LayoutBounds = {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
  };

  return {
    nodes: layoutNodes,
    edges: layoutEdges,
    bounds,
    headers,
    isVertical,
  };
}

/**
 * Selects the effective 2D arrangement ('network' vs 'dense') using
 * appearance-independent neighborhood counts, truncation status, and
 * settled viewport capacity, with hysteresis to prevent oscillation.
 */
export function selectEffectiveArrangement(
  graphData: RelationshipGraphData,
  viewport: { width: number; height: number },
  previousArrangement?: RelationshipArrangement
): RelationshipArrangement {
  const { omission } = graphData;
  const directCount =
    (omission.totalMembers ?? 0) +
    omission.totalDirectDependents +
    omission.totalDirectDependencies;
  const totalVisible = graphData.nodes.length;
  const tightViewport =
    viewport.width > 0 &&
    viewport.height > 0 &&
    Math.min(viewport.width, viewport.height) < 520;

  const isCongestedArea =
    graphData.focusKind === 'area' &&
    (omission.totalMembers ?? 0) >= 4 &&
    omission.totalDirectDependents >= 3 &&
    omission.totalDirectDependencies >= 3 &&
    (totalVisible >= 22 || graphData.edges.length >= 28);

  if (previousArrangement === 'dense') {
    const canExitDense =
      !omission.isCapped &&
      !isCongestedArea &&
      directCount <= 28 &&
      totalVisible <= 36 &&
      (!tightViewport || totalVisible <= 22);
    return canExitDense ? 'network' : 'dense';
  }

  if (
    omission.isCapped ||
    isCongestedArea ||
    directCount > 40 ||
    totalVisible > 50 ||
    (tightViewport && totalVisible > 28 && directCount >= 25)
  ) {
    return 'dense';
  }

  return 'network';
}
