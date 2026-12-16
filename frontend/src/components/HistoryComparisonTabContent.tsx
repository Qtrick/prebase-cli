import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Loader2,
  Search,
} from 'lucide-react';
import {
  BranchInfo,
  CommitSummary,
  ComparisonFileEntry,
  FileDiffPatch,
} from '../types/temporal';
import {
  ArchitectureComparison as ArchitectureData,
  ArchitectureLens,
  ArchitectureSelection,
} from '../types/architecture';
import { ArchitectureComparison } from '../inspector/ArchitectureComparison';
import { ActiveComparisonState, ComparisonStatusFilter } from '../utils/comparisonGraph';
import { SharedDetailTab } from '../utils/comparisonPresentation';
import { api } from '../transport/api';
import { AiTaskPanel } from './AiTaskPanel';
import { SnapshotSimilarityLens } from './SnapshotSimilarityLens';

export interface HistoryComparisonTabContentProps {
  hostPrefix: 'left' | 'right';
  activeTab: SharedDetailTab;
  surfaceVisible: boolean;
  comparison: ActiveComparisonState;
  loadedCommits: CommitSummary[];
  availableBranches: readonly BranchInfo[];
  statusFilter: ComparisonStatusFilter;
  selectedEntry: ComparisonFileEntry | null;
  onSelectEntry: (entry: ComparisonFileEntry | null) => void;
  onChangeStatusFilter: (filter: ComparisonStatusFilter) => void;
  onSwitchToFilesTab: () => void;
  onSelectCommitHash?: (commitHash: string) => void;
  onSetComparisonPair?: (baseHash: string, targetHash: string) => void;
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
    autoSummariesEnabled?: boolean;
    autoSummaryApprovedForRepo?: boolean;
    autoSummaryGeneration?: number;
    repoId?: string;
  } | null;
  onOpenAiSettings?: () => void;
}

export const HistoryComparisonTabContent: React.FC<HistoryComparisonTabContentProps> = ({
  hostPrefix,
  activeTab,
  surfaceVisible,
  comparison,
  loadedCommits,
  availableBranches,
  statusFilter,
  selectedEntry,
  onSelectEntry,
  onChangeStatusFilter,
  onSwitchToFilesTab,
  onSelectCommitHash,
  onSetComparisonPair,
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
}) => {
  const [sourceTab, setSourceTab] = useState<'diff' | 'base' | 'target'>('diff');
  const [pathQuery, setPathQuery] = useState('');
  const [diffPatch, setDiffPatch] = useState<FileDiffPatch | null>(null);
  const [blobContent, setBlobContent] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const contentReqRef = useRef(0);

  const isParentMode =
    comparison.scopeKind === 'commit_parent' || Boolean(comparison.selectedCommit);
  const effectiveBase = isParentMode
    ? comparison.selectedCommit?.selected_parent_hash ?? null
    : comparison.result.effective_base_commit ?? null;
  const effectiveTarget = isParentMode
    ? comparison.selectedCommit?.commit_hash ?? ''
    : comparison.result.effective_target_commit ?? '';

  const activeSummary = isParentMode
    ? comparison.selectedCommit?.summary
    : comparison.result.summary;
  const activeFiles = isParentMode
    ? comparison.selectedCommit?.files ?? []
    : comparison.result.files ?? [];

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

  const aiTaskKey = isParentMode && comparison.selectedCommit
    ? `history-commit:${comparison.selectedCommit.commit_hash}:${comparison.selectedCommit.selected_parent_hash ?? 'root'}`
    : `history-pair:${comparison.result.base_commit}:${comparison.result.target_commit}:${comparison.result.mode}:${comparison.result.selected_merge_base ?? ''}`;

  const aiPrepareArgs = isParentMode && comparison.selectedCommit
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
      };

  useEffect(() => {
    setSourceTab('diff');
    setDiffPatch(null);
    setBlobContent(null);
    setContentError(null);
  }, [selectedEntry?.path, selectedEntry?.old_path, effectiveBase, effectiveTarget]);

  useEffect(() => {
    if (!selectedEntry || !effectiveTarget || !surfaceVisible || activeTab !== 'files') {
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
  }, [selectedEntry, sourceTab, effectiveBase, effectiveTarget, surfaceVisible, activeTab]);

  if (activeTab === 'summary') {
    if (!aiReady?.enabled) return null;
    return (
      <div
        id={`${hostPrefix}-tabpanel-summary`}
        role="tabpanel"
        aria-labelledby={`${hostPrefix}-tab-summary`}
        className="history-compare-scroll"
      >
        <AiTaskPanel
          taskKey={aiTaskKey}
          buttonLabel={isParentMode ? 'Summarize this commit' : 'Summarize comparison'}
          prepareArgs={aiPrepareArgs}
          aiReady={aiReady}
          autoEligible
          surfaceActive={Boolean(surfaceVisible && activeTab === 'summary')}
          onOpenAiSettings={onOpenAiSettings}
          onInspectPath={(p) => {
            const found = activeFiles.find((f) => f.path === p || f.old_path === p);
            if (found) {
              onSwitchToFilesTab();
              onSelectEntry(found);
            }
          }}
        />
      </div>
    );
  }

  if (activeTab === 'similarity') {
    return (
      <div
        id={`${hostPrefix}-tabpanel-similarity`}
        role="tabpanel"
        aria-labelledby={`${hostPrefix}-tab-similarity`}
        className="history-compare-scroll"
      >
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
    );
  }

  if (activeTab === 'architecture') {
    return (
      <div
        id={`${hostPrefix}-tabpanel-architecture`}
        role="tabpanel"
        aria-labelledby={`${hostPrefix}-tab-architecture`}
        className="history-compare-scroll"
      >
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
    );
  }

  if (selectedEntry) {
    return (
      <div
        id={`${hostPrefix}-tabpanel-files`}
        role="tabpanel"
        aria-labelledby={`${hostPrefix}-tab-files`}
        className="history-compare-scroll history-diff-detail"
      >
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
    );
  }

  return (
    <div
      id={`${hostPrefix}-tabpanel-files`}
      role="tabpanel"
      aria-labelledby={`${hostPrefix}-tab-files`}
      className="history-compare-scroll"
    >
      <div className="history-files-toolbar">
        <div className="comparison-filters" role="group" aria-label="Filter changed files">
          {(
            [
              ['all', 'All'],
              ['Added', `+${activeSummary?.added_files ?? 0}`],
              ['Removed', `-${activeSummary?.removed_files ?? 0}`],
              [
                'Modified',
                `~${
                  (activeSummary?.modified_files ?? 0) +
                  (activeSummary?.mode_changed_files ?? 0) +
                  (activeSummary?.type_changed_files ?? 0)
                }`,
              ],
              ['Renamed', `→${activeSummary?.renamed_files ?? 0}`],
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
                onClick={() => {
                  onSelectEntry(file);
                  onSelectCommitHash?.(effectiveTarget);
                }}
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
  );
};
