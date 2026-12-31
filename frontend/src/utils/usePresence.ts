import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { MOTION_TIMINGS } from './motionPolicy';

export type PresencePhase = 'unmounted' | 'entering' | 'open' | 'closing';

const ACTIVE_ANIMATION_POLL_MS = 50;
const MAX_ACTIVE_ANIMATION_POLLS = 8;

export function usePresence(
  targetOpen: boolean,
  motionEnabled: boolean,
  openDurationMs: number = MOTION_TIMINGS.paneOpenMs,
  closeDurationMs: number = MOTION_TIMINGS.paneCloseMs,
  elementRef?: RefObject<HTMLElement | null>
) {
  const [phase, setPhase] = useState<PresencePhase>(targetOpen ? 'open' : 'unmounted');
  const [isEnteringTransition, setIsEnteringTransition] = useState(false);
  const phaseRef = useRef<PresencePhase>(phase);
  phaseRef.current = phase;

  const transitionIdRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const enterSettleTimerRef = useRef<number | null>(null);
  const raf1Ref = useRef<number | null>(null);
  const raf2Ref = useRef<number | null>(null);
  const elementRefRef = useRef(elementRef);
  elementRefRef.current = elementRef;

  const clearScheduled = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (enterSettleTimerRef.current !== null) {
      window.clearTimeout(enterSettleTimerRef.current);
      enterSettleTimerRef.current = null;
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

    const hasRunningAnimation = () =>
      Boolean(
        elementRefRef.current?.current
          ?.getAnimations?.()
          .some((anim) => anim.playState === 'running')
      );

    const scheduleFallback = (
      slotRef: { current: number | null },
      initialDelayMs: number,
      onSettle: () => void,
      pollsRemaining: number = MAX_ACTIVE_ANIMATION_POLLS
    ) => {
      slotRef.current = window.setTimeout(() => {
        if (transitionIdRef.current !== myTransitionId) return;
        if (pollsRemaining > 0 && hasRunningAnimation()) {
          scheduleFallback(slotRef, ACTIVE_ANIMATION_POLL_MS, onSettle, pollsRemaining - 1);
          return;
        }
        slotRef.current = null;
        onSettle();
      }, initialDelayMs);
    };

    if (!motionEnabled) {
      const immediate: PresencePhase = targetOpen ? 'open' : 'unmounted';
      phaseRef.current = immediate;
      setPhase(immediate);
      setIsEnteringTransition(false);
      return clearScheduled;
    }

    if (targetOpen) {
      if (phaseRef.current === 'open') {
        return clearScheduled;
      }
      // If reversing a close in flight, transition straight back to 'open' from
      // current interpolated geometry instead of resetting to width 0.
      if (phaseRef.current === 'closing') {
        phaseRef.current = 'open';
        setPhase('open');
        setIsEnteringTransition(true);
        scheduleFallback(enterSettleTimerRef, openDurationMs + 40, () => {
          setIsEnteringTransition(false);
        });
        return clearScheduled;
      }
      phaseRef.current = 'entering';
      setPhase('entering');
      setIsEnteringTransition(true);
      raf1Ref.current = window.requestAnimationFrame(() => {
        if (transitionIdRef.current !== myTransitionId) return;
        raf2Ref.current = window.requestAnimationFrame(() => {
          if (transitionIdRef.current !== myTransitionId) return;
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          phaseRef.current = 'open';
          setPhase('open');
          scheduleFallback(enterSettleTimerRef, openDurationMs + 40, () => {
            setIsEnteringTransition(false);
          });
        });
      });
      // Bounded safety fallback in case RAF is throttled in background tabs.
      scheduleFallback(timerRef, openDurationMs + 80, () => {
        if (phaseRef.current === 'entering') {
          phaseRef.current = 'open';
          setPhase('open');
          setIsEnteringTransition(false);
        }
      });
    } else {
      setIsEnteringTransition(false);
      if (phaseRef.current === 'unmounted') {
        return clearScheduled;
      }
      phaseRef.current = 'closing';
      setPhase('closing');
      scheduleFallback(timerRef, closeDurationMs + 80, () => {
        if (phaseRef.current === 'closing') {
          phaseRef.current = 'unmounted';
          setPhase('unmounted');
        }
      });
    }

    return clearScheduled;
  }, [targetOpen, motionEnabled, openDurationMs, closeDurationMs, clearScheduled]);

  const finishEnter = useCallback(() => {
    if (phaseRef.current !== 'open') return;
    if (enterSettleTimerRef.current !== null) {
      window.clearTimeout(enterSettleTimerRef.current);
      enterSettleTimerRef.current = null;
    }
    setIsEnteringTransition(false);
  }, []);

  const finishExit = useCallback(() => {
    if (phaseRef.current !== 'closing') return;
    clearScheduled();
    phaseRef.current = 'unmounted';
    setPhase('unmounted');
  }, [clearScheduled]);

  return {
    mounted: phase !== 'unmounted',
    phase,
    isTransitioning: phase === 'entering' || phase === 'closing' || isEnteringTransition,
    finishEnter,
    finishExit,
  };
}
