import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';

export function useHorizontalTabDrag<T extends string>(
  keys: readonly T[],
  tabRefs: React.MutableRefObject<Record<string, HTMLButtonElement | null>>
) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    active: boolean;
    dragged: boolean;
    pointerId: number | null;
    startX: number;
    startScrollLeft: number;
  }>({ active: false, dragged: false, pointerId: null, startX: 0, startScrollLeft: 0 });
  const suppressClickRef = useRef(false);
  const [overflow, setOverflow] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });

  const updateOverflow = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const left = el.scrollLeft > 2;
    const right = maxScroll > 2 && el.scrollLeft < maxScroll - 2;
    setOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right }
    );
  }, []);

  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    updateOverflow();
    const ro = new ResizeObserver(updateOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateOverflow, keys.length]);

  const endDrag = useCallback((el?: HTMLDivElement | null) => {
    const state = dragRef.current;
    if (state.dragged) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    if (el && state.pointerId !== null && el.hasPointerCapture?.(state.pointerId)) {
      try {
        el.releasePointerCapture(state.pointerId);
      } catch {
        // Ignore if already released
      }
    }
    dragRef.current = {
      active: false,
      dragged: false,
      pointerId: null,
      startX: 0,
      startScrollLeft: 0,
    };
  }, []);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    const el = stripRef.current;
    if (!el) return;
    suppressClickRef.current = false;
    dragRef.current = {
      active: true,
      dragged: false,
      pointerId: e.pointerId,
      startX: e.clientX,
      startScrollLeft: el.scrollLeft,
    };
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    const el = stripRef.current;
    if (!state.active || !el) return;
    const dx = e.clientX - state.startX;
    if (!state.dragged && Math.abs(dx) > 6) {
      state.dragged = true;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture unsupported
      }
    }
    if (state.dragged) {
      el.scrollLeft = state.startScrollLeft - dx;
      updateOverflow();
    }
  }, [updateOverflow]);

  const onPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current.active) return;
      endDrag(e.currentTarget);
    },
    [endDrag]
  );

  const onPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      endDrag(e.currentTarget);
    },
    [endDrag]
  );

  const onClickCapture = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      suppressClickRef.current = false;
    }
  }, []);

  const scrollTabIntoView = useCallback((key: T) => {
    const btn = tabRefs.current[key];
    if (!btn) return;
    const reduced =
      typeof document !== 'undefined' &&
      (document.documentElement.dataset.motion === 'reduced' ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    btn.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest',
      behavior: reduced ? 'auto' : 'smooth',
    });
    updateOverflow();
  }, [tabRefs, updateOverflow]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent, currentKey: T) => {
      const idx = keys.indexOf(currentKey);
      if (idx === -1) return;
      let nextIdx = idx;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % keys.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + keys.length) % keys.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = keys.length - 1;
      else return;
      e.preventDefault();
      const nextKey = keys[nextIdx];
      const btn = tabRefs.current[nextKey];
      btn?.focus();
      scrollTabIntoView(nextKey);
    },
    [keys, scrollTabIntoView, tabRefs]
  );

  const scrollByStep = useCallback((delta: number) => {
    const el = stripRef.current;
    if (!el) return;
    el.scrollLeft += delta;
    updateOverflow();
  }, [updateOverflow]);

  return {
    stripRef,
    overflow,
    updateOverflow,
    scrollTabIntoView,
    scrollByStep,
    handleKeyDown,
    stripProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture: onPointerCancel,
      onClickCapture,
      onScroll: updateOverflow,
    },
  };
}
