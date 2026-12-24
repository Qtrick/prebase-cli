import { FileNode, NetworkCamera, Point3D, Quaternion, ViewportInsets } from '../../../types/graph';
import { getFileTypeColor, getAreaColor, ENTRY_NODE_COLOR } from '../fileTypeColors';

export type { Quaternion };

export interface ProjectedPoint {
  x: number;
  y: number;
  z: number;
  depthScale: number;
  normalizedDepth: number;
}

export interface ProjectedNode {
  id: string;
  node: FileNode;
  worldPos: Point3D;
  localPos: Point3D;
  projected: ProjectedPoint;
  screenX: number;
  screenY: number;
  radius: number;
}

export interface ProjectedGraph {
  projectedList: ProjectedNode[];
  projectedMap: Map<string, ProjectedNode>;
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  };
}

export const DEFAULT_YAW = 0.55;
export const DEFAULT_PITCH = 0.28;
export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 4.0;
export const DEFAULT_ZOOM = 1.0;
export const NETWORK_FOCAL_LENGTH = 1100;
export const ROTATION_SENSITIVITY = 0.005;
export const PAN_SENSITIVITY = 1.0;
export const PITCH_CLAMP_LIMIT = 1.48; // ~84.8 degrees, prevents upside-down inversion

export const GESTURE_THRESHOLD_MOUSE = 4;
export const GESTURE_THRESHOLD_PEN = 6;
export const GESTURE_THRESHOLD_TOUCH = 8;

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function wrapRotationAngle(angle: number): number {
  const fullTurn = Math.PI * 2;
  return (((angle + Math.PI) % fullTurn) + fullTurn) % fullTurn - Math.PI;
}

export function clampPitch(pitch: number): number {
  return Math.max(-PITCH_CLAMP_LIMIT, Math.min(PITCH_CLAMP_LIMIT, pitch));
}

// ============================================================================
// Authoritative Quaternion 3D Orientation (Unrestricted Sphere Rotation)
// ============================================================================

export function quaternionNormalize(q: Quaternion): Quaternion {
  const [x, y, z, w] = q;
  const len = Math.hypot(x, y, z, w);
  if (len < 1e-12) return [0, 0, 0, 1];
  return [x / len, y / len, z / len, w / len];
}

export function quaternionMultiply(q1: Quaternion, q2: Quaternion): Quaternion {
  const [x1, y1, z1, w1] = q1;
  const [x2, y2, z2, w2] = q2;
  return quaternionNormalize([
    w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
    w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
    w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
    w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
  ]);
}

export function rotateVectorByQuaternion(v: Point3D, q: Quaternion): Point3D {
  const [qx, qy, qz, qw] = q;
  const tx = 2 * (qy * v.z - qz * v.y);
  const ty = 2 * (qz * v.x - qx * v.z);
  const tz = 2 * (qx * v.y - qy * v.x);
  return {
    x: v.x + qw * tx + (qy * tz - qz * ty),
    y: v.y + qw * ty + (qz * tx - qx * tz),
    z: v.z + qw * tz + (qx * ty - qy * tx),
  };
}

export function eulerToQuaternion(yaw: number, pitch: number): Quaternion {
  const qYaw: Quaternion = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
  const qPitch: Quaternion = [Math.sin(pitch / 2), 0, 0, Math.cos(pitch / 2)];
  return quaternionMultiply(qYaw, qPitch);
}

export function quaternionToEuler(q: Quaternion): { yaw: number; pitch: number } {
  const zPrime = rotateVectorByQuaternion({ x: 0, y: 0, z: 1 }, q);
  const pitch = Math.asin(clamp(-zPrime.y, -1, 1));
  const yaw = Math.atan2(zPrime.x, zPrime.z);
  return { yaw, pitch };
}

export const DEFAULT_ORIENTATION: Quaternion = eulerToQuaternion(DEFAULT_YAW, DEFAULT_PITCH);

export function rotateOrientationByScreenDelta(
  orientation: Quaternion,
  dx: number,
  dy: number,
  sensitivity: number = ROTATION_SENSITIVITY
): Quaternion {
  const deltaYaw = -dx * sensitivity;
  const deltaPitch = dy * sensitivity;
  const qDelta = eulerToQuaternion(deltaYaw, deltaPitch);
  return quaternionMultiply(qDelta, orientation);
}

export function quaternionSlerp(q1: Quaternion, q2: Quaternion, t: number): Quaternion {
  let dot = q1[0] * q2[0] + q1[1] * q2[1] + q1[2] * q2[2] + q1[3] * q2[3];
  let q2Target = q2;
  if (dot < 0) {
    dot = -dot;
    q2Target = [-q2[0], -q2[1], -q2[2], -q2[3]];
  }
  if (dot > 0.9995) {
    return quaternionNormalize([
      q1[0] + (q2Target[0] - q1[0]) * t,
      q1[1] + (q2Target[1] - q1[1]) * t,
      q1[2] + (q2Target[2] - q1[2]) * t,
      q1[3] + (q2Target[3] - q1[3]) * t,
    ]);
  }
  const theta = Math.acos(clamp(dot, -1, 1));
  const sinTheta = Math.sin(theta);
  const w1 = Math.sin((1 - t) * theta) / sinTheta;
  const w2 = Math.sin(t * theta) / sinTheta;
  return [
    w1 * q1[0] + w2 * q2Target[0],
    w1 * q1[1] + w2 * q2Target[1],
    w1 * q1[2] + w2 * q2Target[2],
    w1 * q1[3] + w2 * q2Target[3],
  ];
}

export function computeQuaternionToFacePoint(localPos: Point3D): Quaternion {
  const len = Math.hypot(localPos.x, localPos.y, localPos.z);
  if (len < 1e-6) return [0, 0, 0, 1];
  const u = { x: localPos.x / len, y: localPos.y / len, z: localPos.z / len };
  const dot = u.z;
  if (dot > 0.999999) return [0, 0, 0, 1];
  if (dot < -0.999999) return [0, 1, 0, 0];
  const w = { x: u.y, y: -u.x, z: 0 };
  return quaternionNormalize([w.x, w.y, w.z, 1 + dot]);
}

