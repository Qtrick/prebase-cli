import { useCallback, useEffect, useRef, useState } from 'react';
import { MOTION_TIMINGS } from './motionPolicy';

export type PresencePhase = 'unmounted' | 'entering' | 'open' | 'closing';

export function usePresence(
  targetOpen: boolean,
  motionEnabled: boolean,
  openDurationMs: number = MOTION_TIMINGS.paneOpenMs,
  closeDurationMs: number = MOTION_TIMINGS.paneCloseMs
) {
  const [phase, setPhase] = useState<PresencePhase>(targetOpen ? 'open' : 'unmounted');
  const phaseRef = useRef<PresencePhase>(phase);
  phaseRef.current = phase;

  const transitionIdRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const raf1Ref = useRef<number | null>(null);
  const raf2Ref = useRef<number | null>(null);

  const clearScheduled = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (raf1Ref.current !== null) {
      window.cancelAnimationFrame(raf1Ref.current);
      raf1Ref.current = null;
    }
    if (raf2Ref.current !== null) {
      window.cancelAnimationFrame(raf2Ref.current);
      raf2Ref.current = null;
    }
  }, []);

  useEffect(() => {
    clearScheduled();
    const myTransitionId = ++transitionIdRef.current;

    if (!motionEnabled) {
      const immediate: PresencePhase = targetOpen ? 'open' : 'unmounted';
      phaseRef.current = immediate;
      setPhase(immediate);
      return clearScheduled;
    }

    if (targetOpen) {
      if (phaseRef.current === 'open') {
        return clearScheduled;
      }
      phaseRef.current = 'entering';
      setPhase('entering');
      raf1Ref.current = window.requestAnimationFrame(() => {
        if (transitionIdRef.current !== myTransitionId) return;
        raf2Ref.current = window.requestAnimationFrame(() => {
          if (transitionIdRef.current !== myTransitionId) return;
          phaseRef.current = 'open';
          setPhase('open');
        });
      });
      // Bounded safety fallback in case RAF is throttled in background tabs.
      timerRef.current = window.setTimeout(() => {
        if (transitionIdRef.current !== myTransitionId) return;
        if (phaseRef.current === 'entering') {
          phaseRef.current = 'open';
          setPhase('open');
        }
      }, openDurationMs + 80);
    } else {
      if (phaseRef.current === 'unmounted') {
        return clearScheduled;
      }
      phaseRef.current = 'closing';
      setPhase('closing');
      timerRef.current = window.setTimeout(() => {
        if (transitionIdRef.current !== myTransitionId) return;
        if (phaseRef.current === 'closing') {
          phaseRef.current = 'unmounted';
          setPhase('unmounted');
        }
      }, closeDurationMs + 80);
    }

    return clearScheduled;
  }, [targetOpen, motionEnabled, openDurationMs, closeDurationMs, clearScheduled]);

  const finishExit = useCallback(() => {
    if (phaseRef.current !== 'closing') return;
    clearScheduled();
    phaseRef.current = 'unmounted';
    setPhase('unmounted');
  }, [clearScheduled]);

  return {
    mounted: phase !== 'unmounted',
    phase,
    finishExit,
  };
}
