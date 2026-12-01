import React from 'react';
import { BranchInfo, ComparisonMode } from '../types/temporal';
import {
  ActiveComparisonState,
  ComparisonStatusFilter,
} from '../utils/comparisonGraph';
import {
  ArrowLeft,
  ArrowLeftRight,
  GitCommit,
  GitCompare,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';

interface ComparisonBarProps {
  standalone?: boolean;
  branches: BranchInfo[];
  comparison: ActiveComparisonState | null;
  pendingBaseRef: string;
  pendingTargetRef: string;
  pendingMode: ComparisonMode;
  loading: boolean;
  error: string | null;
  statusFilter: ComparisonStatusFilter;
  onChangeBase: (fullRef: string) => void;
  onChangeTarget: (fullRef: string) => void;
  onSwap: () => void;
  onChangeMode: (mode: ComparisonMode) => void;
  onChangeFilter: (filter: ComparisonStatusFilter) => void;
  onSelectMergeParent: (parentIdx: number) => void;
  onBackToBranchTips: () => void;
  onRefresh: () => void;
  onExit: () => void;
}

export const ComparisonBar: React.FC<ComparisonBarProps> = ({
  standalone = false,
  branches,
  comparison,
  pendingBaseRef,
  pendingTargetRef,
  pendingMode,
  loading,
  error,
  statusFilter,
  onChangeBase,
  onChangeTarget,
  onSwap,
  onChangeMode,
  onChangeFilter,
  onSelectMergeParent,
  onBackToBranchTips,
  onRefresh,
  onExit,
}) => {
  const summary = comparison?.selectedCommit
    ? comparison.selectedCommit.summary
    : comparison?.result.summary;

  const isCommitMode = comparison?.selectedCommit !== null && comparison?.selectedCommit !== undefined;
  const hasMultipleMergeBases = (comparison?.result.merge_bases.length ?? 0) > 1;
  const hasNoMergeBase = (comparison?.result.merge_bases.length ?? 0) === 0;

  return (
    <div className="comparison-bar" role="region" aria-label="Branch comparison controls">
      <div className="comparison-bar-top">
        <div className="comparison-endpoints">
          <GitCompare size={14} className="comparison-icon" aria-hidden="true" />
          {standalone ? <span>Commit → selected parent comparison</span> : <>
          <label className="sr-only" htmlFor="compare-base-select">
            Base branch
          </label>
          <select
            id="compare-base-select"
            className="comparison-select mono"
            value={pendingBaseRef}
            onChange={(e) => onChangeBase(e.target.value)}
            disabled={loading || isCommitMode}
          >
            {branches.map((b) => (
              <option key={`base:${b.full_ref}`} value={b.full_ref}>
                {b.name} ({b.short_commit_id})
              </option>
            ))}
          </select>

          <button
            type="button"
            className="comparison-swap-btn"
            onClick={onSwap}
            disabled={loading || isCommitMode}
            title="Swap Base and Compare"
            aria-label="Swap Base and Compare branches"
          >
            <ArrowLeftRight size={13} aria-hidden="true" />
          </button>

          <label className="sr-only" htmlFor="compare-target-select">
            Compare branch
          </label>
          <select
            id="compare-target-select"
            className="comparison-select mono"
            value={pendingTargetRef}
            onChange={(e) => onChangeTarget(e.target.value)}
            disabled={loading || isCommitMode}
          >
            {branches.map((b) => (
              <option key={`target:${b.full_ref}`} value={b.full_ref}>
                {b.name} ({b.short_commit_id})
              </option>
            ))}
          </select>

          <label className="sr-only" htmlFor="compare-mode-select">
            Comparison mode
          </label>
          <select
            id="compare-mode-select"
            className="comparison-select"
            value={pendingMode}
            onChange={(e) => onChangeMode(e.target.value as ComparisonMode)}
            disabled={loading || isCommitMode}
          >
            <option value="tip">Branch tips</option>
            <option
              value="base_divergence"
              disabled={hasNoMergeBase || hasMultipleMergeBases}
            >
              Base since divergence
            </option>
            <option
              value="target_divergence"
              disabled={hasNoMergeBase || hasMultipleMergeBases}
            >
              Compare since divergence
            </option>
          </select>
          </>}
        </div>

        <div className="comparison-actions">
          {loading && <Loader2 size={14} className="spinner" aria-label="Loading comparison" />}
          <button
            type="button"
            className="comparison-action-btn"
            onClick={onRefresh}
            disabled={loading}
            title="Refresh comparison"
            aria-label="Refresh comparison"
          >
            <RefreshCw size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="comparison-exit-btn"
            onClick={onExit}
            title="Exit comparison mode"
          >
            <X size={13} aria-hidden="true" />
            <span>Exit</span>
          </button>
        </div>
      </div>

      {isCommitMode && comparison?.selectedCommit && (
        <div className="comparison-commit-banner">
          <button
            type="button"
            className="comparison-back-tips-btn"
            onClick={onBackToBranchTips}
          >
            <ArrowLeft size={12} aria-hidden="true" />
            <span>{standalone ? 'Back to History' : 'Back to branch tips'}</span>
          </button>
          <span className="comparison-commit-badge mono">
            <GitCommit size={12} aria-hidden="true" />
            {comparison.selectedCommit.short_hash}
          </span>
          <span className="comparison-commit-subject">
            {comparison.selectedCommitSummary?.summary || 'Commit diff'}
          </span>
          {comparison.selectedCommit.parents.length > 1 && (
            <label className="comparison-parent-select-wrap">
              <span>Parent:</span>
              <select
                className="comparison-select mono"
                value={comparison.selectedCommit.selected_parent_index ?? 0}
                onChange={(e) => onSelectMergeParent(Number(e.target.value))}
              >
                {comparison.selectedCommit.parents.map((p, idx) => (
                  <option key={p} value={idx}>
                    #{idx + 1} ({p.slice(0, 7)})
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {error && (
        <div className="comparison-error-banner" role="alert">
          {error}
        </div>
      )}

      {summary && (
        <div className="comparison-legend-row">
          <div className="comparison-filters" role="group" aria-label="Filter changed files">
            <button
              type="button"
              className={`comp-filter-pill ${statusFilter === 'all' ? 'active' : ''}`}
              onClick={() => onChangeFilter('all')}
            >
              All
            </button>
            <button
              type="button"
              className={`comp-filter-pill ${statusFilter === 'changed' ? 'active' : ''}`}
              onClick={() => onChangeFilter('changed')}
            >
              Changed (
              {summary.added_files +
                summary.removed_files +
                summary.modified_files +
                summary.renamed_files +
                summary.mode_changed_files +
                summary.type_changed_files}
              )
            </button>
            <button
              type="button"
              className={`comp-filter-pill added ${statusFilter === 'Added' ? 'active' : ''}`}
              onClick={() => onChangeFilter('Added')}
            >
              <span className="comp-dot added" aria-hidden="true" />+{summary.added_files} Added
            </button>
            <button
              type="button"
              className={`comp-filter-pill removed ${statusFilter === 'Removed' ? 'active' : ''}`}
              onClick={() => onChangeFilter('Removed')}
            >
              <span className="comp-dot removed" aria-hidden="true" />-{summary.removed_files} Removed
            </button>
            <button
              type="button"
              className={`comp-filter-pill modified ${statusFilter === 'Modified' ? 'active' : ''}`}
              onClick={() => onChangeFilter('Modified')}
            >
              <span className="comp-dot modified" aria-hidden="true" />~
              {summary.modified_files + summary.mode_changed_files + summary.type_changed_files} Modified
            </button>
            <button
              type="button"
              className={`comp-filter-pill renamed ${statusFilter === 'Renamed' ? 'active' : ''}`}
              onClick={() => onChangeFilter('Renamed')}
            >
              <span className="comp-dot renamed" aria-hidden="true" />→{summary.renamed_files} Renamed
            </button>
          </div>

          <div className="comparison-line-totals mono">
            <span className="comp-add-text">+{summary.total_additions}</span>
            <span className="comp-del-text">-{summary.total_deletions}</span>
          </div>
        </div>
      )}
    </div>
  );
};