export function ensureCameraOrientation(camera: NetworkCamera): NetworkCamera {
  if (camera.orientation && Array.isArray(camera.orientation) && camera.orientation.length === 4) {
    return camera;
  }
  return {
    ...camera,
    orientation: eulerToQuaternion(camera.yaw ?? DEFAULT_YAW, camera.pitch ?? DEFAULT_PITCH),
  };
}

/**
 * Sign-invariant unit quaternion equivalence (`q` and `-q` represent identical 3D rotations).
 */
export function areQuaternionsEquivalent(
  q1: Quaternion | undefined,
  q2: Quaternion | undefined,
  dotTolerance = 1e-6
): boolean {
  if (!q1 || !q2 || q1.length !== 4 || q2.length !== 4) return false;
  const n1 = quaternionNormalize(q1);
  const n2 = quaternionNormalize(q2);
  const dot = Math.abs(n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2] + n1[3] * n2[3]);
  return 1 - Math.min(1, dot) <= dotTolerance;
}

/**
 * Compares two 3D NetworkCamera poses using sign-invariant orientation equivalence
 * plus pan and zoom tolerances.
 */
export function areCamerasEquivalent(
  a: NetworkCamera | null | undefined,
  b: NetworkCamera | null | undefined,
  posTolerance = 1e-4,
  dotTolerance = 1e-6
): boolean {
  if (!a || !b) return false;
  if (
    Math.abs(a.panX - b.panX) > posTolerance ||
    Math.abs(a.panY - b.panY) > posTolerance ||
    Math.abs(a.zoom - b.zoom) > posTolerance
  ) {
    return false;
  }
  const oa = ensureCameraOrientation(a).orientation;
  const ob = ensureCameraOrientation(b).orientation;
  return areQuaternionsEquivalent(oa, ob, dotTolerance);
}

export function computeGraphCentroid(positions: Iterable<Point3D>): Point3D {
  let count = 0;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const p of positions) {
    if (Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)) {
      sx += p.x;
      sy += p.y;
      sz += p.z;
      count++;
    }
  }
  if (count === 0) return { x: 0, y: 0, z: 0 };
  return { x: sx / count, y: sy / count, z: sz / count };
}

export function normalizeDepthScale(depthScale: number): number {
  if (!Number.isFinite(depthScale)) return 0.5;
  return Math.max(0, Math.min(1, (depthScale - 0.65) / 0.85));
}

export function computeDepthAlpha(depthScale: number, minAlpha = 0.45, maxAlpha = 1.0): number {
  const norm = normalizeDepthScale(depthScale);
  return minAlpha + norm * (maxAlpha - minAlpha);
}

export function projectPoint3D(
  x: number,
  y: number,
  z: number,
  yawOrOrientation: number | Quaternion = 0,
  pitchOrFocalLength: number = 0,
  focalLength: number = NETWORK_FOCAL_LENGTH
): ProjectedPoint {
  let x2: number;
  let y1: number;
  let z2: number;
  let fl = focalLength;

  if (Array.isArray(yawOrOrientation)) {
    const rotated = rotateVectorByQuaternion({ x, y, z }, yawOrOrientation);
    x2 = rotated.x;
    y1 = rotated.y;
    z2 = rotated.z;
    if (typeof pitchOrFocalLength === 'number' && pitchOrFocalLength > 0) {
      fl = pitchOrFocalLength;
    }
  } else {
    const yaw = yawOrOrientation;
    const pitch = pitchOrFocalLength;
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    y1 = y * cp - z * sp;
    const z1 = y * sp + z * cp;

    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    x2 = x * cy + z1 * sy;
    z2 = -x * sy + z1 * cy;
  }

  const distance = Math.max(fl * 0.25, fl + z2);
  const depthScale = fl / distance;
  const normalizedDepth = normalizeDepthScale(depthScale);

  return {
    x: x2 * depthScale,
    y: y1 * depthScale,
    z: z2,
    depthScale,
    normalizedDepth,
  };
}

export function computeNetworkSemanticWeight(node: FileNode, entryNodeId?: string | null): number {
  if (entryNodeId && node.id === entryNodeId) return 10;
  const degree = (node.direct_dependency_count || 0) + (node.direct_dependent_count || 0);
  if (degree > 0) {
    return Math.max(1.5, 1.2 + Math.sqrt(degree) * 1.4);
  }
  return 1.5;
}

export function computeNetworkVisualRadius(
  node: FileNode,
  depthScale: number,
  options?: {
    entryNodeId?: string | null;
    isSelected?: boolean;
    isHovered?: boolean;
    zoom?: number;
  }
): number {
  const entryId = options?.entryNodeId;
  const isSelected = Boolean(options?.isSelected);
  const isHovered = Boolean(options?.isHovered);
  const zoom = options?.zoom ?? 1;

  const weight = computeNetworkSemanticWeight(node, entryId);
  const baseR = 5.0 + Math.sqrt(weight) * 2.5;

  const norm = normalizeDepthScale(depthScale);
  const depthFactor = Math.max(0.78, Math.min(1.28, 0.78 + norm * 0.46));

  // Zoom compensation
  const zoomFactor = Math.max(0.6, Math.min(1.4, 1 / Math.sqrt(zoom)));

  let r = baseR * depthFactor * zoomFactor;
  if (isSelected) r += 3;
  else if (isHovered) r += 1.5;

  return Math.max(4, r);
}

/**
 * Authoritative single-pass projection:
 * Projects all nodes relative to the graph centroid using the camera's orientation and translation.
 */
