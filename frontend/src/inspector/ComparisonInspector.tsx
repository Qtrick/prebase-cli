import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../transport/api';
import {
  CommitSummary,
  ComparisonFileEntry,
  FileDiffPatch,
} from '../types/temporal';
import { ActiveComparisonState, ComparisonStatusFilter } from '../utils/comparisonGraph';
import {
  deriveComparisonMetrics,
  groupChangedFilesIntoHotspots,
} from '../utils/comparisonHotspots';
import { AiTaskPanel } from '../components/AiTaskPanel';
import { ArchitectureComparison } from './ArchitectureComparison';
import { MultiBranchPanel } from './MultiBranchPanel';
import { ArchitectureComparison as ArchitectureData, ArchitectureLens, ArchitectureSelection } from '../types/architecture';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Eye,
  FileDiff,
  Filter,
  GitCommit,
  Loader2,
  Search,
  X,
} from 'lucide-react';

interface ComparisonInspectorProps {
  architectureLens?: ArchitectureLens;
  architectureSelection?: ArchitectureSelection;
  architectureShowUnchanged?: boolean;
  onArchitectureLoaded?: (data: ArchitectureData | null) => void;
  onArchitectureLensChange?: (lens: ArchitectureLens) => void;
  onArchitectureSelectionChange?: (selection: ArchitectureSelection) => void;
  onArchitectureShowUnchangedChange?: (show: boolean) => void;
  standalone?: boolean;
  comparison: ActiveComparisonState;
  selectedEntry: ComparisonFileEntry | null;
  onSelectEntry: (entry: ComparisonFileEntry | null) => void;
  onSelectCommit: (commit: CommitSummary) => void;
  onBackToBranchTips: () => void;
  onOpenRevision: (commitId: string, label: string) => void;
  statusFilter?: ComparisonStatusFilter;
  onChangeStatusFilter?: (filter: ComparisonStatusFilter) => void;
  graphVisibleCount?: number;
  activeHotspotId?: string | null;
  onSelectHotspotFilter?: (hotspotId: string | null, paths: string[] | null) => void;
  aiReady?: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    repoId?: string;
  } | null;
  surfaceActive?: boolean;
  onOpenAiSettings?: () => void;
  onExit: () => void;
}

const INITIAL_BUCKET_ROWS = 12;

