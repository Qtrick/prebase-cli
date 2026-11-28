import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { api } from '../transport/api';
import { BranchCatalog, BranchInfo, GitStatus } from '../types/temporal';
import {
  Check,
  ChevronDown,
  GitBranch,
  Globe,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';

interface BranchSelectorProps {
  gitStatus: GitStatus | null;
  repoRootKey?: string;
  gitEventVersion?: number;
}

function formatTriggerLabel(gitStatus: GitStatus): {
  label: string;
  isDetached: boolean;
  isUnborn: boolean;
} {
  const rawBranch = gitStatus.branch?.trim() || '';
  if (rawBranch.startsWith('HEAD (detached at ')) {
    const shortHash = rawBranch
      .replace('HEAD (detached at ', '')
      .replace(')', '')
      .trim();
    return {
      label: shortHash ? `Detached · ${shortHash}` : 'Detached HEAD',
      isDetached: true,
      isUnborn: false,
    };
  }
  if (!rawBranch && gitStatus.head_commit) {
    return {
      label: `Detached · ${gitStatus.head_commit.slice(0, 7)}`,
      isDetached: true,
      isUnborn: false,
    };
  }
  if (!rawBranch) {
    return {
      label: 'HEAD (no commits)',
      isDetached: false,
      isUnborn: true,
    };
  }
  return {
    label: rawBranch,
    isDetached: false,
    isUnborn: !gitStatus.head_commit,
  };
}

export const BranchSelector: React.FC<BranchSelectorProps> = ({
  gitStatus,
  repoRootKey = '',
  gitEventVersion = 0,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [catalog, setCatalog] = useState<BranchCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [inspectedRef, setInspectedRef] = useState<string | null>(null);
  const [highlightedRef, setHighlightedRef] = useState<string | null>(null);
  const [popoverStyle, setPopoverStyle] = useState<{ top: number; left: number }>({
    top: 120,
    left: 16,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Reset state when repository session changes
  useEffect(() => {
    abortControllerRef.current?.abort();
    requestIdRef.current += 1;
    setCatalog(null);
    setError(null);
    setLoading(false);
    setFilterQuery('');
    setInspectedRef(null);
    setHighlightedRef(null);
    setIsOpen(false);
  }, [repoRootKey]);

  const fetchBranches = useCallback(async () => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const reqId = ++requestIdRef.current;

    setLoading(true);
    setError(null);

    try {
      const data = await api.getGitBranches(controller.signal);
      if (reqId !== requestIdRef.current) return;
      setCatalog(data);
      setLoading(false);
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (reqId !== requestIdRef.current) return;
      const msg = err instanceof Error ? err.message : 'Failed to load branches';
      setError(msg);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  // Load on open, and refresh when git events arrive while open
  useEffect(() => {
    if (isOpen && gitStatus?.is_git_repo) {
      void fetchBranches();
    }
  }, [isOpen, gitStatus?.is_git_repo, gitEventVersion, fetchBranches]);

  // Compute anchored fixed position clamped within viewport
  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popoverWidth = Math.min(340, window.innerWidth - 24);
    const popoverMaxHeight = Math.min(440, window.innerHeight - 24);

    let left = rect.left;
    if (left + popoverWidth > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popoverWidth - 12);
    }
    let top = rect.bottom + 6;
    if (top + popoverMaxHeight > window.innerHeight - 12) {
      top = Math.max(12, window.innerHeight - popoverMaxHeight - 12);
    }
    setPopoverStyle({ top, left });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    updatePosition();
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    window.addEventListener('resize', updatePosition);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
    };
  }, [isOpen, updatePosition]);

  // Outside click & Escape dismissal with focus restoration
  useEffect(() => {
    if (!isOpen) return;

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        triggerRef.current &&
        !triggerRef.current.contains(target)
      ) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen]);

  const filtered = useMemo(() => {
    const all = catalog?.branches ?? [];
    const q = filterQuery.trim().toLowerCase();
    const matching = q
      ? all.filter(
          (b) =>
            b.name.toLowerCase().includes(q) ||
            b.full_ref.toLowerCase().includes(q) ||
            (b.remote_name && b.remote_name.toLowerCase().includes(q)) ||
            b.short_commit_id.toLowerCase().includes(q)
        )
      : all;

    const current = matching.find((b) => b.is_current) ?? null;
    const local = matching.filter((b) => b.kind === 'Local' && !b.is_current);
    const remote = matching.filter((b) => b.kind === 'RemoteTracking');
    const ordered: BranchInfo[] = [
      ...(current ? [current] : []),
      ...local,
      ...remote,
    ];
    return { current, local, remote, ordered };
  }, [catalog?.branches, filterQuery]);

  // Reconcile highlighted branch when filtered list changes
  useEffect(() => {
    if (filtered.ordered.length === 0) {
      setHighlightedRef(null);
      return;
    }
    setHighlightedRef((prev) => {
      if (prev && filtered.ordered.some((b) => b.full_ref === prev)) {
        return prev;
      }
      return filtered.ordered[0].full_ref;
    });
  }, [filtered.ordered]);

  useEffect(() => {
    if (!isOpen || !highlightedRef) return;
    const el = rowRefs.current.get(highlightedRef);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [isOpen, highlightedRef]);

  const inspectedBranch = useMemo(() => {
    if (!inspectedRef || !catalog) return null;
    return catalog.branches.find((b) => b.full_ref === inspectedRef) ?? null;
  }, [catalog, inspectedRef]);

  if (!gitStatus || !gitStatus.is_git_repo) {
    return null;
  }

  const triggerInfo = formatTriggerLabel(gitStatus);
  const statusKnown = gitStatus.status_known !== false;
  const dirtyLabel = !statusKnown
    ? 'Working tree status unavailable'
    : gitStatus.is_dirty
      ? 'Working tree has uncommitted changes'
      : 'Working tree is clean';

  const handlePopupKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const ordered = filtered.ordered;
    if (ordered.length === 0) return;

    const idx = highlightedRef
      ? ordered.findIndex((b) => b.full_ref === highlightedRef)
      : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = idx < 0 ? 0 : (idx + 1) % ordered.length;
      setHighlightedRef(ordered[next].full_ref);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = idx <= 0 ? ordered.length - 1 : idx - 1;
      setHighlightedRef(ordered[prev].full_ref);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = idx >= 0 ? ordered[idx] : ordered[0];
      if (target) {
        setInspectedRef(target.full_ref);
      }
    }
  };

  const renderBranchRow = (branch: BranchInfo) => {
    const isHighlighted = branch.full_ref === highlightedRef;
    const isInspected = branch.full_ref === inspectedRef;
    return (
      <button
        key={branch.full_ref}
        ref={(el) => {
          if (el) rowRefs.current.set(branch.full_ref, el);
          else rowRefs.current.delete(branch.full_ref);
        }}
        type="button"
        className={`branch-row ${isHighlighted ? 'highlighted' : ''} ${isInspected ? 'inspected' : ''}`}
        onMouseEnter={() => setHighlightedRef(branch.full_ref)}
        onClick={() => setInspectedRef(branch.full_ref)}
        title={`${branch.full_ref} (${branch.short_commit_id})`}
      >
        <span className="branch-row-icon" aria-hidden="true">
          {branch.is_current ? (
            <Check size={13} className="branch-check-icon" />
          ) : branch.kind === 'RemoteTracking' ? (
            <Globe size={12} />
          ) : (
            <GitBranch size={12} />
          )}
        </span>
        <span className="branch-row-main">
          <span className="branch-row-name mono">{branch.name}</span>
          <span className="branch-row-meta">
            <span className="mono">{branch.short_commit_id}</span>
            {branch.commit_summary && (
              <span className="branch-row-summary">{branch.commit_summary}</span>
            )}
          </span>
        </span>
      </button>
    );
  };

  return (
    <div className="branch-selector-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`git-branch-badge repo-branch-pill interactive ${isOpen ? 'open' : ''}`}
        onClick={() => setIsOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls="branch-selector-popover"
        aria-label={`Git branch: ${triggerInfo.label}. ${dirtyLabel}. Open branch discovery.`}
        title={`${triggerInfo.label} — ${dirtyLabel}`}
      >
        <GitBranch size={12} className="branch-icon" aria-hidden="true" />
        <span className="mono branch-trigger-name">{triggerInfo.label}</span>
        {!statusKnown ? (
          <span className="branch-status-unknown" aria-hidden="true">?</span>
        ) : gitStatus.is_dirty ? (
          <span className="dirty-dot" aria-hidden="true" />
        ) : null}
        <ChevronDown
          size={11}
          className={`branch-chevron ${isOpen ? 'rotated' : ''}`}
          aria-hidden="true"
        />
      </button>

      {isOpen && (
        <div
          ref={popoverRef}
          id="branch-selector-popover"
          className="branch-popover"
          role="dialog"
          aria-modal="false"
          aria-label="Repository branches"
          style={{ top: `${popoverStyle.top}px`, left: `${popoverStyle.left}px` }}
        >
          <div className="branch-popover-header">
            <div className="branch-popover-title-row">
              <span className="branch-popover-title">Branches</span>
              <div className="branch-popover-actions">
                <button
                  type="button"
                  className="branch-icon-btn"
                  onClick={() => void fetchBranches()}
                  disabled={loading}
                  title="Refresh branches"
                  aria-label="Refresh branches"
                >
                  <RefreshCw size={12} className={loading ? 'spinner' : ''} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="branch-icon-btn"
                  onClick={() => {
                    setIsOpen(false);
                    triggerRef.current?.focus();
                  }}
                  title="Close branch list"
                  aria-label="Close branch list"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="branch-search-wrap">
              <Search size={13} className="branch-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="branch-search-input"
                placeholder="Filter local & remote branches..."
                value={filterQuery}
                aria-label="Filter branches"
                onChange={(e) => setFilterQuery(e.target.value)}
                onKeyDown={handlePopupKeyDown}
              />
              {filterQuery && (
                <button
                  type="button"
                  className="branch-icon-btn"
                  aria-label="Clear branch filter"
                  onClick={() => {
                    setFilterQuery('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {/* Working-tree state banner */}
          <div className="branch-working-tree-bar">
            <span className="branch-wt-state">
              {triggerInfo.isDetached
                ? `Detached HEAD (${gitStatus.head_commit?.slice(0, 7) || 'unknown'})`
                : triggerInfo.isUnborn
                  ? `${triggerInfo.label} · No commits yet`
                  : `Working tree: ${triggerInfo.label}`}
            </span>
            <span
              className={`branch-wt-status ${
                !statusKnown ? 'unknown' : gitStatus.is_dirty ? 'dirty' : 'clean'
              }`}
            >
              {!statusKnown ? 'Status unavailable' : gitStatus.is_dirty ? 'Uncommitted changes' : 'Clean'}
            </span>
          </div>

          {error && catalog && (
            <div className="branch-stale-warning" role="status">
              <span>Refresh failed; showing cached branches.</span>
              <button
                type="button"
                className="branch-retry-inline"
                onClick={() => void fetchBranches()}
              >
                Retry
              </button>
            </div>
          )}

          <div className="branch-list-scroll">
            {loading && !catalog ? (
              <div className="branch-state-box" role="status">
                <Loader2 size={15} className="spinner" aria-hidden="true" />
                <span>Loading branches...</span>
              </div>
            ) : error && !catalog ? (
              <div className="branch-state-box error" role="alert">
                <span>{error}</span>
                <button
                  type="button"
                  className="branch-retry-btn"
                  onClick={() => void fetchBranches()}
                >
                  Retry
                </button>
              </div>
            ) : catalog && catalog.branches.length === 0 ? (
              <div className="branch-state-box" role="status">
                <span>
                  {catalog.is_unborn
                    ? 'No committed branches yet (unborn repository).'
                    : 'No local or remote-tracking branches found.'}
                </span>
              </div>
            ) : filtered.ordered.length === 0 ? (
              <div className="branch-state-box" role="status">
                <span>No branches matching "{filterQuery.trim()}".</span>
              </div>
            ) : (
              <>
                {filtered.current && (
                  <div className="branch-group">
                    <div className="branch-group-label">Current working tree</div>
                    {renderBranchRow(filtered.current)}
                  </div>
                )}
                {filtered.local.length > 0 && (
                  <div className="branch-group">
                    <div className="branch-group-label">
                      Local branches ({filtered.local.length})
                    </div>
                    {filtered.local.map(renderBranchRow)}
                  </div>
                )}
                {filtered.remote.length > 0 && (
                  <div className="branch-group">
                    <div className="branch-group-label">
                      Remote-tracking ({filtered.remote.length})
                    </div>
                    {filtered.remote.map(renderBranchRow)}
                  </div>
                )}
              </>
            )}
          </div>

          {inspectedBranch && (
            <div className="branch-detail-panel">
              <div className="branch-detail-header">
                <span className="branch-detail-name mono">{inspectedBranch.name}</span>
                <span className="branch-detail-kind">
                  {inspectedBranch.kind === 'Local'
                    ? inspectedBranch.is_current
                      ? 'Current local'
                      : 'Local'
                    : 'Remote-tracking'}
                </span>
              </div>
              <div className="branch-detail-rows">
                <div className="branch-detail-row">
                  <span className="branch-detail-key">Ref</span>
                  <span className="branch-detail-val mono">{inspectedBranch.full_ref}</span>
                </div>
                <div className="branch-detail-row">
                  <span className="branch-detail-key">Tip</span>
                  <span className="branch-detail-val mono">{inspectedBranch.short_commit_id}</span>
                </div>
                {inspectedBranch.upstream && (
                  <div className="branch-detail-row">
                    <span className="branch-detail-key">Upstream</span>
                    <span className="branch-detail-val mono">{inspectedBranch.upstream}</span>
                  </div>
                )}
                {inspectedBranch.commit_summary && (
                  <div className="branch-detail-row">
                    <span className="branch-detail-key">Commit</span>
                    <span className="branch-detail-val">{inspectedBranch.commit_summary}</span>
                  </div>
                )}
              </div>
              <p className="branch-detail-note">
                Read-only metadata. Graph and History reflect your working tree.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
