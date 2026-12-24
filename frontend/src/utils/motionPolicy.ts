import { useEffect, useLayoutEffect, useState } from 'react';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export const MOTION_TIMINGS = {
  paneOpenMs: 300,
  paneCloseMs: 260,
  paneExpandMs: 300,
  destinationEnterMs: 240,
  settingsSurfaceMs: 210,
  settingsCategoryMs: 180,
  menuMs: 160,
} as const;

export const GRAPH_MOTION_TIMINGS = {
  fitMs: 400,
  modeTransitionMs: 480,
  areaRearrangeMs: 520,
} as const;

export interface CameraPose2D {
  x: number;
  y: number;
  k: number;
}

/**
 * Computes a safe starting pose for a structural mode/scope transition by scaling
 * out slightly around the target's world center so frame 1 is always contained.
 */
export function buildSafeTransitionStartViewport(
  target: CameraPose2D,
  cssWidth: number,
  cssHeight: number,
  scaleFactor = 0.88
): CameraPose2D {
  if (cssWidth <= 0 || cssHeight <= 0 || !Number.isFinite(target.k) || target.k <= 0) {
    return target;
  }
  const worldCenterX = (cssWidth / 2 - target.x) / target.k;
  const worldCenterY = (cssHeight / 2 - target.y) / target.k;
  const startK = target.k * scaleFactor;
  return {
    x: cssWidth / 2 - worldCenterX * startK,
    y: cssHeight / 2 - worldCenterY * startK,
    k: startK,
  };
}

/**
 * Smooth van-Wijk-inspired log-scale + world-center interpolation for 2D cameras.
 */
export function interpolateViewport2D(
  from: CameraPose2D,
  to: CameraPose2D,
  rawProgress: number,
  cssWidth: number,
  cssHeight: number
): CameraPose2D {
  const t = Math.max(0, Math.min(1, rawProgress));
  if (t >= 1) return to;
  if (t <= 0) return from;
  const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  if (
    cssWidth <= 0 ||
    cssHeight <= 0 ||
    !Number.isFinite(from.k) ||
    !Number.isFinite(to.k) ||
    from.k <= 0 ||
    to.k <= 0
  ) {
    return {
      x: from.x + (to.x - from.x) * ease,
      y: from.y + (to.y - from.y) * ease,
      k: from.k + (to.k - from.k) * ease,
    };
  }
  const fromCx = (cssWidth / 2 - from.x) / from.k;
  const fromCy = (cssHeight / 2 - from.y) / from.k;
  const toCx = (cssWidth / 2 - to.x) / to.k;
  const toCy = (cssHeight / 2 - to.y) / to.k;
  const k = from.k * Math.pow(to.k / from.k, ease);
  const cx = fromCx + (toCx - fromCx) * ease;
  const cy = fromCy + (toCy - fromCy) * ease;
  return {
    x: cssWidth / 2 - cx * k,
    y: cssHeight / 2 - cy * k,
    k,
  };
}

export function readSystemReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function deriveMotionEnabled(
  disableTransitionalAnimations: boolean,
  systemReducedMotion: boolean
): boolean {
  return !disableTransitionalAnimations && !systemReducedMotion;
}

export function isDocumentMotionEnabled(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'disabled') {
    return false;
  }
  return !readSystemReducedMotion();
}

/**
 * Read-only subscription to the document-level motion policy (`data-motion` + OS reduced motion).
 * Does not mutate `document.documentElement.dataset.motion`.
 */
export function useDocumentMotionEnabled(): boolean {
  const systemReducedMotion = useSystemReducedMotion();
  const [docDisabled, setDocDisabled] = useState<boolean>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.motion === 'disabled'
  );

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return;
    const el = document.documentElement;
    const sync = () => setDocDisabled(el.dataset.motion === 'disabled');
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(el, { attributes: true, attributeFilter: ['data-motion'] });
    return () => mo.disconnect();
  }, []);

  return !docDisabled && !systemReducedMotion;
}

export function useSystemReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(readSystemReducedMotion);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    let mql: MediaQueryList;
    try {
      mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    } catch {
      return;
    }
    setReduced(mql.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setReduced(event.matches);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  return reduced;
}

export function useMotionPolicy(disableTransitionalAnimations: boolean) {
  const systemReducedMotion = useSystemReducedMotion();
  const motionEnabled = deriveMotionEnabled(disableTransitionalAnimations, systemReducedMotion);

  useIsomorphicLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.motion = motionEnabled ? 'enabled' : 'disabled';
    return () => {
      delete document.documentElement.dataset.motion;
    };
  }, [motionEnabled]);

  return {
    motionEnabled,
    systemReducedMotion,
    disableTransitionalAnimations,
  };
}
