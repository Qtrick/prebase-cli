import { useEffect, useRef, useState } from 'react';

export type PresencePhase = 'unmounted' | 'entering' | 'open' | 'closing';

export function usePresence(targetOpen: boolean, fallbackMs = 240) {
  const [phase, setPhase] = useState<PresencePhase>(targetOpen ? 'open' : 'unmounted');
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  const clearTimers = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  useEffect(() => {
    clearTimers();
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (targetOpen) {
      if (reducedMotion) {
        setPhase('open');
        return;
      }
      setPhase((prev) => (prev === 'open' ? 'open' : 'entering'));
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = window.requestAnimationFrame(() => {
          setPhase('open');
        });
      });
    } else {
      setPhase((prev) => {
        if (prev === 'unmounted') return 'unmounted';
        if (reducedMotion) return 'unmounted';
        return 'closing';
      });
      if (!reducedMotion) {
        timerRef.current = window.setTimeout(() => {
          setPhase((prev) => (prev === 'closing' ? 'unmounted' : prev));
        }, fallbackMs);
      }
    }
    return clearTimers;
  }, [targetOpen, fallbackMs]);

  const finishExit = () => {
    clearTimers();
    setPhase((prev) => (prev === 'closing' ? 'unmounted' : prev));
  };

  return {
    mounted: phase !== 'unmounted',
    phase,
    finishExit,
  };
}