export function projectGraph(
  nodes: readonly FileNode[],
  positions: Map<string, Point3D>,
  centroid: Point3D,
  camera: NetworkCamera,
  options?: {
    entryNodeId?: string | null;
    selectedNodeId?: string | null;
    hoveredNodeId?: string | null;
    extraPoints?: readonly Point3D[] | Iterable<Point3D>;
    extraRadius?: number;
  }
): ProjectedGraph {
  const projectedList: ProjectedNode[] = [];
  const projectedMap = new Map<string, ProjectedNode>();

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const worldPos = positions.get(node.id);
    if (!worldPos) continue;

    const localPos: Point3D = {
      x: worldPos.x - centroid.x,
      y: worldPos.y - centroid.y,
      z: worldPos.z - centroid.z,
    };

    const projected = camera.orientation
      ? projectPoint3D(
        localPos.x,
        localPos.y,
        localPos.z,
        camera.orientation,
        NETWORK_FOCAL_LENGTH
      )
      : projectPoint3D(
        localPos.x,
        localPos.y,
        localPos.z,
        camera.yaw,
        camera.pitch,
        NETWORK_FOCAL_LENGTH
      );

    const radius = computeNetworkVisualRadius(node, projected.depthScale, {
      entryNodeId: options?.entryNodeId,
      isSelected: options?.selectedNodeId === node.id,
      isHovered: options?.hoveredNodeId === node.id,
      zoom: camera.zoom,
    });

    const screenX = camera.panX + projected.x * camera.zoom;
    const screenY = camera.panY + projected.y * camera.zoom;

    const projectedNode: ProjectedNode = {
      id: node.id,
      node,
      worldPos,
      localPos,
      projected,
      screenX,
      screenY,
      radius,
    };

    projectedList.push(projectedNode);
    projectedMap.set(node.id, projectedNode);

    minX = Math.min(minX, projected.x - radius);
    maxX = Math.max(maxX, projected.x + radius);
    minY = Math.min(minY, projected.y - radius);
    maxY = Math.max(maxY, projected.y + radius);
  }

  // Include extra visual points (e.g. area anchors, boundary hubs) into projected bounds
  if (options?.extraPoints) {
    const extraR = options.extraRadius ?? 48;
    for (const pt of options.extraPoints) {
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) continue;
      const lx = pt.x - centroid.x;
      const ly = pt.y - centroid.y;
      const lz = pt.z - centroid.z;
      const proj = camera.orientation
        ? projectPoint3D(lx, ly, lz, camera.orientation, NETWORK_FOCAL_LENGTH)
        : projectPoint3D(lx, ly, lz, camera.yaw, camera.pitch, NETWORK_FOCAL_LENGTH);

      minX = Math.min(minX, proj.x - extraR);
      maxX = Math.max(maxX, proj.x + extraR);
      minY = Math.min(minY, proj.y - extraR);
      maxY = Math.max(maxY, proj.y + extraR);
    }
  }

  // Sort by depth (z) ascending for drawing back-to-front
  projectedList.sort((a, b) => a.projected.z - b.projected.z);

  return {
    projectedList,
    projectedMap,
    bounds: {
      minX: Number.isFinite(minX) ? minX : 0,
      maxX: Number.isFinite(maxX) ? maxX : 0,
      minY: Number.isFinite(minY) ? minY : 0,
      maxY: Number.isFinite(maxY) ? maxY : 0,
    },
  };
}

/**
 * Computes fit transform { panX, panY, zoom } that neatly frames the graph in usable viewport.
 * Preserves the camera's current yaw and pitch.
 */
export function computeNetworkFitTransform(
  bounds: { minX: number; maxX: number; minY: number; maxY: number },
  viewportWidth: number,
  viewportHeight: number,
  insets?: ViewportInsets,
  padding = 64,
  centerAtPivot = false,
  maxFitZoom = MAX_ZOOM
): { panX: number; panY: number; zoom: number } {
  const insetLeft = insets?.left ?? 0;
  const insetRight = insets?.right ?? 0;
  const insetTop = insets?.top ?? 0;
  const insetBottom = insets?.bottom ?? 0;

  const usableW = Math.max(100, viewportWidth - insetLeft - insetRight);
  const usableH = Math.max(100, viewportHeight - insetTop - insetBottom);
  const usableCenterX = insetLeft + usableW / 2;
  const usableCenterY = insetTop + usableH / 2;

  if (centerAtPivot) {
    const maxExtentX = Math.max(Math.abs(bounds.minX), Math.abs(bounds.maxX));
    const maxExtentY = Math.max(Math.abs(bounds.minY), Math.abs(bounds.maxY));
    const scaleX = (usableW - padding * 2) / Math.max(20, maxExtentX * 2);
    const scaleY = (usableH - padding * 2) / Math.max(20, maxExtentY * 2);
    const fitLimit = Math.min(MAX_ZOOM, maxFitZoom);
    const zoom = Math.max(MIN_ZOOM, Math.min(fitLimit, Math.min(scaleX, scaleY)));
    return {
      panX: usableCenterX,
      panY: usableCenterY,
      zoom,
    };
  }

  const graphWidth = Math.max(20, bounds.maxX - bounds.minX);
  const graphHeight = Math.max(20, bounds.maxY - bounds.minY);

  const scaleX = (usableW - padding * 2) / graphWidth;
  const scaleY = (usableH - padding * 2) / graphHeight;
  const fitLimit = Math.min(MAX_ZOOM, maxFitZoom);
  const zoom = Math.max(MIN_ZOOM, Math.min(fitLimit, Math.min(scaleX, scaleY)));

  const graphMidX = (bounds.minX + bounds.maxX) / 2;
  const graphMidY = (bounds.minY + bounds.maxY) / 2;

  return {
    panX: usableCenterX - graphMidX * zoom,
    panY: usableCenterY - graphMidY * zoom,
    zoom,
  };
}

/**
 * Determines whether a projected node is safely visible within the usable viewport.
 */
export function isNodeVisibleInViewport(
  screenX: number,
  screenY: number,
  radius: number,
  viewportWidth: number,
  viewportHeight: number,
  insets?: ViewportInsets,
  margin = 48
): boolean {
  const minX = (insets?.left ?? 0) + margin;
  const maxX = viewportWidth - (insets?.right ?? 0) - margin;
  const minY = (insets?.top ?? 0) + margin;
  const maxY = viewportHeight - (insets?.bottom ?? 0) - margin;

  return (
    screenX - radius >= minX &&
    screenX + radius <= maxX &&
    screenY - radius >= minY &&
    screenY + radius <= maxY
  );
}

/**
 * Zooms around cursor position so the world coordinate beneath the cursor remains stationary.
 */
