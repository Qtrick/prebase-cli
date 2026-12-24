import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode,
  GitBranch,
  Layers,
  Maximize2,
  RotateCcw,
  Search,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { FileNode } from '../types/graph';
import { ComparisonFileEntry } from '../types/temporal';
import { ArchitectureComparison as ArchitectureData } from '../types/architecture';
import {
  ActiveComparisonState,
  ComparisonStatusFilter,
  buildComparisonGraphModel,
} from '../utils/comparisonGraph';
import {
  architectureMatchesPair,
  architectureQuery,
} from '../utils/architectureComparison';
import {
  Comparison2DAppearance,
  Comparison2DEdge,
  areaTitle,
  buildComparison2DLayout,
  formatLineStatsLabel,
} from '../utils/comparison2DLayout';
import { Comparison2DCanvas } from './Comparison2DCanvas';
import { HistoryCompareGraph } from './HistoryCompareGraph';

interface HistoryEmbeddedNetworkGraphProps {
  comparison: ActiveComparisonState;
  statusFilter: ComparisonStatusFilter;
  onChangeStatusFilter: (filter: ComparisonStatusFilter) => void;
  selectedEntry: ComparisonFileEntry | null;
  onInspectEntryInFiles: (entry: ComparisonFileEntry) => void;
  onInspectArchitecture?: () => void;
  onSelectCommitHash?: (commitHash: string) => void;
  onOpenRevision?: (commitHash: string, label: string) => void;
  architectureData?: ArchitectureData | null;
  onArchitectureLoaded?: (data: ArchitectureData | null) => void;
  theme: 'dark' | 'light';
  isVisible: boolean;
}

