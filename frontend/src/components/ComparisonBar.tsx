import React, { useMemo } from 'react';
import { BranchInfo, ComparisonMode } from '../types/temporal';
import {
  ActiveComparisonState,
  ComparisonStatusFilter,
} from '../utils/comparisonGraph';
import {
  deriveComparisonBranchChoices,
  formatAliasBadge,
} from '../utils/branchChoices';
import { RevisionSelect, RevisionSelectOption } from './RevisionSelect';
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
  currentRef?: string | null;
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
  onSelectMergeBase?: (mergeBase: string) => void;
  onBackToBranchTips: () => void;
  onBackToHistory?: () => void;
  onRefresh: () => void;
  onExit: () => void;
}

export const ComparisonBar: React.FC<ComparisonBarProps> = ({
  standalone = false,
  branches,
  currentRef = null,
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
  onSelectMergeBase,
  onBackToBranchTips,
  onBackToHistory,
  onRefresh,
  onExit,
}) => {
  const summary = comparison?.selectedCommit
    ? comparison.selectedCommit.summary
    : comparison?.result.summary;

  const isCommitMode = comparison?.selectedCommit !== null && comparison?.selectedCommit !== undefined;
  const isHistoryDrillOut = comparison?.originContext === 'history';
  const mergeBases = comparison?.result.merge_bases ?? [];
  const hasMultipleMergeBases = mergeBases.length > 1;
  const hasNoMergeBase = Boolean(comparison) && mergeBases.length === 0;
  const selectedMergeBase = comparison?.result.selected_merge_base ?? null;
  const divergenceDisabledNoBase = hasNoMergeBase;
  const divergenceDisabledMultiBase = hasMultipleMergeBases && !selectedMergeBase;

  const derivedChoices = useMemo(
    () => deriveComparisonBranchChoices(branches, currentRef),
    [branches, currentRef]
  );

  const mapChoiceToOption = (c: (typeof derivedChoices.primaryChoices)[number]): RevisionSelectOption => {
    const aliasNames = c.aliases.map((a) => `${a.name} (${a.full_ref})`).join(' ');
    return {
      value: c.fullRef,
      label: c.label,
      shortHash: c.shortCommitId,
      badge: formatAliasBadge(c),
      secondaryLabel: c.commitSummary,
      kind: c.kind === 'RemoteTracking' ? 'remote' : 'local',
      isCurrent: c.isCurrent,
      searchTokens: `${c.fullRef} ${c.commitId} ${aliasNames}`,
      title: `${c.fullRef} · ${c.commitId}${c.aliases.length ? ` · Aliases: ${c.aliases.map((a) => a.name).join(', ')}` : ''}`,
    };
  };

  const primaryOptions = useMemo(
    () => derivedChoices.primaryChoices.map(mapChoiceToOption),
    [derivedChoices]
  );
  const secondaryOptions = useMemo(
    () => derivedChoices.groupedRemoteChoices.map(mapChoiceToOption),
    [derivedChoices]
  );

  const modeOptions: RevisionSelectOption[] = useMemo(
    () => [
      {
        value: 'tip',
        label: 'Branch tips',
        secondaryLabel: 'Compare endpoint snapshots directly',
        kind: 'mode',
      },
      {
        value: 'base_divergence',
        label: 'Base since divergence',
        secondaryLabel: 'Changes on Base since common ancestor',
        disabled: divergenceDisabledNoBase || divergenceDisabledMultiBase,
        disabledReason: divergenceDisabledNoBase
          ? 'Unavailable: no common ancestor'
          : divergenceDisabledMultiBase
            ? 'Select a merge base first'
            : undefined,
        kind: 'mode',
      },
      {
        value: 'target_divergence',
        label: 'Compare since divergence',
        secondaryLabel: 'Changes on Target since common ancestor',
        disabled: divergenceDisabledNoBase || divergenceDisabledMultiBase,
        disabledReason: divergenceDisabledNoBase
          ? 'Unavailable: no common ancestor'
          : divergenceDisabledMultiBase
            ? 'Select a merge base first'
            : undefined,
        kind: 'mode',
      },
    ],
    [divergenceDisabledNoBase, divergenceDisabledMultiBase]
  );

  const mergeBaseOptions: RevisionSelectOption[] = useMemo(
    () =>
      mergeBases.map((mb, idx) => ({
        value: mb,
        label: `Ancestor #${idx + 1}`,
        shortHash: mb.slice(0, 7),
        kind: 'commit' as const,
        title: mb,
      })),
    [mergeBases]
  );

  const mergeParentOptions: RevisionSelectOption[] = useMemo(
    () =>
      (comparison?.selectedCommit?.parents ?? []).map((p, idx) => ({
        value: String(idx),
        label: `Parent #${idx + 1}`,
        shortHash: p.slice(0, 7),
        kind: 'commit' as const,
        title: p,
      })),
    [comparison?.selectedCommit?.parents]
  );

  // Detect whether pinned comparison refs moved or disappeared since last branch refresh
  const refSyncNotice = useMemo(() => {
    if (!comparison || standalone || isCommitMode || isHistoryDrillOut || branches.length === 0) {
      return null;
    }
    const baseBranch = branches.find((b) => b.full_ref === comparison.baseRef);
    const targetBranch = branches.find((b) => b.full_ref === comparison.targetRef);
    if (!baseBranch || !targetBranch) {
      return 'One or more compared branches changed or were removed. Refresh to update.';
    }
    if (
      baseBranch.commit_id !== comparison.baseCommitId ||
      targetBranch.commit_id !== comparison.targetCommitId
    ) {
      return 'Branch tips moved since this snapshot was pinned. Refresh to update.';
    }
    return null;
  }, [comparison, standalone, isCommitMode, isHistoryDrillOut, branches]);

  return (
    <div className="comparison-bar" role="region" aria-label="Branch comparison controls">
      <div className="comparison-bar-top">
        <div className="comparison-endpoints">
          <GitCompare size={14} className="comparison-icon" aria-hidden="true" />
          {standalone ? (
            <span className="comparison-standalone-title">Commit vs. parent comparison</span>
          ) : isHistoryDrillOut && comparison ? (
            <div className="comparison-endpoints">
              {onBackToHistory && (
                <button
                  type="button"
                  className="comparison-back-tips-btn"
                  onClick={onBackToHistory}
                >
                  <ArrowLeft size={12} aria-hidden="true" />
                  <span>Back to History</span>
                </button>
              )}
              <span className="comparison-standalone-title mono">
                A {comparison.baseCommitId.slice(0, 7)} → B {comparison.targetCommitId.slice(0, 7)}
              </span>
            </div>
          ) : (
            <>
              <RevisionSelect
                id="compare-base-select"
                ariaLabel="Base branch"
                prefixLabel="Base"
                value={pendingBaseRef}
                options={primaryOptions}
                secondaryOptions={secondaryOptions}
                searchable
                disabled={loading || isCommitMode}
                onChange={onChangeBase}
              />

              <button
                type="button"
                className="comparison-swap-btn"
                onClick={onSwap}
                disabled={loading || isCommitMode}
                title="Swap Base and Target"
                aria-label="Swap Base and Target branches"
              >
                <ArrowLeftRight size={13} aria-hidden="true" />
              </button>

              <RevisionSelect
                id="compare-target-select"
                ariaLabel="Target branch"
                prefixLabel="Target"
                value={pendingTargetRef}
                options={primaryOptions}
                secondaryOptions={secondaryOptions}
                searchable
                disabled={loading || isCommitMode}
                onChange={onChangeTarget}
              />

              <RevisionSelect
                id="compare-mode-select"
                ariaLabel="Comparison mode"
                value={pendingMode}
                options={modeOptions}
                disabled={loading || isCommitMode}
                onChange={(v) => onChangeMode(v as ComparisonMode)}
              />

              {hasMultipleMergeBases && !isCommitMode && onSelectMergeBase && (
                <RevisionSelect
                  id="compare-merge-base-select"
                  ariaLabel="Merge base commit"
                  prefixLabel="Base ancestor"
                  value={selectedMergeBase ?? ''}
                  options={mergeBaseOptions}
                  disabled={loading}
                  onChange={onSelectMergeBase}
                />
              )}
            </>
          )}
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
            <RefreshCw size={13} aria-hidden="true" />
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

      {!standalone && !isCommitMode && !isHistoryDrillOut && branches.length > 0 && !derivedChoices.hasDistinctRevisionChoice && (
        <div className="comparison-info-banner" role="status">
          Only one unique branch revision is present. Remote aliases pointing to the same commit are grouped; use History to compare individual commits.
        </div>
      )}

      {refSyncNotice && (
        <div className="comparison-info-banner" role="status">
          {refSyncNotice}
        </div>
      )}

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
            <div className="comparison-parent-select-wrap">
              <RevisionSelect
                id="compare-merge-parent-select"
                ariaLabel="Merge commit parent"
                prefixLabel="Parent"
                value={String(comparison.selectedCommit.selected_parent_index ?? 0)}
                options={mergeParentOptions}
                disabled={loading}
                onChange={(val) => onSelectMergeParent(Number(val))}
              />
            </div>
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
