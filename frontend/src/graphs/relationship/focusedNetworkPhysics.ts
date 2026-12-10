import { DependencyEdge, FileNode } from '../../types/graph';
import {
  COMPACT_DIRECT_RADIUS,
  COMPACT_ROOT_RADIUS,
  COMPACT_SECOND_HOP_RADIUS,
  DETAILED_CLEARANCE_GAP,
  getReservedHalfExtents,
  ReservedNodeBody,
  resolveRectangularOverlaps,
} from './relationshipGeometry';
import { RelationshipGraphData, RelationshipRole } from './relationshipTypes';

export type FocusedNetworkLayoutPreset = 'balanced' | 'directional' | 'spread';

export interface SimNode {
  id: string;
  role: RelationshipRole;
  node: FileNode;
  isFocus: boolean;
  radius: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  targetDx: number;
  targetDy: number;
  pinned: boolean;
}

export interface SimEdge {
  id: string;
  sourceId: string;
  targetId: string;
  edge: DependencyEdge;
  isMutual: boolean;
  isSelfLoop: boolean;
  restLength: number;
}

export interface SimState {
  nodes: SimNode[];
  nodesById: Map<string, SimNode>;
  edges: SimEdge[];
  focusId: string | null;
  hasAreaAnchor: boolean;
  rootX: number;
  rootY: number;
  preset: FocusedNetworkLayoutPreset;
  alpha: number;
  settled: boolean;
}

const ROOT_RADIUS = COMPACT_ROOT_RADIUS;
const DIRECT_RADIUS = COMPACT_DIRECT_RADIUS;
const SECOND_HOP_RADIUS = COMPACT_SECOND_HOP_RADIUS;

function roleSortOrder(role: RelationshipRole): number {
  switch (role) {
    case 'focus':
      return 0;
    case 'area-member':
      return 1;
    case 'dependent-1':
      return 2;
    case 'dependency-1':
      return 3;
    case 'dependent-2':
      return 4;
    case 'dependency-2':
      return 5;
  }
}

function getPresetSpacing(preset: FocusedNetworkLayoutPreset): {
  baseRing1: number;
  ringStep: number;
  collisionPad: number;
  linkScale: number;
} {
  switch (preset) {
    case 'directional':
      return { baseRing1: 216, ringStep: 120, collisionPad: DETAILED_CLEARANCE_GAP, linkScale: 1.15 };
    case 'spread':
      return { baseRing1: 260, ringStep: 145, collisionPad: 20, linkScale: 1.4 };
    case 'balanced':
    default:
      return { baseRing1: 208, ringStep: 116, collisionPad: DETAILED_CLEARANCE_GAP, linkScale: 1.15 };
  }
}