export const HistoryEmbeddedNetworkGraph: React.FC<HistoryEmbeddedNetworkGraphProps> = ({
  comparison,
  statusFilter,
  onChangeStatusFilter,
  selectedEntry,
  onInspectEntryInFiles,
  onInspectArchitecture,
  onSelectCommitHash,
  onOpenRevision,
  architectureData = null,
  onArchitectureLoaded,
  theme,
  isVisible,
}) => {
  const [selectedNode, setSelectedNode] = useState<FileNode | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<Comparison2DEdge | null>(null);
  const [appearance, setAppearance] = useState<Comparison2DAppearance>('compact');
  const [showLineChanges, setShowLineChanges] = useState(false);
  const [focusedAreaId, setFocusedAreaId] = useState<string | null>(null);
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [graphSearch, setGraphSearch] = useState('');
  const [fitTrigger, setFitTrigger] = useState(0);
  const [resetTrigger, setResetTrigger] = useState(0);
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);
  const [showAncestry, setShowAncestry] = useState(false);
  const [archLoading, setArchLoading] = useState(false);
  const [archError, setArchError] = useState<string | null>(null);
  const archFetchedKeyRef = useRef<string>('');

  const isParentMode =
    comparison.scopeKind === 'commit_parent' || Boolean(comparison.selectedCommit);
  const effectiveBase = isParentMode
    ? comparison.selectedCommit?.selected_parent_hash ?? null
    : comparison.result.effective_base_commit;
  const effectiveTarget = isParentMode
    ? comparison.selectedCommit?.commit_hash ?? comparison.targetCommitId
    : comparison.result.effective_target_commit;

  const pairKey = `${comparison.baseCommitId}:${comparison.targetCommitId}:${comparison.mode}:${comparison.selectedMergeBase ?? ''}:${comparison.selectedCommit?.selected_parent_index ?? 0}`;

  useEffect(() => {
    setSelectedNode(null);
    setSelectedEdge(null);
    setFocusedAreaId(null);
    setShowAncestry(false);
    setArchError(null);
    setResetTrigger((c) => c + 1);
  }, [pairKey]);

  const matchingArchData = useMemo(
    () =>
      architectureData && architectureMatchesPair(architectureData, comparison)
        ? architectureData
        : null,
    [architectureData, comparison]
  );

  // Lazy deduplicated architecture delta fetch when 2D graph is visible and delta not yet loaded
  const archQueryKey = useMemo(() => architectureQuery(comparison), [comparison]);
  useEffect(() => {
    if (!isVisible) return;
    if (matchingArchData) return;
    if (archFetchedKeyRef.current === archQueryKey) return;
    if (!onArchitectureLoaded) return;

    archFetchedKeyRef.current = archQueryKey;
    const ctrl = new AbortController();
    setArchLoading(true);
    setArchError(null);

    fetch(`/api/v1/git/compare/architecture?${archQueryKey}`, {
      credentials: 'same-origin',
      signal: ctrl.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            response.status === 422
              ? 'This comparison exceeds the local detail limit.'
              : 'Architecture delta unavailable'
          );
        }
        const data: ArchitectureData = await response.json();
        if (!architectureMatchesPair(data, comparison)) {
          throw new Error('Architecture delta belongs to a different revision pair.');
        }
        if (!Array.isArray(data.delta?.relationships) || !Array.isArray(data.delta?.files)) {
          throw new Error('Architecture delta returned an invalid response.');
        }
        if (!ctrl.signal.aborted) {
          onArchitectureLoaded(data);
          setArchLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) {
          if (archFetchedKeyRef.current === archQueryKey) {
            archFetchedKeyRef.current = '';
          }
          setArchLoading(false);
          return;
        }
        archFetchedKeyRef.current = '';
        setArchLoading(false);
        setArchError(err instanceof Error ? err.message : 'Architecture delta unavailable');
      });

    return () => {
      ctrl.abort();
    };
  }, [isVisible, matchingArchData, archQueryKey, comparison, onArchitectureLoaded]);

  const model = useMemo(() => {
    try {
      return buildComparisonGraphModel(comparison, statusFilter);
    } catch {
      return null;
    }
  }, [comparison, statusFilter]);

  const layout2D = useMemo(() => {
    if (!model) return null;
    return buildComparison2DLayout({
      model,
      architectureData: matchingArchData,
      appearance,
      focusedAreaId,
      showUnchanged,
      showLineChanges,
      selectedNodeId: selectedNode?.id ?? null,
      searchQuery: graphSearch,
    });
  }, [model, matchingArchData, appearance, focusedAreaId, showUnchanged, showLineChanges, selectedNode?.id, graphSearch]);

  // Sync highlight when user selects a file in Changed files and switches to Graph
  useEffect(() => {
    if (!selectedEntry || !model) return;
    const matchedNode = model.snapshot.nodes.find(
      (n) => n.relative_path === selectedEntry.path || n.relative_path === selectedEntry.old_path
    );
    if (matchedNode) {
      setSelectedNode(matchedNode);
    }
  }, [selectedEntry, model]);

  const selectedNodeStatus =
    selectedNode && model ? model.nodeStatusMap.get(selectedNode.id) ?? 'unchanged' : null;
  const selectedNodeEntry =
    selectedNode && model ? model.entryByNodeId.get(selectedNode.id) ?? null : null;

  const activeSummary = isParentMode
    ? comparison.selectedCommit?.summary
    : comparison.result.summary;
  const excludedCount = activeSummary?.excluded_files_count ?? 0;

  const selectedNodeStats = formatLineStatsLabel(selectedNodeEntry);

  return (
    <div
      className="history-embedded-graph-wrap"
      data-testid="history-embedded-network-graph"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && focusedAreaId !== null) {
          const target = e.target as HTMLElement | null;
          if (
            target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.isContentEditable)
          ) {
            return;
          }
          e.stopPropagation();
          setFocusedAreaId(null);
        }
      }}
    >
      {/* Compact Graph Toolbar */}
      <div className="history-embedded-graph-toolbar">
        <div className="history-graph-toolbar-row">
          <div className="history-graph-mode-switch" role="group" aria-label="Node appearance">
            <button
              type="button"
              className={`comp-filter-pill ${appearance === 'compact' ? 'active' : ''}`}
              aria-pressed={appearance === 'compact'}
              onClick={() => setAppearance('compact')}
            >
              Compact
            </button>
            <button
              type="button"
              className={`comp-filter-pill ${appearance === 'detailed' ? 'active' : ''}`}
              aria-pressed={appearance === 'detailed'}
              onClick={() => setAppearance('detailed')}
            >
              Detailed
            </button>
          </div>

          <div className="history-graph-legend" role="group" aria-label="Filter graph by file status">
            {(
              [
                ['all', 'All', ''],
                ['Added', `+${activeSummary?.added_files ?? 0}`, 'added'],
                ['Removed', `-${activeSummary?.removed_files ?? 0}`, 'removed'],
                [
                  'Modified',
                  `~${
                    (activeSummary?.modified_files ?? 0) +
                    (activeSummary?.mode_changed_files ?? 0) +
                    (activeSummary?.type_changed_files ?? 0)
                  }`,
                  'modified',
                ],
                ['Renamed', `→${activeSummary?.renamed_files ?? 0}`, 'renamed'],
              ] as const
            ).map(([val, label, cls]) => (
              <button
                key={val}
                type="button"
                className={`comp-filter-pill ${cls} ${statusFilter === val ? 'active' : ''}`}
                onClick={() => onChangeStatusFilter(val)}
                aria-pressed={statusFilter === val}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`comp-filter-pill ${showUnchanged ? 'active' : ''}`}
            aria-pressed={showUnchanged}
            onClick={() => setShowUnchanged((prev) => !prev)}
            title="Show unchanged context files"
          >
            <Eye size={11} aria-hidden="true" />
            <span>Context</span>
          </button>

          <label
            className="history-graph-line-toggle"
            title="Show additions and deletions above file nodes"
          >
            <input
              type="checkbox"
              checked={showLineChanges}
              onChange={(e) => setShowLineChanges(e.target.checked)}
              aria-label="Show additions and deletions above file nodes"
            />
            <span>Line changes</span>
          </label>
        </div>

        <div className="history-graph-toolbar-row">
          <div className="history-graph-search-wrap">
            <Search size={11} className="rev-select-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="history-graph-search-input"
              placeholder="Filter nodes…"
              aria-label="Filter graph nodes"
              value={graphSearch}
              onChange={(e) => setGraphSearch(e.target.value)}
            />
          </div>

          <div className="history-graph-controls">
            <button
              type="button"
              className="comparison-action-btn"
              onClick={() => setZoomInTrigger((c) => c + 1)}
              title="Zoom in"
              aria-label="Zoom in graph"
            >
              <ZoomIn size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="comparison-action-btn"
              onClick={() => setZoomOutTrigger((c) => c + 1)}
              title="Zoom out"
              aria-label="Zoom out graph"
            >
              <ZoomOut size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="comparison-action-btn"
              onClick={() => setFitTrigger((c) => c + 1)}
              title="Fit graph to pane"
              aria-label="Fit graph to pane"
            >
              <Maximize2 size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="comparison-action-btn"
              onClick={() => setResetTrigger((c) => c + 1)}
              title="Reset graph camera"
              aria-label="Reset graph camera"
            >
              <RotateCcw size={12} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Area Breadcrumb & Keyboard Area Navigator */}
        {layout2D && layout2D.allAreas.length > 0 && (
          <nav className="history-graph-area-nav" aria-label="Comparison graph areas">
            {focusedAreaId ? (
              <div className="history-graph-breadcrumb">
                <button
                  type="button"
                  className="comparison-action-btn"
                  onClick={() => setFocusedAreaId(null)}
                  aria-label="Back to all areas"
                >
                  <ArrowLeft size={12} aria-hidden="true" />
                  <span>All areas</span>
                </button>
                <span className="history-graph-breadcrumb-sep" aria-hidden="true">/</span>
                <span className="history-graph-breadcrumb-current mono" title={focusedAreaId}>
                  {areaTitle(focusedAreaId)}
                </span>
              </div>
            ) : (
              <div className="history-graph-area-chips">
                {layout2D.allAreas.map((area) => (
                  <button
                    key={area.areaId}
                    type="button"
                    className="history-graph-area-chip"
                    onClick={() => {
                      setSelectedNode(null);
                      setSelectedEdge(null);
                      setFocusedAreaId(area.areaId);
                    }}
                    title={`Focus ${area.areaId} (${area.changedCount} changed of ${area.totalCount})`}
                  >
                    <span>{area.title}</span>
                    <span className="mono">{area.changedCount}</span>
                  </button>
                ))}
              </div>
            )}
          </nav>
        )}
      </div>

      {/* Main Graph Stage (2D) */}
      <div className="history-embedded-graph-stage">
        {!model || model.snapshot.nodes.length === 0 ? (
          <div className="history-embedded-graph-empty" role="status">
            <GitBranch size={20} aria-hidden="true" />
            <p>
              {model
                ? 'No file nodes in this comparison snapshot.'
                : 'Graph snapshot unavailable for one or both revisions.'}
            </p>
            {excludedCount > 0 && (
              <p className="history-omission-note">{excludedCount} excluded file(s) omitted.</p>
            )}
          </div>
        ) : layout2D && layout2D.areas.length === 0 && layout2D.nodes.length === 0 ? (
          <div className="history-embedded-graph-empty" role="status">
            <GitBranch size={20} aria-hidden="true" />
            <p>No changed files match the active filter.</p>
            {layout2D.counts.hiddenUnchanged > 0 && !showUnchanged && (
              <button
                type="button"
                className="comparison-action-btn"
                onClick={() => setShowUnchanged(true)}
              >
                Show {layout2D.counts.hiddenUnchanged} unchanged file(s)
              </button>
            )}
          </div>
        ) : (
          layout2D && (
            <Comparison2DCanvas
              layout={layout2D}
              revisionKey={pairKey}
              showLineChanges={showLineChanges}
              selectedNodeId={selectedNode?.id ?? null}
              selectedEdgeId={selectedEdge?.id ?? null}
              onSelectNode={(n) => {
                setSelectedEdge(null);
                setSelectedNode(n ? n.node : null);
              }}
              onSelectEdge={(edge) => {
                setSelectedNode(null);
                setSelectedEdge(edge);
              }}
              onFocusArea={(areaId) => {
                setSelectedNode(null);
                setSelectedEdge(null);
                setFocusedAreaId(areaId);
              }}
              fitViewTrigger={fitTrigger}
              resetViewTrigger={resetTrigger}
              zoomInTrigger={zoomInTrigger}
              zoomOutTrigger={zoomOutTrigger}
              theme={theme}
              isVisible={isVisible}
            />
          )
        )}

        {/* Concise Local File Selection Card */}
        {selectedNode && (
          <div className="history-graph-selection-card" role="region" aria-label="Selected graph file">
            <div className="history-graph-selection-head">
              <span className={`comp-status-badge ${(selectedNodeStatus ?? 'unchanged').toLowerCase()}`}>
                {selectedNodeStatus ?? 'Unchanged'}
              </span>
              <span className="history-graph-selection-path mono" title={selectedNode.relative_path}>
                {selectedNode.relative_path}
              </span>
              <button
                type="button"
                className="history-graph-selection-close"
                onClick={() => setSelectedNode(null)}
                aria-label="Close file selection"
              >
                ×
              </button>
            </div>
            <div className="history-graph-selection-meta">
              {selectedNodeEntry ? (
                <>
                  <span className="mono" title={selectedNodeStats.kind === 'unavailable' ? 'Line counts unavailable' : undefined}>
                    {selectedNodeStats.kind === 'binary' ? (
                      'Binary'
                    ) : selectedNodeStats.kind === 'counts' ? (
                      <>
                        <span className="comp-add-text">+{selectedNodeStats.additions}</span>{' '}
                        <span className="comp-del-text">−{selectedNodeStats.deletions}</span>
                      </>
                    ) : (
                      '—'
                    )}
                  </span>
                  <button
                    type="button"
                    className="comparison-action-btn"
                    onClick={() => onInspectEntryInFiles(selectedNodeEntry)}
                  >
                    <FileCode size={12} aria-hidden="true" />
                    <span>View diff</span>
                  </button>
                </>
              ) : (
                <span className="history-graph-unchanged-note">
                  Unchanged between effective Base ({effectiveBase ? effectiveBase.slice(0, 7) : 'empty'}) and Target ({effectiveTarget.slice(0, 7)}).
                </span>
              )}
            </div>
          </div>
        )}

        {/* Concise Local Edge Selection Card */}
        {selectedEdge && (
          <div className="history-graph-selection-card" role="region" aria-label="Selected graph relationship">
            <div className="history-graph-selection-head">
              <span className={`comp-status-badge ${selectedEdge.status}`}>
                {selectedEdge.status}
              </span>
              <span className="history-graph-selection-path mono" title={selectedEdge.label}>
                {selectedEdge.label}
              </span>
              <button
                type="button"
                className="history-graph-selection-close"
                onClick={() => setSelectedEdge(null)}
                aria-label="Close relationship selection"
              >
                ×
              </button>
            </div>
            <div className="history-graph-selection-meta">
              <span>
                {selectedEdge.uncertain
                  ? 'Uncertain static delta (absent static edge does not prove runtime removal)'
                  : selectedEdge.status === 'context'
                    ? 'Target snapshot dependency (canonical edge delta not loaded)'
                    : `Canonical ${selectedEdge.status} dependency`}
              </span>
              {onInspectArchitecture && (
                <button
                  type="button"
                  className="comparison-action-btn"
                  onClick={onInspectArchitecture}
                >
                  <Layers size={12} aria-hidden="true" />
                  <span>Architecture</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Coverage / Effective Base Footer */}
      <div className="history-embedded-graph-footer">
        <span className="history-graph-effective-note mono">
          {effectiveBase ? effectiveBase.slice(0, 7) : 'empty'} → {effectiveTarget.slice(0, 7)}
          {layout2D
            ? appearance === 'compact'
              ? ` · ${layout2D.areas.length} areas · ${layout2D.counts.matchingNodes} files (Compact)${layout2D.counts.hiddenUnchanged > 0 ? ` (${layout2D.counts.hiddenUnchanged} unchanged hidden)` : ''}`
              : ` · ${layout2D.counts.visibleNodes} files shown${layout2D.counts.hiddenUnchanged > 0 ? ` (${layout2D.counts.hiddenUnchanged} unchanged hidden)` : ''}${layout2D.counts.omittedNodes > 0 ? ` (${layout2D.counts.omittedNodes} omitted)` : ''}`
            : ''}
          {archLoading ? ' · loading edge deltas…' : ''}
          {archError ? ' · file changes only' : !archLoading && layout2D && !layout2D.counts.edgeDeltaAvailable ? ' · target dependency context' : ''}
          {excludedCount > 0 ? ` · ${excludedCount} excluded` : ''}
        </span>

        <button
          type="button"
          className="history-ancestry-disclosure-btn"
          aria-expanded={showAncestry}
          onClick={() => setShowAncestry((prev) => !prev)}
        >
          {showAncestry ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          <span>Commit ancestry</span>
        </button>
      </div>

      {/* Secondary Lazy Commit Ancestry Disclosure */}
      {showAncestry && (
        <div className="history-ancestry-disclosure-body">
          <HistoryCompareGraph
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
            onSelectCommitHash={onSelectCommitHash}
            onOpenRevision={onOpenRevision}
          />
        </div>
      )}
    </div>
  );
};
