import { describe, expect, it } from 'vitest';
import {
  buildAreaFocusTransitionPlan,
  buildPresentedAreaScene,
  MIN_ARROW_LENGTH_CSS_PX,
  PICKABLE_ENTERING_ALPHA_THRESHOLD,
  sampleAreaFocusTransition,
  trimQuadraticBezierSubArc,
  type SceneEdgeInput,
  type SceneFileInput,
  type SceneHubInput,
} from '../areaFocusTransition';
import { buildNormal2DOverviewModel, computeAreaMapLedger } from '../normal2DOverviewModel';
import type { DependencyEdge, FileNode, GraphSnapshot } from '../../../types/graph';
import { deriveRepositoryStructure } from '../../../utils/repositoryAreas';
import { intersectShapeBoundary } from '../../../utils/comparison2DLayout';

function makeHub(
  areaId: string,
  cx: number,
  cy: number,
  opts: { radius?: number; isFocused?: boolean; title?: string } = {}
): SceneHubInput {
  return {
    id: `hub:${areaId}`,
    areaId,
    title: opts.title ?? areaId.split('/').pop() ?? areaId,
    cx,
    cy,
    radius: opts.radius ?? 24,
    isFocused: Boolean(opts.isFocused),
    isExternalContext: !opts.isFocused,
    totalCount: 3,
    visibleCount: 0,
    collapsedCount: 3,
  };
}

function makeFile(
  id: string,
  areaId: string,
  cx: number,
  cy: number,
  dotMode = false
): SceneFileInput {
  return {
    id,
    areaId,
    label: id.split('/').pop() ?? id,
    cx,
    cy,
    radius: 9,
    width: 128,
    height: 32,
    dotMode,
  };
}

function makeSceneEdge(
  id: string,
  sourceId: string,
  targetId: string,
  opts: {
    kind?: SceneEdgeInput['kind'];
    sourceAreaId?: string;
    targetAreaId?: string;
    isBidirectional?: boolean;
  } = {}
): SceneEdgeInput {
  return {
    id,
    kind: opts.kind ?? 'area_aggregate',
    sourceId,
    targetId,
    sourceAreaId: opts.sourceAreaId ?? sourceId.replace(/^hub:/, ''),
    targetAreaId: opts.targetAreaId ?? targetId.replace(/^hub:/, ''),
    count: 1,
    isBidirectional: Boolean(opts.isBidirectional),
  };
}

