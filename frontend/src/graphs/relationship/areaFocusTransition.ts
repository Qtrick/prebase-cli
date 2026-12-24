import { intersectShapeBoundary } from '../../utils/comparison2DLayout';
import type { CameraPose2D } from '../../utils/motionPolicy';

export const PICKABLE_ENTERING_ALPHA_THRESHOLD = 0.5;
export const MIN_ARROW_LENGTH_CSS_PX = 7;
export const SCENE_ALPHA_VISIBLE_EPS = 0.01;
export const SCENE_TRIM_VISIBLE_EPS = 0.01;

export type MarkPhase = 'shared' | 'entering' | 'exiting' | 'settled';

export type EdgeTransitionClass =
  | 'settled'
  | 'shared'
  | 'retract_to_source'
  | 'retract_to_target'
  | 'fade_fixed'
  | 'fade_tracking'
  | 'extend_from_source'
  | 'extend_to_target'
  | 'enter_fixed'
  | 'enter_tracking';

export type SceneMarkShape =
  | { kind: 'circle'; radiusPx: number }
  | { kind: 'rect'; widthPx: number; heightPx: number; cornerRadiusPx: number };

export interface PresentedMark<TMeta = unknown> {
  id: string;
  markKind: 'hub' | 'file';
  areaId: string;
  label: string;
  sx: number;
  sy: number;
  shape: SceneMarkShape;
  alpha: number;
  phase: MarkPhase;
  pickable: boolean;
  isFocused?: boolean;
  isExternalContext?: boolean;
  totalCount?: number;
  visibleCount?: number;
  collapsedCount?: number;
  meta?: TMeta;
}

export interface PresentedEdge<TMeta = unknown> {
  key: string;
  id: string;
  kind: 'membership' | 'area_aggregate' | 'file';
  sourceId: string;
  targetId: string;
  sourceAreaId: string;
  targetAreaId: string;
  sx1: number;
  sy1: number;
  sx2: number;
  sy2: number;
  ctrlX: number;
  ctrlY: number;
  q0x: number;
  q0y: number;
  q1x: number;
  q1y: number;
  q2x: number;
  q2y: number;
  trimStart: number;
  trimEnd: number;
  curveOffsetPx: number;
  alpha: number;
  classKind: EdgeTransitionClass;
  arrowAngle: number;
  hasArrow: boolean;
  points: Array<{ x: number; y: number }>;
  pickable: boolean;
  count: number;
  isBidirectional: boolean;
  meta?: TMeta;
}

export interface PresentedAreaScene<THubMeta = unknown, TFileMeta = unknown, TEdgeMeta = unknown> {
  revisionKey: string;
  scopeKey: string;
  appearance: 'compact' | 'detailed';
  cssWidth: number;
  cssHeight: number;
  viewport: CameraPose2D;
  hubs: Map<string, PresentedMark<THubMeta>>;
  files: Map<string, PresentedMark<TFileMeta>>;
  edges: Map<string, PresentedEdge<TEdgeMeta>>;
  logicalTargetHubIds: string[];
  logicalTargetFileIds: string[];
  progress: number;
  phase: 'settled' | 'animating';
}

export interface SceneHubInput<THubMeta = unknown> {
  id: string;
  areaId: string;
  title: string;
  cx: number;
  cy: number;
  radius: number;
  isFocused?: boolean;
  isExternalContext?: boolean;
  totalCount?: number;
  visibleCount?: number;
  collapsedCount?: number;
  meta?: THubMeta;
}

export interface SceneFileInput<TFileMeta = unknown> {
  id: string;
  areaId: string;
  label: string;
  cx: number;
  cy: number;
  radius: number;
  width: number;
  height: number;
  dotMode?: boolean;
  meta?: TFileMeta;
}

export interface SceneEdgeInput<TEdgeMeta = unknown> {
  id: string;
  kind: 'membership' | 'area_aggregate' | 'file';
  sourceId: string;
  targetId: string;
  sourceAreaId: string;
  targetAreaId: string;
  count: number;
  isBidirectional?: boolean;
  meta?: TEdgeMeta;
}

interface MarkTransitionTrack<TMeta = unknown> {
  id: string;
  markKind: 'hub' | 'file';
  phase: 'shared' | 'exiting' | 'entering';
  from: PresentedMark<TMeta> | null;
  to: PresentedMark<TMeta> | null;
}

interface EdgeTransitionTrack<TEdgeMeta = unknown> {
  key: string;
  id: string;
  kind: 'membership' | 'area_aggregate' | 'file';
  sourceId: string;
  targetId: string;
  sourceAreaId: string;
  targetAreaId: string;
  classKind: Exclude<EdgeTransitionClass, 'settled'>;
  from: PresentedEdge<TEdgeMeta> | null;
  to: PresentedEdge<TEdgeMeta> | null;
  count: number;
  isBidirectional: boolean;
  meta?: TEdgeMeta;
}

