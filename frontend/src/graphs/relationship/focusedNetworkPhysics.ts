import { DependencyEdge, FileNode } from '../../types/graph';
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
  rootX: number;
  rootY: number;
  preset: FocusedNetworkLayoutPreset;
  alpha: number;
  settled: boolean;
}

const ROOT_RADIUS = 22;
const DIRECT_RADIUS = 12;
const SECOND_HOP_RADIUS = 10;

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
      return { baseRing1: 204, ringStep: 112, collisionPad: 14, linkScale: 1.1 };
    case 'spread':
      return { baseRing1: 245, ringStep: 135, collisionPad: 20, linkScale: 1.4 };
    case 'balanced':
    default:
      return { baseRing1: 196, ringStep: 108, collisionPad: 14, linkScale: 1.1 };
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

  const placeRingBand = (
    items: typeof nonFocus,
    startRadius: number,
    nodeRadius: number,
    directional: boolean
  ): number => {
    if (items.length === 0) return startRadius;
    const minArc = nodeRadius * 2 + collisionPad + 14;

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
  let nextRingStart = baseRing1;
  if (members.length > 0) {
    const maxMemberR = placeRingBand(members, baseRing1 * 0.78, DIRECT_RADIUS, false);
    nextRingStart = maxMemberR + ringStep * 0.85;
  }
  const maxR1 = placeRingBand(hop1, nextRingStart, DIRECT_RADIUS, isDir);
  if (hop2.length > 0) {
    placeRingBand(hop2, maxR1 + ringStep, SECOND_HOP_RADIUS, isDir);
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
  for (const relEdge of graphData.edges) {
    const s = nodesById.get(relEdge.edge.source_file_id);
    const t = nodesById.get(relEdge.edge.target_file_id);
    if (!s || !t) continue;
    const dist = Math.hypot(t.targetDx - s.targetDx, t.targetDy - s.targetDy);
    edges.push({
      id: relEdge.edge.id,
      sourceId: s.id,
      targetId: t.id,
      edge: relEdge.edge,
      isMutual: relEdge.isMutual,
      isSelfLoop: relEdge.isSelfLoop,
      restLength: Math.max(70, Math.min(260 * linkScale, dist || 140 * linkScale)),
    });
  }

  return {
    nodes,
    nodesById,
    edges,
    focusId,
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

  for (const edge of sim.edges) {
    const s = sim.nodesById.get(edge.sourceId);
    const t = sim.nodesById.get(edge.targetId);
    if (s && t) {
      const dist = Math.hypot(t.targetDx - s.targetDx, t.targetDy - s.targetDy);
      edge.restLength = Math.max(70, Math.min(260 * linkScale, dist || 140 * linkScale));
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

    // 3. Pairwise collision avoidance (bounded O(N^2) for N <= 120)
    const kCollide = 28.0;
    for (let i = 0; i < sim.nodes.length; i++) {
      const a = sim.nodes[i];
      for (let j = i + 1; j < sim.nodes.length; j++) {
        const b = sim.nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        const minDist = a.radius + b.radius + collisionPad;
        if (dist < minDist) {
          if (dist < 0.001) {
            // Deterministic separation vector for coincident nodes
            const angle = ((i * 7 + j * 13) % 360) * (Math.PI / 180);
            dx = Math.cos(angle);
            dy = Math.sin(angle);
            dist = 1;
          }
          const push = ((minDist - dist) / minDist) * kCollide;
          const ux = dx / dist;
          const uy = dy / dist;
          if (!a.pinned) {
            fx[i] -= ux * push;
            fy[i] -= uy * push;
          }
          if (!b.pinned) {
            fx[j] += ux * push;
            fy[j] += uy * push;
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
  }

  sim.alpha = Math.max(0, sim.alpha * Math.exp(-4.0 * clampedDt));
  if (maxSpeed < 2.0 && sim.alpha < 0.05) {
    for (const n of sim.nodes) {
      n.vx = 0;
      n.vy = 0;
    }
    sim.alpha = 0;
    sim.settled = true;
  }

  return true;
}
