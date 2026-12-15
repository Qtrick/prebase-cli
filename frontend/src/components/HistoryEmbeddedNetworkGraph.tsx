import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileCode,
  GitBranch,
  Maximize2,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import { NetworkCanvas } from '../graphs/network/NetworkCanvas';
import { FileNode, NetworkCamera } from '../types/graph';
import { ComparisonFileEntry } from '../types/temporal';
import { ArchitectureComparison as ArchitectureData } from '../types/architecture';
import {
  ActiveComparisonState,
  ComparisonStatusFilter,
  buildComparisonGraphModel,
} from '../utils/comparisonGraph';
import {
  architectureMatchesPair,
  buildArchitecturePresentation,
  canonicalComparisonSnapshots,
} from '../utils/architectureComparison';
import { HistoryCompareGraph } from './HistoryCompareGraph';

interface HistoryEmbeddedNetworkGraphProps {
  comparison: ActiveComparisonState;
  statusFilter: ComparisonStatusFilter;
  onChangeStatusFilter: (filter: ComparisonStatusFilter) => void;
  selectedEntry: ComparisonFileEntry | null;
  onInspectEntryInFiles: (entry: ComparisonFileEntry) => void;
  onSelectCommitHash?: (commitHash: string) => void;
  onOpenRevision?: (commitHash: string, label: string) => void;
  architectureData?: ArchitectureData | null;
  theme: 'dark' | 'light';
  isVisible: boolean;
}

export const HistoryEmbeddedNetworkGraph: React.FC<HistoryEmbeddedNetworkGraphProps> = ({
  comparison,
  statusFilter,
  onChangeStatusFilter,
  selectedEntry,
  onInspectEntryInFiles,
  onSelectCommitHash,
  onOpenRevision,
  architectureData = null,
  theme,
  isVisible,
}) => {
  const [selectedNode, setSelectedNode] = useState<FileNode | null>(null);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [resetTrigger, setResetTrigger] = useState(0);
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);
  const [showAncestry, setShowAncestry] = useState(false);

  const localCameraRef = useRef<{ repoId: string; camera: NetworkCamera } | null>(null);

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
    setShowAncestry(false);
    localCameraRef.current = null;
    setFitTrigger((c) => c + 1);
  }, [pairKey]);

  const model = useMemo(() => {
    try {
      return buildComparisonGraphModel(comparison, statusFilter);
    } catch {
      return null;
    }
  }, [comparison, statusFilter]);

  const matchingIds = useMemo(() => {
    if (!model) return null;
    return model.matchingIds;
  }, [model]);

  const architecturePresentation = useMemo(() => {
    if (!architectureData || !architectureMatchesPair(architectureData, comparison)) return null;
    const sides = canonicalComparisonSnapshots(comparison);
    return buildArchitecturePresentation(architectureData, sides.base, sides.target, 'files', null, true);
  }, [architectureData, comparison]);

  const comparisonUncertainEdges = useMemo(() => {
    if (!architecturePresentation) return undefined;
    const set = new Set<string>();
    for (const [edgeId, status] of architecturePresentation.edgeStatus.entries()) {
      if (status === 'removed' || status === 'changed') {
        set.add(edgeId);
      }
    }
    return set;
  }, [architecturePresentation]);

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

  const selectedNodeStatus = selectedNode && model ? model.nodeStatusMap.get(selectedNode.id) ?? 'unchanged' : null;
  const selectedNodeEntry = selectedNode && model ? model.entryByNodeId.get(selectedNode.id) ?? null : null;

  const activeSummary = isParentMode
    ? comparison.selectedCommit?.summary
    : comparison.result.summary;
  const excludedCount = activeSummary?.excluded_files_count ?? 0;

  return (
    <div className="history-embedded-graph-wrap" data-testid="history-embedded-network-graph">
      {/* Compact Graph Toolbar */}
      <div className="history-embedded-graph-toolbar">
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

      {/* Main Embedded Network Canvas Stage */}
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
        ) : (
          <NetworkCanvas
            snapshot={model.snapshot}
            selectedNodeId={selectedNode?.id ?? null}
            selectedEdgeId={null}
            onSelectNode={(node) => setSelectedNode(node)}
            onSelectEdge={() => {}}
            fitViewTrigger={fitTrigger}
            resetViewTrigger={resetTrigger}
            zoomInTrigger={zoomInTrigger}
            zoomOutTrigger={zoomOutTrigger}
            keepGraphCentered={true}
            isVisible={isVisible}
            theme={theme}
            hideInternalBreadcrumb={true}
            showNavigationTips={false}
            comparisonNodeStatuses={model.nodeStatusMap}
            comparisonFilterActive={statusFilter !== 'all'}
            comparisonMatchingIds={matchingIds}
            comparisonEdgeStatuses={architecturePresentation?.edgeStatus}
            comparisonUncertainEdges={comparisonUncertainEdges}
            persistedCameraRef={localCameraRef}
            debugKey="__prebaseHistoryCompareNetworkDebug"
          />
        )}

        {/* Concise Local Selection Card */}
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
                  <span className="mono">
                    {selectedNodeEntry.is_binary ? (
                      'Binary'
                    ) : (
                      <>
                        <span className="comp-add-text">+{selectedNodeEntry.additions ?? 0}</span>{' '}
                        <span className="comp-del-text">-{selectedNodeEntry.deletions ?? 0}</span>
                      </>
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
      </div>

      {/* Coverage / Effective Base Note */}
      <div className="history-embedded-graph-footer">
        <span className="history-graph-effective-note mono">
          {effectiveBase ? effectiveBase.slice(0, 7) : 'empty'} → {effectiveTarget.slice(0, 7)}
          {!isParentMode && effectiveBase && effectiveBase !== comparison.baseCommitId
            ? ` (ancestor of ${comparison.baseName})`
            : ''}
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