export interface AreaFocusTransitionPlan<
  THubMeta = unknown,
  TFileMeta = unknown,
  TEdgeMeta = unknown,
> {
  transitionGeneration: number;
  revisionKey: string;
  fromScopeKey: string;
  toScopeKey: string;
  appearance: 'compact' | 'detailed';
  cssWidth: number;
  cssHeight: number;
  targetViewport: CameraPose2D;
  targetScene: PresentedAreaScene<THubMeta, TFileMeta, TEdgeMeta>;
  hubTracks: MarkTransitionTrack<THubMeta>[];
  fileTracks: MarkTransitionTrack<TFileMeta>[];
  edgeTracks: EdgeTransitionTrack<TEdgeMeta>[];
  logicalTargetHubIds: string[];
  logicalTargetFileIds: string[];
}

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function toBoundaryShape(shape: SceneMarkShape) {
  return shape.kind === 'circle'
    ? ({ kind: 'circle', radius: shape.radiusPx } as const)
    : ({ kind: 'rect', width: shape.widthPx, height: shape.heightPx } as const);
}

function interpolateMarkShape(
  from: SceneMarkShape,
  to: SceneMarkShape,
  t: number
): SceneMarkShape {
  if (from.kind === 'circle' && to.kind === 'circle') {
    return { kind: 'circle', radiusPx: lerp(from.radiusPx, to.radiusPx, t) };
  }
  if (from.kind === 'rect' && to.kind === 'rect') {
    return {
      kind: 'rect',
      widthPx: lerp(from.widthPx, to.widthPx, t),
      heightPx: lerp(from.heightPx, to.heightPx, t),
      cornerRadiusPx: lerp(from.cornerRadiusPx, to.cornerRadiusPx, t),
    };
  }
  // Cross-representation transition (dot <-> card): switch at midpoint with smooth footprint
  if (t < 0.5) return from;
  return to;
}

function evalQuadPoint(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  t: number
): { x: number; y: number } {
  const u = 1 - t;
  return {
    x: u * u * p0x + 2 * u * t * p1x + t * t * p2x,
    y: u * u * p0y + 2 * u * t * p1y + t * t * p2y,
  };
}

function evalQuadDerivative(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  t: number
): { dx: number; dy: number } {
  return {
    dx: 2 * (1 - t) * (p1x - p0x) + 2 * t * (p2x - p1x),
    dy: 2 * (1 - t) * (p1y - p0y) + 2 * t * (p2y - p1y),
  };
}

/**
 * Exact de Casteljau quadratic Bezier sub-arc extraction over `[u0, u1]` in `[0, 1]`.
 * Preserves semantic tangent direction and avoids midpoint scaling artifacts.
 */
export function trimQuadraticBezierSubArc(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  u0: number,
  u1: number,
  steps = 16
): {
  q0x: number;
  q0y: number;
  q1x: number;
  q1y: number;
  q2x: number;
  q2y: number;
  arrowAngle: number;
  chordLengthPx: number;
  points: Array<{ x: number; y: number }>;
} {
  const a = clamp01(u0);
  const b = Math.max(a, clamp01(u1));
  const q0 = evalQuadPoint(p0x, p0y, p1x, p1y, p2x, p2y, a);
  const q2 = evalQuadPoint(p0x, p0y, p1x, p1y, p2x, p2y, b);
  // Symmetric quadratic blossom B(a, b) yields the exact sub-arc control point.
  const q1x = (1 - a) * ((1 - b) * p0x + b * p1x) + a * ((1 - b) * p1x + b * p2x);
  const q1y = (1 - a) * ((1 - b) * p0y + b * p1y) + a * ((1 - b) * p1y + b * p2y);

  const chordLengthPx = Math.hypot(q2.x - q0.x, q2.y - q0.y);
  const deriv = evalQuadDerivative(p0x, p0y, p1x, p1y, p2x, p2y, b);
  const fallbackDx = q2.x - q0.x;
  const fallbackDy = q2.y - q0.y;
  const arrowAngle =
    Math.hypot(deriv.dx, deriv.dy) > 1e-4
      ? Math.atan2(deriv.dy, deriv.dx)
      : Math.atan2(fallbackDy, fallbackDx);

  const isStraight =
    Math.abs((q1x - q0.x) * (q2.y - q0.y) - (q1y - q0.y) * (q2.x - q0.x)) < 0.05;
  const sampleSteps = isStraight ? 1 : Math.max(2, steps);
  const points: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= sampleSteps; i++) {
    points.push(evalQuadPoint(q0.x, q0.y, q1x, q1y, q2.x, q2.y, i / sampleSteps));
  }

  return {
    q0x: q0.x,
    q0y: q0.y,
    q1x,
    q1y,
    q2x: q2.x,
    q2y: q2.y,
    arrowAngle,
    chordLengthPx,
    points,
  };
}