export function applyZoomAroundCursor(
  camera: NetworkCamera,
  factor: number,
  cursorX: number,
  cursorY: number,
  minZoom = MIN_ZOOM,
  maxZoom = MAX_ZOOM
): NetworkCamera {
  const prevZoom = camera.zoom;
  if (!Number.isFinite(prevZoom) || prevZoom <= 0) {
    return { ...camera, zoom: clamp(factor, minZoom, maxZoom) };
  }

  const nextZoom = clamp(prevZoom * factor, minZoom, maxZoom);
  if (nextZoom === prevZoom) {
    return camera;
  }

  const ratio = nextZoom / prevZoom;
  const nextPanX = cursorX - (cursorX - camera.panX) * ratio;
  const nextPanY = cursorY - (cursorY - camera.panY) * ratio;

  return {
    ...camera,
    panX: nextPanX,
    panY: nextPanY,
    zoom: nextZoom,
  };
}

/**
 * Applies viewport-center anchored zoom transform when Center Lock is active.
 * The center of the usable viewport (and rotation pivot) remains strictly stationary on screen.
 */
export function applyZoomAroundCenter(
  camera: NetworkCamera,
  factor: number,
  viewportWidth: number,
  viewportHeight: number,
  insets?: ViewportInsets,
  minZoom = MIN_ZOOM,
  maxZoom = MAX_ZOOM
): NetworkCamera {
  const insetLeft = insets?.left ?? 0;
  const insetRight = insets?.right ?? 0;
  const insetTop = insets?.top ?? 0;
  const insetBottom = insets?.bottom ?? 0;

  const usableW = Math.max(100, viewportWidth - insetLeft - insetRight);
  const usableH = Math.max(100, viewportHeight - insetTop - insetBottom);
  const usableCenterX = insetLeft + usableW / 2;
  const usableCenterY = insetTop + usableH / 2;

  return applyZoomAroundCursor(camera, factor, usableCenterX, usableCenterY, minZoom, maxZoom);
}

/**
 * Computes center-locked pan translation given visible graph bounds, viewport dimensions, and current zoom.
 * Adjusts translation so the graph's 3D centroid and visual formation remain centered in the usable viewport.
 */
export function computeCenterLockedTransform(
  bounds: { minX: number; maxX: number; minY: number; maxY: number } | null,
  viewportWidth: number,
  viewportHeight: number,
  currentZoom: number,
  insets?: ViewportInsets,
  centerAtPivot = false
): { panX: number; panY: number; zoom: number } {
  const zoom = Number.isFinite(currentZoom) && currentZoom > 0 ? currentZoom : 1.0;
  const insetLeft = insets?.left ?? 0;
  const insetRight = insets?.right ?? 0;
  const insetTop = insets?.top ?? 0;
  const insetBottom = insets?.bottom ?? 0;

  const usableW = Math.max(100, viewportWidth - insetLeft - insetRight);
  const usableH = Math.max(100, viewportHeight - insetTop - insetBottom);
  const usableCenterX = insetLeft + usableW / 2;
  const usableCenterY = insetTop + usableH / 2;

  if (!bounds || centerAtPivot) {
    return { panX: usableCenterX, panY: usableCenterY, zoom };
  }

  const graphMidX = (bounds.minX + bounds.maxX) / 2;
  const graphMidY = (bounds.minY + bounds.maxY) / 2;

  return {
    panX: usableCenterX - graphMidX * zoom,
    panY: usableCenterY - graphMidY * zoom,
    zoom,
  };
}

/**
 * Tests if the spatial displacement between current and target pan is within a sub-pixel dead-zone threshold.
 * Prevents micro-jitter during continuous 3D rotation.
 */
export function isCenterDeadZone(
  current: { panX: number; panY: number },
  target: { panX: number; panY: number },
  thresholdPx = 0.5
): boolean {
  const dx = Math.abs(current.panX - target.panX);
  const dy = Math.abs(current.panY - target.panY);
  return dx <= thresholdPx && dy <= thresholdPx;
}

export function normalizeWheelZoomDelta(e: { deltaY: number; deltaMode: number; ctrlKey?: boolean }): number {
  if (!Number.isFinite(e.deltaY) || e.deltaY === 0) return 0;

  let multiplier = 1.0;
  if (e.deltaMode === 1) multiplier = 24.0; // Line mode
  else if (e.deltaMode === 2) multiplier = 400.0; // Page mode

  let delta = e.deltaY * multiplier;
  if (e.ctrlKey) delta *= 1.5;

  return Math.max(-320, Math.min(320, delta));
}

export function computeContinuousZoomFactor(normalizedDelta: number): number {
  if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0) return 1.0;
  return Math.pow(2, -normalizedDelta * 0.0025);
}

export function createDefaultCamera(
  viewportWidth = 800,
  viewportHeight = 600,
  insets?: ViewportInsets
): NetworkCamera {
  const insetLeft = insets?.left ?? 0;
  const insetRight = insets?.right ?? 0;
  const insetTop = insets?.top ?? 0;
  const insetBottom = insets?.bottom ?? 0;

  const usableW = Math.max(100, viewportWidth - insetLeft - insetRight);
  const usableH = Math.max(100, viewportHeight - insetTop - insetBottom);

  return {
    yaw: DEFAULT_YAW,
    pitch: DEFAULT_PITCH,
    panX: insetLeft + usableW / 2,
    panY: insetTop + usableH / 2,
    zoom: DEFAULT_ZOOM,
  };
}

export function resetNetworkCamera(
  camera?: Partial<NetworkCamera>,
  viewportWidth = 800,
  viewportHeight = 600,
  insets?: ViewportInsets
): NetworkCamera {
  const def = createDefaultCamera(viewportWidth, viewportHeight, insets);
  return {
    ...camera,
    yaw: DEFAULT_YAW,
    pitch: DEFAULT_PITCH,
    panX: def.panX,
    panY: def.panY,
    zoom: DEFAULT_ZOOM,
  };
}

/**
 * Hit testing for projected nodes in reverse order (frontmost/highest depth first).
 * Returns the frontmost FileNode if screen coordinates fall within hit target radius.
 */
