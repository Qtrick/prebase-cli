import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Settings2,
  Sparkles,
} from 'lucide-react';
import {
  AiSettingsResponse,
  ModelMetadata,
  ModelSelection,
  ReasoningEffort,
} from '../types/ai';
import {
  formatEffortLabel,
  getEnabledChatModels,
  getSupportedEffortsForModel,
  resolveDraftEffortForModel,
} from '../utils/modelSelection';

export interface ModelPickerProps {
  aiSettings: AiSettingsResponse | null;
  modelSelection: ModelSelection;
  reasoningEffort: ReasoningEffort;
  disabled?: boolean;
  onSelect: (selection: ModelSelection, effort: ReasoningEffort) => void;
  onOpenModelSettings: () => void;
}

export const ModelPicker: React.FC<ModelPickerProps> = ({
  aiSettings,
  modelSelection,
  reasoningEffort,
  disabled = false,
  onSelect,
  onOpenModelSettings,
}) => {
  const [open, setOpen] = useState(false);
  const [submenuModelId, setSubmenuModelId] = useState<string | null>(null);
  const [submenuTop, setSubmenuTop] = useState(4);
  const [drillInModelId, setDrillInModelId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{
    left: number;
    bottom: number;
    maxWidth: number;
    maxHeight: number;
    submenuSide: 'left' | 'right';
    narrowDrillIn: boolean;
  }>({
    left: 12,
    bottom: 60,
    maxWidth: 280,
    maxHeight: 320,
    submenuSide: 'left',
    narrowDrillIn: false,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const enabledModels = useMemo(() => getEnabledChatModels(aiSettings), [aiSettings]);
  const selectedModelMeta = useMemo(
    () =>
      modelSelection.mode === 'preferred'
        ? enabledModels.find((m) => m.id === modelSelection.model_id) ?? null
        : null,
    [enabledModels, modelSelection]
  );

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const maxWidth = Math.min(288, Math.max(220, vw - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, vw - maxWidth - margin));
    const bottom = Math.max(margin, vh - rect.top + 6);
    const maxHeight = Math.max(160, Math.min(340, rect.top - margin * 2));
    const spaceLeft = left - margin;
    const spaceRight = vw - (left + maxWidth) - margin;
    const submenuWidth = 176;
    const narrowDrillIn = vw < 560 || (spaceLeft < submenuWidth && spaceRight < submenuWidth);
    const submenuSide: 'left' | 'right' = spaceLeft >= submenuWidth ? 'left' : 'right';
    setMenuPos({ left, bottom, maxWidth, maxHeight, submenuSide, narrowDrillIn });
  }, []);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
      setSubmenuModelId(null);
      setDrillInModelId(null);
    }
  }, [disabled, open]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const handleResize = () => updatePosition();
    window.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleResize, true);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleResize, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        menuRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
      setSubmenuModelId(null);
      setDrillInModelId(null);
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (drillInModelId) {
          setDrillInModelId(null);
          return;
        }
        if (submenuModelId) {
          setSubmenuModelId(null);
          return;
        }
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc, true);
    };
  }, [open, submenuModelId, drillInModelId]);

  const activeLabel = useMemo(() => {
    if (modelSelection.mode === 'automatic' || !selectedModelMeta) {
      return 'Automatic';
    }
    const efforts = getSupportedEffortsForModel(selectedModelMeta);
    if (efforts.length > 0 && reasoningEffort !== 'automatic') {
      return `${selectedModelMeta.display_name} · ${formatEffortLabel(reasoningEffort)}`;
    }
    return selectedModelMeta.display_name;
  }, [modelSelection, selectedModelMeta, reasoningEffort]);

  const commitModel = (model: ModelMetadata | null, effort: ReasoningEffort) => {
    if (!model) {
      onSelect({ mode: 'automatic' }, 'automatic');
    } else {
      const resolvedEffort = resolveDraftEffortForModel(model, effort);
      onSelect({ mode: 'preferred', model_id: model.id }, resolvedEffort);
    }
    setOpen(false);
    setSubmenuModelId(null);
    setDrillInModelId(null);
    window.setTimeout(() => triggerRef.current?.focus(), 0);
  };

  const activeEffortModelId = drillInModelId ?? submenuModelId;
  const activeEffortModel = activeEffortModelId
    ? enabledModels.find((m) => m.id === activeEffortModelId) ?? null
    : null;
  const activeEffortList = activeEffortModel
    ? getSupportedEffortsForModel(activeEffortModel)
    : [];

  const openSubmenuForRow = (modelId: string, rowEl: HTMLElement | null) => {
    if (rowEl && menuRef.current) {
      const rowRect = rowEl.getBoundingClientRect();
      const menuRect = menuRef.current.getBoundingClientRect();
      setSubmenuTop(Math.max(4, Math.round(rowRect.top - menuRect.top)));
    }
    setSubmenuModelId(modelId);
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]') ?? []
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'ArrowLeft' && (drillInModelId || submenuModelId)) {
      e.preventDefault();
      setDrillInModelId(null);
      setSubmenuModelId(null);
    }
  };

  return (
    <div className="model-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className="model-picker-trigger"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Model and reasoning effort: ${activeLabel}`}
        title={
          selectedModelMeta
            ? `${selectedModelMeta.display_name} (${selectedModelMeta.id}) · ${formatEffortLabel(reasoningEffort)}`
            : 'Automatic model routing'
        }
        onClick={() => {
          setOpen((prev) => {
            const next = !prev;
            if (next) {
              setSubmenuModelId(null);
              setDrillInModelId(null);
            }
            return next;
          });
        }}
      >
        <Sparkles size={12} className="model-picker-sparkle" aria-hidden="true" />
        <span className="model-picker-label">{activeLabel}</span>
        <ChevronDown size={12} className="model-picker-caret" aria-hidden="true" />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            className="model-picker-popover"
            role="menu"
            aria-label="Select model and reasoning effort"
            style={{
              left: `${menuPos.left}px`,
              bottom: `${menuPos.bottom}px`,
              width: `${menuPos.maxWidth}px`,
              maxHeight: `${menuPos.maxHeight}px`,
            }}
            onKeyDown={handleMenuKeyDown}
          >
          {drillInModelId && activeEffortModel ? (
            <div className="model-picker-drill">
              <button
                type="button"
                className="model-picker-back-btn"
                role="menuitem"
                onClick={() => setDrillInModelId(null)}
              >
                <ChevronLeft size={13} />
                <span>{activeEffortModel.display_name}</span>
              </button>
              <div className="model-picker-section-label">Thinking effort</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={
                  modelSelection.mode === 'preferred' &&
                  modelSelection.model_id === activeEffortModel.id &&
                  reasoningEffort === 'automatic'
                }
                className="model-picker-row"
                onClick={() => commitModel(activeEffortModel, 'automatic')}
              >
                <span className="model-picker-row-title">Automatic</span>
                {modelSelection.mode === 'preferred' &&
                  modelSelection.model_id === activeEffortModel.id &&
                  reasoningEffort === 'automatic' && <Check size={13} />}
              </button>
              {activeEffortList.map((eff) => {
                const isSelected =
                  modelSelection.mode === 'preferred' &&
                  modelSelection.model_id === activeEffortModel.id &&
                  reasoningEffort === eff;
                return (
                  <button
                    key={eff}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    className="model-picker-row"
                    onClick={() => commitModel(activeEffortModel, eff)}
                  >
                    <span className="model-picker-row-title">{formatEffortLabel(eff)}</span>
                    {isSelected && <Check size={13} />}
                  </button>
                );
              })}
            </div>
          ) : (
            <>
              <div
                className="model-picker-scroll"
                onScroll={() => {
                  if (submenuModelId) setSubmenuModelId(null);
                }}
              >
                <div className="model-picker-section-label">Model</div>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={modelSelection.mode === 'automatic'}
                  className="model-picker-row"
                  onMouseEnter={() => setSubmenuModelId(null)}
                  onClick={() => commitModel(null, 'automatic')}
                >
                  <span className="model-picker-row-main">
                    <span className="model-picker-row-title">Automatic</span>
                    <span className="model-picker-row-sub">Task-aware routing</span>
                  </span>
                  {modelSelection.mode === 'automatic' && <Check size={13} />}
                </button>

                {enabledModels.length === 0 ? (
                  <div className="model-picker-empty">
                    No models enabled. Enable a model in Settings &gt; Models.
                  </div>
                ) : (
                  enabledModels.map((m) => {
                    const efforts = getSupportedEffortsForModel(m);
                    const hasEfforts = efforts.length > 0;
                    const isSelected =
                      modelSelection.mode === 'preferred' && modelSelection.model_id === m.id;
                    return (
                      <div
                        key={m.id}
                        className="model-picker-row-wrap"
                        onMouseEnter={(e) => {
                          if (!menuPos.narrowDrillIn && hasEfforts) {
                            openSubmenuForRow(m.id, e.currentTarget);
                          } else {
                            setSubmenuModelId(null);
                          }
                        }}
                      >
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={isSelected}
                          aria-haspopup={hasEfforts ? 'menu' : undefined}
                          aria-expanded={
                            hasEfforts ? submenuModelId === m.id || drillInModelId === m.id : undefined
                          }
                          className="model-picker-row"
                          onKeyDown={(e) => {
                            if (hasEfforts && e.key === 'ArrowRight') {
                              e.preventDefault();
                              e.stopPropagation();
                              if (menuPos.narrowDrillIn) {
                                setDrillInModelId(m.id);
                              } else {
                                openSubmenuForRow(m.id, e.currentTarget);
                              }
                            }
                          }}
                          onClick={(e) => {
                            if (!hasEfforts) {
                              commitModel(m, 'automatic');
                            } else if (menuPos.narrowDrillIn) {
                              setDrillInModelId(m.id);
                            } else if (submenuModelId === m.id) {
                              setSubmenuModelId(null);
                            } else {
                              openSubmenuForRow(m.id, e.currentTarget);
                            }
                          }}
                        >
                          <span className="model-picker-row-main">
                            <span className="model-picker-row-title">
                              {m.display_name}
                              {m.is_preview && <span className="ai-model-badge">Preview</span>}
                            </span>
                            {isSelected && hasEfforts && (
                              <span className="model-picker-row-sub">
                                {formatEffortLabel(reasoningEffort)}
                              </span>
                            )}
                          </span>
                          <span className="model-picker-row-end">
                            {isSelected && <Check size={13} />}
                            {hasEfforts && <ChevronRight size={13} />}
                          </span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              {!menuPos.narrowDrillIn &&
                submenuModelId &&
                activeEffortModel &&
                activeEffortList.length > 0 && (
                  <div
                    className={`model-effort-submenu side-${menuPos.submenuSide}`}
                    style={{ top: `${submenuTop}px` }}
                    role="menu"
                    aria-label={`${activeEffortModel.display_name} thinking effort`}
                  >
                    <div className="model-picker-section-label">Thinking effort</div>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={
                        modelSelection.mode === 'preferred' &&
                        modelSelection.model_id === activeEffortModel.id &&
                        reasoningEffort === 'automatic'
                      }
                      className="model-picker-row"
                      onClick={() => commitModel(activeEffortModel, 'automatic')}
                    >
                      <span className="model-picker-row-title">Automatic</span>
                      {modelSelection.mode === 'preferred' &&
                        modelSelection.model_id === activeEffortModel.id &&
                        reasoningEffort === 'automatic' && <Check size={13} />}
                    </button>
                    {activeEffortList.map((eff) => {
                      const effSelected =
                        modelSelection.mode === 'preferred' &&
                        modelSelection.model_id === activeEffortModel.id &&
                        reasoningEffort === eff;
                      return (
                        <button
                          key={eff}
                          type="button"
                          role="menuitemradio"
                          aria-checked={effSelected}
                          className="model-picker-row"
                          onClick={() => commitModel(activeEffortModel, eff)}
                        >
                          <span className="model-picker-row-title">
                            {formatEffortLabel(eff)}
                          </span>
                          {effSelected && <Check size={13} />}
                        </button>
                      );
                    })}
                  </div>
                )}

              <div className="model-picker-footer">
                <button
                  type="button"
                  role="menuitem"
                  className="model-picker-manage-btn"
                  onClick={() => {
                    setOpen(false);
                    setSubmenuModelId(null);
                    setDrillInModelId(null);
                    onOpenModelSettings();
                  }}
                >
                  <Settings2 size={12} />
                  <span>Manage models in Settings</span>
                </button>
              </div>
            </>
          )}
        </div>,
          document.body
        )}
    </div>
  );
};
