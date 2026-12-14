import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AncestryRelation,
  BranchInfo,
  CommitSummary,
  ComparisonFileEntry,
  ComparisonMembershipResult,
  ComparisonMode,
  FileDiffPatch,
} from '../types/temporal';
import { ActiveComparisonState, ComparisonStatusFilter } from '../utils/comparisonGraph';
import { ArchitectureComparison as ArchitectureData, ArchitectureLens, ArchitectureSelection } from '../types/architecture';
import { ArchitectureComparison } from '../inspector/ArchitectureComparison';
import { AiTaskPanel } from './AiTaskPanel';
import { HistoryCompareGraph } from './HistoryCompareGraph';
import { SnapshotSimilarityLens } from './SnapshotSimilarityLens';
import { RevisionSelect, RevisionSelectOption } from './RevisionSelect';
import { api } from '../transport/api';
import {
  ArrowLeft,
  ArrowLeftRight,
  ExternalLink,
  FileCode,
  GitBranch,
  GitCommit,
  GitCompare,
  Layers,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  Share2,
  Sparkles,
  X,
} from 'lucide-react';

interface HistoryComparisonDetailProps {
  comparison: ActiveComparisonState | null;
  membership: ComparisonMembershipResult | null;
  loading: boolean;
  error: string | null;
  loadedCommits: CommitSummary[];
  pendingBaseCommit: string;
  pendingTargetCommit: string;
  pendingMode: ComparisonMode;
  temporalFilterPath: string | null;
  statusFilter: ComparisonStatusFilter;
  selectedEntry: ComparisonFileEntry | null;
  onSelectEntry: (entry: ComparisonFileEntry | null) => void;
  onChangeStatusFilter: (filter: ComparisonStatusFilter) => void;
  onChangeBaseCommit: (hash: string) => void;
  onChangeTargetCommit: (hash: string) => void;
  onSwapCommits: () => void;
  onChangeMode: (mode: ComparisonMode) => void;
  onSelectMergeBase: (mergeBase: string) => void;
  onSelectMergeParent: (parentIdx: number) => void;
  onRefresh: () => void;
  onExit: () => void;
  onDrillOutToNetwork: () => void;
  onOpenRevision: (commitId: string, label: string) => void;
  architectureLens: ArchitectureLens;
  architectureSelection: ArchitectureSelection;
  architectureShowUnchanged: boolean;
  onArchitectureLensChange: (lens: ArchitectureLens) => void;
  onArchitectureSelectionChange: (selection: ArchitectureSelection) => void;
  onArchitectureShowUnchangedChange: (show: boolean) => void;
  onArchitectureLoaded: (data: ArchitectureData | null) => void;
  aiReady?: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    repoId?: string;
  } | null;
  onOpenAiSettings?: () => void;
  onAskAboutComparison?: () => void;
  availableBranches?: readonly BranchInfo[];
  onSelectCommitHash?: (commitHash: string) => void;
  onSetComparisonPair?: (baseHash: string, targetHash: string) => void;
}

function formatRelationLabel(relation: AncestryRelation | undefined, mergeBases: string[]): string {
  switch (relation) {
    case 'same_commit':
      return 'Same commit';
    case 'base_ancestor_of_target':
      return 'Base is ancestor of Target';
    case 'target_ancestor_of_base':
      return 'Target is ancestor of Base (reversed)';
    case 'diverged':
      return mergeBases.length > 1
        ? `Diverged (${mergeBases.length} merge bases)`
        : mergeBases.length === 1
          ? `Diverged · ancestor ${mergeBases[0].slice(0, 7)}`
          : 'Diverged';
    case 'unrelated':
      return 'Unrelated commit histories';
    default:
      return 'Direct endpoint diff';
  }
}