function buildEdgeGeometryFromMarks<TEdgeMeta>(params: {
  key: string;
  id: string;
  kind: 'membership' | 'area_aggregate' | 'file';
  sourceId: string;
  targetId: string;
  sourceAreaId: string;
  targetAreaId: string;
  srcMark: { sx: number; sy: number; shape: SceneMarkShape };
  tgtMark: { sx: number; sy: number; shape: SceneMarkShape };
  curveOffsetPx: number;
  trimStart: number;
  trimEnd: number;
  alpha: number;
  classKind: EdgeTransitionClass;
  pickable: boolean;
  count: number;
  isBidirectional: boolean;
  meta?: TEdgeMeta;
}): PresentedEdge<TEdgeMeta> | null {
  const {
    key,
    id,
    kind,
    sourceId,
    targetId,
    sourceAreaId,
    targetAreaId,
    srcMark,
    tgtMark,
    curveOffsetPx,
    trimStart,
    trimEnd,
    alpha,
    classKind,
    pickable,
    count,
    isBidirectional,
    meta,
  } = params;

  const centerDx = tgtMark.sx - srcMark.sx;
  const centerDy = tgtMark.sy - srcMark.sy;
  const centerLen = Math.hypot(centerDx, centerDy);
  if (centerLen < 1e-3) {
    return null;
  }

  const sPt = intersectShapeBoundary(
    srcMark.sx,
    srcMark.sy,
    tgtMark.sx,
    tgtMark.sy,
    toBoundaryShape(srcMark.shape)
  );
  const ePt = intersectShapeBoundary(
    tgtMark.sx,
    tgtMark.sy,
    srcMark.sx,
    srcMark.sy,
    toBoundaryShape(tgtMark.shape)
  );

  const dx = ePt.x - sPt.x;
  const dy = ePt.y - sPt.y;
  const len = Math.hypot(dx, dy);
  if (len < 1.5) {
    return null;
  }

  const nx = -dy / len;
  const ny = dx / len;
  const maxCurve = Math.min(Math.abs(curveOffsetPx), len * 0.28) * Math.sign(curveOffsetPx);
  const ctrlX = (sPt.x + ePt.x) / 2 + nx * maxCurve;
  const ctrlY = (sPt.y + ePt.y) / 2 + ny * maxCurve;

  const trimmed = trimQuadraticBezierSubArc(
    sPt.x,
    sPt.y,
    ctrlX,
    ctrlY,
    ePt.x,
    ePt.y,
    trimStart,
    trimEnd
  );

  const hasArrow =
    kind !== 'membership' &&
    trimmed.chordLengthPx >= MIN_ARROW_LENGTH_CSS_PX &&
    alpha > SCENE_ALPHA_VISIBLE_EPS;

  return {
    key,
    id,
    kind,
    sourceId,
    targetId,
    sourceAreaId,
    targetAreaId,
    sx1: sPt.x,
    sy1: sPt.y,
    sx2: ePt.x,
    sy2: ePt.y,
    ctrlX,
    ctrlY,
    q0x: trimmed.q0x,
    q0y: trimmed.q0y,
    q1x: trimmed.q1x,
    q1y: trimmed.q1y,
    q2x: trimmed.q2x,
    q2y: trimmed.q2y,
    trimStart: clamp01(trimStart),
    trimEnd: Math.max(clamp01(trimStart), clamp01(trimEnd)),
    curveOffsetPx: maxCurve,
    alpha: clamp01(alpha),
    classKind,
    arrowAngle: trimmed.arrowAngle,
    hasArrow,
    points: trimmed.points,
    pickable: pickable && alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD && trimmed.chordLengthPx >= 1.5,
    count,
    isBidirectional,
    meta,
  };
}

