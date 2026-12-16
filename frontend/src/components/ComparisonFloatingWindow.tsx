import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Crosshair,
  GitCompare,
  Loader2,
  Maximize2,
  Minimize2,
  PanelRight,
  X,
} from 'lucide-react';
import { ArchitectureComparison as ArchitectureData } from '../types/architecture';
import { ComparisonFileEntry } from '../types/temporal';
import { ActiveComparisonState, ComparisonStatusFilter } from '../utils/comparisonGraph';
import { ComparisonGraphMode } from '../utils/comparisonPresentation';
import {
  FloatingCompareRect,
  clampFloatingRect,
} from '../utils/chatController';
import { HistoryEmbeddedNetworkGraph } from './HistoryEmbeddedNetworkGraph';

interface ComparisonFloatingWindowProps {
  open: boolean;
  modalObscured: boolean;
  rect: FloatingCompareRect | null;
  onChangeRect: (rect: FloatingCompareRect, persist: boolean) => void;
  onClose: () => void;
  onDock: () => void;
  comparison: ActiveComparisonState | null;
  loading: boolean;
  error: string | null;
  graphMode: ComparisonGraphMode;
  onChangeGraphMode: (mode: ComparisonGraphMode) => void;
  statusFilter: ComparisonStatusFilter;
  onChangeStatusFilter: (filter: ComparisonStatusFilter) => void;
  selectedEntry: ComparisonFileEntry | null;
  onInspectEntryInFiles: (entry: ComparisonFileEntry) => void;
  onInspectArchitecture: () => void;
  onSelectCommitHash?: (commitHash: string) => void;
  onOpenRevision?: (commitHash: string, label: string) => void;
  architectureData?: ArchitectureData | null;
  onArchitectureLoaded?: (data: ArchitectureData | null) => void;
  theme: 'dark' | 'light';
  focusNonce?: number;
}

