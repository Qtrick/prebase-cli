import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronRight, Globe, GitBranch, Search, X } from 'lucide-react';
import { MOTION_TIMINGS, useDocumentMotionEnabled } from '../utils/motionPolicy';
import { usePresence } from '../utils/usePresence';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface RevisionSelectOption {
  value: string;
  label: string;
  shortHash?: string | null;
  secondaryLabel?: string | null;
  badge?: string | null;
  kind?: 'local' | 'remote' | 'mode' | 'commit';
  isCurrent?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  searchTokens?: string;
  title?: string;
}

interface RevisionSelectProps {
  id: string;
  ariaLabel: string;
  value: string;
  options: RevisionSelectOption[];
  secondaryOptions?: RevisionSelectOption[];
  secondaryToggleLabel?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyMessage?: string;
  prefixLabel?: string;
  fluid?: boolean;
  compact?: boolean;
  placeholder?: string;
  clearLabel?: string;
  onClear?: () => void;
  className?: string;
}

const NO_SECONDARY_OPTIONS: RevisionSelectOption[] = [];

export const RevisionSelect: React.FC<RevisionSelectProps> = ({
  id,
  ariaLabel,
  value,
  options,
  secondaryOptions = NO_SECONDARY_OPTIONS,
  secondaryToggleLabel = 'Show remote refs',
  onChange,
  disabled = false,
  searchable = false,
  searchPlaceholder = 'Filter branches or commit SHA...',
  emptyMessage = 'No matching revisions.',
  prefixLabel,
  fluid = false,
  compact = false,
  placeholder,
  clearLabel = 'Clear selection',
  onClear,
  className = '',
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showSecondary, setShowSecondary] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    maxHeight: number;
  }>({
    top: 80,
    left: 16,
    width: 300,
    maxHeight: 320,
  });

  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const typeaheadRef = useRef({ text: '', at: 0 });

  const motionEnabled = useDocumentMotionEnabled();
  const presence = usePresence(open, motionEnabled, MOTION_TIMINGS.menuMs, 140);



  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  // If the current selected value lives in secondaryOptions, auto-expand secondary so user sees their active ref.
  useEffect(() => {
    if (open && secondaryOptions.some((o) => o.value === value)) {
      setShowSecondary(true);
    }
  }, [open, secondaryOptions, value]);

  const allOptions = useMemo(
    () => [...options, ...secondaryOptions],
    [options, secondaryOptions]
  );

  const selectedOption = useMemo(
    () => allOptions.find((o) => o.value === value) ?? null,
    [allOptions, value]
  );

  const matchesQuery = useCallback((opt: RevisionSelectOption, rawQ: string) => {
    const q = rawQ.trim().toLowerCase();
    if (!q) return true;
    return (
      opt.label.toLowerCase().includes(q) ||
      opt.value.toLowerCase().includes(q) ||
      (opt.shortHash ? opt.shortHash.toLowerCase().includes(q) : false) ||
      (opt.secondaryLabel ? opt.secondaryLabel.toLowerCase().includes(q) : false) ||
      (opt.searchTokens ? opt.searchTokens.toLowerCase().includes(q) : false)
    );
  }, []);

  const filteredPrimary = useMemo(
    () => (searchable ? options.filter((o) => matchesQuery(o, query)) : options),
    [options, query, searchable, matchesQuery]
  );

  const filteredSecondary = useMemo(() => {
    if (!showSecondary || secondaryOptions.length === 0) return [];
    return searchable ? secondaryOptions.filter((o) => matchesQuery(o, query)) : secondaryOptions;
  }, [showSecondary, secondaryOptions, searchable, query, matchesQuery]);

  const visibleOptions = useMemo(
    () => [...filteredPrimary, ...filteredSecondary],
    [filteredPrimary, filteredSecondary]
  );

  // Canvas paint diagnostics can rerender a parent with freshly allocated but
  // equivalent option arrays. Only a semantic choice-set change resets focus.
  const optionIdentity = JSON.stringify(visibleOptions.map(option => [option.value, Boolean(option.disabled)]));

  useEffect(() => {
    if (!open) return;
    const selectedIdx = visibleOptions.findIndex((o) => o.value === value && !o.disabled);
    if (selectedIdx >= 0) {
      setActiveIndex(selectedIdx);
    } else {
      const firstEnabled = visibleOptions.findIndex((o) => !o.disabled);
      setActiveIndex(firstEnabled >= 0 ? firstEnabled : 0);
    }
    // visibleOptions is represented by its semantic identity above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, optionIdentity, value]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const desiredWidth = searchable ? 336 : Math.max(230, rect.width + 48);
    const width = Math.min(desiredWidth, Math.max(200, vw - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(150, Math.min(360, openAbove ? spaceAbove - 6 : spaceBelow - 6));

    if (openAbove) {
      setPos({
        bottom: Math.max(margin, vh - rect.top + 6),
        left,
        width,
        maxHeight,
      });
    } else {
      setPos({
        top: Math.max(margin, rect.bottom + 6),
        left,
        width,
        maxHeight,
      });
    }
  }, [searchable]);

  useIsomorphicLayoutEffect(() => {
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

  useIsomorphicLayoutEffect(() => {
    // Presence can retain an inert closing portal during rapid reopen. Focus
    // only after that portal has committed its current interactive phase.
    if (!open || presence.phase !== 'open') return;
    if (searchable) {
      searchRef.current?.focus();
    } else {
      const selectedIdx = visibleOptions.findIndex(o => o.value === value && !o.disabled);
      const firstEnabled = visibleOptions.findIndex(o => !o.disabled);
      const targetIdx = selectedIdx >= 0 ? selectedIdx : Math.max(0, firstEnabled);
      setActiveIndex(targetIdx);
      optionRefs.current[targetIdx]?.focus();
    }
    // Filtering/options updates preserve the user's current keyboard position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, searchable, presence.phase]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const el = optionRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [open, activeIndex]);

  const selectValue = (opt: RevisionSelectOption) => {
    if (opt.disabled) return;
    setOpen(false);
    setQuery('');
    onChange(opt.value);
    triggerRef.current?.focus();
  };

  const moveActive = (delta: number) => {
    if (visibleOptions.length === 0) return;
    let next = activeIndex;
    for (let i = 0; i < visibleOptions.length; i++) {
      next = (next + delta + visibleOptions.length) % visibleOptions.length;
      if (!visibleOptions[next].disabled) {
        setActiveIndex(next);
        if (!searchable) {
          optionRefs.current[next]?.focus();
        }
        return;
      }
    }
  };

  const handleListKeyDown = (e: React.KeyboardEvent) => {
    // Portals preserve React ancestry: canvas/sidebar shortcuts must never
    // interpret navigation or typeahead intended for the open option picker.
    e.stopPropagation();
    const targetEl = e.target as HTMLElement | null;
    const onInput = searchable && targetEl === searchRef.current;
    const onOption = Boolean(targetEl?.closest('[role="option"]'));
    if (e.key === 'ArrowDown' && (onInput || onOption)) {
      e.preventDefault();
      moveActive(1);
    } else if (e.key === 'ArrowUp' && (onInput || onOption)) {
      e.preventDefault();
      moveActive(-1);
    } else if (e.key === 'Home' && (onInput || onOption)) {
      e.preventDefault();
      const first = visibleOptions.findIndex((o) => !o.disabled);
      if (first >= 0) {
        setActiveIndex(first);
        if (!searchable) optionRefs.current[first]?.focus();
      }
    } else if (e.key === 'End' && (onInput || onOption)) {
      e.preventDefault();
      for (let i = visibleOptions.length - 1; i >= 0; i--) {
        if (!visibleOptions[i].disabled) {
          setActiveIndex(i);
          if (!searchable) optionRefs.current[i]?.focus();
          break;
        }
      }
    } else if ((e.key === 'Enter' || (e.key === ' ' && !searchable)) && (onInput || onOption)) {
      const target = visibleOptions[activeIndex];
      if (target && !target.disabled) {
        e.preventDefault();
        selectValue(target);
      }
    } else if (!searchable && onOption && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const now = performance.now();
      const previous = typeaheadRef.current;
      const text = now - previous.at < 700 ? previous.text + e.key.toLowerCase() : e.key.toLowerCase();
      typeaheadRef.current = { text, at: now };
      const prefix = [...text].every(char => char === text[0]) ? text[0] : text;
      for (let offset = 1; offset <= visibleOptions.length; offset++) {
        const index = (activeIndex + offset) % visibleOptions.length;
        const option = visibleOptions[index];
        if (!option.disabled && option.label.toLowerCase().startsWith(prefix)) {
          setActiveIndex(index);
          optionRefs.current[index]?.focus();
          break;
        }
      }
    }
  };

  const renderOption = (opt: RevisionSelectOption, flatIdx: number) => {
    const isSelected = opt.value === value;
    const isActive = flatIdx === activeIndex;
    const optId = `${listboxId}-opt-${flatIdx}`;
    return (
      <button
        key={opt.value}
        id={optId}
        ref={(el) => {
          optionRefs.current[flatIdx] = el;
        }}
        type="button"
        role="option"
        data-value={opt.value}
        aria-selected={isSelected}
        tabIndex={isActive ? 0 : -1}
        aria-disabled={opt.disabled || undefined}
        disabled={opt.disabled}
        title={opt.disabled ? opt.disabledReason || opt.title : opt.title || opt.value}
        className={`rev-select-option ${isSelected ? 'selected' : ''} ${isActive ? 'active' : ''}`}
        onMouseEnter={() => {
          if (!opt.disabled) setActiveIndex(flatIdx);
        }}
        onClick={() => selectValue(opt)}
      >
        <span className="rev-select-option-icon" aria-hidden="true">
          {opt.kind === 'remote' ? (
            <Globe size={12} />
          ) : opt.kind === 'local' ? (
            <GitBranch size={12} />
          ) : null}
        </span>
        <span className="rev-select-option-main">
          <span className="rev-select-option-top">
            <span className="rev-select-option-label">{opt.label}</span>
            {opt.shortHash && <span className="rev-select-option-sha mono">{opt.shortHash}</span>}
          </span>
          {(opt.secondaryLabel || opt.badge || opt.disabledReason) && (
            <span className="rev-select-option-sub">
              {opt.badge && <span className="rev-select-badge">{opt.badge}</span>}
              {opt.disabled && opt.disabledReason ? (
                <span className="rev-select-subtext">{opt.disabledReason}</span>
              ) : opt.secondaryLabel ? (
                <span className="rev-select-subtext">{opt.secondaryLabel}</span>
              ) : null}
            </span>
          )}
        </span>
        <span className="rev-select-option-check" aria-hidden="true">
          {isSelected && <Check size={13} />}
        </span>
      </button>
    );
  };

  const activeDescendantId =
    open && visibleOptions[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined;

  return (
    <div className={`rev-select-wrap ${fluid ? 'fluid' : ''} ${compact ? 'compact' : ''} ${className}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={`rev-select-trigger ${compact ? 'compact' : ''} ${!selectedOption && !value ? 'empty' : ''} ${open ? 'open' : ''}`}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        title={
          selectedOption
            ? `${selectedOption.label}${selectedOption.shortHash ? ` (${selectedOption.shortHash})` : ''} — ${selectedOption.value}`
            : placeholder
              ? `${ariaLabel}: ${placeholder}`
              : ariaLabel
        }
        onClick={() => {
          setQuery('');
          setOpen((prev) => !prev);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setQuery('');
            setOpen(true);
          }
        }}
      >
        {prefixLabel && <span className="rev-select-prefix">{prefixLabel}</span>}
        {compact ? (
          selectedOption ? (
            <span className="rev-select-value rev-select-compact-id mono">
              {selectedOption.shortHash || selectedOption.label}
            </span>
          ) : value ? (
            <span className="rev-select-value rev-select-compact-id mono">{value.slice(0, 7)}</span>
          ) : (
            <span className="rev-select-placeholder">{placeholder || 'Select'}</span>
          )
        ) : (
          <>
            <span className="rev-select-value">
              {selectedOption ? selectedOption.label : value || placeholder || 'Select'}
            </span>
            {selectedOption?.shortHash && (
              <span className="rev-select-trigger-sha mono">{selectedOption.shortHash}</span>
            )}
          </>
        )}
        <ChevronDown size={compact ? 11 : 12} className={`rev-select-caret ${open ? 'rotated' : ''}`} aria-hidden="true" />
      </button>

      {presence.mounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={(el) => {
              popoverRef.current = el;
              if (el) el.inert = presence.phase === 'closing';
            }}
            className="rev-select-popover"
            data-presence={presence.phase}
            aria-hidden={presence.phase === 'closing' || undefined}
            style={{
              top: pos.top !== undefined ? `${pos.top}px` : undefined,
              bottom: pos.bottom !== undefined ? `${pos.bottom}px` : undefined,
              left: `${pos.left}px`,
              width: `${pos.width}px`,
              maxHeight: `${pos.maxHeight}px`,
            }}
            onMouseDown={(e) => {
              if ((e.target as HTMLElement).tagName !== 'INPUT') {
                e.preventDefault();
              }
            }}
            onKeyDown={handleListKeyDown}
            onBlur={(e) => {
              const nextTarget = e.relatedTarget as Node | null;
              if (
                nextTarget &&
                (popoverRef.current?.contains(nextTarget) || triggerRef.current?.contains(nextTarget))
              ) {
                return;
              }
              setOpen(false);
            }}
          >
            {searchable && (
              <div className="rev-select-search-wrap">
                <Search size={12} className="rev-select-search-icon" aria-hidden="true" />
                <input
                  ref={searchRef}
                  type="text"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={open}
                  aria-controls={listboxId}
                  aria-activedescendant={activeDescendantId}
                  aria-label={`Search ${ariaLabel}`}
                  className="rev-select-search-input"
                  placeholder={searchPlaceholder}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className="rev-select-clear-btn"
                    aria-label="Clear search"
                    onClick={() => {
                      setQuery('');
                      searchRef.current?.focus();
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            <div
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel}
              className="rev-select-listbox"
            >
              {onClear && value && (
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="rev-select-option rev-select-clear-option"
                  onClick={() => {
                    setOpen(false);
                    onClear();
                    triggerRef.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                  <span>{clearLabel}</span>
                </button>
              )}
              {visibleOptions.length === 0 ? (
                <div className="rev-select-empty" role="status">
                  {emptyMessage}
                </div>
              ) : (
                <>
                  {filteredPrimary.map((opt, idx) => renderOption(opt, idx))}
                  {filteredSecondary.length > 0 && (
                    <div className="rev-select-group-label">Remote-tracking refs</div>
                  )}
                  {filteredSecondary.map((opt, idx) =>
                    renderOption(opt, filteredPrimary.length + idx)
                  )}
                </>
              )}
            </div>

            {secondaryOptions.length > 0 && (
              <div className="rev-select-footer">
                <button
                  type="button"
                  className="rev-select-disclosure-btn"
                  aria-expanded={showSecondary}
                  onClick={() => setShowSecondary((prev) => !prev)}
                >
                  <ChevronRight
                    size={12}
                    className={`rev-select-disclosure-caret ${showSecondary ? 'rotated' : ''}`}
                    aria-hidden="true"
                  />
                  <span>
                    {showSecondary
                      ? `Hide grouped remote refs (${secondaryOptions.length})`
                      : `${secondaryToggleLabel} (${secondaryOptions.length})`}
                  </span>
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
};
