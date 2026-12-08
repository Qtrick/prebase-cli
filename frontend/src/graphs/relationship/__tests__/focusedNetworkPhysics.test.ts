import { describe, it, expect } from 'vitest';
import { deriveRelationshipGraph } from '../deriveRelationshipGraph';
import {
  applyFocusedNetworkPreset,
  computeFocusedNetworkSeed,
  reconcileFocusedNetworkSimulation,
  resetFocusedNetworkSimulation,
  stepFocusedNetworkSimulation,
} from '../focusedNetworkPhysics';
import { DependencyEdge, FileNode, GraphSnapshot } from '../../../types/graph';

const makeNode = (id: string, path = `src/${id}.ts`): FileNode => ({
  id,
  relative_path: path,
  filename: path.split('/').pop() || path,
  language: 'typescript',
  size_bytes: 120,
  file_kind: 'Source',
  analysis_status: 'Analyzed',
  direct_dependency_count: 0,
  direct_dependent_count: 0,
});

const makeEdge = (source: string, target: string, id = `${source}->${target}`): DependencyEdge => ({
  id,
  source_file_id: source,
  target_file_id: target,
  relationship_kind: 'Import',
  resolution_status: 'ResolvedInternal',
  evidence: [],
});

const makeSnapshot = (nodes: FileNode[], edges: DependencyEdge[]): GraphSnapshot => ({
  schema_version: '1.0.0',
  repository_id: 'sim-test',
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
});

describe('focusedNetworkPhysics', () => {
  it('seeds deterministically for balanced, directional, and spread presets', () => {
    const nodes = [makeNode('root'), makeNode('dep1'), makeNode('dep2'), makeNode('out1')];
    const edges = [makeEdge('dep1', 'root'), makeEdge('dep2', 'root'), makeEdge('root', 'out1')];
    const graphData = deriveRelationshipGraph(makeSnapshot(nodes, edges), 'root', {
      depth: 1,
      direction: 'both',
    });

    const b1 = computeFocusedNetworkSeed(graphData, 'balanced');
    const b2 = computeFocusedNetworkSeed(graphData, 'balanced');
    expect(b1.nodes.map((n) => [n.id, n.x, n.y])).toEqual(b2.nodes.map((n) => [n.id, n.x, n.y]));

    const root = b1.nodesById.get('root')!;
    expect(root.x).toBe(0);
    expect(root.y).toBe(0);
    expect(root.pinned).toBe(true);

    const dir = computeFocusedNetworkSeed(graphData, 'directional');
    expect(dir.nodesById.get('dep1')!.x).toBeLessThan(0);
    expect(dir.nodesById.get('out1')!.x).toBeGreaterThan(0);

    const spread = computeFocusedNetworkSeed(graphData, 'spread');
    const balDist = Math.hypot(b1.nodesById.get('dep1')!.x, b1.nodesById.get('dep1')!.y);
    const sprDist = Math.hypot(spread.nodesById.get('dep1')!.x, spread.nodesById.get('dep1')!.y);
    expect(sprDist).toBeGreaterThan(balDist);
  });

  it('moves connected neighbors smoothly with damped settling when root is dragged', () => {
    const nodes = [makeNode('root')];
    const edges: DependencyEdge[] = [];
    for (let i = 1; i <= 12; i++) {
      const id = `c${i}`;
      nodes.push(makeNode(id));
      edges.push(makeEdge(id, 'root'));
    }
    const graphData = deriveRelationshipGraph(makeSnapshot(nodes, edges), 'root', {
      depth: 1,
      direction: 'both',
    });
    const sim = computeFocusedNetworkSeed(graphData, 'balanced');
    const initialX = sim.nodesById.get('c1')!.x;

    // Drag root by +120px
    const root = sim.nodesById.get('root')!;
    root.x = 120;
    root.y = 40;
    sim.rootX = 120;
    sim.rootY = 40;
    sim.alpha = 1.0;
    sim.settled = false;

    const frames: number[] = [];
    for (let i = 0; i < 120; i++) {
      stepFocusedNetworkSimulation(sim, 1 / 60, false);
      frames.push(sim.nodesById.get('c1')!.x);
      if (sim.settled) break;
    }

    // Visibly continuous intermediate positions (not instant teleport)
    expect(frames.length).toBeGreaterThan(5);
    expect(frames[0]).toBeGreaterThan(initialX);
    expect(frames[0]).toBeLessThan(initialX + 120);
    expect(sim.settled, `alpha=${sim.alpha} maxV=${Math.max(...sim.nodes.map(n => Math.hypot(n.vx, n.vy)))}`).toBe(true);
    expect(sim.nodesById.get('c1')!.x).toBeCloseTo(initialX + 120, 0);
  });

  it('resets back to canonical origin and supports reduced motion synchronously', () => {
    const nodes = [makeNode('root'), makeNode('a'), makeNode('b')];
    const edges = [makeEdge('a', 'root'), makeEdge('root', 'b')];
    const graphData = deriveRelationshipGraph(makeSnapshot(nodes, edges), 'root', {
      depth: 1,
      direction: 'both',
    });
    const sim = computeFocusedNetworkSeed(graphData, 'balanced');
    const origA = { x: sim.nodesById.get('a')!.x, y: sim.nodesById.get('a')!.y };

    sim.rootX = 150;
    sim.rootY = -80;
    sim.nodesById.get('root')!.x = 150;
    sim.nodesById.get('root')!.y = -80;
    sim.nodesById.get('a')!.x = 300;
    sim.nodesById.get('a')!.y = 200;

    // Reduced motion reset snaps immediately
    resetFocusedNetworkSimulation(sim, true);
    expect(sim.settled).toBe(true);
    expect(sim.nodesById.get('root')!.x).toBe(0);
    expect(sim.nodesById.get('a')!.x).toBeCloseTo(origA.x, 5);
    expect(sim.nodesById.get('a')!.y).toBeCloseTo(origA.y, 5);

    // Preset switch with motion enabled reheats smoothly
    applyFocusedNetworkPreset(sim, graphData, 'spread', false);
    expect(sim.settled).toBe(false);
    expect(sim.alpha).toBe(1.0);
  });

  it('reconciles live updates without resetting surviving node coordinates and handles self-loops', () => {
    const nodes = [makeNode('root'), makeNode('a')];
    const edges = [makeEdge('a', 'root'), makeEdge('root', 'root')];
    const g1 = deriveRelationshipGraph(makeSnapshot(nodes, edges), 'root', {
      depth: 1,
      direction: 'both',
    });
    const sim1 = computeFocusedNetworkSeed(g1, 'balanced');
    sim1.nodesById.get('a')!.x = 42;
    sim1.nodesById.get('a')!.y = -37;

    const g2 = deriveRelationshipGraph(
      makeSnapshot([...nodes, makeNode('b')], [...edges, makeEdge('root', 'b')]),
      'root',
      { depth: 1, direction: 'both' }
    );
    const sim2 = reconcileFocusedNetworkSimulation(sim1, g2, 'balanced');
    expect(sim2.nodesById.get('a')!.x).toBe(42);
    expect(sim2.nodesById.get('a')!.y).toBe(-37);
    expect(sim2.nodesById.get('b')).toBeDefined();
    expect(sim2.settled).toBe(false);
  });
});