function computeTargetOffsets(
  graphData: RelationshipGraphData,
  preset: FocusedNetworkLayoutPreset
): Map<string, { dx: number; dy: number; radius: number }> {
  const targets = new Map<string, { dx: number; dy: number; radius: number }>();
  const focusId =
    graphData.focusNode?.id ??
    (graphData.focusArea ? `__area_focus__:${graphData.focusArea.id}` : null);
  if (!focusId) return targets;

  targets.set(focusId, { dx: 0, dy: 0, radius: ROOT_RADIUS });

  const { baseRing1, ringStep, collisionPad } = getPresetSpacing(preset);

  const nonFocus = graphData.nodes
    .filter((n) => n.node.id !== focusId)
    .slice()
    .sort(
      (a, b) =>
        roleSortOrder(a.role) - roleSortOrder(b.role) ||
        a.node.relative_path.localeCompare(b.node.relative_path) ||
        a.node.id.localeCompare(b.node.id)
    );

  const members = nonFocus.filter((n) => n.role === 'area-member');
  const hop1 = nonFocus.filter((n) => n.role === 'dependent-1' || n.role === 'dependency-1');
  const hop2 = nonFocus.filter((n) => n.role === 'dependent-2' || n.role === 'dependency-2');

  const focusExt = getReservedHalfExtents(true, 'network');
  const neighborExt = getReservedHalfExtents(false, 'network');
  const minRootCenterDist = focusExt.halfW + neighborExt.halfW + collisionPad + 8;

  const placeRingBand = (
    items: typeof nonFocus,
    startRadius: number,
    nodeRadius: number,
    directional: boolean
  ): number => {
    if (items.length === 0) return startRadius;
    const minArc = Math.max(nodeRadius * 2 + collisionPad + 14, neighborExt.halfW * 1.45);

    if (!directional) {
      let remaining = items.slice();
      let r = startRadius;
      let ringIdx = 0;
      while (remaining.length > 0) {
        const cap = Math.max(6, Math.floor((2 * Math.PI * r) / minArc));
        const slice = remaining.slice(0, cap);
        remaining = remaining.slice(cap);
        const angleOffset = (ringIdx * Math.PI) / Math.max(4, slice.length);
        for (let i = 0; i < slice.length; i++) {
          const angle = angleOffset + (i * 2 * Math.PI) / slice.length;
          targets.set(slice[i].node.id, {
            dx: Math.cos(angle) * r,
            dy: Math.sin(angle) * r,
            radius: nodeRadius,
          });
        }
        ringIdx++;
        if (remaining.length > 0) r += ringStep * 0.72;
      }
      return r;
    }

    // Directional preset: dependents on left semicircle, dependencies on right semicircle
    const leftItems = items.filter((n) => n.role === 'dependent-1' || n.role === 'dependent-2');
    const rightItems = items.filter((n) => n.role === 'dependency-1' || n.role === 'dependency-2');

    const placeSector = (
      sectorItems: typeof nonFocus,
      centerAngle: number,
      arcSpan: number
    ): number => {
      let rem = sectorItems.slice();
      let r = startRadius;
      while (rem.length > 0) {
        const cap = Math.max(4, Math.floor((arcSpan * r) / minArc));
        const slice = rem.slice(0, cap);
        rem = rem.slice(cap);
        for (let i = 0; i < slice.length; i++) {
          const t = slice.length === 1 ? 0.5 : i / (slice.length - 1);
          const angle = centerAngle - arcSpan / 2 + t * arcSpan;
          targets.set(slice[i].node.id, {
            dx: Math.cos(angle) * r,
            dy: Math.sin(angle) * r,
            radius: nodeRadius,
          });
        }
        if (rem.length > 0) r += ringStep * 0.72;
      }
      return r;
    };

    const maxL = leftItems.length > 0 ? placeSector(leftItems, Math.PI, Math.PI * 0.78) : startRadius;
    const maxR = rightItems.length > 0 ? placeSector(rightItems, 0, Math.PI * 0.78) : startRadius;
    return Math.max(maxL, maxR);
  };

  const isDir = preset === 'directional';
  let nextRingStart = Math.max(baseRing1, minRootCenterDist);
  if (members.length > 0) {
    const memberStart = Math.max(baseRing1 * 0.94, minRootCenterDist);
    const maxMemberR = placeRingBand(members, memberStart, DIRECT_RADIUS, false);
    nextRingStart = maxMemberR + ringStep * 0.85;
  }
  const maxR1 = placeRingBand(hop1, nextRingStart, DIRECT_RADIUS, isDir);
  if (hop2.length > 0) {
    placeRingBand(hop2, maxR1 + ringStep, SECOND_HOP_RADIUS, isDir);
  }

  // Deterministically resolve any residual rectangular AABB overlaps for Detailed cards
  // so both Compact and Detailed appearances share collision-free seed coordinates.
  const bodies: ReservedNodeBody[] = [];
  if (graphData.focusArea && !graphData.focusNode) {
    bodies.push({
      id: focusId,
      kind: 'area-anchor',
      role: 'area-anchor',
      isFocus: true,
      x: 0,
      y: 0,
      halfW: focusExt.halfW,
      halfH: focusExt.halfH,
      pinned: true,
    });
  }
  for (const relNode of graphData.nodes) {
    const id = relNode.node.id;
    const t = targets.get(id);
    if (!t) continue;
    const isFocus = id === focusId;
    const ext = isFocus ? focusExt : neighborExt;
    bodies.push({
      id,
      kind: 'file',
      role: relNode.role,
      isFocus,
      x: t.dx,
      y: t.dy,
      halfW: ext.halfW,
      halfH: ext.halfH,
      pinned: isFocus,
    });
  }
  resolveRectangularOverlaps(bodies, collisionPad, 128);
  for (const b of bodies) {
    const existing = targets.get(b.id);
    if (existing) {
      existing.dx = b.x;
      existing.dy = b.y;
    }
  }

  return targets;
}