export const ComparisonFloatingWindow: React.FC<ComparisonFloatingWindowProps> = ({
  open,
  modalObscured,
  rect,
  onChangeRect,
  onClose,
  onDock,
  comparison,
  loading,
  error,
  graphMode,
  onChangeGraphMode,
  statusFilter,
  onChangeStatusFilter,
  selectedEntry,
  onInspectEntryInFiles,
  onInspectArchitecture,
  onSelectCommitHash,
  onOpenRevision,
  architectureData,
  onArchitectureLoaded,
  theme,
  focusNonce = 0,
}) => {
  const windowRef = useRef<HTMLDivElement | null>(null);
  const titlebarRef = useRef<HTMLDivElement | null>(null);
  const [isMaximized, setIsMaximized] = useState(false);
  const preMaxRectRef = useRef<FloatingCompareRect | null>(null);

  const resolvedRect = clampFloatingRect(rect);

  useEffect(() => {
    if (open && focusNonce > 0) {
      titlebarRef.current?.focus();
    }
  }, [open, focusNonce]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onResize = () => {
      if (isMaximized) return;
      const clamped = clampFloatingRect(rect);
      onChangeRect(clamped, false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open, isMaximized, rect, onChangeRect]);

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (isMaximized) return;
      if ((e.target as HTMLElement).closest('button, input, select, a')) return;
      e.preventDefault();
      const el = e.currentTarget;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic events
      }
      const startX = e.clientX;
      const startY = e.clientY;
      const origin = clampFloatingRect(rect);
      let latest = origin;
      let rafId: number | null = null;
      document.body.classList.add('resizing-panes');

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        latest = clampFloatingRect({
          ...origin,
          x: origin.x + dx,
          y: origin.y + dy,
        });
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            onChangeRect(latest, false);
          });
        }
      };

      const onEnd = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        document.body.classList.remove('resizing-panes');
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onEnd);
        el.removeEventListener('pointercancel', onEnd);
        el.removeEventListener('lostpointercapture', onEnd);
        window.removeEventListener('blur', onEnd);
        onChangeRect(latest, true);
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onEnd);
      el.addEventListener('pointercancel', onEnd);
      el.addEventListener('lostpointercapture', onEnd);
      window.addEventListener('blur', onEnd);
    },
    [isMaximized, rect, onChangeRect]
  );

  const startResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (isMaximized) return;
      e.preventDefault();
      e.stopPropagation();
      const el = e.currentTarget;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic events
      }
      const startX = e.clientX;
      const startY = e.clientY;
      const origin = clampFloatingRect(rect);
      let latest = origin;
      let rafId: number | null = null;
      document.body.classList.add('resizing-panes');

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        latest = clampFloatingRect({
          ...origin,
          width: origin.width + dx,
          height: origin.height + dy,
        });
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            onChangeRect(latest, false);
          });
        }
      };

      const onEnd = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        document.body.classList.remove('resizing-panes');
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onEnd);
        el.removeEventListener('pointercancel', onEnd);
        el.removeEventListener('lostpointercapture', onEnd);
        window.removeEventListener('blur', onEnd);
        onChangeRect(latest, true);
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onEnd);
      el.addEventListener('pointercancel', onEnd);
      el.addEventListener('lostpointercapture', onEnd);
      window.addEventListener('blur', onEnd);
    },
    [isMaximized, rect, onChangeRect]
  );

  if (!open || typeof document === 'undefined') return null;

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const displayRect: FloatingCompareRect = isMaximized
    ? {
        x: 12,
        y: 48,
        width: Math.max(320, vw - 24),
        height: Math.max(240, vh - 96),
      }
    : resolvedRect;

  const isParentMode =
    comparison?.scopeKind === 'commit_parent' || Boolean(comparison?.selectedCommit);
  const titlePair = comparison
    ? isParentMode
      ? `${comparison.selectedCommit?.selected_parent_hash?.slice(0, 7) ?? 'empty'} → ${comparison.targetName}`
      : `${comparison.baseName || comparison.baseCommitId.slice(0, 7)} → ${comparison.targetName || comparison.targetCommitId.slice(0, 7)}`
    : 'No complete pair';

  return createPortal(
    <div
      ref={(el) => {
        windowRef.current = el;
        if (el) el.inert = modalObscured;
      }}
      role="dialog"
      aria-modal="false"
      aria-label={`Floating comparison graph: ${titlePair}`}
      aria-hidden={modalObscured || undefined}
      className="comparison-floating-window"
      data-testid="comparison-floating-window"
      style={{
        left: `${displayRect.x}px`,
        top: `${displayRect.y}px`,
        width: `${displayRect.width}px`,
        height: `${displayRect.height}px`,
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        ref={titlebarRef}
        tabIndex={0}
        className="comparison-floating-titlebar"
        aria-label="Drag or use arrow keys to move comparison window"
        onPointerDown={startDrag}
        onKeyDown={(e) => {
          if (isMaximized) return;
          const step = e.shiftKey ? 48 : 16;
          let dx = 0;
          let dy = 0;
          if (e.key === 'ArrowLeft') dx = -step;
          else if (e.key === 'ArrowRight') dx = step;
          else if (e.key === 'ArrowUp') dy = -step;
          else if (e.key === 'ArrowDown') dy = step;
          if (dx !== 0 || dy !== 0) {
            e.preventDefault();
            e.stopPropagation();
            onChangeRect(
              clampFloatingRect({
                ...resolvedRect,
                x: resolvedRect.x + dx,
                y: resolvedRect.y + dy,
              }),
              true
            );
          }
        }}
      >
        <div className="comparison-floating-title">
          <GitCompare size={14} className="comparison-icon" aria-hidden="true" />
          <span>Comparison graph</span>
          <span className="comparison-floating-pair mono">{titlePair}</span>
        </div>

        <div className="comparison-floating-actions">
          <button
            type="button"
            className="comparison-action-btn history-icon-action-btn"
            onClick={() => {
              setIsMaximized(false);
              onChangeRect(
                clampFloatingRect({
                  width: resolvedRect.width,
                  height: resolvedRect.height,
                }),
                true
              );
            }}
            title="Center floating window"
            aria-label="Center floating window"
          >
            <Crosshair size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="comparison-action-btn history-icon-action-btn"
            onClick={onDock}
            title="Dock graph back into History"
            aria-label="Dock comparison graph"
          >
            <PanelRight size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="comparison-action-btn history-icon-action-btn"
            onClick={() => {
              if (!isMaximized) {
                preMaxRectRef.current = resolvedRect;
                setIsMaximized(true);
              } else {
                setIsMaximized(false);
                if (preMaxRectRef.current) {
                  onChangeRect(clampFloatingRect(preMaxRectRef.current), true);
                }
              }
            }}
            title={isMaximized ? 'Restore window size' : 'Maximize floating window'}
            aria-label={isMaximized ? 'Restore floating window' : 'Maximize floating window'}
          >
            {isMaximized ? (
              <Minimize2 size={13} aria-hidden="true" />
            ) : (
              <Maximize2 size={13} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="comparison-exit-btn history-icon-exit-btn"
            onClick={onClose}
            title="Close floating window (keeps comparison active)"
            aria-label="Close floating comparison window"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="comparison-floating-body">
        {loading ? (
          <div className="history-compare-loading" role="status">
            <Loader2 size={16} className="spinner" aria-hidden="true" />
            <span>Computing revision comparison…</span>
          </div>
        ) : error ? (
          <div className="comparison-error-banner" role="alert">
            {error}
          </div>
        ) : !comparison ? (
          <div className="history-embedded-graph-empty" role="status">
            <GitCompare size={20} aria-hidden="true" />
            <p>Select both Base A and Target B commits to view the comparison graph.</p>
          </div>
        ) : (
          <HistoryEmbeddedNetworkGraph
            comparison={comparison}
            graphMode={graphMode}
            onChangeGraphMode={onChangeGraphMode}
            statusFilter={statusFilter}
            onChangeStatusFilter={onChangeStatusFilter}
            selectedEntry={selectedEntry}
            onInspectEntryInFiles={onInspectEntryInFiles}
            onInspectArchitecture={onInspectArchitecture}
            onSelectCommitHash={onSelectCommitHash}
            onOpenRevision={onOpenRevision}
            architectureData={architectureData}
            onArchitectureLoaded={onArchitectureLoaded}
            theme={theme}
            isVisible={open && !modalObscured}
            isFloating={true}
          />
        )}
      </div>

      {!isMaximized && (
        <div
          className="comparison-floating-resize-handle"
          role="presentation"
          title="Drag to resize comparison window"
          onPointerDown={startResize}
        />
      )}
    </div>,
    document.body
  );
};