export const HistoryComparisonDetail: React.FC<HistoryComparisonDetailProps> = ({
  comparison,
  membership,
  loading,
  error,
  loadedCommits,
  pendingBaseCommit,
  pendingTargetCommit,
  pendingMode,
  temporalFilterPath,
  statusFilter,
  selectedEntry,
  onSelectEntry,
  onChangeStatusFilter,
  onChangeBaseCommit,
  onChangeTargetCommit,
  onSwapCommits,
  onChangeMode,
  onSelectMergeBase,
  onSelectMergeParent,
  onRefresh,
  onExit,
  onDrillOutToNetwork,
  onOpenRevision,
  architectureLens,
  architectureSelection,
  architectureShowUnchanged,
  onArchitectureLensChange,
  onArchitectureSelectionChange,
  onArchitectureShowUnchangedChange,
  onArchitectureLoaded,
  aiReady = null,
  onOpenAiSettings = () => {},
  onAskAboutComparison,
  availableBranches = [],
  onSelectCommitHash,
  onSetComparisonPair,
}) => {
  const [detailTab, setDetailTab] = useState<'files' | 'graph' | 'similarity' | 'architecture' | 'summary'>('files');
  const [sourceTab, setSourceTab] = useState<'diff' | 'base' | 'target'>('diff');
  const [pathQuery, setPathQuery] = useState('');
  const [diffPatch, setDiffPatch] = useState<FileDiffPatch | null>(null);
  const [blobContent, setBlobContent] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const contentReqRef = useRef(0);

  const isParentMode =
    comparison?.scopeKind === 'commit_parent' || Boolean(comparison?.selectedCommit);
  const effectiveBase = isParentMode
    ? comparison?.selectedCommit?.selected_parent_hash ?? null
    : comparison?.result.effective_base_commit ?? null;
  const effectiveTarget = isParentMode
    ? comparison?.selectedCommit?.commit_hash ?? ''
    : comparison?.result.effective_target_commit ?? '';

  const activeSummary = isParentMode
    ? comparison?.selectedCommit?.summary
    : comparison?.result.summary;
  const activeFiles = isParentMode
    ? comparison?.selectedCommit?.files ?? []
    : comparison?.result.files ?? [];

  const filteredFiles = useMemo(() => {
    const q = pathQuery.trim().toLowerCase();
    return activeFiles.filter((f) => {
      if (statusFilter === 'Added' && f.status !== 'Added') return false;
      if (statusFilter === 'Removed' && f.status !== 'Removed') return false;
      if (
        statusFilter === 'Modified' &&
        f.status !== 'Modified' &&
        f.status !== 'ModeChanged' &&
        f.status !== 'TypeChanged'
      ) {
        return false;
      }
      if (statusFilter === 'Renamed' && f.status !== 'Renamed') return false;
      if (!q) return true;
      const normQ = q.replace(/\\/g, '/');
      return (
        f.path.toLowerCase().includes(normQ) ||
        (f.old_path ? f.old_path.toLowerCase().includes(normQ) : false)
      );
    });
  }, [activeFiles, statusFilter, pathQuery]);

  useEffect(() => {
    setSourceTab('diff');
    setDiffPatch(null);
    setBlobContent(null);
    setContentError(null);
  }, [selectedEntry?.path, selectedEntry?.old_path, effectiveBase, effectiveTarget]);

  useEffect(() => {
    if (!selectedEntry || !effectiveTarget) {
      setContentLoading(false);
      return;
    }
    const reqId = ++contentReqRef.current;
    const ctrl = new AbortController();
    setContentLoading(true);
    setContentError(null);

    if (sourceTab === 'diff') {
      api
        .getGitCompareDiff(
          effectiveBase,
          effectiveTarget,
          selectedEntry.path,
          selectedEntry.old_path,
          ctrl.signal
        )
        .then((res) => {
          if (reqId !== contentReqRef.current) return;
          setDiffPatch(res);
          setContentLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') return;
          if (reqId !== contentReqRef.current) return;
          setContentError(err instanceof Error ? err.message : 'Failed to load diff');
          setContentLoading(false);
        });
    } else {
      const targetRev = sourceTab === 'base' ? effectiveBase : effectiveTarget;
      const targetPath =
        sourceTab === 'base' ? selectedEntry.old_path || selectedEntry.path : selectedEntry.path;
      if (!targetRev) {
        setBlobContent(null);
        setContentLoading(false);
        return;
      }
      api
        .getSource(targetPath, ctrl.signal, targetRev)
        .then((res) => {
          if (reqId !== contentReqRef.current) return;
          setBlobContent(res.content);
          setContentLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') return;
          if (reqId !== contentReqRef.current) return;
          setContentError(err instanceof Error ? err.message : 'File not present in revision');
          setContentLoading(false);
        });
    }

    return () => ctrl.abort();
  }, [selectedEntry, sourceTab, effectiveBase, effectiveTarget]);

  const commitOptions: RevisionSelectOption[] = useMemo(() => {
    const opts: RevisionSelectOption[] = loadedCommits.map((c) => ({
      value: c.hash,
      label: c.summary || '(no commit message)',
      shortHash: c.short_hash,
      secondaryLabel: c.author_name,
      kind: 'commit' as const,
      searchTokens: `${c.hash} ${c.short_hash} ${c.summary} ${c.author_name}`,
      title: `${c.short_hash} · ${c.summary}`,
    }));
    const addExtra = (hash: string, fallbackLabel: string) => {
      if (hash && !opts.some((o) => o.value === hash)) {
        opts.unshift({
          value: hash,
          label: fallbackLabel,
          shortHash: hash.slice(0, 7),
          kind: 'commit',
          title: hash,
        });
      }
    };
    addExtra(pendingBaseCommit, `Commit ${pendingBaseCommit.slice(0, 7)}`);
    addExtra(pendingTargetCommit, `Commit ${pendingTargetCommit.slice(0, 7)}`);
    return opts;
  }, [loadedCommits, pendingBaseCommit, pendingTargetCommit]);

  const mergeBases = comparison?.result.merge_bases ?? [];
  const hasMultipleMergeBases = mergeBases.length > 1;
  const hasNoMergeBase = Boolean(comparison) && mergeBases.length === 0;
  const selectedMergeBase = comparison?.result.selected_merge_base ?? null;

  const modeOptions: RevisionSelectOption[] = useMemo(
    () => [
      {
        value: 'tip',
        label: 'Direct endpoints',
        secondaryLabel: 'Net diff between Base and Target trees',
        kind: 'mode',
      },
      {
        value: 'base_divergence',
        label: 'Base since divergence',
        secondaryLabel: 'Net diff from common ancestor to Base',
        disabled: hasNoMergeBase || (hasMultipleMergeBases && !selectedMergeBase),
        disabledReason: hasNoMergeBase
          ? 'No common ancestor'
          : hasMultipleMergeBases && !selectedMergeBase
            ? 'Select a merge base first'
            : undefined,
        kind: 'mode',
      },
      {
        value: 'target_divergence',
        label: 'Target since divergence',
        secondaryLabel: 'Net diff from common ancestor to Target',
        disabled: hasNoMergeBase || (hasMultipleMergeBases && !selectedMergeBase),
        disabledReason: hasNoMergeBase
          ? 'No common ancestor'
          : hasMultipleMergeBases && !selectedMergeBase
            ? 'Select a merge base first'
            : undefined,
        kind: 'mode',
      },
    ],
    [hasNoMergeBase, hasMultipleMergeBases, selectedMergeBase]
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

  const aiTaskKey = comparison
    ? isParentMode && comparison.selectedCommit
      ? `history-commit:${comparison.selectedCommit.commit_hash}:${comparison.selectedCommit.selected_parent_hash ?? 'root'}`
      : `history-pair:${comparison.result.base_commit}:${comparison.result.target_commit}:${comparison.result.mode}:${comparison.result.selected_merge_base ?? ''}`
    : '';

  const aiPrepareArgs = comparison
    ? isParentMode && comparison.selectedCommit
      ? {
          task_kind: 'commit_comparison_summary' as const,
          commit_hash: comparison.selectedCommit.commit_hash,
          parent_index: comparison.selectedCommit.selected_parent_index ?? 0,
        }
      : {
          task_kind: 'branch_comparison_summary' as const,
          base_commit: comparison.result.base_commit,
          target_commit: comparison.result.target_commit,
          comparison_mode: comparison.result.mode,
          selected_merge_base: comparison.result.selected_merge_base ?? null,
        }
    : null;

  const effectiveDetailTab =
    detailTab === 'summary' && !(aiPrepareArgs && aiReady?.enabled) ? 'files' : detailTab;

  useEffect(() => {
    if (detailTab === 'summary' && !aiReady?.enabled) {
      setDetailTab('files');
    }
  }, [detailTab, aiReady?.enabled]);

  return (
    <section className="history-compare-pane" aria-label="History commit comparison details">
      <div className="history-compare-header">
        <div className="history-compare-title-row">
          <div className="history-compare-title">
            <GitCompare size={14} className="comparison-icon" aria-hidden="true" />
            <span>{isParentMode ? 'Commit vs. parent' : 'Compare commits'}</span>
          </div>
          <div className="history-compare-actions">
            {comparison && (
              <button
                type="button"
                className="comparison-action-btn history-drillout-btn"
                onClick={onDrillOutToNetwork}
                disabled={loading}
                title="Open this comparison in the 3D/2D Network Graph"
              >
                <ExternalLink size={12} aria-hidden="true" />
                <span>View in Network</span>
              </button>
            )}
            <button
              type="button"
              className="comparison-action-btn"
              onClick={onRefresh}
              disabled={loading}
              title="Refresh commit comparison"
              aria-label="Refresh commit comparison"
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="comparison-exit-btn"
              onClick={onExit}
              title="Exit commit comparison"
            >
              <X size={13} aria-hidden="true" />
              <span>Exit</span>
            </button>
          </div>
        </div>

        {isParentMode && comparison?.selectedCommit ? (
          <div className="history-parent-pair-summary">
            <span className="history-endpoint-pill base mono">
              {comparison.selectedCommit.is_root_commit
                ? 'Empty tree'
                : `Parent ${(comparison.selectedCommit.selected_parent_hash ?? '').slice(0, 7)}`}
            </span>
            <span className="history-arrow">→</span>
            <span className="history-endpoint-pill target mono">
              <GitCommit size={12} aria-hidden="true" />
              {comparison.selectedCommit.short_hash}
            </span>
            {comparison.selectedCommit.parents.length > 1 && (
              <RevisionSelect
                id="history-merge-parent-select"
                ariaLabel="Merge commit parent"
                prefixLabel="Parent"
                value={String(comparison.selectedCommit.selected_parent_index ?? 0)}
                options={mergeParentOptions}
                disabled={loading}
                onChange={(v) => onSelectMergeParent(Number(v))}
              />
            )}
          </div>
        ) : (
          <div className="history-compare-endpoint-grid">
            <div className="history-endpoint-slot">
              <span className="history-endpoint-label base">Base A</span>
              <RevisionSelect
                id="history-compare-base-select"
                ariaLabel="Base commit"
                value={pendingBaseCommit}
                options={commitOptions}
                searchable
                fluid
                disabled={loading}
                onChange={onChangeBaseCommit}
              />
            </div>
            <button
              type="button"
              className="comparison-swap-btn history-compare-swap-btn"
              onClick={onSwapCommits}
              disabled={loading}
              title="Swap Base and Target commits"
              aria-label="Swap Base and Target commits"
            >
              <ArrowLeftRight size={13} aria-hidden="true" />
            </button>
            <div className="history-endpoint-slot">
              <span className="history-endpoint-label target">Target B</span>
              <RevisionSelect
                id="history-compare-target-select"
                ariaLabel="Target commit"
                value={pendingTargetCommit}
                options={commitOptions}
                searchable
                fluid
                disabled={loading}
                onChange={onChangeTargetCommit}
              />
            </div>
          </div>
        )}

        {!isParentMode && (
          <div className="history-compare-mode-row">
            <RevisionSelect
              id="history-compare-mode-select"
              ariaLabel="Commit comparison mode"
              value={pendingMode}
              options={modeOptions}
              disabled={loading}
              onChange={(v) => onChangeMode(v as ComparisonMode)}
            />
            {hasMultipleMergeBases && (
              <RevisionSelect
                id="history-merge-base-select"
                ariaLabel="Common ancestor merge base"
                prefixLabel="Ancestor"
                value={selectedMergeBase ?? ''}
                options={mergeBaseOptions}
                disabled={loading}
                onChange={onSelectMergeBase}
              />
            )}
            {onAskAboutComparison && aiReady?.enabled && (
              <button
                type="button"
                className="comparison-action-btn history-ask-btn"
                onClick={onAskAboutComparison}
                disabled={loading}
              >
                <MessageSquare size={12} aria-hidden="true" />
                <span>Ask about changes</span>
              </button>
            )}
          </div>
        )}
      </div>

      {temporalFilterPath && (
        <div className="history-compare-notice" role="status">
          Timeline is filtered to <span className="mono">{temporalFilterPath}</span>; endpoint comparison shows all included repository files.
        </div>
      )}

      {loading && (
        <div className="history-compare-loading" role="status">
          <Loader2 size={16} className="spinner" aria-hidden="true" />
          <span>Computing revision comparison…</span>
        </div>
      )}

      {error && (
        <div className="comparison-error-banner" role="alert">
          {error}
        </div>
      )}

      {!loading && comparison && activeSummary && (
        <div className="history-compare-body">
          {/* Metadata & Ancestry Strip */}
          <div className="history-compare-meta-strip">
            <span className="history-relation-badge">
              {isParentMode
                ? comparison.selectedCommit?.is_root_commit
                  ? 'Root commit vs. empty tree'
                  : comparison.selectedCommit && comparison.selectedCommit.parents.length > 1
                    ? `Merge parent #${(comparison.selectedCommit.selected_parent_index ?? 0) + 1} of ${comparison.selectedCommit.parents.length}`
                    : 'Single commit vs. parent'
                : formatRelationLabel(membership?.relation, mergeBases)}
            </span>
            {!isParentMode && (
              <span className="history-unique-counts mono">
                {comparison.result.unique_to_base_count} base-only ·{' '}
                {comparison.result.unique_to_target_count} target-only
              </span>
            )}
            <span className="history-totals mono">
              <strong>{activeFiles.length}</strong> files ·{' '}
              <span className="comp-add-text">+{activeSummary.total_additions}</span>{' '}
              <span className="comp-del-text">-{activeSummary.total_deletions}</span>
            </span>
            {activeSummary.excluded_files_count > 0 && (
              <span className="history-omission-note">
                {activeSummary.excluded_files_count} excluded
              </span>
            )}
          </div>

          {!isParentMode && comparison.result.same_commit && (
            <div className="comp-empty-note" role="status">
              Both endpoints reference the same commit (
              <span className="mono">{comparison.result.effective_base_commit.slice(0, 7)}</span>).
            </div>
          )}

          {!isParentMode && !comparison.result.same_commit && comparison.result.same_tree && (
            <div className="comp-empty-note" role="status">
              Net tree snapshots are identical despite {comparison.result.unique_to_base_count + comparison.result.unique_to_target_count} unique commit(s) across histories.
            </div>
          )}

          {/* Segmented Detail Tabs */}
          <div className="history-detail-tabs" role="tablist" aria-label="Comparison detail views">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveDetailTab === 'files'}
              className={`comp-tab-btn ${effectiveDetailTab === 'files' ? 'active' : ''}`}
              onClick={() => setDetailTab('files')}
            >
              <FileCode size={13} aria-hidden="true" />
              <span>Changed files ({activeFiles.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveDetailTab === 'graph'}
              className={`comp-tab-btn ${effectiveDetailTab === 'graph' ? 'active' : ''}`}
              onClick={() => setDetailTab('graph')}
            >
              <GitBranch size={13} aria-hidden="true" />
              <span>Changes graph</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveDetailTab === 'similarity'}
              className={`comp-tab-btn ${effectiveDetailTab === 'similarity' ? 'active' : ''}`}
              onClick={() => setDetailTab('similarity')}
            >
              <Share2 size={13} aria-hidden="true" />
              <span>Similarity</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveDetailTab === 'architecture'}
              className={`comp-tab-btn ${effectiveDetailTab === 'architecture' ? 'active' : ''}`}
              onClick={() => setDetailTab('architecture')}
            >
              <Layers size={13} aria-hidden="true" />
              <span>Architecture</span>
            </button>
            {aiPrepareArgs && aiReady?.enabled && (
              <button
                type="button"
                role="tab"
                aria-selected={effectiveDetailTab === 'summary'}
                className={`comp-tab-btn ${effectiveDetailTab === 'summary' ? 'active' : ''}`}
                onClick={() => setDetailTab('summary')}
              >
                <Sparkles size={13} aria-hidden="true" />
                <span>Summary</span>
              </button>
            )}
          </div>

          {aiPrepareArgs && aiReady?.enabled && (
            <div
              className="history-compare-scroll"
              style={{ display: effectiveDetailTab === 'summary' ? 'flex' : 'none' }}
            >
              <AiTaskPanel
                taskKey={aiTaskKey}
                buttonLabel={isParentMode ? 'Summarize this commit' : 'Summarize comparison'}
                prepareArgs={aiPrepareArgs}
                aiReady={aiReady}
                autoEligible
                surfaceActive={effectiveDetailTab === 'summary'}
                onOpenAiSettings={onOpenAiSettings}
                onInspectPath={(p) => {
                  const found = activeFiles.find((f) => f.path === p || f.old_path === p);
                  if (found) {
                    setDetailTab('files');
                    onSelectEntry(found);
                  }
                }}
              />
            </div>
          )}

          {effectiveDetailTab === 'summary' ? null : effectiveDetailTab === 'graph' ? (
            <div className="history-compare-scroll">
              <HistoryCompareGraph
                baseCommit={
                  isParentMode
                    ? comparison.selectedCommit?.selected_parent_hash ?? null
                    : comparison.baseCommitId
                }
                targetCommit={isParentMode ? comparison.targetCommitId : comparison.targetCommitId}
                baseLabel={
                  isParentMode
                    ? comparison.selectedCommit?.selected_parent_hash?.slice(0, 7) ?? 'Root'
                    : (comparison.baseName || comparison.baseCommitId.slice(0, 7))
                }
                targetLabel={
                  isParentMode
                    ? comparison.targetCommitId.slice(0, 7)
                    : (comparison.targetName || comparison.targetCommitId.slice(0, 7))
                }
                onSelectCommitHash={onSelectCommitHash}
                onOpenRevision={onOpenRevision}
              />
            </div>
          ) : effectiveDetailTab === 'similarity' ? (
            <div className="history-compare-scroll">
              <SnapshotSimilarityLens
                baseCommit={
                  isParentMode
                    ? comparison.selectedCommit?.selected_parent_hash ?? null
                    : comparison.baseCommitId
                }
                targetCommit={comparison.targetCommitId}
                baseLabel={
                  isParentMode
                    ? comparison.selectedCommit?.selected_parent_hash?.slice(0, 7) ?? 'Root'
                    : (comparison.baseName || comparison.baseCommitId.slice(0, 7))
                }
                targetLabel={
                  isParentMode
                    ? comparison.targetCommitId.slice(0, 7)
                    : (comparison.targetName || comparison.targetCommitId.slice(0, 7))
                }
                loadedCommits={loadedCommits}
                availableBranches={availableBranches}
                onSetComparisonEndpoints={onSetComparisonPair}
                onOpenRevision={onOpenRevision}
              />
            </div>
          ) : effectiveDetailTab === 'architecture' ? (
            <div className="history-compare-scroll">
              <ArchitectureComparison
                comparison={comparison}
                lens={architectureLens}
                selection={architectureSelection}
                showUnchanged={architectureShowUnchanged}
                onData={onArchitectureLoaded}
                onLensChange={onArchitectureLensChange}
                onSelectionChange={onArchitectureSelectionChange}
                onShowUnchangedChange={onArchitectureShowUnchangedChange}
                onOpenRevision={onOpenRevision}
              />
            </div>
          ) : selectedEntry ? (
            <div className="history-compare-scroll history-diff-detail">
              <button
                type="button"
                className="folder-back-btn"
                onClick={() => onSelectEntry(null)}
              >
                <ArrowLeft size={13} />
                <span>Back to changed files</span>
              </button>

              <div className="comp-file-header">
                <span className={`comp-status-badge ${selectedEntry.status.toLowerCase()}`}>
                  {selectedEntry.status}
                </span>
                <span className="comp-stat-mono mono">
                  {selectedEntry.is_binary ? (
                    'Binary'
                  ) : (
                    <>
                      <span className="comp-add-text">+{selectedEntry.additions ?? '—'}</span>
                      {' / '}
                      <span className="comp-del-text">-{selectedEntry.deletions ?? '—'}</span>
                    </>
                  )}
                </span>
              </div>

              <div className="file-path-mono mono">{selectedEntry.path}</div>
              {selectedEntry.old_path && (
                <div className="comp-rename-from mono">from {selectedEntry.old_path}</div>
              )}

              <div className="comp-source-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceTab === 'diff'}
                  className={`comp-tab-btn ${sourceTab === 'diff' ? 'active' : ''}`}
                  onClick={() => setSourceTab('diff')}
                >
                  Diff
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceTab === 'base'}
                  className={`comp-tab-btn ${sourceTab === 'base' ? 'active' : ''}`}
                  disabled={!effectiveBase || selectedEntry.status === 'Added'}
                  onClick={() => setSourceTab('base')}
                >
                  Base ({effectiveBase ? effectiveBase.slice(0, 7) : 'empty'})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceTab === 'target'}
                  className={`comp-tab-btn ${sourceTab === 'target' ? 'active' : ''}`}
                  disabled={selectedEntry.status === 'Removed'}
                  onClick={() => setSourceTab('target')}
                >
                  Target ({effectiveTarget.slice(0, 7)})
                </button>
              </div>

              {contentLoading && (
                <div className="inspector-loading">
                  <Loader2 size={15} className="spinner" /> Loading {sourceTab}…
                </div>
              )}
              {contentError && <div className="inspector-error">{contentError}</div>}

              {!contentLoading && !contentError && sourceTab === 'diff' && diffPatch && (
                <div className="comp-diff-box">
                  {diffPatch.truncated && (
                    <div className="comp-diff-truncated">Diff truncated at safety limit.</div>
                  )}
                  {diffPatch.is_binary ? (
                    <div className="comp-binary-note">Binary file changed.</div>
                  ) : (
                    <pre className="comp-diff-viewer history-diff-viewer mono">
                      {diffPatch.patch.split(/\r?\n/).map((line, i) => {
                        const cls =
                          line.startsWith('+') && !line.startsWith('+++')
                            ? 'diff-line add'
                            : line.startsWith('-') && !line.startsWith('---')
                              ? 'diff-line del'
                              : line.startsWith('@@')
                                ? 'diff-line hunk'
                                : 'diff-line';
                        return (
                          <div key={i} className={cls}>
                            {line}
                          </div>
                        );
                      })}
                    </pre>
                  )}
                </div>
              )}

              {!contentLoading && !contentError && sourceTab !== 'diff' && (
                <pre className="comp-diff-viewer history-diff-viewer mono">
                  {blobContent ?? ''}
                </pre>
              )}
            </div>
          ) : (
            <div className="history-compare-scroll">
              {/* Filter & Search Row */}
              <div className="history-files-toolbar">
                <div className="comparison-filters" role="group" aria-label="Filter changed files">
                  {(
                    [
                      ['all', 'All'],
                      ['Added', `+${activeSummary.added_files}`],
                      ['Removed', `-${activeSummary.removed_files}`],
                      ['Modified', `~${activeSummary.modified_files + activeSummary.mode_changed_files + activeSummary.type_changed_files}`],
                      ['Renamed', `→${activeSummary.renamed_files}`],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`comp-filter-pill ${val !== 'all' ? val.toLowerCase() : ''} ${statusFilter === val ? 'active' : ''}`}
                      onClick={() => onChangeStatusFilter(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="history-file-search-wrap">
                  <Search size={12} className="rev-select-search-icon" aria-hidden="true" />
                  <input
                    type="text"
                    className="history-file-search-input"
                    placeholder="Filter changed paths…"
                    aria-label="Filter changed paths"
                    value={pathQuery}
                    onChange={(e) => setPathQuery(e.target.value)}
                  />
                </div>
              </div>

              {filteredFiles.length === 0 ? (
                <div className="history-files-empty" role="status">
                  {activeFiles.length === 0
                    ? 'No file differences between these revisions.'
                    : 'No changed files match the active filter.'}
                </div>
              ) : (
                <ul className="history-changed-file-list">
                  {filteredFiles.map((file) => (
                    <li key={`${file.status}:${file.path}:${file.old_path ?? ''}`}>
                      <button
                        type="button"
                        className="history-changed-file-row"
                        onClick={() => onSelectEntry(file)}
                      >
                        <span className={`status-badge ${file.status.toLowerCase()}`}>
                          {file.status === 'ModeChanged' ? 'M' : file.status === 'TypeChanged' ? 'T' : file.status[0]}
                        </span>
                        <span className="history-file-paths">
                          <span className="mono">{file.path}</span>
                          {file.old_path && (
                            <span className="history-file-old-path mono">from {file.old_path}</span>
                          )}
                        </span>
                        <span className="history-file-stats mono">
                          {file.is_binary ? (
                            'bin'
                          ) : (
                            <>
                              <span className="comp-add-text">+{file.additions ?? 0}</span>{' '}
                              <span className="comp-del-text">-{file.deletions ?? 0}</span>
                            </>
                          )}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