describe('areaFocusTransition', () => {
  it('handles all-shared, all-new, all-exiting, empty, identical, and re-sorted scenes by canonical ID', () => {
    const vp = { x: 400, y: 300, k: 1 };
    const hubA = makeHub('src/a', -100, 0, { title: 'sharedName' });
    const hubB = makeHub('src/b', 100, 0, { title: 'sharedName' });

    const sceneAB = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 's1',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vp,
      hubs: [hubA, hubB],
      files: [],
      edges: [],
    });

    // Reversed order + duplicate display title must still match by canonical hub ID
    const sceneBA = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 's2',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vp,
      hubs: [makeHub('src/b', 200, 50, { title: 'sharedName' }), makeHub('src/a', -200, -50, { title: 'sharedName' })],
      files: [],
      edges: [],
    });

    const allSharedPlan = buildAreaFocusTransitionPlan({
      transitionGeneration: 1,
      sourceScene: sceneAB,
      targetScene: sceneBA,
    });
    expect(allSharedPlan.hubTracks.every((t) => t.phase === 'shared')).toBe(true);
    expect(allSharedPlan.hubTracks).toHaveLength(2);

    const emptyScene = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'empty',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vp,
      hubs: [],
      files: [],
      edges: [],
    });

    const allExitPlan = buildAreaFocusTransitionPlan({
      transitionGeneration: 2,
      sourceScene: sceneAB,
      targetScene: emptyScene,
    });
    expect(allExitPlan.hubTracks.every((t) => t.phase === 'exiting')).toBe(true);
    expect(sampleAreaFocusTransition(allExitPlan, 1).hubs.size).toBe(0);

    const allEnterPlan = buildAreaFocusTransitionPlan({
      transitionGeneration: 3,
      sourceScene: emptyScene,
      targetScene: sceneAB,
    });
    expect(allEnterPlan.hubTracks.every((t) => t.phase === 'entering')).toBe(true);
    const enterT0 = sampleAreaFocusTransition(allEnterPlan, 0);
    expect(enterT0.hubs.get('hub:src/a')?.alpha).toBe(0);
    expect(sampleAreaFocusTransition(allEnterPlan, 1).hubs.get('hub:src/a')?.alpha).toBe(1);
  });

  it('preserves exact t=0/t=1 geometry, monotonic shared motion, stationary exit/entry, and non-mutated inputs', () => {
    const vpO = { x: 400, y: 300, k: 1.0 };
    const vpN = { x: 420, y: 310, k: 1.2 };

    const srcScene = buildPresentedAreaScene({
      revisionKey: 'repo:1',
      scopeKey: 'src/app:compact',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vpO,
      hubs: [
        makeHub('src/app', 0, 0, { isFocused: true }),
        makeHub('src/graphs', 150, 0),
        makeHub('src/exitOnly', -160, 40),
      ],
      files: [],
      edges: [],
    });

    const tgtScene = buildPresentedAreaScene({
      revisionKey: 'repo:1',
      scopeKey: 'src/graphs:compact',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vpN,
      hubs: [
        makeHub('src/app', -140, 20),
        makeHub('src/graphs', 0, -10, { isFocused: true }),
        makeHub('src/enterOnly', 180, -40),
      ],
      files: [],
      edges: [],
    });

    const srcAppBefore = { ...srcScene.hubs.get('hub:src/app')! };
    const plan = buildAreaFocusTransitionPlan({
      transitionGeneration: 1,
      sourceScene: srcScene,
      targetScene: tgtScene,
    });

    const s0 = sampleAreaFocusTransition(plan, 0);
    const s25 = sampleAreaFocusTransition(plan, 0.25);
    const s50 = sampleAreaFocusTransition(plan, 0.5);
    const s75 = sampleAreaFocusTransition(plan, 0.75);
    const s100 = sampleAreaFocusTransition(plan, 1);

    // Source not mutated
    expect(srcScene.hubs.get('hub:src/app')?.sx).toBe(srcAppBefore.sx);

    // Shared hub exact endpoints and monotonic interpolation
    const app0 = s0.hubs.get('hub:src/app')!;
    const app25 = s25.hubs.get('hub:src/app')!;
    const app50 = s50.hubs.get('hub:src/app')!;
    const app75 = s75.hubs.get('hub:src/app')!;
    const app100 = s100.hubs.get('hub:src/app')!;
    expect(app0.sx).toBeCloseTo(srcScene.hubs.get('hub:src/app')!.sx, 6);
    expect(app0.sy).toBeCloseTo(srcScene.hubs.get('hub:src/app')!.sy, 6);
    expect(app100.sx).toBeCloseTo(tgtScene.hubs.get('hub:src/app')!.sx, 6);
    expect(app100.sy).toBeCloseTo(tgtScene.hubs.get('hub:src/app')!.sy, 6);
    expect(app0.sx).toBeGreaterThan(app25.sx);
    expect(app25.sx).toBeGreaterThan(app50.sx);
    expect(app50.sx).toBeGreaterThan(app75.sx);
    expect(app75.sx).toBeGreaterThan(app100.sx);
    expect(app50.pickable).toBe(true);

    // Exiting hub stays strictly stationary in CSS pixels and non-pickable
    const exitSrc = srcScene.hubs.get('hub:src/exitOnly')!;
    for (const sample of [s0, s25, s50]) {
      const m = sample.hubs.get('hub:src/exitOnly')!;
      expect(m.sx).toBeCloseTo(exitSrc.sx, 6);
      expect(m.sy).toBeCloseTo(exitSrc.sy, 6);
      expect(m.pickable).toBe(false);
    }
    expect(s0.hubs.get('hub:src/exitOnly')!.alpha).toBe(1);
    expect(s25.hubs.get('hub:src/exitOnly')!.alpha).toBeGreaterThan(s50.hubs.get('hub:src/exitOnly')!.alpha);
    expect(s75.hubs.has('hub:src/exitOnly')).toBe(false);
    expect(s100.hubs.has('hub:src/exitOnly')).toBe(false);

    // Entering hub stays strictly stationary at target CSS pixels and respects alpha >= 0.5 pick gate
    const enterTgt = tgtScene.hubs.get('hub:src/enterOnly')!;
    for (const sample of [s0, s25, s50, s75, s100]) {
      const m = sample.hubs.get('hub:src/enterOnly')!;
      expect(m.sx).toBeCloseTo(enterTgt.sx, 6);
      expect(m.sy).toBeCloseTo(enterTgt.sy, 6);
      expect(m.pickable).toBe(m.alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD);
    }
    expect(s0.hubs.get('hub:src/enterOnly')!.alpha).toBe(0);
    expect(s25.hubs.get('hub:src/enterOnly')!.alpha).toBe(0);
    expect(s50.hubs.get('hub:src/enterOnly')!.alpha).toBeLessThan(PICKABLE_ENTERING_ALPHA_THRESHOLD);
    expect(s50.hubs.get('hub:src/enterOnly')!.pickable).toBe(false);
    expect(s75.hubs.get('hub:src/enterOnly')!.alpha).toBeGreaterThan(PICKABLE_ENTERING_ALPHA_THRESHOLD);
    expect(s75.hubs.get('hub:src/enterOnly')!.pickable).toBe(true);
    expect(s100.hubs.get('hub:src/enterOnly')!.alpha).toBe(1);
  });

  it('reprojects cleanly under live user pan/zoom mid-transition without breaking settled destination', () => {
    const vpBase = { x: 400, y: 300, k: 1.0 };
    const vpUser = { x: 480, y: 260, k: 1.5 };

    const src = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'a',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vpBase,
      hubs: [makeHub('src/a', 0, 0), makeHub('src/exit', -100, 50)],
      files: [],
      edges: [],
    });
    const tgt = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'b',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vpBase,
      hubs: [makeHub('src/a', 60, -20)],
      files: [],
      edges: [],
    });

    const plan = buildAreaFocusTransitionPlan({
      transitionGeneration: 1,
      sourceScene: src,
      targetScene: tgt,
    });
    const sampledEnd = sampleAreaFocusTransition(plan, 1, vpUser);
    const settledAtUserVp = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'b',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vpUser,
      hubs: [makeHub('src/a', 60, -20)],
      files: [],
      edges: [],
    });
    expect(sampledEnd.hubs.get('hub:src/a')!.sx).toBeCloseTo(
      settledAtUserVp.hubs.get('hub:src/a')!.sx,
      5
    );
    expect(sampledEnd.hubs.get('hub:src/a')!.sy).toBeCloseTo(
      settledAtUserVp.hubs.get('hub:src/a')!.sy,
      5
    );
  });

  it('implements all 9 C4 edge classifications, boundary attachment, de Casteljau trimming, membership, and coincident-center safety', () => {
    const vp = { x: 500, y: 400, k: 1.0 };

    // Verify exact de Casteljau sub-arc equivalence against original quadratic Bezier
    const sub = trimQuadraticBezierSubArc(0, 0, 100, -80, 200, 0, 0.25, 0.75, 20);
    const evalOrig = (t: number) => {
      const u = 1 - t;
      return {
        x: u * u * 0 + 2 * u * t * 100 + t * t * 200,
        y: u * u * 0 + 2 * u * t * -80 + t * t * 0,
      };
    };
    expect(sub.q0x).toBeCloseTo(evalOrig(0.25).x, 6);
    expect(sub.q0y).toBeCloseTo(evalOrig(0.25).y, 6);
    expect(sub.q2x).toBeCloseTo(evalOrig(0.75).x, 6);
    expect(sub.q2y).toBeCloseTo(evalOrig(0.75).y, 6);
    const subMid = {
      x: 0.25 * sub.q0x + 0.5 * sub.q1x + 0.25 * sub.q2x,
      y: 0.25 * sub.q0y + 0.5 * sub.q1y + 0.25 * sub.q2y,
    };
    expect(subMid.x).toBeCloseTo(evalOrig(0.5).x, 6);
    expect(subMid.y).toBeCloseTo(evalOrig(0.5).y, 6);

    const srcScene = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'O',
      appearance: 'detailed',
      cssWidth: 1000,
      cssHeight: 800,
      viewport: vp,
      hubs: [
        makeHub('A', -120, 0),
        makeHub('B', 120, 0),
        makeHub('Exit1', -260, -140),
        makeHub('Exit2', -260, 140),
      ],
      files: [makeFile('fA', 'A', -120, -90, false)],
      edges: [
        makeSceneEdge('e_shared', 'hub:A', 'hub:B', { isBidirectional: false }),
        makeSceneEdge('e_retract_src', 'hub:A', 'hub:Exit1'),
        makeSceneEdge('e_retract_tgt', 'hub:Exit1', 'hub:B'),
        makeSceneEdge('e_fade_fixed', 'hub:Exit1', 'hub:Exit2'),
        makeSceneEdge('e_fade_track', 'hub:B', 'hub:A'),
        makeSceneEdge('spoke:A->fA', 'hub:A', 'fA', { kind: 'membership', sourceAreaId: 'A', targetAreaId: 'A' }),
        // Coincident center edge must be safely suppressed without NaN
        makeSceneEdge('e_coincident', 'hub:A', 'hub:A'),
      ],
    });

    const tgtScene = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'N',
      appearance: 'detailed',
      cssWidth: 1000,
      cssHeight: 800,
      viewport: vp,
      hubs: [
        makeHub('A', -60, -30),
        makeHub('B', 160, 40),
        makeHub('Enter1', 260, -140),
        makeHub('Enter2', 260, 140),
      ],
      files: [makeFile('fA', 'A', -60, -120, false)],
      edges: [
        makeSceneEdge('e_shared', 'hub:A', 'hub:B', { isBidirectional: true }),
        makeSceneEdge('e_ext_src', 'hub:B', 'hub:Enter1'),
        makeSceneEdge('e_ext_tgt', 'hub:Enter1', 'hub:A'),
        makeSceneEdge('e_enter_fixed', 'hub:Enter1', 'hub:Enter2'),
        makeSceneEdge('e_enter_track', 'hub:A', 'hub:B', { kind: 'file' }),
        makeSceneEdge('spoke:A->fA', 'hub:A', 'fA', { kind: 'membership', sourceAreaId: 'A', targetAreaId: 'A' }),
      ],
    });

    const plan = buildAreaFocusTransitionPlan({
      transitionGeneration: 1,
      sourceScene: srcScene,
      targetScene: tgtScene,
    });

    const classById = new Map(plan.edgeTracks.map((t) => [`${t.kind}:${t.id}`, t.classKind]));
    expect(classById.get('area_aggregate:e_shared')).toBe('shared');
    expect(classById.get('area_aggregate:e_retract_src')).toBe('retract_to_source');
    expect(classById.get('area_aggregate:e_retract_tgt')).toBe('retract_to_target');
    expect(classById.get('area_aggregate:e_fade_fixed')).toBe('fade_fixed');
    expect(classById.get('area_aggregate:e_fade_track')).toBe('fade_tracking');
    expect(classById.get('area_aggregate:e_ext_src')).toBe('extend_from_source');
    expect(classById.get('area_aggregate:e_ext_tgt')).toBe('extend_to_target');
    expect(classById.get('area_aggregate:e_enter_fixed')).toBe('enter_fixed');
    expect(classById.get('file:e_enter_track')).toBe('enter_tracking');
    expect(classById.get('membership:spoke:A->fA')).toBe('shared');
    expect(classById.has('area_aggregate:e_coincident')).toBe(false);

    const early = sampleAreaFocusTransition(plan, 0.25);
    const mid = sampleAreaFocusTransition(plan, 0.5);
    const late = sampleAreaFocusTransition(plan, 0.75);

    // Retract to source attaches start to live moving A boundary and shrinks trimEnd
    const retSrcEarly = early.edges.get('area_aggregate:e_retract_src')!;
    const aEarly = early.hubs.get('hub:A')!;
    const exit1Early = early.hubs.get('hub:Exit1')!;
    const expectedAttachA = intersectShapeBoundary(aEarly.sx, aEarly.sy, exit1Early.sx, exit1Early.sy, {
      kind: 'circle',
      radius: 24,
    });
    expect(Math.hypot(retSrcEarly.q0x - expectedAttachA.x, retSrcEarly.q0y - expectedAttachA.y)).toBeLessThan(0.5);
    expect(retSrcEarly.trimStart).toBe(0);
    expect(retSrcEarly.trimEnd).toBeLessThan(1);
    expect(retSrcEarly.pickable).toBe(false);

    // Retract to target keeps arrowhead at live moving B boundary
    const retTgtEarly = early.edges.get('area_aggregate:e_retract_tgt')!;
    const bEarly = early.hubs.get('hub:B')!;
    const expectedAttachB = intersectShapeBoundary(bEarly.sx, bEarly.sy, exit1Early.sx, exit1Early.sy, {
      kind: 'circle',
      radius: 24,
    });
    expect(Math.hypot(retTgtEarly.q2x - expectedAttachB.x, retTgtEarly.q2y - expectedAttachB.y)).toBeLessThan(0.5);
    expect(retTgtEarly.trimEnd).toBe(1);
    expect(retTgtEarly.trimStart).toBeGreaterThan(0);

    // Extend to target grows backward (trimStart 1->0) while keeping arrow pointing into live target A
    const extTgtMid = mid.edges.get('area_aggregate:e_ext_tgt')!;
    const extTgtLate = late.edges.get('area_aggregate:e_ext_tgt')!;
    expect(extTgtMid.trimEnd).toBe(1);
    expect(extTgtMid.trimStart).toBeGreaterThan(extTgtLate.trimStart);
    const aMid = mid.hubs.get('hub:A')!;
    const enter1Mid = mid.hubs.get('hub:Enter1')!;
    const expectedTargetAngle = Math.atan2(aMid.sy - enter1Mid.sy, aMid.sx - enter1Mid.sx);
    expect(Math.abs(extTgtMid.arrowAngle - expectedTargetAngle)).toBeLessThan(0.05);

    // Membership spoke never renders an arrow
    expect(mid.edges.get('membership:spoke:A->fA')!.hasArrow).toBe(false);

    // Very short retracting tip suppresses arrow cleanly below MIN_ARROW_LENGTH_CSS_PX
    const nearlyDone = sampleAreaFocusTransition(plan, 0.54);
    const maybeShort = nearlyDone.edges.get('area_aggregate:e_retract_src');
    if (maybeShort && Math.hypot(maybeShort.q2x - maybeShort.q0x, maybeShort.q2y - maybeShort.q0y) < MIN_ARROW_LENGTH_CSS_PX) {
      expect(maybeShort.hasArrow).toBe(false);
    }
  });

  it('continues coherently on rapid A->B->A retarget without duplicating IDs or popping partial edges', () => {
    const vp = { x: 400, y: 300, k: 1 };
    const sceneA = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'A',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vp,
      hubs: [makeHub('A', 0, 0), makeHub('B', 140, 0), makeHub('D', -140, 0)],
      files: [],
      edges: [makeSceneEdge('A->D', 'hub:A', 'hub:D'), makeSceneEdge('A->B', 'hub:A', 'hub:B')],
    });
    const sceneB = buildPresentedAreaScene({
      revisionKey: 'r1',
      scopeKey: 'B',
      appearance: 'compact',
      cssWidth: 800,
      cssHeight: 600,
      viewport: vp,
      hubs: [makeHub('A', -100, 30), makeHub('B', 0, 0), makeHub('E', 140, 0)],
      files: [],
      edges: [makeSceneEdge('A->B', 'hub:A', 'hub:B'), makeSceneEdge('B->E', 'hub:B', 'hub:E')],
    });

    const planAB = buildAreaFocusTransitionPlan({
      transitionGeneration: 1,
      sourceScene: sceneA,
      targetScene: sceneB,
    });
    // Interrupt at p=0.35 where D is still visibly fading and A->D is partially retracted
    const midAB = sampleAreaFocusTransition(planAB, 0.35);
    const dMid = midAB.hubs.get('hub:D')!;
    const edgeADMid = midAB.edges.get('area_aggregate:A->D')!;
    expect(dMid.alpha).toBeGreaterThan(0.1);
    expect(dMid.alpha).toBeLessThan(0.9);
    expect(edgeADMid.trimEnd).toBeGreaterThan(0.1);
    expect(edgeADMid.trimEnd).toBeLessThan(0.9);

    // Retarget back to A from actual midAB painted frame
    const planBA = buildAreaFocusTransitionPlan({
      transitionGeneration: 2,
      sourceScene: midAB,
      targetScene: sceneA,
    });
    const startBA = sampleAreaFocusTransition(planBA, 0);
    expect(startBA.hubs.get('hub:D')!.alpha).toBeCloseTo(dMid.alpha, 5);
    expect(startBA.hubs.get('hub:D')!.sx).toBeCloseTo(dMid.sx, 5);
    expect(startBA.edges.get('area_aggregate:A->D')!.trimEnd).toBeCloseTo(edgeADMid.trimEnd, 5);
    expect(startBA.edges.get('area_aggregate:A->D')!.alpha).toBeCloseTo(edgeADMid.alpha, 5);

    const settledBA = sampleAreaFocusTransition(planBA, 1);
    expect(settledBA.hubs.get('hub:D')!.alpha).toBe(1);
    expect(settledBA.edges.get('area_aggregate:A->D')!.trimEnd).toBe(1);
    expect(settledBA.hubs.has('hub:E')).toBe(false);
  });

  it('preserves canonical Overview ledger and node counts across focus rearrangement', () => {
    const nodes: FileNode[] = [
      { id: 'a1', relative_path: 'src/a/a1.ts', filename: 'a1.ts', language: 'typescript', size_bytes: 100, file_kind: 'Source', analysis_status: 'Analyzed', direct_dependency_count: 1, direct_dependent_count: 0 },
      { id: 'b1', relative_path: 'src/b/b1.ts', filename: 'b1.ts', language: 'typescript', size_bytes: 100, file_kind: 'Source', analysis_status: 'Analyzed', direct_dependency_count: 1, direct_dependent_count: 1 },
      { id: 'c1', relative_path: 'src/c/c1.ts', filename: 'c1.ts', language: 'typescript', size_bytes: 100, file_kind: 'Source', analysis_status: 'Analyzed', direct_dependency_count: 0, direct_dependent_count: 2 },
      { id: 'd1', relative_path: 'src/d/d1.ts', filename: 'd1.ts', language: 'typescript', size_bytes: 100, file_kind: 'Source', analysis_status: 'Analyzed', direct_dependency_count: 0, direct_dependent_count: 1 },
    ];
    const edges: DependencyEdge[] = [
      { id: 'e1', source_file_id: 'a1', target_file_id: 'b1', relationship_kind: 'Import', resolution_status: 'ResolvedInternal', evidence: [] },
      { id: 'e2', source_file_id: 'b1', target_file_id: 'a1', relationship_kind: 'Import', resolution_status: 'ResolvedInternal', evidence: [] },
      { id: 'e3', source_file_id: 'a1', target_file_id: 'c1', relationship_kind: 'Import', resolution_status: 'ResolvedInternal', evidence: [] },
      { id: 'e4', source_file_id: 'a1', target_file_id: 'd1', relationship_kind: 'Import', resolution_status: 'ResolvedInternal', evidence: [] },
      { id: 'e5', source_file_id: 'b1', target_file_id: 'c1', relationship_kind: 'Import', resolution_status: 'ResolvedInternal', evidence: [] },
    ];
    const snapshot: GraphSnapshot = {
      schema_version: '1.0',
      repository_id: 'test-repo',
      revision: 1,
      nodes,
      edges,
      coverage: { total_discovered: 4, total_analyzed: 4, total_excluded: 0, total_issues: 0, is_complete: true },
      issues: [],
    };
    const structure = deriveRepositoryStructure(nodes, edges);
    const modelA = buildNormal2DOverviewModel({ snapshot, structure, focusedAreaId: 'src/a', nodeAppearance: 'compact', languageFilter: 'all' });
    const modelB = buildNormal2DOverviewModel({ snapshot, structure, focusedAreaId: 'src/b', nodeAppearance: 'compact', languageFilter: 'all' });

    const ledgerB = computeAreaMapLedger({
      edges: modelB.edges,
      visibleEdges: modelB.edges,
      nodeAppearance: 'compact',
      linksPolicy: 'auto',
    });
    expect(modelA.hubs.map((h) => h.areaId).sort()).toEqual(['src/a', 'src/b', 'src/c', 'src/d']);
    expect(modelB.hubs.map((h) => h.areaId).sort()).toEqual(['src/a', 'src/b', 'src/c']);
    expect(ledgerB.eligible).toBe(3);
    expect(ledgerB.represented).toBe(3);
  });
});
