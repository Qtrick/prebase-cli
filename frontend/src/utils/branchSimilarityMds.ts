export interface MdsPoint2D {
  x: number;
  y: number;
}

export interface MdsLayoutResult {
  points: MdsPoint2D[];
  method: 'classical-mds' | 'reference-radial';
  stress: number;
  eigenvalues: [number, number];
}

function sanitizeDistanceMatrix(raw: number[][]): number[][] {
  const n = raw.length;
  const out: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = raw[i]?.[j];
      const b = raw[j]?.[i];
      const v = Number.isFinite(a) ? a : Number.isFinite(b) ? b : 0;
      const clamped = Math.max(0, v);
      out[i][j] = clamped;
      out[j][i] = clamped;
    }
  }
  return out;
}

export function computeKruskalStress(dist: number[][], points: MdsPoint2D[]): number {
  const n = dist.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const target = dist[i][j];
      const dx = points[i].x - points[j].x;
      const dy = points[i].y - points[j].y;
      const dHat = Math.hypot(dx, dy);
      const diff = dHat - target;
      num += diff * diff;
      den += target * target;
    }
  }
  if (den <= 1e-12) return 0;
  return Math.sqrt(num / den);
}

function jacobiSymmetricEigen(matrix: number[][]): {
  eigenvalues: number[];
  eigenvectors: number[][];
} {
  const n = matrix.length;
  const A = matrix.map((row) => [...row]);
  const V: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? 1 : 0))
  );

  const maxSweeps = Math.max(20, 64 * n * n);
  for (let iter = 0; iter < maxSweeps; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const val = Math.abs(A[i][j]);
        if (val > maxOff) {
          maxOff = val;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff <= 1e-12) break;

    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
    if (Math.abs(apq) <= 1e-15) continue;

    const tau = (aqq - app) / (2 * apq);
    const t =
      tau >= 0
        ? 1 / (tau + Math.sqrt(1 + tau * tau))
        : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = 0;
    A[q][p] = 0;

    for (let k = 0; k < n; k++) {
      if (k !== p && k !== q) {
        const akp = A[k][p];
        const akq = A[k][q];
        A[k][p] = c * akp - s * akq;
        A[p][k] = A[k][p];
        A[k][q] = s * akp + c * akq;
        A[q][k] = A[k][q];
      }
      const vkp = V[k][p];
      const vkq = V[k][q];
      V[k][p] = c * vkp - s * vkq;
      V[k][q] = s * vkp + c * vkq;
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => A[b][b] - A[a][a]);
  const eigenvalues = order.map((idx) => A[idx][idx]);
  const eigenvectors = Array.from({ length: n }, (_, row) =>
    order.map((colIdx) => V[row][colIdx])
  );
  return { eigenvalues, eigenvectors };
}

function buildReferenceRadial(dist: number[][], referenceIndex: number): MdsPoint2D[] {
  const n = dist.length;
  const ref = Math.max(0, Math.min(n - 1, referenceIndex));
  const others = Array.from({ length: n }, (_, i) => i).filter((i) => i !== ref);
  const points: MdsPoint2D[] = Array.from({ length: n }, () => ({ x: 0, y: 0 }));
  const count = Math.max(1, others.length);
  others.forEach((idx, pos) => {
    const angle = (2 * Math.PI * pos) / count;
    const radius = dist[ref][idx];
    points[idx] = {
      x: radius * Math.cos(angle),
      y: radius * Math.sin(angle),
    };
  });
  return points;
}

export function computeClassicalMds2D(
  distanceMatrix: number[][],
  referenceIndex = 0
): MdsLayoutResult {
  const dist = sanitizeDistanceMatrix(distanceMatrix);
  const n = dist.length;

  if (n === 0) {
    return { points: [], method: 'classical-mds', stress: 0, eigenvalues: [0, 0] };
  }
  if (n === 1) {
    return { points: [{ x: 0, y: 0 }], method: 'classical-mds', stress: 0, eigenvalues: [0, 0] };
  }
  if (n === 2) {
    const d = dist[0][1];
    const points = [
      { x: -d / 2, y: 0 },
      { x: d / 2, y: 0 },
    ];
    return {
      points,
      method: 'classical-mds',
      stress: 0,
      eigenvalues: [0.5 * d * d, 0],
    };
  }

  // Double-centered Gram matrix B = -0.5 * J * D^2 * J
  const dSq = dist.map((row) => row.map((v) => v * v));
  const rowMeans = dSq.map((row) => row.reduce((acc, v) => acc + v, 0) / n);
  const grandMean = rowMeans.reduce((acc, v) => acc + v, 0) / n;

  const B: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => -0.5 * (dSq[i][j] - rowMeans[i] - rowMeans[j] + grandMean))
  );

  const { eigenvalues, eigenvectors } = jacobiSymmetricEigen(B);
  const l1 = eigenvalues[0] ?? 0;
  const l2 = eigenvalues[1] ?? 0;

  if (!Number.isFinite(l1) || l1 <= 1e-10) {
    const fallbackPoints = buildReferenceRadial(dist, referenceIndex);
    return {
      points: fallbackPoints,
      method: l1 <= 1e-10 && grandMean <= 1e-10 ? 'classical-mds' : 'reference-radial',
      stress: computeKruskalStress(dist, fallbackPoints),
      eigenvalues: [Math.max(0, l1), Math.max(0, l2)],
    };
  }

  const s1 = Math.sqrt(Math.max(0, l1));
  const s2 = Math.sqrt(Math.max(0, l2));
  const mdsPoints: MdsPoint2D[] = Array.from({ length: n }, (_, i) => ({
    x: s1 * eigenvectors[i][0],
    y: s2 * (eigenvectors[i][1] ?? 0),
  }));

  const stress = computeKruskalStress(dist, mdsPoints);
  if (!Number.isFinite(stress) || stress > 0.25) {
    const fallbackPoints = buildReferenceRadial(dist, referenceIndex);
    return {
      points: fallbackPoints,
      method: 'reference-radial',
      stress: computeKruskalStress(dist, fallbackPoints),
      eigenvalues: [l1, l2],
    };
  }

  return {
    points: mdsPoints,
    method: 'classical-mds',
    stress,
    eigenvalues: [l1, l2],
  };
}