export function buildPresentedAreaScene<THubMeta = unknown, TFileMeta = unknown, TEdgeMeta = unknown>(params: {
  revisionKey: string;
  scopeKey: string;
  appearance: 'compact' | 'detailed';
  cssWidth: number;
  cssHeight: number;
  viewport: CameraPose2D;
  hubs: ReadonlyArray<SceneHubInput<THubMeta>>;
  files: ReadonlyArray<SceneFileInput<TFileMeta>>;
  edges: ReadonlyArray<SceneEdgeInput<TEdgeMeta>>;
  minHubScreenRadius?: number;
  minDotScreenRadius?: number;
}): PresentedAreaScene<THubMeta, TFileMeta, TEdgeMeta> {
  const {
    revisionKey,
    scopeKey,
    appearance,
    cssWidth,
    cssHeight,
    viewport,
    hubs: rawHubs,
    files: rawFiles,
    edges: rawEdges,
    minHubScreenRadius = 11,
    minDotScreenRadius = 3.5,
  } = params;

  const vp = viewport;
  const hubs = new Map<string, PresentedMark<THubMeta>>();
  const files = new Map<string, PresentedMark<TFileMeta>>();
  const edges = new Map<string, PresentedEdge<TEdgeMeta>>();
  const markById = new Map<string, PresentedMark<unknown>>();

  for (const h of rawHubs) {
    const sx = vp.x + h.cx * vp.k;
    const sy = vp.y + h.cy * vp.k;
    const radiusPx = Math.max(minHubScreenRadius, h.radius * vp.k);
    const mark: PresentedMark<THubMeta> = {
      id: h.id,
      markKind: 'hub',
      areaId: h.areaId,
      label: h.title,
      sx,
      sy,
      shape: { kind: 'circle', radiusPx },
      alpha: 1,
      phase: 'settled',
      pickable: true,
      isFocused: h.isFocused,
      isExternalContext: h.isExternalContext,
      totalCount: h.totalCount,
      visibleCount: h.visibleCount,
      collapsedCount: h.collapsedCount,
      meta: h.meta,
    };
    hubs.set(h.id, mark);
    markById.set(h.id, mark);
  }

  for (const f of rawFiles) {
    const sx = vp.x + f.cx * vp.k;
    const sy = vp.y + f.cy * vp.k;
    const isDot = f.dotMode ?? vp.k < 0.62;
    const shape: SceneMarkShape = isDot
      ? { kind: 'circle', radiusPx: Math.max(minDotScreenRadius, f.radius * vp.k) }
      : {
          kind: 'rect',
          widthPx: f.width * vp.k,
          heightPx: f.height * vp.k,
          cornerRadiusPx: 6 * vp.k,
        };
    const mark: PresentedMark<TFileMeta> = {
      id: f.id,
      markKind: 'file',
      areaId: f.areaId,
      label: f.label,
      sx,
      sy,
      shape,
      alpha: 1,
      phase: 'settled',
      pickable: true,
      meta: f.meta,
    };
    files.set(f.id, mark);
    markById.set(f.id, mark);
  }

  for (const e of rawEdges) {
    const srcMark = markById.get(e.sourceId);
    const tgtMark = markById.get(e.targetId);
    if (!srcMark || !tgtMark) continue;
    const centerCssLen = Math.hypot(tgtMark.sx - srcMark.sx, tgtMark.sy - srcMark.sy);
    const curveOffsetPx = e.isBidirectional
      ? Math.min(26 * vp.k, centerCssLen * 0.14)
      : 0;
    const key = `${e.kind}:${e.id}`;
    const built = buildEdgeGeometryFromMarks({
      key,
      id: e.id,
      kind: e.kind,
      sourceId: e.sourceId,
      targetId: e.targetId,
      sourceAreaId: e.sourceAreaId,
      targetAreaId: e.targetAreaId,
      srcMark,
      tgtMark,
      curveOffsetPx,
      trimStart: 0,
      trimEnd: 1,
      alpha: 1,
      classKind: 'settled',
      pickable: e.kind !== 'membership',
      count: e.count,
      isBidirectional: Boolean(e.isBidirectional),
      meta: e.meta,
    });
    if (built) {
      edges.set(key, built);
    }
  }

  return {
    revisionKey,
    scopeKey,
    appearance,
    cssWidth,
    cssHeight,
    viewport: { ...vp },
    hubs,
    files,
    edges,
    logicalTargetHubIds: Array.from(hubs.keys()),
    logicalTargetFileIds: Array.from(files.keys()),
    progress: 1,
    phase: 'settled',
  };
}