export const ComparisonInspector: React.FC<ComparisonInspectorProps> = ({
  architectureLens,
  architectureSelection,
  architectureShowUnchanged,
  onArchitectureLoaded,
  onArchitectureLensChange,
  onArchitectureSelectionChange,
  onArchitectureShowUnchangedChange,
  standalone = false,
  comparison,
  selectedEntry,
  onSelectEntry,
  onSelectCommit,
  onBackToBranchTips,
  onOpenRevision,
  statusFilter = 'all',
  onChangeStatusFilter,
  graphVisibleCount,
  activeHotspotId = null,
  onSelectHotspotFilter,
  aiReady = null,
  surfaceActive = true,
  onOpenAiSettings = () => {},
  onExit,
}) => {
  const [sourceTab, setSourceTab] = useState<'diff' | 'base' | 'target'>('diff');
  const [diffPatch, setDiffPatch] = useState<FileDiffPatch | null>(null);
  const [blobContent, setBlobContent] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);

  const [pathQuery, setPathQuery] = useState('');
  const [hotspotSort, setHotspotSort] = useState<'count' | 'churn'>('count');
  const [expandedBuckets, setExpandedBuckets] = useState<Record<string, boolean>>({});
  const [showAllInBucket, setShowAllInBucket] = useState<Record<string, boolean>>({});

  // Both-side divergent commit sections inside the unified overview
  const [targetCommitsOpen, setTargetCommitsOpen] = useState(true);
  const [baseCommitsOpen, setBaseCommitsOpen] = useState(false);
  const [targetCommits, setTargetCommits] = useState<CommitSummary[]>([]);
  const [baseCommits, setBaseCommits] = useState<CommitSummary[]>([]);
  const [targetHasMore, setTargetHasMore] = useState(false);
  const [baseHasMore, setBaseHasMore] = useState(false);
  const [targetLoading, setTargetLoading] = useState(false);
  const [baseLoading, setBaseLoading] = useState(false);
  const [targetCommitErr, setTargetCommitErr] = useState<string | null>(null);
  const [baseCommitErr, setBaseCommitErr] = useState<string | null>(null);

  const contentReqRef = useRef(0);
  const targetCommitsReqRef = useRef(0);
  const baseCommitsReqRef = useRef(0);
  const targetAbortRef = useRef<AbortController | null>(null);
  const baseAbortRef = useRef<AbortController | null>(null);

  const isCommitMode = comparison.selectedCommit !== null;
  const effectiveBase = isCommitMode
    ? comparison.selectedCommit!.selected_parent_hash ?? null
    : comparison.result.effective_base_commit;
  const effectiveTarget = isCommitMode
    ? comparison.selectedCommit!.commit_hash
    : comparison.result.effective_target_commit;
  const activeSummary = isCommitMode
    ? comparison.selectedCommit!.summary
    : comparison.result.summary;
  const activeFiles = isCommitMode
    ? comparison.selectedCommit!.files
    : comparison.result.files;

  const metrics = useMemo(() => deriveComparisonMetrics(activeSummary), [activeSummary]);

  const filteredFiles = useMemo(() => {
    const q = pathQuery.trim().toLowerCase();
    return activeFiles.filter((f) => {
      if (statusFilter === 'Added' && f.status !== 'Added') return false;
      if (statusFilter === 'Removed' && f.status !== 'Removed') return false;
      if (statusFilter === 'Modified' && f.status !== 'Modified' && f.status !== 'ModeChanged' && f.status !== 'TypeChanged') {
        return false;
      }
      if (statusFilter === 'Renamed' && f.status !== 'Renamed') return false;
      if (!q) return true;
      return (
        f.path.toLowerCase().includes(q) ||
        (f.old_path ? f.old_path.toLowerCase().includes(q) : false) ||
        f.status.toLowerCase().includes(q)
      );
    });
  }, [activeFiles, statusFilter, pathQuery]);

  const hotspots = useMemo(
    () => groupChangedFilesIntoHotspots(filteredFiles, hotspotSort),
    [filteredFiles, hotspotSort]
  );

  // Reset source detail state when selection or endpoints change
  useEffect(() => {
    setSourceTab('diff');
    setDiffPatch(null);
    setBlobContent(null);
    setContentError(null);
  }, [selectedEntry?.path, selectedEntry?.old_path, effectiveBase, effectiveTarget]);

  // Reset hotspot expansions when comparison pair/commit changes
  const pairKey = `${comparison.result.base_commit}:${comparison.result.target_commit}:${comparison.result.mode}:${comparison.selectedCommit?.commit_hash ?? ''}:${comparison.selectedCommit?.selected_parent_hash ?? ''}`;
  useEffect(() => {
    setExpandedBuckets({});
    setShowAllInBucket({});
  }, [pairKey]);

  // Load diff or base/target blob for selected file
  useEffect(() => {
    if (!selectedEntry) return;
    const reqId = ++contentReqRef.current;
    const controller = new AbortController();
    setContentLoading(true);
    setContentError(null);

    if (sourceTab === 'diff') {
      api
        .getGitCompareDiff(
          effectiveBase,
          effectiveTarget,
          selectedEntry.path,
          selectedEntry.old_path,
          controller.signal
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
        sourceTab === 'base'
          ? selectedEntry.old_path || selectedEntry.path
          : selectedEntry.path;
      if (!targetRev) {
        setBlobContent(null);
        setContentLoading(false);
        return;
      }
      api
        .getSource(targetPath, controller.signal, targetRev)
        .then((res) => {
          if (reqId !== contentReqRef.current) return;
          setBlobContent(res.content);
          setContentLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') return;
          if (reqId !== contentReqRef.current) return;
          setContentError(err instanceof Error ? err.message : 'File not present on this side');
          setContentLoading(false);
        });
    }

    return () => controller.abort();
  }, [selectedEntry, sourceTab, effectiveBase, effectiveTarget]);

  const loadCommitsForSide = (side: 'target' | 'base', offset: number) => {
    const isTarget = side === 'target';
    const reqRef = isTarget ? targetCommitsReqRef : baseCommitsReqRef;
    const abortRef = isTarget ? targetAbortRef : baseAbortRef;
    const reqId = ++reqRef.current;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    if (isTarget) {
      setTargetLoading(true);
      setTargetCommitErr(null);
    } else {
      setBaseLoading(true);
      setBaseCommitErr(null);
    }

    api
      .getGitCompareCommits(
        comparison.result.base_commit,
        comparison.result.target_commit,
        side,
        15,
        offset,
        ctrl.signal
      )
      .then((res) => {
        if (reqId !== reqRef.current || ctrl.signal.aborted) return;
        if (isTarget) {
          setTargetCommits((prev) => (offset === 0 ? res.commits : [...prev, ...res.commits]));
          setTargetHasMore(res.has_more);
          setTargetLoading(false);
        } else {
          setBaseCommits((prev) => (offset === 0 ? res.commits : [...prev, ...res.commits]));
          setBaseHasMore(res.has_more);
          setBaseLoading(false);
        }
      })
      .catch((err) => {
        if (ctrl.signal.aborted || reqId !== reqRef.current) return;
        const msg = err instanceof Error ? err.message : 'Failed to load commits';
        if (isTarget) {
          setTargetCommitErr(msg);
          setTargetLoading(false);
        } else {
          setBaseCommitErr(msg);
          setBaseLoading(false);
        }
      });
  };

  // Load initial divergent commits for Target & Base when branch pair changes
  useEffect(() => {
    targetCommitsReqRef.current += 1;
    baseCommitsReqRef.current += 1;
    setTargetCommits([]);
    setBaseCommits([]);
    setTargetHasMore(false);
    setBaseHasMore(false);
    setTargetLoading(false);
    setBaseLoading(false);
    setTargetCommitErr(null);
    setBaseCommitErr(null);
    if (comparison.result.unique_to_target_count > 0) {
      loadCommitsForSide('target', 0);
    }
    if (comparison.result.unique_to_base_count > 0) {
      loadCommitsForSide('base', 0);
    }
    return () => {
      targetCommitsReqRef.current += 1;
      baseCommitsReqRef.current += 1;
      targetAbortRef.current?.abort();
      baseAbortRef.current?.abort();
    };
  }, [comparison.result.base_commit, comparison.result.target_commit]);

  const headerNode = (
    <div className="inspector-header">
      <div className="node-title-group">
        <FileDiff size={15} className="accent-icon" />
        <h3 className="file-name">
          {isCommitMode
            ? `Commit ${comparison.selectedCommit!.short_hash}`
            : 'Branch Comparison'}
        </h3>
      </div>
      <div className="header-action-group">
        <button className="close-btn" onClick={onExit} title="Exit comparison" aria-label="Exit comparison">
          <X size={15} />
        </button>
      </div>
    </div>
  );

  // Selected File Diff / Base / Target Detail View
  if (selectedEntry) {
    const baseShort = effectiveBase ? effectiveBase.slice(0, 7) : 'empty';
    const targetShort = effectiveTarget.slice(0, 7);
    const baseAvailable = Boolean(effectiveBase) && selectedEntry.status !== 'Added';
    const targetAvailable = selectedEntry.status !== 'Removed';

    return (
      <aside className="inspector-panel">
        {headerNode}
        <div className="inspector-content animate-reveal">
          <button
            type="button"
            className="folder-back-btn"
            onClick={() => onSelectEntry(null)}
          >
            <ArrowLeft size={13} />
            <span>Back to comparison overview</span>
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
                  <span className="comp-add-text">
                    +{selectedEntry.additions ?? '—'}
                  </span>{' '}
                  /{' '}
                  <span className="comp-del-text">
                    -{selectedEntry.deletions ?? '—'}
                  </span>
                </>
              )}
            </span>
          </div>

          <div className="file-path-mono mono">{selectedEntry.path}</div>
          {selectedEntry.old_path && (
            <div className="comp-rename-from mono">from {selectedEntry.old_path}</div>
          )}
          <div className="comp-micro-provenance mono">
            {baseShort} -&gt; {targetShort}
          </div>

          <div className="comp-side-switcher">
            {effectiveBase && baseAvailable && (
              <button
                type="button"
                className="comp-open-rev-btn"
                onClick={() => onOpenRevision(effectiveBase, `${baseShort}`)}
              >
                <Eye size={12} />
                <span>Open @{baseShort}</span>
              </button>
            )}
            {targetAvailable && (
              <button
                type="button"
                className="comp-open-rev-btn"
                onClick={() => onOpenRevision(effectiveTarget, `${targetShort}`)}
              >
                <Eye size={12} />
                <span>Open @{targetShort}</span>
              </button>
            )}
          </div>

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
              disabled={!baseAvailable}
              onClick={() => setSourceTab('base')}
            >
              Base ({baseShort})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sourceTab === 'target'}
              className={`comp-tab-btn ${sourceTab === 'target' ? 'active' : ''}`}
              disabled={!targetAvailable}
              onClick={() => setSourceTab('target')}
            >
              Target ({targetShort})
            </button>
          </div>

          {contentLoading && (
            <div className="inspector-loading">
              <Loader2 size={16} className="spin" /> Loading {sourceTab}...
            </div>
          )}

          {contentError && <div className="inspector-error">{contentError}</div>}

          {!contentLoading && !contentError && sourceTab === 'diff' && diffPatch && (
            <div className="comp-diff-box">
              {diffPatch.truncated && (
                <div className="comp-diff-truncated">
                  Diff truncated at safety limit.
                </div>
              )}
              {diffPatch.is_binary ? (
                <div className="comp-binary-note">Binary file changed.</div>
              ) : (
                <pre className="comp-diff-viewer mono">
                  {diffPatch.patch.split('\n').map((line, i) => {
                    const cls = line.startsWith('+') && !line.startsWith('+++')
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
            <pre className="comp-diff-viewer mono">{blobContent ?? ''}</pre>
          )}
        </div>
      </aside>
    );
  }

  // Unified Summary-First Overview (no peer Files / Commits tabs)
  const modeLabel =
    comparison.result.mode === 'tip'
      ? 'Branch tips (committed; read-only)'
      : comparison.result.mode === 'base_divergence'
      ? 'Base since common ancestor'
      : 'Target since common ancestor';

  const shortBaseOrig = comparison.result.base_commit.slice(0, 7);
  const shortTargetOrig = comparison.result.target_commit.slice(0, 7);
  const shortEffBase = effectiveBase ? effectiveBase.slice(0, 7) : 'empty';
  const shortEffTarget = effectiveTarget.slice(0, 7);

  const aiTaskKey = isCommitMode
    ? `commit:${comparison.selectedCommit!.commit_hash}:${comparison.selectedCommit!.selected_parent_hash ?? 'root'}`
    : `branch:${comparison.result.base_commit}:${comparison.result.target_commit}:${comparison.result.mode}:${comparison.result.selected_merge_base ?? ''}`;

  const aiPrepareArgs = isCommitMode
    ? {
        task_kind: 'commit_comparison_summary' as const,
        commit_hash: comparison.selectedCommit!.commit_hash,
        parent_index: comparison.selectedCommit!.selected_parent_index ?? 0,
      }
    : {
        task_kind: 'branch_comparison_summary' as const,
        base_commit: comparison.result.base_commit,
        target_commit: comparison.result.target_commit,
        comparison_mode: comparison.result.mode,
        selected_merge_base: comparison.result.selected_merge_base ?? null,
      };

  const totalBar = Math.max(metrics.totalFiles, 1);

  return (
    <aside className="inspector-panel">
      {headerNode}
      <div className="inspector-content animate-reveal comp-unified-overview">
        {(isCommitMode || comparison.originContext === 'history') && (
          <button
            type="button"
            className="folder-back-btn"
            onClick={onBackToBranchTips}
          >
            <ArrowLeft size={13} />
            <span>
              {standalone || comparison.originContext === 'history'
                ? 'Back to History'
                : 'Back to branch comparison'}
            </span>
          </button>
        )}

        {/* 1. Endpoint & Ancestry Header */}
        <div className="comp-overview-header">
          {isCommitMode ? (
            <>
              <div className="comp-endpoints-line mono">
                {comparison.selectedCommit!.is_root_commit
                  ? `Empty tree -> ${comparison.selectedCommit!.short_hash}`
                  : `Parent ${shortEffBase} -> ${comparison.selectedCommit!.short_hash}`}
              </div>
              <div className="comp-mode-sub">
                {comparison.selectedCommit!.is_root_commit
                  ? 'Root commit baseline'
                  : comparison.selectedCommit!.parents.length > 1
                  ? `Merge commit (parent #${(comparison.selectedCommit!.selected_parent_index ?? 0) + 1} of ${comparison.selectedCommit!.parents.length})`
                  : 'Parent-relative commit diff'}
              </div>
            </>
          ) : (
            <>
              <div className="comp-endpoints-line" title={`${comparison.baseRef} -> ${comparison.targetRef}`}>
                <span className="mono">{comparison.baseName || comparison.baseRef}</span>{' '}
                <span className="mono ai-dim">({shortBaseOrig})</span> -&gt;{' '}
                <span className="mono">{comparison.targetName || comparison.targetRef}</span>{' '}
                <span className="mono ai-dim">({shortTargetOrig})</span>
              </div>
              <div className="comp-mode-sub">
                {modeLabel}
                {comparison.result.mode !== 'tip' && (
                  <span className="mono"> · {shortEffBase} -&gt; {shortEffTarget}</span>
                )}
              </div>
              <div className="comp-ancestry-strip">
                <span className="mono">
                  {comparison.result.unique_to_base_count} base-only
                </span>
                <span>|</span>
                <span className="mono">
                  {comparison.result.unique_to_target_count} target-only
                </span>
                <span>|</span>
                <span className="mono">
                  {comparison.result.same_commit
                    ? 'Same commit'
                    : comparison.result.same_tree
                    ? 'Same tree'
                    : comparison.result.selected_merge_base
                    ? `Ancestor ${comparison.result.selected_merge_base.slice(0, 7)}`
                    : 'No common ancestor'}
                </span>
              </div>
            </>
          )}
        </div>

        {/* 2. Deterministic Change Metrics & Stacked Distribution Bar */}
        <div className="comp-metrics-summary">
          <div className="comp-metrics-line">
            <strong>{metrics.totalFiles}</strong>{' '}
            {metrics.totalFiles === 1 ? 'file' : 'files'} changed
            {' · '}
            <span className="comp-add-text mono">+{metrics.totalAdditions}</span>
            {' / '}
            <span className="comp-del-text mono">-{metrics.totalDeletions}</span>
            {metrics.binaryFiles > 0 && (
              <span className="ai-dim"> · {metrics.binaryFiles} binary</span>
            )}
          </div>

          {metrics.totalFiles > 0 ? (
            <div
              className="comp-dist-bar"
              role="group"
              aria-label="Changed file status distribution"
            >
              {metrics.added > 0 && (
                <button
                  type="button"
                  className={`comp-dist-seg added ${statusFilter === 'Added' ? 'active' : ''}`}
                  style={{ width: `${(metrics.added / totalBar) * 100}%` }}
                  title={`Added: ${metrics.added}`}
                  aria-label={`Filter Added (${metrics.added})`}
                  onClick={() =>
                    onChangeStatusFilter?.(statusFilter === 'Added' ? 'all' : 'Added')
                  }
                />
              )}
              {metrics.removed > 0 && (
                <button
                  type="button"
                  className={`comp-dist-seg removed ${statusFilter === 'Removed' ? 'active' : ''}`}
                  style={{ width: `${(metrics.removed / totalBar) * 100}%` }}
                  title={`Removed: ${metrics.removed}`}
                  aria-label={`Filter Removed (${metrics.removed})`}
                  onClick={() =>
                    onChangeStatusFilter?.(statusFilter === 'Removed' ? 'all' : 'Removed')
                  }
                />
              )}
              {metrics.modified + metrics.modeOrTypeChanged > 0 && (
                <button
                  type="button"
                  className={`comp-dist-seg modified ${statusFilter === 'Modified' ? 'active' : ''}`}
                  style={{
                    width: `${((metrics.modified + metrics.modeOrTypeChanged) / totalBar) * 100}%`,
                  }}
                  title={`Modified / metadata: ${metrics.modified + metrics.modeOrTypeChanged}`}
                  aria-label={`Filter Modified (${metrics.modified + metrics.modeOrTypeChanged})`}
                  onClick={() =>
                    onChangeStatusFilter?.(statusFilter === 'Modified' ? 'all' : 'Modified')
                  }
                />
              )}
              {metrics.renamed > 0 && (
                <button
                  type="button"
                  className={`comp-dist-seg renamed ${statusFilter === 'Renamed' ? 'active' : ''}`}
                  style={{ width: `${(metrics.renamed / totalBar) * 100}%` }}
                  title={`Renamed: ${metrics.renamed}`}
                  aria-label={`Filter Renamed (${metrics.renamed})`}
                  onClick={() =>
                    onChangeStatusFilter?.(statusFilter === 'Renamed' ? 'all' : 'Renamed')
                  }
                />
              )}
            </div>
          ) : (
            <div className="comp-ancestry-note">
              {isCommitMode
                ? 'No file changes in this commit relative to selected parent.'
                : comparison.result.same_commit
                ? 'Both endpoints reference the exact same commit.'
                : comparison.result.same_tree
                ? 'Code trees are identical; commit histories differ.'
                : 'No file changes between these endpoints.'}
            </div>
          )}
        </div>

        {!isCommitMode &&
        comparison.result.effective_base_commit === comparison.result.effective_target_commit ? (
          <div className="comp-empty-note" role="status">
            Both branches point to the same commit (
            <span className="mono">{comparison.result.effective_base_commit.slice(0, 7)}</span>).
          </div>
        ) : (
          <>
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

            {/* 3. Optional AI Change Summary */}
            <AiTaskPanel
              taskKey={aiTaskKey}
              buttonLabel={isCommitMode ? 'Summarize this commit' : 'Summarize changes'}
              autoEligible
              prepareArgs={aiPrepareArgs}
              aiReady={aiReady}
              surfaceActive={surfaceActive}
              onOpenAiSettings={onOpenAiSettings}
              onInspectPath={(path) => {
                const match = activeFiles.find((f) => f.path === path || f.old_path === path);
                if (match) onSelectEntry(match);
              }}
            />

            {/* 4. Where Changes Are Concentrated (Hotspots + Grouped Drill-down) */}
            <div className="comp-section-block">
          <div className="comp-section-head">
            <h4>Where changes are concentrated</h4>
            <div className="comp-sort-group">
              <button
                type="button"
                className={`comp-mini-btn ${hotspotSort === 'count' ? 'active' : ''}`}
                onClick={() => setHotspotSort('count')}
              >
                Files
              </button>
              <button
                type="button"
                className={`comp-mini-btn ${hotspotSort === 'churn' ? 'active' : ''}`}
                onClick={() => setHotspotSort('churn')}
              >
                Churn
              </button>
            </div>
          </div>

          <div className="comp-filter-input-wrap">
            <Search size={12} className="ai-dim" />
            <input
              type="text"
              className="comp-filter-input"
              value={pathQuery}
              onChange={(e) => setPathQuery(e.target.value)}
              placeholder="Filter changed paths..."
              aria-label="Filter changed paths"
            />
            {pathQuery && (
              <button
                type="button"
                className="ai-icon-btn"
                onClick={() => setPathQuery('')}
                aria-label="Clear path filter"
              >
                <X size={12} />
              </button>
            )}
          </div>

          {activeHotspotId && onSelectHotspotFilter && (
            <div className="comp-active-hotspot-pill">
              <span>
                Graph filtered to <strong className="mono">{activeHotspotId}</strong>
              </span>
              <button
                type="button"
                className="comp-mini-btn"
                onClick={() => onSelectHotspotFilter(null, null)}
              >
                Clear
              </button>
            </div>
          )}

          {hotspots.length === 0 ? (
            <div className="comp-empty-note">No changed files match current filters.</div>
          ) : (
            <div className="comp-hotspot-list">
              {hotspots.map((bucket) => {
                const isExpanded = Boolean(expandedBuckets[bucket.id]);
                const showAll = Boolean(showAllInBucket[bucket.id]);
                const visibleRows = showAll
                  ? bucket.files
                  : bucket.files.slice(0, INITIAL_BUCKET_ROWS);
                const isGraphFiltered = activeHotspotId === bucket.id;

                return (
                  <div key={bucket.id} className="comp-hotspot-card">
                    <div className="comp-hotspot-row">
                      <button
                        type="button"
                        className="comp-hotspot-toggle"
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setExpandedBuckets((prev) => ({
                            ...prev,
                            [bucket.id]: !prev[bucket.id],
                          }))
                        }
                      >
                        {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <span className="comp-hotspot-name mono">{bucket.label}</span>
                        <span className="comp-hotspot-count mono">
                          {bucket.files.length}
                        </span>
                        <span className="comp-hotspot-churn mono">
                          <span className="comp-add-text">+{bucket.additions}</span>/
                          <span className="comp-del-text">-{bucket.deletions}</span>
                        </span>
                      </button>
                      {onSelectHotspotFilter && (
                        <button
                          type="button"
                          className={`comp-mini-btn ${isGraphFiltered ? 'active' : ''}`}
                          title="Highlight this group on the graph"
                          aria-label={`Highlight ${bucket.label} on graph`}
                          onClick={() =>
                            onSelectHotspotFilter(
                              isGraphFiltered ? null : bucket.id,
                              isGraphFiltered ? null : bucket.files.map((f) => f.path)
                            )
                          }
                        >
                          <Filter size={11} />
                        </button>
                      )}
                    </div>

                    {isExpanded && (
                      <div className="comp-hotspot-files">
                        {visibleRows.map((f) => (
                          <button
                            key={`${f.status}:${f.path}:${f.old_path ?? ''}`}
                            type="button"
                            className="comp-file-row"
                            onClick={() => onSelectEntry(f)}
                          >
                            <span
                              className={`comp-status-dot ${f.status.toLowerCase()}`}
                              aria-hidden="true"
                            />
                            <span className="comp-file-row-path mono">{f.path}</span>
                            <span className="comp-file-row-stat mono">
                              {f.is_binary ? 'bin' : `+${f.additions ?? '—'}/-${f.deletions ?? '—'}`}
                            </span>
                          </button>
                        ))}
                        {!showAll && bucket.files.length > INITIAL_BUCKET_ROWS && (
                          <button
                            type="button"
                            className="comp-show-more-btn"
                            onClick={() =>
                              setShowAllInBucket((prev) => ({ ...prev, [bucket.id]: true }))
                            }
                          >
                            Show all {bucket.files.length} files in {bucket.label}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 5. Divergent Commits (Both Sides in Same Overview) */}
        {!isCommitMode && (
          <div className="comp-section-block">
            <h4>Commits unique to each branch</h4>
            {(
              [
                {
                  side: 'target' as const,
                  refLabel: comparison.targetRef,
                  uniqueCount: comparison.result.unique_to_target_count,
                  isOpen: targetCommitsOpen,
                  setOpen: setTargetCommitsOpen,
                  commits: targetCommits,
                  hasMore: targetHasMore,
                  loading: targetLoading,
                  err: targetCommitErr,
                },
                {
                  side: 'base' as const,
                  refLabel: comparison.baseRef,
                  uniqueCount: comparison.result.unique_to_base_count,
                  isOpen: baseCommitsOpen,
                  setOpen: setBaseCommitsOpen,
                  commits: baseCommits,
                  hasMore: baseHasMore,
                  loading: baseLoading,
                  err: baseCommitErr,
                },
              ] as const
            ).map((lane) => (
              <div key={lane.side} className="comp-commit-lane">
                <button
                  type="button"
                  className="comp-lane-toggle"
                  aria-expanded={lane.isOpen}
                  onClick={() => lane.setOpen((p) => !p)}
                >
                  {lane.isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>
                    Unique to {lane.refLabel} ({lane.uniqueCount})
                  </span>
                </button>
                {lane.isOpen && (
                  <div className="comp-commit-lane-body">
                    {lane.err && (
                      <div className="inspector-error">
                        {lane.err}{' '}
                        <button
                          type="button"
                          className="comp-mini-btn"
                          onClick={() => loadCommitsForSide(lane.side, lane.commits.length)}
                        >
                          Retry
                        </button>
                      </div>
                    )}
                    {!lane.loading && lane.commits.length === 0 && !lane.err && (
                      <div className="comp-empty-note">
                        No commits unique to {lane.refLabel}.
                      </div>
                    )}
                    {lane.commits.map((c) => (
                      <button
                        key={c.hash}
                        type="button"
                        className="area-relation-btn"
                        onClick={() => onSelectCommit(c)}
                      >
                        <GitCommit size={13} />
                        <span className="comp-commit-row-text">
                          <span className="comp-commit-row-title">{c.summary}</span>
                          <span className="comp-commit-row-meta mono">
                            {c.short_hash} · {c.author_name}
                          </span>
                        </span>
                        <ChevronRight size={13} />
                      </button>
                    ))}
                    {lane.loading && (
                      <div className="inspector-loading">
                        <Loader2 size={13} className="spin" /> Loading commits...
                      </div>
                    )}
                    {lane.hasMore && !lane.loading && (
                      <button
                        type="button"
                        className="comp-show-more-btn"
                        onClick={() => loadCommitsForSide(lane.side, lane.commits.length)}
                      >
                        Load more {lane.refLabel} commits
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
          </>
        )}

        {!isCommitMode && (
          <MultiBranchPanel
            referenceCommit={comparison.baseCommitId}
            referenceRef={comparison.baseRef}
            mode={comparison.mode}
            aiReady={aiReady}
            surfaceActive={surfaceActive}
            onOpenAiSettings={onOpenAiSettings}
            onOpenCandidate={(_branchRef, commitId, label) => onOpenRevision(commitId, label)}
            onInspectPath={(path) => {
              const match = activeFiles.find((f) => f.path === path || f.old_path === path);
              if (match) onSelectEntry(match);
            }}
          />
        )}

        {/* 6. Scope & Limitations Footer */}
        <div className="comp-scope-footer">
          {graphVisibleCount !== undefined && (
            <div>
              Graph-visible: {graphVisibleCount} of {activeFiles.length} eligible changed files
            </div>
          )}
          {metrics.excludedCount > 0 && (
            <div>{metrics.excludedCount} excluded paths omitted for security</div>
          )}
        </div>
      </div>
    </aside>
  );
};