export function findHitNode(
  projectedList: readonly ProjectedNode[],
  screenX: number,
  screenY: number,
  zoom: number
): FileNode | null {
  for (let i = projectedList.length - 1; i >= 0; i--) {
    const pNode = projectedList[i];
    const screenR = pNode.radius * zoom;
    const hitTargetRadius = Math.max(screenR + 4, 10);
    const dist = Math.hypot(pNode.screenX - screenX, pNode.screenY - screenY);

    if (dist <= hitTargetRadius) {
      return pNode.node;
    }
  }
  return null;
}

/**
 * Computes orbit-preserving camera orientation to bring a target node directly to the front-facing
 * center of the 3D dependency orb without translating or displacing the orb across the viewport.
 */
export function computeOrbitRevealCamera(
  projectedNode: ProjectedNode,
  currentCamera: NetworkCamera,
  viewportWidth: number,
  viewportHeight: number,
  insets?: ViewportInsets,
  onlyIfOutside = false
): NetworkCamera | null {
  const isVisible = isNodeVisibleInViewport(
    projectedNode.screenX,
    projectedNode.screenY,
    projectedNode.radius,
    viewportWidth,
    viewportHeight,
    insets
  );

  // If node is already visible on the front hemisphere and onlyIfOutside is requested, do not move
  if (onlyIfOutside && isVisible && projectedNode.projected.z >= -20) {
    return null;
  }

  const { x, y, z } = projectedNode.localPos;
  const dist = Math.hypot(x, y, z);
  if (dist < 1e-4) {
    return null;
  }

  const sgn = z >= 0 ? 1 : -1;
  const targetPitch = Math.atan2(sgn * y, Math.max(1e-4, sgn * z));
  const yzHypot = Math.hypot(y, z);
  const targetYaw = wrapRotationAngle(Math.atan2(-x, sgn * Math.max(1e-4, yzHypot)));
  const targetOrientation = eulerToQuaternion(targetYaw, targetPitch);

  const insetLeft = insets?.left ?? 0;
  const insetRight = insets?.right ?? 0;
  const insetTop = insets?.top ?? 0;
  const insetBottom = insets?.bottom ?? 0;
  const usableCenterX = insetLeft + Math.max(100, viewportWidth - insetLeft - insetRight) / 2;
  const usableCenterY = insetTop + Math.max(100, viewportHeight - insetTop - insetBottom) / 2;

  return {
    ...currentCamera,
    orientation: targetOrientation,
    yaw: targetYaw,
    pitch: targetPitch,
    panX: usableCenterX,
    panY: usableCenterY,
  };
}

/**
 * Computes camera transform to reveal and focus a target node.
 * If preserveOrbit is true, rotates the orb to face the node rather than shifting the pivot.
 * If onlyIfOutside is true and the node is already within the usable viewport, returns null (no camera movement).
 * Otherwise, centers the node in the usable viewport while preserving camera yaw, pitch, and zoom.
 */
export function computeRevealCamera(
  projectedNode: ProjectedNode,
  currentCamera: NetworkCamera,
  viewportWidth: number,
  viewportHeight: number,
  insets?: ViewportInsets,
  onlyIfOutside = false,
  preserveOrbit = false
): NetworkCamera | null {
  if (preserveOrbit) {
    return computeOrbitRevealCamera(
      projectedNode,
      currentCamera,
      viewportWidth,
      viewportHeight,
      insets,
      onlyIfOutside
    );
  }

  const isVisible = isNodeVisibleInViewport(
    projectedNode.screenX,
    projectedNode.screenY,
    projectedNode.radius,
    viewportWidth,
    viewportHeight,
    insets
  );

  if (onlyIfOutside && isVisible) {
    return null;
  }

  const insetLeft = insets?.left ?? 0;
  const insetRight = insets?.right ?? 0;
  const insetTop = insets?.top ?? 0;
  const insetBottom = insets?.bottom ?? 0;
  const usableCenterX = insetLeft + Math.max(100, viewportWidth - insetLeft - insetRight) / 2;
  const usableCenterY = insetTop + Math.max(100, viewportHeight - insetTop - insetBottom) / 2;

  const targetPanX = usableCenterX - projectedNode.projected.x * currentCamera.zoom;
  const targetPanY = usableCenterY - projectedNode.projected.y * currentCamera.zoom;

  return {
    ...currentCamera,
    panX: targetPanX,
    panY: targetPanY,
  };
}

export interface NetworkGestureState {
  active: boolean;
  mode: 'idle' | 'rotating' | 'panning';
  startX: number;
  startY: number;
  startCamera: NetworkCamera;
  pointerId: number | null;
  pointerType: string;
  exceededThreshold: boolean;
}

export function createInitialGestureState(camera: NetworkCamera): NetworkGestureState {
  return {
    active: false,
    mode: 'idle',
    startX: 0,
    startY: 0,
    startCamera: { ...camera },
    pointerId: null,
    pointerType: 'mouse',
    exceededThreshold: false,
  };
}

export function getGestureThreshold(pointerType: string): number {
  if (pointerType === 'touch') return GESTURE_THRESHOLD_TOUCH;
  if (pointerType === 'pen') return GESTURE_THRESHOLD_PEN;
  return GESTURE_THRESHOLD_MOUSE;
}

export function isSupportedPointerGestureButton(button: number, ctrlKey = false): boolean {
  if (button === 2) return false;
  if (button === 0 && ctrlKey) return false;
  return button === 0 || button === 1;
}

export function handleGesturePointerDown(
  params: {
    clientX: number;
    clientY: number;
    pointerId: number;
    pointerType: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    button?: number;
    currentCamera: NetworkCamera;
  }
): NetworkGestureState {
  const button = params.button ?? 0;
  if (!isSupportedPointerGestureButton(button, Boolean(params.ctrlKey))) {
    return {
      active: false,
      mode: 'idle',
      startX: params.clientX,
      startY: params.clientY,
      startCamera: { ...params.currentCamera },
      pointerId: null,
      pointerType: params.pointerType,
      exceededThreshold: false,
    };
  }
  const isShiftOrMiddle = Boolean(params.shiftKey || button === 1);
  return {
    active: true,
    mode: isShiftOrMiddle ? 'panning' : 'rotating',
    startX: params.clientX,
    startY: params.clientY,
    startCamera: { ...params.currentCamera },
    pointerId: params.pointerId,
    pointerType: params.pointerType,
    exceededThreshold: false,
  };
}