export function buildAreaFocusTransitionPlan<THubMeta = unknown, TFileMeta = unknown, TEdgeMeta = unknown>(params: {
  transitionGeneration: number;
  sourceScene: PresentedAreaScene<THubMeta, TFileMeta, TEdgeMeta>;
  targetScene: PresentedAreaScene<THubMeta, TFileMeta, TEdgeMeta>;
}): AreaFocusTransitionPlan<THubMeta, TFileMeta, TEdgeMeta> {
  const { transitionGeneration, sourceScene, targetScene } = params;

  const hubTracks: MarkTransitionTrack<THubMeta>[] = [];
  const fileTracks: MarkTransitionTrack<TFileMeta>[] = [];
  const markClassById = new Map<string, 'shared' | 'exiting' | 'entering'>();

  const classifyMarks = <TMeta>(
    srcMap: Map<string, PresentedMark<TMeta>>,
    tgtMap: Map<string, PresentedMark<TMeta>>,
    markKind: 'hub' | 'file',
    out: MarkTransitionTrack<TMeta>[]
  ) => {
    for (const [id, src] of srcMap) {
      if (src.alpha <= SCENE_ALPHA_VISIBLE_EPS) continue;
      const tgt = tgtMap.get(id);
      if (tgt) {
        markClassById.set(id, 'shared');
        out.push({ id, markKind, phase: 'shared', from: src, to: tgt });
      } else {
        markClassById.set(id, 'exiting');
        out.push({ id, markKind, phase: 'exiting', from: src, to: null });
      }
    }
    for (const [id, tgt] of tgtMap) {
      const src = srcMap.get(id);
      if (!src || src.alpha <= SCENE_ALPHA_VISIBLE_EPS) {
        markClassById.set(id, 'entering');
        out.push({ id, markKind, phase: 'entering', from: null, to: tgt });
      }
    }
  };

  classifyMarks(sourceScene.hubs, targetScene.hubs, 'hub', hubTracks);
  classifyMarks(sourceScene.files, targetScene.files, 'file', fileTracks);

  const edgeTracks: EdgeTransitionTrack<TEdgeMeta>[] = [];

  for (const [key, srcEdge] of sourceScene.edges) {
    if (
      srcEdge.alpha <= SCENE_ALPHA_VISIBLE_EPS ||
      srcEdge.trimEnd - srcEdge.trimStart <= SCENE_TRIM_VISIBLE_EPS
    ) {
      continue;
    }
    const tgtEdge = targetScene.edges.get(key);
    if (tgtEdge) {
      edgeTracks.push({
        key,
        id: tgtEdge.id,
        kind: tgtEdge.kind,
        sourceId: tgtEdge.sourceId,
        targetId: tgtEdge.targetId,
        sourceAreaId: tgtEdge.sourceAreaId,
        targetAreaId: tgtEdge.targetAreaId,
        classKind: 'shared',
        from: srcEdge,
        to: tgtEdge,
        count: tgtEdge.count,
        isBidirectional: tgtEdge.isBidirectional,
        meta: tgtEdge.meta,
      });
    } else {
      const srcCls = markClassById.get(srcEdge.sourceId);
      const tgtCls = markClassById.get(srcEdge.targetId);
      const srcSurvives = srcCls === 'shared' || srcCls === 'entering';
      const tgtSurvives = tgtCls === 'shared' || tgtCls === 'entering';
      let classKind: EdgeTransitionTrack['classKind'];
      if (srcSurvives && tgtSurvives) {
        classKind = 'fade_tracking';
      } else if (srcSurvives && !tgtSurvives) {
        classKind = 'retract_to_source';
      } else if (!srcSurvives && tgtSurvives) {
        classKind = 'retract_to_target';
      } else {
        classKind = 'fade_fixed';
      }
      edgeTracks.push({
        key,
        id: srcEdge.id,
        kind: srcEdge.kind,
        sourceId: srcEdge.sourceId,
        targetId: srcEdge.targetId,
        sourceAreaId: srcEdge.sourceAreaId,
        targetAreaId: srcEdge.targetAreaId,
        classKind,
        from: srcEdge,
        to: null,
        count: srcEdge.count,
        isBidirectional: srcEdge.isBidirectional,
        meta: srcEdge.meta,
      });
    }
  }

  for (const [key, tgtEdge] of targetScene.edges) {
    const srcEdge = sourceScene.edges.get(key);
    const hasVisibleSrc =
      Boolean(srcEdge) &&
      srcEdge!.alpha > SCENE_ALPHA_VISIBLE_EPS &&
      srcEdge!.trimEnd - srcEdge!.trimStart > SCENE_TRIM_VISIBLE_EPS;
    if (hasVisibleSrc) continue;

    const srcCls = markClassById.get(tgtEdge.sourceId);
    const tgtCls = markClassById.get(tgtEdge.targetId);
    const srcPresent = srcCls === 'shared';
    const tgtPresent = tgtCls === 'shared';
    let classKind: EdgeTransitionTrack['classKind'];
    if (srcPresent && tgtPresent) {
      classKind = 'enter_tracking';
    } else if (srcPresent && !tgtPresent) {
      classKind = 'extend_from_source';
    } else if (!srcPresent && tgtPresent) {
      classKind = 'extend_to_target';
    } else {
      classKind = 'enter_fixed';
    }

    edgeTracks.push({
      key,
      id: tgtEdge.id,
      kind: tgtEdge.kind,
      sourceId: tgtEdge.sourceId,
      targetId: tgtEdge.targetId,
      sourceAreaId: tgtEdge.sourceAreaId,
      targetAreaId: tgtEdge.targetAreaId,
      classKind,
      from: null,
      to: tgtEdge,
      count: tgtEdge.count,
      isBidirectional: tgtEdge.isBidirectional,
      meta: tgtEdge.meta,
    });
  }

  return {
    transitionGeneration,
    revisionKey: targetScene.revisionKey,
    fromScopeKey: sourceScene.scopeKey,
    toScopeKey: targetScene.scopeKey,
    appearance: targetScene.appearance,
    cssWidth: targetScene.cssWidth,
    cssHeight: targetScene.cssHeight,
    targetViewport: { ...targetScene.viewport },
    targetScene,
    hubTracks,
    fileTracks,
    edgeTracks,
    logicalTargetHubIds: [...targetScene.logicalTargetHubIds],
    logicalTargetFileIds: [...targetScene.logicalTargetFileIds],
  };
}