/**
 * Deterministically initializes a local physics network centered at (0, 0).
 */
export function computeFocusedNetworkSeed(
  graphData: RelationshipGraphData,
  preset: FocusedNetworkLayoutPreset = 'balanced'
): SimState {
  const focusId =
    graphData.focusNode?.id ??
    (graphData.focusArea ? `__area_focus__:${graphData.focusArea.id}` : null);
  const targets = computeTargetOffsets(graphData, preset);
  const { linkScale } = getPresetSpacing(preset);

  const nodes: SimNode[] = [];
  const nodesById = new Map<string, SimNode>();

  for (const relNode of graphData.nodes) {
    const id = relNode.node.id;
    const t = targets.get(id) ?? { dx: 0, dy: 0, radius: DIRECT_RADIUS };
    const isFocus = id === focusId;
    const simNode: SimNode = {
      id,
      role: relNode.role,
      node: relNode.node,
      isFocus,
      radius: t.radius,
      x: t.dx,
      y: t.dy,
      vx: 0,
      vy: 0,
      targetDx: t.dx,
      targetDy: t.dy,
      pinned: isFocus,
    };
    nodes.push(simNode);
    nodesById.set(id, simNode);
  }

  const edges: SimEdge[] = [];
  const focusExt = getReservedHalfExtents(true, 'network');
  const neighborExt = getReservedHalfExtents(false, 'network');
  const { collisionPad } = getPresetSpacing(preset);
  for (const relEdge of graphData.edges) {
    const s = nodesById.get(relEdge.edge.source_file_id);
    const t = nodesById.get(relEdge.edge.target_file_id);
    if (!s || !t) continue;
    const dist = Math.hypot(t.targetDx - s.targetDx, t.targetDy - s.targetDy);
    const minClearance =
      s.isFocus || t.isFocus
        ? focusExt.halfW + neighborExt.halfW + collisionPad
        : neighborExt.halfW * 2 + collisionPad;
    edges.push({
      id: relEdge.edge.id,
      sourceId: s.id,
      targetId: t.id,
      edge: relEdge.edge,
      isMutual: relEdge.isMutual,
      isSelfLoop: relEdge.isSelfLoop,
      restLength: Math.max(minClearance, Math.min(260 * linkScale, dist || minClearance)),
    });
  }

  return {
    nodes,
    nodesById,
    edges,
    focusId,
    hasAreaAnchor: Boolean(graphData.focusArea && !graphData.focusNode),
    rootX: 0,
    rootY: 0,
    preset,
    alpha: 0,
    settled: true,
  };
}

/**
 * Reconciles an existing simulation against updated graphData (e.g. live watcher updates),
 * preserving surviving node positions and seeding newly added nodes deterministically.
 */
export function reconcileFocusedNetworkSimulation(
  prev: SimState | null,
  graphData: RelationshipGraphData,
  preset: FocusedNetworkLayoutPreset
): SimState {
  const nextFocusId =
    graphData.focusNode?.id ??
    (graphData.focusArea ? `__area_focus__:${graphData.focusArea.id}` : null);
  if (!prev || prev.focusId !== nextFocusId) {
    return computeFocusedNetworkSeed(graphData, preset);
  }

  const next = computeFocusedNetworkSeed(graphData, preset);
  next.rootX = prev.rootX;
  next.rootY = prev.rootY;

  let topologyChanged = prev.nodes.length !== next.nodes.length || prev.edges.length !== next.edges.length;
  for (const node of next.nodes) {
    const old = prev.nodesById.get(node.id);
    if (old) {
      node.x = old.x;
      node.y = old.y;
      node.vx = old.vx;
      node.vy = old.vy;
      node.pinned = node.isFocus || old.pinned;
    } else {
      node.x = next.rootX + node.targetDx;
      node.y = next.rootY + node.targetDy;
      topologyChanged = true;
    }
  }

  if (topologyChanged) {
    next.alpha = 0.65;
    next.settled = false;
  } else {
    next.alpha = prev.alpha;
    next.settled = prev.settled;
  }
  return next;
}