export function handleGesturePointerMove(
  gesture: NetworkGestureState,
  clientX: number,
  clientY: number,
  currentCamera: NetworkCamera
): { gesture: NetworkGestureState; camera: NetworkCamera } {
  if (!gesture.active) {
    return { gesture, camera: currentCamera };
  }

  const dx = clientX - gesture.startX;
  const dy = clientY - gesture.startY;
  const threshold = getGestureThreshold(gesture.pointerType);
  const exceeded = gesture.exceededThreshold || Math.hypot(dx, dy) > threshold;

  const nextGesture: NetworkGestureState = {
    ...gesture,
    exceededThreshold: exceeded,
  };

  if (!exceeded) {
    return { gesture: nextGesture, camera: currentCamera };
  }

  if (gesture.mode === 'rotating') {
    const startCam = ensureCameraOrientation(gesture.startCamera);
    const nextOrientation = rotateOrientationByScreenDelta(startCam.orientation!, dx, dy);
    const { yaw: nextYaw, pitch: nextPitch } = quaternionToEuler(nextOrientation);
    return {
      gesture: nextGesture,
      camera: {
        ...currentCamera,
        orientation: nextOrientation,
        yaw: nextYaw,
        pitch: nextPitch,
      },
    };
  }

  if (gesture.mode === 'panning') {
    return {
      gesture: nextGesture,
      camera: {
        ...currentCamera,
        panX: gesture.startCamera.panX + dx * PAN_SENSITIVITY,
        panY: gesture.startCamera.panY + dy * PAN_SENSITIVITY,
      },
    };
  }

  return { gesture: nextGesture, camera: currentCamera };
}

export function resetGestureState(camera?: NetworkCamera): NetworkGestureState {
  const cam = camera ? ensureCameraOrientation(camera) : undefined;
  return {
    active: false,
    mode: 'idle',
    startX: 0,
    startY: 0,
    startCamera: cam
      ? { ...cam }
      : {
        orientation: DEFAULT_ORIENTATION,
        yaw: DEFAULT_YAW,
        pitch: DEFAULT_PITCH,
        panX: 0,
        panY: 0,
        zoom: DEFAULT_ZOOM,
      },
    pointerId: null,
    pointerType: 'mouse',
    exceededThreshold: false,
  };
}

// ============================================================================
// Label Hierarchy and Visibility Rules
// ============================================================================

export interface NodeLabelVisibilityParams {
  isSelected: boolean;
  isHovered: boolean;
  isConnectedToSelected: boolean;
  projectedZ: number;
  totalDegree: number;
  zoom: number;
}

export function shouldDrawNodeLabel(params: NodeLabelVisibilityParams): boolean {
  const { isSelected, isHovered, isConnectedToSelected, projectedZ, totalDegree, zoom } = params;
  if (isSelected || isHovered) {
    return true;
  }
  // Camera-space Z convention: negative Z is foreground (nearer), positive Z is background (farther).
  const isFrontFacing = projectedZ <= 15;
  if (isConnectedToSelected && (isFrontFacing || zoom > 1.2)) {
    return true;
  }
  const isHub = totalDegree >= 4;
  if (zoom <= 1.3) {
    return isHub && isFrontFacing;
  } else if (zoom <= 2.2) {
    return isFrontFacing && (totalDegree >= 2 || projectedZ < -20);
  } else {
    return isFrontFacing || projectedZ < 40;
  }
}

// ============================================================================
// Rotational Inertia Physics Calculations
// ============================================================================

export function calculateReleaseSpeed(
  vx: number,
  vy: number,
  timeSinceLastMove: number,
  timeoutMs = 75
): number {
  if (timeSinceLastMove > timeoutMs) return 0;
  return Math.hypot(vx, vy);
}

export function shouldInitiateInertia(
  speed: number,
  prefersReducedMotion: boolean,
  minSpeedThreshold = 0.15
): boolean {
  return speed > minSpeedThreshold && !prefersReducedMotion;
}

export function clampLaunchVelocity(
  velocity: { vx: number; vy: number },
  maxSpeed = 2.2
): { vx: number; vy: number } {
  return {
    vx: Math.max(-maxSpeed, Math.min(maxSpeed, velocity.vx)),
    vy: Math.max(-maxSpeed, Math.min(maxSpeed, velocity.vy)),
  };
}

export interface StepInertiaParams {
  vx: number;
  vy: number;
  camera: NetworkCamera;
  deltaMs: number;
  friction?: number;
  epsilon?: number;
  rotationSensitivity?: number;
}

export interface StepInertiaResult {
  vx: number;
  vy: number;
  camera: NetworkCamera;
  isDone: boolean;
}

export function stepRotationalInertia(params: StepInertiaParams): StepInertiaResult {
  const {
    vx,
    vy,
    camera,
    deltaMs,
    friction = 0.88,
    epsilon = 0.015,
    rotationSensitivity = ROTATION_SENSITIVITY,
  } = params;

  // Natural exponential friction decay normalized to 16ms frame intervals
  const decay = Math.pow(friction, deltaMs / 16);
  const nextVx = vx * decay;
  const nextVy = vy * decay;

  if (Math.hypot(nextVx, nextVy) < epsilon) {
    return {
      vx: 0,
      vy: 0,
      camera,
      isDone: true,
    };
  }

  const cam = ensureCameraOrientation(camera);
  const nextOrientation = rotateOrientationByScreenDelta(
    cam.orientation!,
    nextVx * deltaMs,
    nextVy * deltaMs,
    rotationSensitivity
  );
  const { yaw: nextYaw, pitch: nextPitch } = quaternionToEuler(nextOrientation);

  return {
    vx: nextVx,
    vy: nextVy,
    camera: {
      ...camera,
      orientation: nextOrientation,
      yaw: nextYaw,
      pitch: nextPitch,
    },
    isDone: false,
  };
}

// ============================================================================
// Screen-Space Spatial Hash Collision Grid & Label Priority
// ============================================================================

export interface ScreenRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export class LabelCollisionGrid {
  private cellSize: number;
  private grid: Map<string, ScreenRect[]>;