function projectCssPointForLiveViewport(
  x: number,
  y: number,
  baseVp: CameraPose2D,
  liveVp: CameraPose2D
): { x: number; y: number } {
  if (
    liveVp.x === baseVp.x &&
    liveVp.y === baseVp.y &&
    liveVp.k === baseVp.k
  ) {
    return { x, y };
  }
  const scale = baseVp.k > 0 ? liveVp.k / baseVp.k : 1;
  return {
    x: liveVp.x + (x - baseVp.x) * scale,
    y: liveVp.y + (y - baseVp.y) * scale,
  };
}

function projectCssShapeForLiveViewport(
  shape: SceneMarkShape,
  scaleRatio: number
): SceneMarkShape {
  if (Math.abs(scaleRatio - 1) < 1e-6) return shape;
  if (shape.kind === 'circle') {
    return { kind: 'circle', radiusPx: Math.max(2, shape.radiusPx * scaleRatio) };
  }
  return {
    kind: 'rect',
    widthPx: Math.max(2, shape.widthPx * scaleRatio),
    heightPx: Math.max(2, shape.heightPx * scaleRatio),
    cornerRadiusPx: Math.max(0, shape.cornerRadiusPx * scaleRatio),
  };
}

/**
 * Samples an active area focus rearrangement plan at normalized time `rawProgress` (`0..1`).
 * `liveViewport` allows direct user pan/zoom during transition without losing continuity or
 * creating a competing camera authority.
 */
export function sampleAreaFocusTransition<
  THubMeta = unknown,
  TFileMeta = unknown,
  TEdgeMeta = unknown,
