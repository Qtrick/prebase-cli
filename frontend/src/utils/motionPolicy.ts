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