  constructor(cellSize = 90) {
    this.cellSize = cellSize;
    this.grid = new Map();
  }

  private getCellKeys(rect: ScreenRect): string[] {
    const minX = Math.floor(rect.x1 / this.cellSize);
    const maxX = Math.floor(rect.x2 / this.cellSize);
    const minY = Math.floor(rect.y1 / this.cellSize);
    const maxY = Math.floor(rect.y2 / this.cellSize);

    const keys: string[] = [];
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        keys.push(`${x},${y}`);
      }
    }
    return keys;
  }

  collides(rect: ScreenRect): boolean {
    const keys = this.getCellKeys(rect);
    for (const key of keys) {
      const cellRects = this.grid.get(key);
      if (!cellRects) continue;
      for (let i = 0; i < cellRects.length; i++) {
        const r = cellRects[i];
        if (rect.x1 < r.x2 && rect.x2 > r.x1 && rect.y1 < r.y2 && rect.y2 > r.y1) {
          return true;
        }
      }
    }
    return false;
  }

  countCollisions(rect: ScreenRect): number {
    const keys = this.getCellKeys(rect);
    const seen = new Set<ScreenRect>();
    let count = 0;
    for (const key of keys) {
      const cellRects = this.grid.get(key);
      if (!cellRects) continue;
      for (let i = 0; i < cellRects.length; i++) {
        const r = cellRects[i];
        if (!seen.has(r)) {
          seen.add(r);
          if (rect.x1 < r.x2 && rect.x2 > r.x1 && rect.y1 < r.y2 && rect.y2 > r.y1) {
            count++;
          }
        }
      }
    }
    return count;
  }

  /**
   * Computes total continuous overlap area between `rect` (expanded by optional `margin`)
   * and nearby obstacles in the spatial grid. Returns 0 when completely clear.
   */
  queryOverlapArea(rect: ScreenRect, margin = 0): number {
    const queryRect: ScreenRect =
      margin > 0
        ? {
            x1: rect.x1 - margin,
            y1: rect.y1 - margin,
            x2: rect.x2 + margin,
            y2: rect.y2 + margin,
          }
        : rect;
    const keys = this.getCellKeys(queryRect);
    const seen = new Set<ScreenRect>();
    let totalArea = 0;
    for (const key of keys) {
      const cellRects = this.grid.get(key);
      if (!cellRects) continue;
      for (let i = 0; i < cellRects.length; i++) {
        const r = cellRects[i];
        if (seen.has(r)) continue;
        seen.add(r);
        const ox = Math.min(queryRect.x2, r.x2) - Math.max(queryRect.x1, r.x1);
        const oy = Math.min(queryRect.y2, r.y2) - Math.max(queryRect.y1, r.y1);
        if (ox > 0 && oy > 0) {
          totalArea += ox * oy;
        }
      }
    }
    return totalArea;
  }

  insert(rect: ScreenRect): void {
    const keys = this.getCellKeys(rect);
    for (const key of keys) {
      let cellRects = this.grid.get(key);
      if (!cellRects) {
        cellRects = [];
        this.grid.set(key, cellRects);
      }
      cellRects.push(rect);
    }
  }

  clear(): void {
    this.grid.clear();
  }
}

export interface LabelPriorityParams {
  isSelected: boolean;
  isHovered: boolean;
  isConnectedToSelected: boolean;
  isInFocusedArea: boolean;
  projectedZ: number;
  depthScale: number;
  totalDegree: number;
}

/**
 * Calculates deterministic label placement priority.
 * Evaluates foreground and high-context labels first so that background
 * nodes never claim collision bounding boxes over foreground or focused nodes.
 */
export function computeLabelPriorityScore(params: LabelPriorityParams): number {
  let score = 0;
  if (params.isSelected) score += 100000;
  if (params.isHovered) score += 50000;
  if (params.isConnectedToSelected) score += 20000;
  if (params.isInFocusedArea) score += 10000;

  // Foreground nodes (-z in camera space / higher depthScale) receive substantial score boost
  score += -params.projectedZ * 10;
  score += params.depthScale * 50;
  score += Math.min(20, params.totalDegree) * 5;

  return score;
}

// ============================================================================
// 3D Camera-Relative Depth Shading & Theme Compositing
// ============================================================================

export const GRAPH_BACKGROUND_DARK = '#090d16';
export const GRAPH_BACKGROUND_LIGHT = '#f8fafc';

export interface CameraDepthShadingOptions {
  isSelected?: boolean;
  isHovered?: boolean;
  minProminence?: number;
}

export interface CameraDepthShading {
  depth: number;
  shading: number;
  prominence: number;
  backgroundColor: string;
}

/**
 * Computes camera-relative depth and shading for a node on a 3D sphere.
 * - Nearest node (z = -sphereRadius): depth = 1.0, shading = 1.0 (maximum brightness/prominence).
 * - Equator node (z = 0): depth = 0.5, shading = 0.5.
 * - Farthest node (z = +sphereRadius): depth = 0.0, shading = 0.0 (softened/attenuated towards background).
 * - Monotonicity: depth strictly decreases as z increases from -R to +R.
 * - Robustness: degenerate radii (R <= 0), NaN, Infinity safe fallbacks.
 * - Visibility floor: selected or hovered nodes retain high prominence (>= 0.75) even at rear apex.
 */
export function computeCameraDepthShading(
  cameraSpaceZ: number,
  sphereRadius: number,
  theme: 'dark' | 'light' = 'dark',
  options?: CameraDepthShadingOptions
): CameraDepthShading {
  const isLight = theme === 'light';
  const backgroundColor = isLight ? GRAPH_BACKGROUND_LIGHT : GRAPH_BACKGROUND_DARK;

  // Robustness guards: degenerate radius or non-finite inputs safely fallback
  if (
    !Number.isFinite(cameraSpaceZ) ||
    !Number.isFinite(sphereRadius) ||
    sphereRadius <= 0
  ) {
    const fallbackFloor = options?.minProminence ?? (options?.isSelected || options?.isHovered ? 0.75 : 0.0);
    const shading = Math.max(fallbackFloor, 0.5);
    return {
      depth: 0.5,
      shading,
      prominence: shading,
      backgroundColor,
    };
  }

  // Clamp cameraSpaceZ to [-sphereRadius, +sphereRadius]
  const clampedZ = Math.max(-sphereRadius, Math.min(sphereRadius, cameraSpaceZ));

  // Normalized camera-relative depth: z = -R -> 1.0; z = 0 -> 0.5; z = +R -> 0.0
  const depth = 0.5 - clampedZ / (2 * sphereRadius);

  // Selection / hover visibility floor (default 0.75 if selected or hovered)
  const floor = options?.minProminence ?? (options?.isSelected || options?.isHovered ? 0.75 : 0.0);
  const shading = Math.max(floor, depth);

  return {
    depth,
    shading,
    prominence: shading,
    backgroundColor,
  };
}