/**
 * Switches preset while preserving current node coordinates so nodes smoothly
 * transition to the new preset's targets when motion is enabled.
 */
export function applyFocusedNetworkPreset(
  sim: SimState,
  graphData: RelationshipGraphData,
  nextPreset: FocusedNetworkLayoutPreset,
  prefersReducedMotion: boolean
): void {
  sim.preset = nextPreset;
  const targets = computeTargetOffsets(graphData, nextPreset);
  const { linkScale } = getPresetSpacing(nextPreset);

  for (const node of sim.nodes) {
    const t = targets.get(node.id);
    if (t) {
      node.targetDx = t.dx;
      node.targetDy = t.dy;
      node.radius = t.radius;
    }
    if (prefersReducedMotion && !node.isFocus) {
      node.x = sim.rootX + node.targetDx;
      node.y = sim.rootY + node.targetDy;
      node.vx = 0;
      node.vy = 0;
      node.pinned = false;
    }
  }

  const focusExt = getReservedHalfExtents(true, 'network');
  const neighborExt = getReservedHalfExtents(false, 'network');
  const { collisionPad: presetPad } = getPresetSpacing(nextPreset);
  for (const edge of sim.edges) {
    const s = sim.nodesById.get(edge.sourceId);
    const t = sim.nodesById.get(edge.targetId);
    if (s && t) {
      const dist = Math.hypot(t.targetDx - s.targetDx, t.targetDy - s.targetDy);
      const minClearance =
        s.isFocus || t.isFocus
          ? focusExt.halfW + neighborExt.halfW + presetPad
          : neighborExt.halfW * 2 + presetPad;
      edge.restLength = Math.max(minClearance, Math.min(260 * linkScale, dist || minClearance));
    }
  }

  if (prefersReducedMotion) {
    sim.alpha = 0;
    sim.settled = true;
  } else {
    sim.alpha = 1.0;
    sim.settled = false;
  }
}

/**
 * Resets the simulation back to its canonical preset layout at (0, 0).
 */
export function resetFocusedNetworkSimulation(
  sim: SimState,
  prefersReducedMotion: boolean
): void {
  sim.rootX = 0;
  sim.rootY = 0;
  for (const node of sim.nodes) {
    node.pinned = node.isFocus;
    if (node.isFocus || prefersReducedMotion) {
      node.x = node.targetDx;
      node.y = node.targetDy;
      node.vx = 0;
      node.vy = 0;
    }
  }
  if (prefersReducedMotion) {
    sim.alpha = 0;
    sim.settled = true;
  } else {
    sim.alpha = 1.0;
    sim.settled = false;
  }
}

/**
 * Advances the damped local-network simulation by `dtSec` seconds.
 * Returns true if positions changed and another frame is needed.
 */