>(
  plan: AreaFocusTransitionPlan<THubMeta, TFileMeta, TEdgeMeta>,
  rawProgress: number,
  liveViewport: CameraPose2D = plan.targetViewport
): PresentedAreaScene<THubMeta, TFileMeta, TEdgeMeta> {
  const p = clamp01(rawProgress);
  if (p >= 1) {
    // Atomic settlement into exact target scene (reprojected if user panned/zoomed mid-flight).
    if (
      liveViewport.x === plan.targetViewport.x &&
      liveViewport.y === plan.targetViewport.y &&
      liveViewport.k === plan.targetViewport.k
    ) {
      return {
        ...plan.targetScene,
        progress: 1,
        phase: 'settled',
      };
    }
  }

  // Staged, monotonic easing tracks (zero overshoot)
  const moveT = easeInOutCubic(clamp01((p - 0.05) / 0.87));
  const exitAlphaT = easeInOutCubic(clamp01(p / 0.62));
  const retractT = easeInOutCubic(clamp01(p / 0.55));
  const enterAlphaT = easeInOutCubic(clamp01((p - 0.25) / 0.75));
  const extendT = enterAlphaT;
  const restoreAlphaT = easeInOutCubic(clamp01(p / 0.5));
  const extendAlpha = easeInOutCubic(clamp01((p - 0.25) / 0.22));

  const scaleRatio = plan.targetViewport.k > 0 ? liveViewport.k / plan.targetViewport.k : 1;

  const hubs = new Map<string, PresentedMark<THubMeta>>();
  const files = new Map<string, PresentedMark<TFileMeta>>();
  const markById = new Map<string, PresentedMark<unknown>>();

  const sampleMarks = <TMeta>(
    tracks: MarkTransitionTrack<TMeta>[],
    outMap: Map<string, PresentedMark<TMeta>>
  ) => {
    for (const track of tracks) {
      let sx: number;
      let sy: number;
      let shape: SceneMarkShape;
      let alpha: number;
      let pickable: boolean;
      let ref: PresentedMark<TMeta>;

      if (track.phase === 'shared' && track.from && track.to) {
        sx = lerp(track.from.sx, track.to.sx, moveT);
        sy = lerp(track.from.sy, track.to.sy, moveT);
        shape = interpolateMarkShape(track.from.shape, track.to.shape, moveT);
        alpha = track.from.alpha >= 0.999 ? 1 : lerp(track.from.alpha, 1, restoreAlphaT);
        pickable = p >= 1 || alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD;
        ref = track.to;
      } else if (track.phase === 'exiting' && track.from) {
        alpha = track.from.alpha * (1 - exitAlphaT);
        if (alpha <= SCENE_ALPHA_VISIBLE_EPS) continue;
        sx = track.from.sx;
        sy = track.from.sy;
        shape = track.from.shape;
        // Exiting ghosts are strictly non-pickable once the new scope is committed.
        pickable = false;
        ref = track.from;
      } else if (track.phase === 'entering' && track.to) {
        alpha = enterAlphaT;
        sx = track.to.sx;
        sy = track.to.sy;
        shape = track.to.shape;
        pickable = alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD;
        ref = track.to;
      } else {
        continue;
      }

      const pt = projectCssPointForLiveViewport(sx, sy, plan.targetViewport, liveViewport);
      const projShape = projectCssShapeForLiveViewport(shape, scaleRatio);
      const sampled: PresentedMark<TMeta> = {
        ...ref,
        sx: pt.x,
        sy: pt.y,
        shape: projShape,
        alpha: clamp01(alpha),
        phase: p >= 1 ? 'settled' : track.phase,
        pickable,
      };
      outMap.set(sampled.id, sampled);
      markById.set(sampled.id, sampled);
    }
  };

  sampleMarks(plan.hubTracks, hubs);
  sampleMarks(plan.fileTracks, files);

  const edges = new Map<string, PresentedEdge<TEdgeMeta>>();

  for (const track of plan.edgeTracks) {
    let srcMark: { sx: number; sy: number; shape: SceneMarkShape } | undefined;
    let tgtMark: { sx: number; sy: number; shape: SceneMarkShape } | undefined;
    let trimStart = 0;
    let trimEnd = 1;
    let alpha = 1;
    let curveOffsetPx = 0;
    let pickable = false;

    if (track.classKind === 'shared' && track.from && track.to) {
      srcMark = markById.get(track.sourceId);
      tgtMark = markById.get(track.targetId);
      if (!srcMark || !tgtMark) continue;
      trimStart = lerp(track.from.trimStart, 0, restoreAlphaT);
      trimEnd = lerp(track.from.trimEnd, 1, restoreAlphaT);
      alpha = track.from.alpha >= 0.999 ? 1 : lerp(track.from.alpha, 1, restoreAlphaT);
      curveOffsetPx = lerp(track.from.curveOffsetPx, track.to.curveOffsetPx * scaleRatio, moveT);
      pickable = track.kind !== 'membership' && alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD;
    } else if (track.classKind === 'retract_to_source' && track.from) {
      if (retractT >= 0.999 || exitAlphaT >= 0.999) continue;
      srcMark = markById.get(track.sourceId);
      const tgtFixedPt = projectCssPointForLiveViewport(
        track.from.sx2,
        track.from.sy2,
        plan.targetViewport,
        liveViewport
      );
      tgtMark = markById.get(track.targetId) ?? {
        sx: tgtFixedPt.x,
        sy: tgtFixedPt.y,
        shape: { kind: 'circle', radiusPx: 0 },
      };
      if (!srcMark) continue;
      trimStart = track.from.trimStart;
      trimEnd = lerp(track.from.trimEnd, track.from.trimStart, retractT);
      if (trimEnd - trimStart <= SCENE_TRIM_VISIBLE_EPS) continue;
      alpha = track.from.alpha * (1 - 0.72 * exitAlphaT);
      curveOffsetPx = track.from.curveOffsetPx * scaleRatio;
      pickable = false;
    } else if (track.classKind === 'retract_to_target' && track.from) {
      if (retractT >= 0.999 || exitAlphaT >= 0.999) continue;
      const srcFixedPt = projectCssPointForLiveViewport(
        track.from.sx1,
        track.from.sy1,
        plan.targetViewport,
        liveViewport
      );
      srcMark = markById.get(track.sourceId) ?? {
        sx: srcFixedPt.x,
        sy: srcFixedPt.y,
        shape: { kind: 'circle', radiusPx: 0 },
      };
      tgtMark = markById.get(track.targetId);
      if (!tgtMark) continue;
      trimStart = lerp(track.from.trimStart, track.from.trimEnd, retractT);
      trimEnd = track.from.trimEnd;
      if (trimEnd - trimStart <= SCENE_TRIM_VISIBLE_EPS) continue;
      alpha = track.from.alpha * (1 - 0.72 * exitAlphaT);
      curveOffsetPx = track.from.curveOffsetPx * scaleRatio;
      pickable = false;
    } else if (track.classKind === 'fade_fixed' && track.from) {
      alpha = track.from.alpha * (1 - exitAlphaT);
      if (alpha <= SCENE_ALPHA_VISIBLE_EPS) continue;
      const p1 = projectCssPointForLiveViewport(
        track.from.sx1,
        track.from.sy1,
        plan.targetViewport,
        liveViewport
      );
      const p2 = projectCssPointForLiveViewport(
        track.from.sx2,
        track.from.sy2,
        plan.targetViewport,
        liveViewport
      );
      const cPt = projectCssPointForLiveViewport(
        track.from.ctrlX,
        track.from.ctrlY,
        plan.targetViewport,
        liveViewport
      );
      const trimmed = trimQuadraticBezierSubArc(
        p1.x,
        p1.y,
        cPt.x,
        cPt.y,
        p2.x,
        p2.y,
        track.from.trimStart,
        track.from.trimEnd
      );
      edges.set(track.key, {
        ...track.from,
        sx1: p1.x,
        sy1: p1.y,
        sx2: p2.x,
        sy2: p2.y,
        ctrlX: cPt.x,
        ctrlY: cPt.y,
        q0x: trimmed.q0x,
        q0y: trimmed.q0y,
        q1x: trimmed.q1x,
        q1y: trimmed.q1y,
        q2x: trimmed.q2x,
        q2y: trimmed.q2y,
        curveOffsetPx: track.from.curveOffsetPx * scaleRatio,
        alpha,
        classKind: 'fade_fixed',
        arrowAngle: trimmed.arrowAngle,
        hasArrow: track.kind !== 'membership' && trimmed.chordLengthPx >= MIN_ARROW_LENGTH_CSS_PX,
        points: trimmed.points,
        pickable: false,
      });
      continue;
    } else if (track.classKind === 'fade_tracking' && track.from) {
      alpha = track.from.alpha * (1 - exitAlphaT);
      if (alpha <= SCENE_ALPHA_VISIBLE_EPS) continue;
      srcMark = markById.get(track.sourceId);
      tgtMark = markById.get(track.targetId);
      if (!srcMark || !tgtMark) continue;
      trimStart = track.from.trimStart;
      trimEnd = track.from.trimEnd;
      curveOffsetPx = track.from.curveOffsetPx * scaleRatio;
      pickable = false;
    } else if (track.classKind === 'extend_from_source' && track.to) {
      if (extendT <= SCENE_TRIM_VISIBLE_EPS) continue;
      srcMark = markById.get(track.sourceId);
      tgtMark = markById.get(track.targetId);
      if (!srcMark || !tgtMark) continue;
      trimStart = 0;
      trimEnd = extendT;
      alpha = extendAlpha;
      curveOffsetPx = track.to.curveOffsetPx * scaleRatio;
      pickable = track.kind !== 'membership' && alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD;
    } else if (track.classKind === 'extend_to_target' && track.to) {
      if (extendT <= SCENE_TRIM_VISIBLE_EPS) continue;
      srcMark = markById.get(track.sourceId);
      tgtMark = markById.get(track.targetId);
      if (!srcMark || !tgtMark) continue;
      trimStart = 1 - extendT;
      trimEnd = 1;
      alpha = extendAlpha;
      curveOffsetPx = track.to.curveOffsetPx * scaleRatio;
      pickable = track.kind !== 'membership' && alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD;
    } else if (track.classKind === 'enter_fixed' && track.to) {
      alpha = enterAlphaT;
      if (alpha <= SCENE_ALPHA_VISIBLE_EPS) continue;
      srcMark = markById.get(track.sourceId);
      tgtMark = markById.get(track.targetId);
      if (!srcMark || !tgtMark) continue;
      trimStart = 0;
      trimEnd = 1;
      curveOffsetPx = track.to.curveOffsetPx * scaleRatio;
      pickable = track.kind !== 'membership' && alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD;
    } else if (track.classKind === 'enter_tracking' && track.to) {
      alpha = enterAlphaT;
      if (alpha <= SCENE_ALPHA_VISIBLE_EPS) continue;
      srcMark = markById.get(track.sourceId);
      tgtMark = markById.get(track.targetId);
      if (!srcMark || !tgtMark) continue;
      trimStart = 0;
      trimEnd = 1;
      curveOffsetPx = track.to.curveOffsetPx * scaleRatio;
      pickable = track.kind !== 'membership' && alpha >= PICKABLE_ENTERING_ALPHA_THRESHOLD;
    } else {
      continue;
    }

    const built = buildEdgeGeometryFromMarks({
      key: track.key,
      id: track.id,
      kind: track.kind,
      sourceId: track.sourceId,
      targetId: track.targetId,
      sourceAreaId: track.sourceAreaId,
      targetAreaId: track.targetAreaId,
      srcMark,
      tgtMark,
      curveOffsetPx,
      trimStart,
      trimEnd,
      alpha,
      classKind: p >= 1 ? 'settled' : track.classKind,
      pickable,
      count: track.count,
      isBidirectional: track.isBidirectional,
      meta: track.meta,
    });
    if (built) {
      edges.set(track.key, built);
    }
  }

  return {
    revisionKey: plan.revisionKey,
    scopeKey: plan.toScopeKey,
    appearance: plan.appearance,
    cssWidth: plan.cssWidth,
    cssHeight: plan.cssHeight,
    viewport: { ...liveViewport },
    hubs,
    files,
    edges,
    logicalTargetHubIds: [...plan.logicalTargetHubIds],
    logicalTargetFileIds: [...plan.logicalTargetFileIds],
    progress: p,
    phase: p >= 1 ? 'settled' : 'animating',
  };
}