/**
 * Computes depth attenuation prominence for an edge connecting two nodes in camera space.
 * An ordinary edge between far nodes has lower prominence than an edge between front nodes.
 */
export function computeEdgeDepthAttenuation(
  sourceCameraZ: number,
  targetCameraZ: number,
  sphereRadius: number,
  options?: {
    isSourceSelected?: boolean;
    isTargetSelected?: boolean;
    isSourceHovered?: boolean;
    isTargetHovered?: boolean;
  }
): number {
  if (
    !Number.isFinite(sourceCameraZ) ||
    !Number.isFinite(targetCameraZ) ||
    !Number.isFinite(sphereRadius) ||
    sphereRadius <= 0
  ) {
    return 0.5;
  }

  const isHighlighted = Boolean(
    options?.isSourceSelected ||
    options?.isTargetSelected ||
    options?.isSourceHovered ||
    options?.isTargetHovered
  );

  const avgZ = (sourceCameraZ + targetCameraZ) / 2;
  const shadingResult = computeCameraDepthShading(avgZ, sphereRadius, 'dark', {
    minProminence: isHighlighted ? 0.75 : 0.0,
  });

  return shadingResult.prominence;
}

/**
 * Composites a base color with the graph background according to depth shading prominence.
 * Dark mode blends toward graphite background (#111113).
 * Light mode blends toward alabaster background (#fafaf9).
 */
export function compositeDepthColor(
  baseColorHex: string,
  prominence: number,
  theme: 'dark' | 'light' = 'dark'
): string {
  const clampedProminence = Math.max(0, Math.min(1, Number.isFinite(prominence) ? prominence : 0.5));
  const isLight = theme === 'light';
  const bgR = isLight ? 248 : 9;
  const bgG = isLight ? 250 : 13;
  const bgB = isLight ? 252 : 22;

  let hex = baseColorHex.trim();
  if (hex.startsWith('#')) {
    hex = hex.slice(1);
  }

  let r = 0;
  let g = 0;
  let b = 0;

  if (hex.length === 3) {
    r = parseInt(hex[0] + hex[0], 16) || 0;
    g = parseInt(hex[1] + hex[1], 16) || 0;
    b = parseInt(hex[2] + hex[2], 16) || 0;
  } else if (hex.length === 6) {
    r = parseInt(hex.slice(0, 2), 16) || 0;
    g = parseInt(hex.slice(2, 4), 16) || 0;
    b = parseInt(hex.slice(4, 6), 16) || 0;
  } else {
    return isLight ? GRAPH_BACKGROUND_LIGHT : GRAPH_BACKGROUND_DARK;
  }

  const outR = Math.round(r * clampedProminence + bgR * (1 - clampedProminence));
  const outG = Math.round(g * clampedProminence + bgG * (1 - clampedProminence));
  const outB = Math.round(b * clampedProminence + bgB * (1 - clampedProminence));

  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toHex(outR)}${toHex(outG)}${toHex(outB)}`;
}

// ============================================================================
// Node Visual Descriptor & Area Membership Ring Resolution
// ============================================================================

export interface NodeVisualDescriptor {
  fillColor: string;
  areaRingColor: string;
  ringWidth: number;
  depthAlpha: number;
  haloColor: string | null;
  haloWidth: number;
}

export function resolveNodeVisualDescriptor(
  node: FileNode,
  areaId: string | undefined,
  depthProminence: number,
  depthScale: number,
  theme: 'dark' | 'light' = 'dark',
  options?: {
    isEntry?: boolean;
    isSelected?: boolean;
    isHovered?: boolean;
    isHighlighted?: boolean;
    isDimmed?: boolean;
    isOverviewMode?: boolean;
  }
): NodeVisualDescriptor {
  const isLight = theme === 'light';
  const isSelected = Boolean(options?.isSelected);
  const isHovered = Boolean(options?.isHovered);
  const isHighlighted = Boolean(options?.isHighlighted);
  const isDimmed = Boolean(options?.isDimmed);
  const isOverview = Boolean(options?.isOverviewMode);

  // Interior body color
  const baseColor = options?.isEntry
    ? ENTRY_NODE_COLOR
    : getFileTypeColor(node.relative_path);
  const fillColor = compositeDepthColor(baseColor, depthProminence, theme);

  // Canonical area color for membership ring
  const baseAreaColor = getAreaColor(areaId, theme);
  const areaRingColor = compositeDepthColor(baseAreaColor, Math.max(0.35, depthProminence), theme);
  const ringWidth = isSelected || isHovered ? 1.6 : (isOverview ? 0.9 : 1.2);

  // Overall alpha
  const depthAlpha = isDimmed
    ? 0.12
    : (isSelected || isHovered || isHighlighted ? 1.0 : (isOverview ? (0.45 + 0.55 * depthScale) * 0.85 : 0.45 + 0.55 * depthScale));

  // Selection / Hover outer halo
  let haloColor: string | null = null;
  let haloWidth = 0;
  if (isSelected || isHighlighted) {
    haloColor = isLight ? '#4f46e5' : '#818cf8';
    haloWidth = 2.0;
  } else if (isHovered) {
    haloColor = isLight ? '#64748b' : '#cbd5e1';
    haloWidth = 1.8;
  }

  return {
    fillColor,
    areaRingColor,
    ringWidth,
    depthAlpha,
    haloColor,
    haloWidth,
  };
}
