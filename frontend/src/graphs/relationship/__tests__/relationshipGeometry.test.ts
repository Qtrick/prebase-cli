import { describe, expect, it } from 'vitest';
import { GraphSnapshot, FileNode, DependencyEdge } from '../../../types/graph';
import { deriveFocusedRelationshipGraph } from '../deriveRelationshipGraph';
import {
  applyFocusedNetworkPreset,
  computeFocusedNetworkSeed,
  resetFocusedNetworkSimulation,
  stepFocusedNetworkSimulation,
} from '../focusedNetworkPhysics';
import {
  DETAILED_CLEARANCE_GAP,
  getReservedHalfExtents,
  measureMaxAabbOverlap,
  ReservedNodeBody,
  resolveRectangularOverlaps,
} from '../relationshipGeometry';

function makeNode(id: string, relative_path: string): FileNode {
  const filename = relative_path.split('/').pop() || relative_path;
  return {
    id,
    relative_path,
    filename,
    language: 'typescript',
    size_bytes: 120,
    file_kind: 'Source',
    analysis_status: 'Analyzed',
    direct_dependency_count: 0,
    direct_dependent_count: 0,
  };
}

function makeEdge(id: string, source_file_id: string, target_file_id: string): DependencyEdge {
  return {
    id,
    source_file_id,
    target_file_id,
    relationship_kind: 'Import',
    resolution_status: 'ResolvedInternal',
    evidence: [],
  };
}

function makeSnapshot(nodes: FileNode[], edges: DependencyEdge[]): GraphSnapshot {
  return {
    schema_version: '1.0.0',
    repository_id: 'geom-test',
    revision: 1,
    nodes,
    edges,
    coverage: {
      total_discovered: nodes.length,
      total_analyzed: nodes.length,
      total_excluded: 0,
      total_issues: 0,
      is_complete: true,
    },
    issues: [],
  };
}

function buildBodiesFromSim(sim: ReturnType<typeof computeFocusedNetworkSeed>): ReservedNodeBody[] {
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
  return bodies;
}

describe('relationshipGeometry & collision-safe 2D network', () => {
  it('separates single-member docs area anchor and ROADMAP.md with zero AABB overlap', () => {
    const roadmap = makeNode('docs/ROADMAP.md', 'docs/ROADMAP.md');
    const snapshot = makeSnapshot([roadmap], []);

    const docsArea = {
      id: 'docs',
      name: 'docs',
      path: 'docs',
      nodeIds: ['docs/ROADMAP.md'],
      fileCount: 1,
      analyzedCount: 0,
      unsupportedCount: 1,
      internalEdgeCount: 0,
      externalDepCount: 0,
      externalDependentCount: 0,
    };
    const graphData = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'area', areaId: 'docs' },
      {
        areas: [docsArea],
        areaMap: new Map([['docs', docsArea]]),
      } as unknown as Parameters<typeof deriveFocusedRelationshipGraph>[2],
      { depth: 1, direction: 'both' }
    );

    for (const preset of ['balanced', 'directional', 'spread'] as const) {
      const sim = computeFocusedNetworkSeed(graphData, preset);
      const bodies = buildBodiesFromSim(sim);
      expect(bodies.length).toBe(2); // area anchor + ROADMAP.md
      expect(measureMaxAabbOverlap(bodies, DETAILED_CLEARANCE_GAP)).toBe(0);
    }
  });

  it('maintains zero AABB overlap across mixed 2-hop roles, presets, and post-step settling', () => {
    const root = makeNode('src/app.ts', 'src/app.ts');
    const nodes: FileNode[] = [root];
    const edges: DependencyEdge[] = [];
    for (let i = 0; i < 12; i++) {
      const dep = makeNode(`src/dep_${i}.ts`, `src/dep_${i}.ts`);
      nodes.push(dep);
      edges.push(makeEdge(`e_dep_${i}`, root.id, dep.id));
    }
    for (let i = 0; i < 8; i++) {
      const user = makeNode(`src/user_${i}.ts`, `src/user_${i}.ts`);
      nodes.push(user);
      edges.push(makeEdge(`e_user_${i}`, user.id, root.id));
    }
    const hop2 = makeNode('src/deep.ts', 'src/deep.ts');
    nodes.push(hop2);
    edges.push(makeEdge('e_hop2', 'src/dep_0.ts', hop2.id));

    const snapshot = makeSnapshot(nodes, edges);

    const graphData = deriveFocusedRelationshipGraph(
      snapshot,
      { kind: 'file', nodeId: root.id },
      null,
      { depth: 2, direction: 'both' }
    );

    const sim = computeFocusedNetworkSeed(graphData, 'balanced');
    expect(measureMaxAabbOverlap(buildBodiesFromSim(sim), DETAILED_CLEARANCE_GAP)).toBe(0);

    for (const preset of ['directional', 'spread', 'balanced'] as const) {
      applyFocusedNetworkPreset(sim, graphData, preset, false);
      for (let f = 0; f < 300 && !sim.settled; f++) {
        stepFocusedNetworkSimulation(sim, 0.016, false);
      }
      expect(sim.settled).toBe(true);
      expect(measureMaxAabbOverlap(buildBodiesFromSim(sim), DETAILED_CLEARANCE_GAP)).toBeLessThanOrEqual(1e-6);
    }

    resetFocusedNetworkSimulation(sim, true);
    expect(sim.settled).toBe(true);
    expect(measureMaxAabbOverlap(buildBodiesFromSim(sim), DETAILED_CLEARANCE_GAP)).toBe(0);
  });

  it('deterministically separates coincident bodies without NaN', () => {
    const ext = getReservedHalfExtents(false, 'network');
    const bodies: ReservedNodeBody[] = Array.from({ length: 6 }, (_, i) => ({
      id: `n_${i}`,
      kind: 'file',
      role: 'dependency-1',
      isFocus: i === 0,
      x: 0,
      y: 0,
      halfW: ext.halfW,
      halfH: ext.halfH,
      pinned: i === 0,
    }));
    const residual = resolveRectangularOverlaps(bodies, DETAILED_CLEARANCE_GAP, 64);
    expect(residual).toBe(0);
    for (const b of bodies) {
      expect(Number.isFinite(b.x)).toBe(true);
      expect(Number.isFinite(b.y)).toBe(true);
    }
    expect(measureMaxAabbOverlap(bodies, DETAILED_CLEARANCE_GAP)).toBe(0);
  });
});