export function stepFocusedNetworkSimulation(
  sim: SimState,
  dtSec: number,
  prefersReducedMotion: boolean
): boolean {
  if (sim.settled || sim.nodes.length === 0) {
    return false;
  }

  if (prefersReducedMotion) {
    for (const node of sim.nodes) {
      if (!node.pinned) {
        node.x = sim.rootX + node.targetDx;
        node.y = sim.rootY + node.targetDy;
        node.vx = 0;
        node.vy = 0;
      }
    }
    sim.alpha = 0;
    sim.settled = true;
    return true;
  }

  const clampedDt = Math.min(0.05, Math.max(0.001, dtSec));
  const substeps = clampedDt > 0.025 ? 2 : 1;
  const dt = clampedDt / substeps;
  const { collisionPad } = getPresetSpacing(sim.preset);
  const damping = Math.exp(-9.8 * dt);

  // Degree-aware link stiffness prevents explosive forces on high-degree hubs
  const degreeMap = new Map<string, number>();
  for (const e of sim.edges) {
    if (e.isSelfLoop) continue;
    degreeMap.set(e.sourceId, (degreeMap.get(e.sourceId) ?? 0) + 1);
    degreeMap.set(e.targetId, (degreeMap.get(e.targetId) ?? 0) + 1);
  }

  let maxSpeed = 0;
  let maxTargetErr = 0;

  for (let step = 0; step < substeps; step++) {
    const fx = new Float64Array(sim.nodes.length);
    const fy = new Float64Array(sim.nodes.length);
    const idxById = new Map<string, number>();
    for (let i = 0; i < sim.nodes.length; i++) {
      idxById.set(sim.nodes[i].id, i);
    }

    // 1. Soft anchor spring toward preset-relative target around current root
    const kAnchor = 24.0;
    for (let i = 0; i < sim.nodes.length; i++) {
      const n = sim.nodes[i];
      if (n.pinned) continue;
      const tx = sim.rootX + n.targetDx;
      const ty = sim.rootY + n.targetDy;
      fx[i] += (tx - n.x) * kAnchor;
      fy[i] += (ty - n.y) * kAnchor;
    }

    // 2. Link Hooke attraction
    for (let eIdx = 0; eIdx < sim.edges.length; eIdx++) {
      const e = sim.edges[eIdx];
      if (e.isSelfLoop) continue;
      const si = idxById.get(e.sourceId);
      const ti = idxById.get(e.targetId);
      if (si === undefined || ti === undefined) continue;
      const s = sim.nodes[si];
      const t = sim.nodes[ti];
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.hypot(dx, dy) || 0.001;
      const degNorm = Math.sqrt(Math.max(1, Math.min(degreeMap.get(s.id) ?? 1, degreeMap.get(t.id) ?? 1)));
      const kLink = 3.2 / degNorm;
      const f = (dist - e.restLength) * kLink;
      const ux = dx / dist;
      const uy = dy / dist;
      if (!s.pinned) {
        fx[si] += ux * f;
        fy[si] += uy * f;
      }
      if (!t.pinned) {
        fx[ti] -= ux * f;
        fy[ti] -= uy * f;
      }
    }

    // 3. Pairwise rectangular collision avoidance (bounded O(N^2) for N <= 120), including area anchor
    const kCollide = 32.0;
    const focusExt = getReservedHalfExtents(true, 'network');
    const neighborExt = getReservedHalfExtents(false, 'network');
    for (let i = 0; i < sim.nodes.length; i++) {
      const a = sim.nodes[i];
      const aExt = a.isFocus ? focusExt : neighborExt;
      if (sim.hasAreaAnchor) {
        const dx = a.x - sim.rootX;
        const dy = a.y - sim.rootY;
        const ox = aExt.halfW + focusExt.halfW + collisionPad - Math.abs(dx);
        const oy = aExt.halfH + focusExt.halfH + collisionPad - Math.abs(dy);
        if (ox > 0 && oy > 0 && !a.pinned) {
          if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
            const angle = ((i * 7 + 13) % 360) * (Math.PI / 180);
            fx[i] += Math.cos(angle) * kCollide;
            fy[i] += Math.sin(angle) * kCollide;
          } else if (ox <= oy) {
            fx[i] += (dx >= 0 ? 1 : -1) * (ox / (aExt.halfW + focusExt.halfW)) * kCollide;
          } else {
            fy[i] += (dy >= 0 ? 1 : -1) * (oy / (aExt.halfH + focusExt.halfH)) * kCollide;
          }
        }
      }
      for (let j = i + 1; j < sim.nodes.length; j++) {
        const b = sim.nodes[j];
        const bExt = b.isFocus ? focusExt : neighborExt;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const ox = aExt.halfW + bExt.halfW + collisionPad - Math.abs(dx);
        const oy = aExt.halfH + bExt.halfH + collisionPad - Math.abs(dy);
        if (ox > 0 && oy > 0) {
          let px = 0;
          let py = 0;
          if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
            const angle = ((i * 7 + j * 13) % 360) * (Math.PI / 180);
            px = Math.cos(angle) * kCollide;
            py = Math.sin(angle) * kCollide;
          } else if (ox <= oy) {
            px = (dx >= 0 ? 1 : -1) * (ox / (aExt.halfW + bExt.halfW)) * kCollide;
          } else {
            py = (dy >= 0 ? 1 : -1) * (oy / (aExt.halfH + bExt.halfH)) * kCollide;
          }
          if (!a.pinned) {
            fx[i] -= px;
            fy[i] -= py;
          }
          if (!b.pinned) {
            fx[j] += px;
            fy[j] += py;
          }
        }
      }
    }

    // 4. Semi-implicit Euler integration with damping & finite clamps
    maxSpeed = 0;
    maxTargetErr = 0;
    for (let i = 0; i < sim.nodes.length; i++) {
      const n = sim.nodes[i];
      if (n.pinned) {
        n.vx = 0;
        n.vy = 0;
        continue;
      }
      n.vx = (n.vx + fx[i] * dt) * damping;
      n.vy = (n.vy + fy[i] * dt) * damping;
      const speed = Math.hypot(n.vx, n.vy);
      if (speed > 1800) {
        const scale = 1800 / speed;
        n.vx *= scale;
        n.vy *= scale;
      }
      if (!Number.isFinite(n.vx) || !Number.isFinite(n.vy)) {
        n.vx = 0;
        n.vy = 0;
      }
      n.x += n.vx * dt;
      n.y += n.vy * dt;
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) {
        n.x = sim.rootX + n.targetDx;
        n.y = sim.rootY + n.targetDy;
      }
      maxSpeed = Math.max(maxSpeed, Math.hypot(n.vx, n.vy));
      maxTargetErr = Math.max(
        maxTargetErr,
        Math.hypot(n.x - (sim.rootX + n.targetDx), n.y - (sim.rootY + n.targetDy))
      );
    }
    // 5. Hard rectangular AABB projection so springs can never pull cards into overlap
    const bodies: ReservedNodeBody[] = [];
    if (sim.hasAreaAnchor && sim.focusId) {
      bodies.push({
        id: sim.focusId,
        kind: 'area-anchor',
        role: 'area-anchor',
        isFocus: true,
        x: sim.rootX,
        y: sim.rootY,
        halfW: focusExt.halfW,
        halfH: focusExt.halfH,
        pinned: true,
      });
    }
    for (let i = 0; i < sim.nodes.length; i++) {
      const n = sim.nodes[i];
      const ext = n.isFocus ? focusExt : neighborExt;
      bodies.push({
        id: n.id,
        kind: 'file',
        role: n.role,
        isFocus: n.isFocus,
        x: n.x,
        y: n.y,
        halfW: ext.halfW,
        halfH: ext.halfH,
        pinned: n.pinned,
      });
    }
    resolveRectangularOverlaps(bodies, collisionPad, 12);
    const offset = sim.hasAreaAnchor && sim.focusId ? 1 : 0;
    for (let i = 0; i < sim.nodes.length; i++) {
      const n = sim.nodes[i];
      if (!n.pinned) {
        n.x = bodies[i + offset].x;
        n.y = bodies[i + offset].y;
      }
    }
  }

  sim.alpha = Math.max(0, sim.alpha * Math.exp(-4.0 * clampedDt));
  if ((maxSpeed < 2.0 && sim.alpha < 0.05) || sim.alpha < 0.0005) {
    // Final deterministic projection before marking settled
    const focusExt = getReservedHalfExtents(true, 'network');
    const neighborExt = getReservedHalfExtents(false, 'network');
    const bodies: ReservedNodeBody[] = [];
    if (sim.hasAreaAnchor && sim.focusId) {
      bodies.push({
        id: sim.focusId,
        kind: 'area-anchor',
        role: 'area-anchor',
        isFocus: true,
        x: sim.rootX,
        y: sim.rootY,
        halfW: focusExt.halfW,
        halfH: focusExt.halfH,
        pinned: true,
      });
    }
    for (const n of sim.nodes) {
      const ext = n.isFocus ? focusExt : neighborExt;
      bodies.push({
        id: n.id,
        kind: 'file',
        role: n.role,
        isFocus: n.isFocus,
        x: n.x,
        y: n.y,
        halfW: ext.halfW,
        halfH: ext.halfH,
        pinned: n.pinned,
      });
    }
    resolveRectangularOverlaps(bodies, collisionPad, 128);
    const offset = sim.hasAreaAnchor && sim.focusId ? 1 : 0;
    for (let i = 0; i < sim.nodes.length; i++) {
      const n = sim.nodes[i];
      if (!n.pinned) {
        n.x = bodies[i + offset].x;
        n.y = bodies[i + offset].y;
      }
      n.vx = 0;
      n.vy = 0;
    }
    sim.alpha = 0;
    sim.settled = true;
  }

  return true;
}
