import React, { useEffect, useState, useRef, useMemo } from 'react';
import {
  CochangeAssociation,
  CycleGroup,
  DependencyEdge,
  DependencyPathResult,
  FileImpactAnalysis,
  FileInspection,
  FileNode,
  GraphSnapshot,
  HistoricalAssociationResponse,
  RelatedChecksResponse,
  RelationshipScope,
} from '../types/graph';
import { api } from '../transport/api';
import { getFileTypeColor, getAreaColor, ENTRY_NODE_COLOR } from '../graphs/network/fileTypeColors';
import {
  deriveRepositoryStructure,
  getAreaIdForPath,
  AreaEdge,
  AreaEdgeContributingFilePair,
} from '../utils/repositoryAreas';
import { computeAreaMonograms } from '../utils/monogramDisambiguation';
import {
  formatDeclaredCategory,
  formatInterfaceCategory,
  formatOperationalCategory,
  isTypeOnlyEdge,
  summarizeEdgesSemantics,
} from '../utils/graphPresentation';
import { useCopyFeedback } from '../utils/clipboard';
import { PathExplorer } from './PathExplorer';
import { CycleGroupInspector } from './CycleGroupInspector';
import { AiTaskPanel } from '../components/AiTaskPanel';
import { useAiAskAbout } from '../components/AiTaskSession';
import { AiContextSelector } from '../types/ai';
import {
  buildDefaultQuestionForRef,
  makeAreaConnectionRef,
  makeAreaRef,
  makeAreaSetRef,
  makeDependencyEdgeRef,
  makeFileRef,
} from '../utils/graphContextRefs';
import { formatArgvCliCommand, formatCochangeCliCommand } from '../utils/cliCommand';
import {
  X,
  ArrowRight,
  FileCode,
  Code2,
  Layers,
  MessageSquare,
  ExternalLink,
  Clock,
  LocateFixed,
  Compass,
  Copy,
  Check,
  Folder,
  Info,
  ChevronRight,
  ArrowLeft,
  ArrowUpRight,
  ArrowDownLeft,
  Repeat,
  CheckCircle2,
  Route,
  ChevronDown,
  ChevronUp,
  Plus,
} from 'lucide-react';

export function describeCochangeCompleteness(data: HistoricalAssociationResponse): {
  isPartial: boolean;
  notice: string | null;
  emptyMessage: string;
} {
  const completeness = data.sample.result_completeness;
  const minSupport = data.query.min_support;
  const limitationsText = data.limitations.join(' ').trim();

  if (completeness === 'partial_truncated') {
    return {
      isPartial: true,
      notice: limitationsText
        ? `Partial result (work or scan budget reached): ${limitationsText}`
        : 'Partial result: history scan or pair budget was reached before finishing the commit window.',
      emptyMessage: `No co-changed files met min support (${minSupport}) in the analyzed portion (incomplete sample — additional history or narrower scope may be needed).`,
    };
  }
  if (completeness === 'partial_shallow') {
    return {
      isPartial: true,
      notice: limitationsText || 'Partial result: shallow Git history limits historical coverage.',
      emptyMessage: `No co-changed files met min support (${minSupport}) in the available shallow commits.`,
    };
  }
  if (completeness === 'partial_unresolved_lineage') {
    return {
      isPartial: true,
      notice: limitationsText || 'Partial result: some file renames or historical lineages could not be resolved.',
      emptyMessage: `No co-changed files met min support (${minSupport}) across resolved commits in the analyzed portion.`,
    };
  }
  if (completeness === 'unavailable') {
    return {
      isPartial: true,
      notice: limitationsText || 'Git history is unavailable for this revision.',
      emptyMessage: 'Git history is unavailable for this revision.',
    };
  }

  let emptyMessage = `No co-changed files met min support (${minSupport}) in this sampled window.`;
  if (data.status === 'insufficient_history') {
    emptyMessage = 'Insufficient local history to establish repeated co-change patterns.';
  } else if (data.status === 'not_committed') {
    emptyMessage = 'File is not yet present in committed Git history.';
  }

  const notice =
    data.associations.length > 0 && data.result_truncated
      ? `Showing top ${data.returned} of ${data.total_matching} matching pairs (display limit ${data.query.limit}).`
      : null;

  return {
    isPartial: false,
    notice,
    emptyMessage,
  };
}

interface InspectorProps {
  selectedNode: FileNode | null;
  selectedEdge: DependencyEdge | null;
  selectedAreaId?: string | null;
  selectedAreaIds?: string[];
  onSelectArea?: (areaId: string | null) => void;
  onToggleArea?: (areaId: string) => void;
  onClearAreas?: () => void;
  selectedAreaEdge?: AreaEdge | null;
  onSelectAreaEdge?: (edge: AreaEdge | null) => void;
  selectedCycleGroup?: CycleGroup | null;
  onSelectCycleGroup?: (cg: CycleGroup | null) => void;
  isPathExplorerOpen?: boolean;
  onTogglePathExplorer?: (open: boolean) => void;
  pathExplorerSourceNode?: FileNode | null;
  activeDependencyPath?: DependencyPathResult | null;
  onActivePathChange?: (result: DependencyPathResult | null) => void;
  onOpenPathExplorer?: (node: FileNode) => void;
  pathOutOfScopeIn2D?: boolean;
  onRevealPathIn2D?: () => void;
  snapshot: GraphSnapshot | null;
  onSelectNode: (node: FileNode) => void;
  onClose?: () => void;
  onViewFileHistory?: (filePath: string) => void;
  onRevealNode?: (nodeId: string) => void;
  networkViewMode?: '3d' | '2d';
  focusNodeId?: string | null;
  onExplore2D?: (node: FileNode) => void;
  onRefocus2D?: (nodeId: string) => void;
  onSwitchTo3D?: () => void;
  theme?: 'dark' | 'light';
  activeRev?: string | null;
  workingTreeRevision?: number;
  surfaceActive?: boolean;
  aiReady?: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    repoId?: string;
  } | null;
  onOpenAiSettings?: () => void;
  relationshipArrangement?: 'network' | 'dense';
  relationshipNetworkPreset?: 'balanced' | 'directional' | 'spread';
  onSelectRelationshipNetworkPreset?: (preset: 'balanced' | 'directional' | 'spread') => void;
  relationshipScope?: RelationshipScope;
  onResetRelationshipNetworkLayout?: () => void;
  onViewCommitInHistory?: (commitSha: string) => void;
  onSwitchTo2D?: () => void;
}

export function getNodeRelationshipSentence(
  node: Pick<FileNode, 'direct_dependency_count' | 'direct_dependent_count' | 'analysis_status'> | null
): string {
  if (!node) return '';
  const depCount = node.direct_dependency_count ?? 0;
  const dependentCount = node.direct_dependent_count ?? 0;
  const isUnsupported = node.analysis_status === 'Unsupported';
  const isFailed = node.analysis_status === 'Failed';

  if (isUnsupported) {
    return 'PreBase discovered this file but does not currently analyze its internal dependencies.';
  }
  if (isFailed) {
    return "PreBase encountered an error while parsing this file's imports.";
  }
  if (depCount === 0 && dependentCount === 0) {
    return 'This file has no direct internal dependencies or dependents in this repository.';
  }
  if (depCount > 0 && dependentCount === 0) {
    return `This file uses ${depCount} internal file${depCount > 1 ? 's' : ''}, and is not directly imported by any other indexed files.`;
  }
  if (depCount === 0 && dependentCount > 0) {
    return `This file is directly used by ${dependentCount} other file${dependentCount > 1 ? 's' : ''}, and imports no other indexed files.`;
  }
  return `This file uses ${depCount} internal file${depCount > 1 ? 's' : ''} and is used by ${dependentCount} other file${dependentCount > 1 ? 's' : ''}.`;
}

export function getEdgeRelationshipSentence(edge: DependencyEdge): string {
  const isTypeOnly = isTypeOnlyEdge(edge);
  const summary = summarizeEdgesSemantics([edge]);
  if (summary.category === 'mixed') {
    return `"${edge.source_file_id}" has mixed source relationships (${summary.totalOccurrences} references) to "${edge.target_file_id}".`;
  }
  if (edge.relationship_kind === 'Export') {
    return `"${edge.source_file_id}" re-exports from "${edge.target_file_id}".`;
  }
  if (edge.relationship_kind === 'DynamicImport') {
    return `"${edge.source_file_id}" dynamically imports "${edge.target_file_id}".`;
  }
  if (isTypeOnly) {
    return `"${edge.source_file_id}" imports type definitions from "${edge.target_file_id}".`;
  }
  return `"${edge.source_file_id}" directly imports from "${edge.target_file_id}".`;
}

export const Inspector: React.FC<InspectorProps> = ({
  selectedNode,
  selectedEdge,
  selectedAreaId = null,
  selectedAreaIds = [],
  onSelectArea,
  onToggleArea,
  onClearAreas,
  selectedAreaEdge,
  onSelectAreaEdge,
  selectedCycleGroup = null,
  onSelectCycleGroup,
  isPathExplorerOpen = false,
  onTogglePathExplorer,
  pathExplorerSourceNode = null,
  activeDependencyPath: _activeDependencyPath = null,
  onActivePathChange,
  onOpenPathExplorer,
  pathOutOfScopeIn2D = false,
  onRevealPathIn2D,
  snapshot,
  onSelectNode,
  onViewFileHistory,
  onRevealNode,
  networkViewMode = '3d',
  focusNodeId = null,
  onExplore2D,
  onRefocus2D,
  onSwitchTo3D,
  theme = 'dark',
  activeRev = null,
  workingTreeRevision,
  surfaceActive = true,
  aiReady = null,
  onOpenAiSettings = () => {},
  relationshipArrangement = 'network',
  relationshipNetworkPreset = 'balanced',
  onSelectRelationshipNetworkPreset,
  relationshipScope = 'source',
  onResetRelationshipNetworkLayout,
  onViewCommitInHistory,
  onSwitchTo2D,
}) => {
  const [areaFileQuery, setAreaFileQuery] = useState('');
  const [inspection, setInspection] = useState<FileInspection | null>(null);
  const contextAskAbout = useAiAskAbout();
  const [loading, setLoading] = useState(false);
  const [sourcePreview, setSourcePreview] = useState<string | null>(null);
  const [impactAnalysis, setImpactAnalysis] = useState<FileImpactAnalysis | null>(null);
  const [relatedChecks, setRelatedChecks] = useState<RelatedChecksResponse | null>(null);
  const [relatedChecksLoading, setRelatedChecksLoading] = useState(false);
  const [copiedCheckCmdIdx, setCopiedCheckCmdIdx] = useState<number | null>(null);
  const [cochangeData, setCochangeData] = useState<HistoricalAssociationResponse | null>(null);
  const [cochangeLoading, setCochangeLoading] = useState(false);
  const [cochangeError, setCochangeError] = useState<string | null>(null);
  const [selectedCochangePair, setSelectedCochangePair] = useState<CochangeAssociation | null>(null);
  const [copiedCochangeCli, setCopiedCochangeCli] = useState(false);
  const cochangeAbortRef = useRef<AbortController | null>(null);

  const renderNetworkLayoutPresetSection = () => {
    const hasValidFocus = Boolean(focusNodeId || (selectedAreaIds && selectedAreaIds.length === 1) || selectedAreaId);
    if (networkViewMode !== '2d' || relationshipArrangement !== 'network' || !hasValidFocus) {
      return null;
    }
    const presets: Array<{ id: 'balanced' | 'directional' | 'spread'; label: string; hint: string }> = [
      { id: 'balanced', label: 'Balanced', hint: 'Even radial distribution around focus' },
      { id: 'directional', label: 'Directional', hint: 'Dependents left, dependencies right' },
      { id: 'spread', label: 'Spread out', hint: 'Wider spacing for dense hubs' },
    ];
    return (
      <section className="network-layout-preset-card" aria-label="Network layout presets">
        <div className="network-layout-preset-head">
          <span className="network-layout-preset-title">Network layout</span>
          {onResetRelationshipNetworkLayout && (
            <button
              type="button"
              className="network-preset-reset-btn"
              onClick={onResetRelationshipNetworkLayout}
              title="Reset network node positions to original layout"
            >
              Reset layout
            </button>
          )}
        </div>
        <div className="network-preset-grid" role="radiogroup" aria-label="Network layout distribution">
          {presets.map((p) => {
            const active = relationshipNetworkPreset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`network-preset-btn ${active ? 'active' : ''}`}
                onClick={() => onSelectRelationshipNetworkPreset?.(p.id)}
                title={p.hint}
              >
                {p.label}
              </button>
            );
          })}
        </div>
      </section>
    );
  };
  const [impactLoading, setImpactLoading] = useState(false);
  const [showAllImpact, setShowAllImpact] = useState<boolean>(false);
  const [showAllDeps, setShowAllDeps] = useState<boolean>(false);
  const [showAllDependents, setShowAllDependents] = useState<boolean>(false);
  const [isImpactExpanded, setIsImpactExpanded] = useState<boolean>(true);
  const { copied: copiedPath, copy: copyPath } = useCopyFeedback();
  const { copied: copiedCode, copy: copyCode } = useCopyFeedback();
  const [internalFocusedAreaEdge, setInternalFocusedAreaEdge] = useState<AreaEdge | null>(null);
  const focusedAreaEdge = selectedAreaEdge !== undefined ? selectedAreaEdge : internalFocusedAreaEdge;
  const setFocusedAreaEdge = (edge: AreaEdge | null) => {
    setInternalFocusedAreaEdge(edge);
    onSelectAreaEdge?.(edge);
  };

  const requestTokenRef = useRef(0);

  // Clear focused area edge when area changes or selection clears
  useEffect(() => {
    if (selectedAreaEdge === undefined) {
      setInternalFocusedAreaEdge(null);
    }
  }, [selectedAreaId, selectedAreaEdge]);

  const handleCopyPath = (path: string) => {
    void copyPath(path);
  };

  const handleCopyCode = (code: string) => {
    void copyCode(code);
  };

  // Compute structured repository areas and beginner suggestions
  const repoStructure = useMemo(() => {
    if (!snapshot) return null;
    return deriveRepositoryStructure(snapshot.nodes, snapshot.edges);
  }, [snapshot]);

  const areaMonograms = useMemo(() => {
    return computeAreaMonograms(repoStructure?.areas || []);
  }, [repoStructure?.areas]);

  useEffect(() => {
    if (selectedNode) {
      const currentToken = ++requestTokenRef.current;
      const abortController = new AbortController();

      // Immediately clear prior file's inspection and source preview to eliminate stale rendering races
      setInspection(null);
      setSourcePreview(null);
      setImpactAnalysis(null);
      setRelatedChecks(null);
      setCopiedCheckCmdIdx(null);
      cochangeAbortRef.current?.abort();
      setCochangeData(null);
      setCochangeLoading(false);
      setCochangeError(null);
      setSelectedCochangePair(null);
      setCopiedCochangeCli(false);
      setShowAllImpact(false);
      setShowAllDeps(false);
      setShowAllDependents(false);
      setLoading(true);
      setImpactLoading(true);
      setRelatedChecksLoading(true);

      api
        .inspectFile(selectedNode.id, abortController.signal, activeRev)
        .then((res) => {
          if (currentToken !== requestTokenRef.current) return;
          setInspection(res);
          setLoading(false);
        })
        .catch((err) => {
          if (err.name === 'AbortError') return;
          if (currentToken !== requestTokenRef.current) return;
          setInspection(null);
          setLoading(false);
        });

      // Fetch first 30 lines preview for grounded context
      api
        .getSource(selectedNode.relative_path, abortController.signal, activeRev)
        .then((res) => {
          if (currentToken !== requestTokenRef.current) return;
          setSourcePreview(res.content);
        })
        .catch(() => {
          if (currentToken !== requestTokenRef.current) return;
          setSourcePreview(null);
        });

      // Fetch downstream impact analysis
      api
        .getImpact(selectedNode.id, 5, abortController.signal, activeRev)
        .then((res) => {
          if (currentToken !== requestTokenRef.current) return;
          setImpactAnalysis(res);
          setImpactLoading(false);
        })
        .catch(() => {
          if (currentToken !== requestTokenRef.current) return;
          setImpactAnalysis(null);
          setImpactLoading(false);
        });

      // Fetch related checks (direct tests, transitive possible impact, workflow invocations, suggested commands)
      api
        .getRelatedChecks(selectedNode.id, 2, 25, abortController.signal, activeRev)
        .then((res) => {
          if (currentToken !== requestTokenRef.current) return;
          setRelatedChecks(res);
          setRelatedChecksLoading(false);
        })
        .catch((err) => {
          if (err?.name === 'AbortError') return;
          if (currentToken !== requestTokenRef.current) return;
          setRelatedChecks(null);
          setRelatedChecksLoading(false);
        });

      return () => {
        abortController.abort();
        cochangeAbortRef.current?.abort();
      };
    } else {
      requestTokenRef.current++;
      cochangeAbortRef.current?.abort();
      setInspection(null);
      setSourcePreview(null);
      setImpactAnalysis(null);
      setRelatedChecks(null);
      setCochangeData(null);
      setCochangeLoading(false);
      setCochangeError(null);
      setSelectedCochangePair(null);
      setLoading(false);
      setImpactLoading(false);
      setRelatedChecksLoading(false);
    }
  }, [selectedNode, activeRev]);

  // 0A. DEPENDENCY PATH EXPLORER
  if (isPathExplorerOpen) {
    return (
      <aside className="inspector-panel">
        <PathExplorer
          initialSourceNode={pathExplorerSourceNode || selectedNode}
          snapshot={snapshot}
          relationshipScope={relationshipScope}
          onSelectNode={onSelectNode}
          onClose={() => onTogglePathExplorer?.(false)}
          onActivePathChange={onActivePathChange}
          onSwitchTo3D={onSwitchTo3D}
          onExplore2D={onExplore2D}
          pathOutOfScopeIn2D={pathOutOfScopeIn2D}
          onRevealPathIn2D={onRevealPathIn2D}
          activeRev={activeRev}
          aiContext={
            activeRev
              ? { kind: 'committed', commit_id: activeRev }
              : { kind: 'working_tree', published_revision: snapshot?.revision ?? 0 }
          }
          aiReady={aiReady}
          onOpenAiSettings={onOpenAiSettings}
        />
      </aside>
    );
  }

  // 0B. CIRCULAR DEPENDENCY GROUP INSPECTOR
  if (selectedCycleGroup) {
    return (
      <aside className="inspector-panel">
        <CycleGroupInspector
          cycleGroup={selectedCycleGroup}
          snapshot={snapshot}
          onSelectNode={onSelectNode}
          onClose={() => onSelectCycleGroup?.(null)}
          onClearFocus={() => onSelectCycleGroup?.(null)}
        />
      </aside>
    );
  }

  // 1A. DETAILED INTER-AREA RELATIONSHIP VIEW
  if (!selectedNode && !selectedEdge && focusedAreaEdge) {
    const srcArea = repoStructure?.areaMap.get(focusedAreaEdge.sourceAreaId);
    const tgtArea = repoStructure?.areaMap.get(focusedAreaEdge.targetAreaId);
    const isOutgoing = selectedAreaId ? focusedAreaEdge.sourceAreaId === selectedAreaId : true;

    return (
      <aside className="inspector-panel">
        <div className="inspector-header">
          <div className="node-title-group">
            <Layers size={16} color="#38bdf8" />
            <h3 className="file-name">Area Connection</h3>
          </div>
          <div className="header-action-group">
            <button
              className="close-btn"
              onClick={() => {
                const returnAreaId = isOutgoing ? focusedAreaEdge.sourceAreaId : focusedAreaEdge.targetAreaId;
                onSelectArea?.(returnAreaId);
                setFocusedAreaEdge(null);
              }}
              title="Return to area overview"
              aria-label="Return to area overview"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div key={focusedAreaEdge.id} className="inspector-content animate-reveal">
          <button
            type="button"
            className="area-back-btn"
            onClick={() => {
              const returnAreaId = isOutgoing ? focusedAreaEdge.sourceAreaId : focusedAreaEdge.targetAreaId;
              onSelectArea?.(returnAreaId);
              setFocusedAreaEdge(null);
            }}
          >
            <ArrowLeft size={13} style={{ marginRight: '4px' }} />
            Back to area ({isOutgoing ? srcArea?.name : tgtArea?.name})
          </button>

          <div className="area-summary-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' }}>
              <span className="mono" style={{ fontSize: '12px', fontWeight: 600, color: 'var(--accent-sky)' }}>
                {srcArea?.name || focusedAreaEdge.sourceAreaId}
              </span>
              <ArrowRight size={14} color="#2dd4bf" />
              <span className="mono" style={{ fontSize: '12px', fontWeight: 600, color: 'var(--accent-sky)' }}>
                {tgtArea?.name || focusedAreaEdge.targetAreaId}
              </span>
            </div>
            <p className="area-summary-desc">{focusedAreaEdge.summarySentence}</p>
          </div>

          <div className="stats-grid">
            <div className="stat-card">
              <span className="stat-label">Source Files</span>
              <span className="stat-value">{focusedAreaEdge.sourceFilesCount}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Target Files</span>
              <span className="stat-value">{focusedAreaEdge.targetFilesCount}</span>
            </div>
          </div>

          {aiReady?.enabled && contextAskAbout && (
            <div className="ai-task-panel">
              <div className="ai-task-bar">
                <button
                  type="button"
                  className="ai-secondary-btn ai-ask-btn"
                  onClick={() => {
                    const srcMemberPaths = (snapshot?.nodes ?? [])
                      .filter((n) => getAreaIdForPath(n.relative_path) === focusedAreaEdge.sourceAreaId)
                      .map((n) => n.relative_path)
                      .slice(0, 100);
                    const tgtMemberPaths = (snapshot?.nodes ?? [])
                      .filter((n) => getAreaIdForPath(n.relative_path) === focusedAreaEdge.targetAreaId)
                      .map((n) => n.relative_path)
                      .slice(0, 100);
                    const ref = makeAreaConnectionRef(
                      focusedAreaEdge.sourceAreaId,
                      focusedAreaEdge.targetAreaId,
                      srcMemberPaths,
                      tgtMemberPaths
                    );
                    contextAskAbout(buildDefaultQuestionForRef(ref), [], [ref]);
                  }}
                >
                  <MessageSquare size={12} />
                  <span>Ask about this</span>
                </button>
              </div>
            </div>
          )}

          <div className="relations-section" style={{ marginTop: '10px' }}>
            <div className="section-title">
              <Layers size={14} />
              <h4>Contributing Dependencies ({focusedAreaEdge.contributingFilePairs.length})</h4>
            </div>
            <ul className="relation-list">
              {focusedAreaEdge.contributingFilePairs.map((pair: AreaEdgeContributingFilePair, idx: number) => {
                const srcNode = snapshot?.nodes.find((n) => n.id === pair.sourceFileId);
                const tgtNode = snapshot?.nodes.find((n) => n.id === pair.targetFileId);
                return (
                  <li key={idx} className="area-relation-pair-card">
                    <div className="pair-endpoints">
                      <button
                        type="button"
                        className="pair-endpoint-btn"
                        onClick={() => srcNode && onSelectNode(srcNode)}
                        title={`Inspect source: ${pair.sourceFileId}`}
                      >
                        <FileCode size={12} color="#38bdf8" />
                        <span className="mono">{srcNode?.filename || pair.sourceFileId}</span>
                      </button>
                      <ArrowRight size={12} color="#94a3b8" />
                      <button
                        type="button"
                        className="pair-endpoint-btn"
                        onClick={() => tgtNode && onSelectNode(tgtNode)}
                        title={`Inspect target: ${pair.targetFileId}`}
                      >
                        <FileCode size={12} color="#a78bfa" />
                        <span className="mono">{tgtNode?.filename || pair.targetFileId}</span>
                      </button>
                    </div>
                    {pair.evidenceSpecifier && (
                      <div className="pair-evidence mono">
                        "{pair.evidenceSpecifier}" {pair.line ? `line ${pair.line}` : ''}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </aside>
    );
  }

  // 1C. MULTI-AREA COMPARISON VIEW (when multiple architectural areas are selected)
  if (!selectedNode && !selectedEdge && selectedAreaIds && selectedAreaIds.length > 1) {
    const selectedAreas = selectedAreaIds
      .map((id) => repoStructure?.areaMap.get(id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
    const selectedAreaSet = new Set(selectedAreaIds);

    // Cross-area edges strictly between the selected areas
    const crossAreaEdges = (repoStructure?.areaEdges || []).filter(
      (e) => selectedAreaSet.has(e.sourceAreaId) && selectedAreaSet.has(e.targetAreaId)
    );

    const totalFiles = selectedAreas.reduce((sum, a) => sum + a.fileCount, 0);
    const totalInternalEdges = selectedAreas.reduce((sum, a) => sum + a.internalConnections, 0);
    const totalCrossEdges = crossAreaEdges.reduce((sum, e) => sum + e.edgeCount, 0);

    return (
      <aside className="inspector-panel">
        <div className="inspector-header">
          <div className="node-title-group">
            <Layers size={16} color="#38bdf8" />
            <h3 className="file-name">Area Comparison ({selectedAreaIds.length})</h3>
          </div>
          <div className="header-action-group">
            <button
              className="close-btn"
              onClick={() => onClearAreas?.()}
              title="Clear area selection"
              aria-label="Close comparison view"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="inspector-content animate-reveal">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span className="text-xs text-muted">Selected Areas</span>
            <button
              type="button"
              className="btn-text text-xs"
              onClick={() => onClearAreas?.()}
              style={{ color: '#ef4444', cursor: 'pointer', background: 'none', border: 'none', padding: 0 }}
            >
              Clear all
            </button>
          </div>

          <div className="multi-area-chips">
            {selectedAreas.map((area) => (
              <span key={area.id} className="multi-area-chip">
                <span>{area.name}</span>
                <button
                  type="button"
                  className="multi-area-chip-remove"
                  onClick={() => onToggleArea?.(area.id)}
                  title={`Remove ${area.name}`}
                  aria-label={`Remove ${area.name}`}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>

          <div className="stats-grid" style={{ marginTop: '12px' }}>
            <div className="stat-card">
              <span className="stat-label">Combined Files</span>
              <span className="stat-value">{totalFiles}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Cross-Connections</span>
              <span className="stat-value">{totalCrossEdges}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Intra-Area Edges</span>
              <span className="stat-value">{totalInternalEdges}</span>
            </div>
          </div>

          {aiReady?.enabled && contextAskAbout && (
            <div className="ai-task-panel">
              <div className="ai-task-bar">
                <button
                  type="button"
                  className="ai-secondary-btn ai-ask-btn"
                  onClick={() => {
                    const areasInput = selectedAreas.map((a) => ({
                      area_id: a.id,
                      area_label: a.name,
                      member_paths: (snapshot?.nodes ?? [])
                        .filter((n) => getAreaIdForPath(n.relative_path) === a.id)
                        .map((n) => n.relative_path)
                        .slice(0, 100),
                    }));
                    const ref = makeAreaSetRef(selectedAreaIds, areasInput);
                    contextAskAbout(buildDefaultQuestionForRef(ref), [], [ref]);
                  }}
                >
                  <MessageSquare size={12} />
                  <span>Ask about this</span>
                </button>
              </div>
            </div>
          )}

          {/* Cross-Area Relationships */}
          <div className="relations-section" style={{ marginTop: '14px' }}>
            <div className="section-title">
              <ArrowUpRight size={14} color="#38bdf8" />
              <h4>Cross-Area Dependencies ({crossAreaEdges.length})</h4>
            </div>
            {crossAreaEdges.length === 0 ? (
              <p className="empty-hint">
                No direct dependency relationships linking these {selectedAreaIds.length} areas.
              </p>
            ) : (
              <div className="area-edges-list">
                {crossAreaEdges.map((edge) => {
                  const srcArea = repoStructure?.areaMap.get(edge.sourceAreaId);
                  const tgtArea = repoStructure?.areaMap.get(edge.targetAreaId);
                  return (
                    <button
                      key={edge.id}
                      type="button"
                      className="area-relation-btn"
                      onClick={() => setFocusedAreaEdge(edge)}
                      title={`Inspect ${srcArea?.name || edge.sourceAreaId} → ${tgtArea?.name || edge.targetAreaId}`}
                    >
                      <div className="area-rel-info">
                        <span className="area-rel-target mono">
                          {srcArea?.name || edge.sourceAreaId} → {tgtArea?.name || edge.targetAreaId}
                        </span>
                        <span className="area-rel-meta">
                          {edge.edgeCount} connection{edge.edgeCount === 1 ? '' : 's'} across {edge.sourceFilesCount} file{edge.sourceFilesCount === 1 ? '' : 's'}
                        </span>
                      </div>
                      <ChevronRight size={13} className="link-icon" />
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Add more areas toggle pills */}
          {repoStructure && repoStructure.areas.length > selectedAreaIds.length && (
            <div className="relations-section" style={{ marginTop: '14px' }}>
              <div className="section-title">
                <Folder size={14} color="#94a3b8" />
                <h4>Add Area to Comparison</h4>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' }}>
                {repoStructure.areas
                  .filter((a) => !selectedAreaSet.has(a.id))
                  .slice(0, 8)
                  .map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      className="lang-btn"
                      style={{ border: '1px solid var(--border-subtle)', padding: '4px 8px', fontSize: '11px' }}
                      onClick={() => onToggleArea?.(a.id)}
                      title={`Add ${a.name} to comparison`}
                    >
                      + {a.name} ({a.fileCount})
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>
      </aside>
    );
  }

  // 1B. AREA INSPECTOR VIEW (when an architectural area is focused)
  if (!selectedNode && !selectedEdge && selectedAreaId) {
    const currentArea = repoStructure?.areaMap.get(selectedAreaId);
    return (
      <aside className="inspector-panel">
        <div className="inspector-header">
          <div className="node-title-group">
            <Folder size={16} color="#38bdf8" />
            <h3 className="file-name">{currentArea?.name || selectedAreaId}</h3>
          </div>
        </div>

        <div key={selectedAreaId} className="inspector-content animate-reveal">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <button
              type="button"
              className="area-back-btn"
              onClick={() => onSelectArea?.(null)}
              style={{ margin: 0 }}
            >
              <ArrowLeft size={13} style={{ marginRight: '4px' }} />
              Back to all areas
            </button>
            {onToggleArea && (
              <button
                type="button"
                className="btn-text text-xs"
                onClick={() => onToggleArea(selectedAreaId)}
                title="Add to multi-area comparison"
                style={{ color: '#38bdf8', cursor: 'pointer', background: 'none', border: 'none', padding: '2px 6px' }}
              >
                + Compare
              </button>
            )}
          </div>

          <div className="area-summary-card">
            <span className="area-path-mono mono" title={currentArea?.displayPath || selectedAreaId}>
              {currentArea?.displayPath || selectedAreaId}
            </span>
            <p className="area-summary-desc">
              {currentArea?.fileCount || 0} file{currentArea?.fileCount !== 1 ? 's' : ''} ·{' '}
              {currentArea?.analyzedCount || 0} analyzed
              {currentArea && currentArea.unsupportedCount > 0 ? ` · ${currentArea.unsupportedCount} unsupported` : ''}
            </p>
          </div>

          <div className="stats-grid">
            <div className="stat-card">
              <span className="stat-label">Internal Edges</span>
              <span className="stat-value">{currentArea?.internalConnections || 0}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">External Deps</span>
              <span className="stat-value">{currentArea?.totalDependencies || 0}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">External Dependents</span>
              <span className="stat-value">{currentArea?.totalDependents || 0}</span>
            </div>
          </div>

          {snapshot && (
            <AiTaskPanel
              taskKey={`area:${selectedAreaId}:${activeRev ?? `wt:${workingTreeRevision ?? snapshot.revision}`}`}
              buttonLabel="Explain area"
              autoEligible
              surfaceActive={surfaceActive}
              selectionReference={makeAreaRef(
                selectedAreaId,
                currentArea?.name || selectedAreaId,
                snapshot.nodes
                  .filter((n) => getAreaIdForPath(n.relative_path) === selectedAreaId)
                  .map((n) => n.relative_path)
                  .slice(0, 200)
              )}
              prepareArgs={{
                task_kind: 'architectural_area_overview',
                context: activeRev
                  ? { kind: 'committed', commit_id: activeRev }
                  : { kind: 'working_tree', published_revision: workingTreeRevision ?? snapshot.revision },
                area: {
                  area_id: selectedAreaId,
                  area_label: currentArea?.name || selectedAreaId,
                  member_paths: snapshot.nodes
                    .filter((n) => getAreaIdForPath(n.relative_path) === selectedAreaId)
                    .map((n) => n.relative_path)
                    .slice(0, 200),
                },
              }}
              aiReady={aiReady}
              onOpenAiSettings={onOpenAiSettings}
              onInspectPath={(path) => {
                const target = snapshot.nodes.find((n) => n.relative_path === path);
                if (target) onSelectNode(target);
              }}
            />
          )}

          {/* Outgoing Area Dependencies */}
          <div className="relations-section" style={{ marginTop: '10px' }}>
            <div className="section-title">
              <ArrowUpRight size={14} color="#38bdf8" />
              <h4>Areas this Area Uses ({currentArea?.outgoingAreaEdges.length || 0})</h4>
            </div>
            {(!currentArea || currentArea.outgoingAreaEdges.length === 0) ? (
              <p className="empty-hint">This area does not depend on any other areas.</p>
            ) : (
              <div className="area-edges-list">
                {currentArea.outgoingAreaEdges.map((edge) => {
                  const tgtArea = repoStructure?.areaMap.get(edge.targetAreaId);
                  return (
                    <button
                      key={edge.id}
                      type="button"
                      className="area-relation-btn"
                      onClick={() => setFocusedAreaEdge(edge)}
                      title={`Inspect dependencies on ${tgtArea?.name || edge.targetAreaId}`}
                    >
                      <div className="area-rel-info">
                        <span className="area-rel-target mono">→ {tgtArea?.name || edge.targetAreaId}</span>
                        <span className="area-rel-meta">
                          {edge.edgeCount} connection{edge.edgeCount === 1 ? '' : 's'} across {edge.sourceFilesCount} file{edge.sourceFilesCount === 1 ? '' : 's'}
                        </span>
                      </div>
                      <ChevronRight size={13} className="link-icon" />
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Incoming Area Dependents */}
          <div className="relations-section" style={{ marginTop: '10px' }}>
            <div className="section-title">
              <ArrowDownLeft size={14} color="#2dd4bf" />
              <h4>Areas that Use this Area ({currentArea?.incomingAreaEdges.length || 0})</h4>
            </div>
            {(!currentArea || currentArea.incomingAreaEdges.length === 0) ? (
              <p className="empty-hint">No other areas depend on this area.</p>
            ) : (
              <div className="area-edges-list">
                {currentArea.incomingAreaEdges.map((edge) => {
                  const srcArea = repoStructure?.areaMap.get(edge.sourceAreaId);
                  return (
                    <button
                      key={edge.id}
                      type="button"
                      className="area-relation-btn"
                      onClick={() => setFocusedAreaEdge(edge)}
                      title={`Inspect incoming connections from ${srcArea?.name || edge.sourceAreaId}`}
                    >
                      <div className="area-rel-info">
                        <span className="area-rel-target mono">← {srcArea?.name || edge.sourceAreaId}</span>
                        <span className="area-rel-meta">
                          {edge.edgeCount} connection{edge.edgeCount === 1 ? '' : 's'} across {edge.targetFilesCount} file{edge.targetFilesCount === 1 ? '' : 's'}
                        </span>
                      </div>
                      <ChevronRight size={13} className="link-icon" />
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Files in this Area */}
          <div className="relations-section" data-area-files style={{ marginTop: '14px' }}>
            <div className="section-title">
              <Layers size={14} />
              <h4>Files in this Area ({currentArea?.nodes.length || 0})</h4>
            </div>
            <input className="product-search-input" aria-label="Find area file" placeholder="Find file in area" value={areaFileQuery} onChange={e => setAreaFileQuery(e.target.value)} />
            <p className="empty-hint">{currentArea?.nodes.filter(n => n.relative_path.toLowerCase().includes(areaFileQuery.toLowerCase())).length ?? 0} matching files</p>
            <ul className="relation-list">
              {currentArea?.nodes.filter(n => n.relative_path.toLowerCase().includes(areaFileQuery.toLowerCase())).map((node) => (
                <li key={node.id} className="area-file-row">
                  <button
                    type="button"
                    className="area-file-inspect-btn"
                    aria-label={node.relative_path}
                    onClick={() => onSelectNode(node)}
                    title={`Inspect ${node.relative_path}`}
                  >
                    <div
                      className="color-dot-small"
                      style={{ backgroundColor: getFileTypeColor(node.relative_path) }}
                    />
                    <span className="rel-path mono">{node.filename}</span>
                    {node.analysis_status === 'Unsupported' && (
                      <span className="file-badge unsupported">unsupported</span>
                    )}
                  </button>
                  {onRevealNode && (
                    <button
                      type="button"
                      className="area-file-reveal-btn"
                      onClick={() => onRevealNode(node.id)}
                      title={`Reveal ${node.filename} in 3D graph`}
                      aria-label={`Reveal ${node.filename} in 3D`}
                    >
                      <LocateFixed size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </aside>
    );
  }

  // 2. REPOSITORY OVERVIEW (Default view when no node, edge, or area is selected)
  if (!selectedNode && !selectedEdge) {
    if (!snapshot) return null;
    const totalDiscovered = snapshot.coverage.total_discovered;
    const totalAnalyzed = snapshot.coverage.total_analyzed;
    const unsupportedCount = snapshot.coverage.total_unsupported_files ?? snapshot.nodes.filter((n) => n.analysis_status === 'Unsupported').length;
    const unresolvedRefs = snapshot.coverage.total_unresolved_references ?? snapshot.coverage.total_issues;
    const externalRefs = snapshot.coverage.total_external_references ?? 0;

    return (
      <aside className="inspector-panel">
        <div className="inspector-header">
          <h3>Repository Overview</h3>
        </div>
        <div key="overview" className="inspector-content animate-reveal">
        {renderNetworkLayoutPresetSection()}
          {/* Compact 4-stat metric strip */}
          <div className="overview-metric-strip">
            <div className="overview-metric-item">
              <span className="overview-metric-value">{totalDiscovered}</span>
              <span className="overview-metric-label">Files</span>
            </div>
            <div className="overview-metric-item">
              <span className="overview-metric-value">{totalAnalyzed}</span>
              <span className="overview-metric-label">Analyzed</span>
            </div>
            <div className="overview-metric-item">
              <span className="overview-metric-value">{snapshot.edges.length}</span>
              <span className="overview-metric-label">Connections</span>
            </div>
            <div className="overview-metric-item">
              <span className="overview-metric-value">{repoStructure?.areas.length || 0}</span>
              <span className="overview-metric-label">Areas</span>
            </div>
          </div>
          <div className="limitations-box" data-testid="coverage-explanation-box" style={{ marginTop: '8px', marginBottom: '10px' }}>
            <div className="limitations-title">
              <Info size={13} color="var(--accent-sky, #38bdf8)" />
              <span>Analysis coverage · Static source references</span>
            </div>
            <p className="limitations-desc">
              PreBase static analysis covers JS/TS, Rust, and Python imports, re-exports, dynamic literal imports, and type-only references.
              {unsupportedCount > 0 ? ` ${unsupportedCount} unsupported files represented without dependency analysis.` : ''}
              {unresolvedRefs > 0 ? ` ${unresolvedRefs} unresolved or unsupported references.` : ''}
              {externalRefs > 0 ? ` ${externalRefs} external package references excluded from internal graph.` : ''}
              {' '}Static test and workflow references are indexed; runtime coverage and pass/fail outcomes are not measured. Historical co-change is available separately from dependency paths; Git history is sampled on request.
            </p>
          </div>

          <div className="overview-actions-stack">
            <AiTaskPanel
              taskKey={`repo:${snapshot.repository_id}:${activeRev ?? `wt:${workingTreeRevision ?? snapshot.revision}`}`}
              buttonLabel="Understand repository"
              autoEligible
              surfaceActive={surfaceActive}
              prepareArgs={{
                task_kind: 'repository_overview',
                context: (activeRev
                  ? { kind: 'committed', commit_id: activeRev }
                  : { kind: 'working_tree', published_revision: workingTreeRevision ?? snapshot.revision }) as AiContextSelector,
              }}
              aiReady={aiReady}
              onOpenAiSettings={onOpenAiSettings}
              onInspectPath={(path) => {
                const target = snapshot.nodes.find((n) => n.relative_path === path);
                if (target) {
                  onSelectNode(target);
                } else if (repoStructure) {
                  const area = repoStructure.areas.find((a) => a.id === path || a.name === path);
                  if (area) onSelectArea?.(area.id);
                }
              }}
            />

            {/* Quick Action: Dependency Path Explorer */}
            <button
              type="button"
              className="secondary-action full-width overview-path-action"
              onClick={() => onTogglePathExplorer?.(true)}
              title="Find verified dependency paths between two files"
            >
              <Route size={14} color="var(--text-secondary)" />
              <span>Explore Dependency Paths</span>
            </button>
          </div>

          {/* Key Files Worth Exploring */}
          {repoStructure && repoStructure.suggestions.length > 0 && (
            <div className="exploration-section">
              <div className="section-title">
                <Compass size={14} color="var(--text-muted)" />
                <h4>Start here</h4>
              </div>
              <div className="suggestion-cards-list">
                {repoStructure.suggestions.slice(0, 4).map((sug) => {
                  const node = snapshot.nodes.find((n) => n.id === sug.nodeId);
                  const isAmbiguous = repoStructure.suggestions.some(
                    (other) => other.nodeId !== sug.nodeId && other.filename === sug.filename
                  );
                  const displayFile = isAmbiguous ? sug.relativePath : sug.filename;
                  return (
                    <button
                      key={sug.nodeId}
                      type="button"
                      className="suggestion-card clickable"
                      onClick={() => {
                        if (node) onSelectNode(node);
                      }}
                      title={`Inspect ${sug.relativePath}`}
                    >
                      <div className="sug-header">
                        <span className="sug-title">{sug.title}</span>
                        <span className={`sug-badge ${sug.kind}`}>{sug.badge}</span>
                      </div>
                      <div className="sug-filename mono" title={sug.relativePath}>{displayFile}</div>
                      <p className="sug-reason">{sug.reason}</p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Explore by Area Section */}
          {repoStructure && repoStructure.areas.length > 0 && (
            <div className="areas-section">
              <div className="section-title">
                <Folder size={14} color="var(--text-muted)" />
                <h4>Areas</h4>
              </div>
              <div className="areas-grid">
                {repoStructure.areas.map((area) => {
                  const areaColor = getAreaColor(area.id, theme);
                  const monogram = areaMonograms.get(area.id) || area.name.slice(0, 2).toUpperCase();
                  const isSelected = selectedAreaIds?.includes(area.id) || selectedAreaId === area.id;
                  return (
                    <div key={area.id} className="area-grid-item">
                      <button
                        type="button"
                        className={`area-pill-card ${isSelected ? 'selected' : ''}`}
                        onClick={() => onSelectArea?.(area.id)}
                        title={`Focus on area: ${area.displayPath}`}
                        style={{ flex: 1 }}
                      >
                        <div
                          className="area-color-swatch"
                          style={{ backgroundColor: areaColor }}
                          title={`Canonical color for ${area.name}`}
                        >
                          <span className="area-swatch-monogram">{monogram}</span>
                        </div>
                        <div className="area-card-info">
                          <span className="area-pill-name">{area.name}</span>
                          <span className="area-pill-meta">
                            {area.fileCount} file{area.fileCount !== 1 ? 's' : ''} · {area.outgoingAreaEdges.length + area.incomingAreaEdges.length} links
                          </span>
                        </div>
                      </button>
                      {onToggleArea && (
                        <button
                          type="button"
                          className={`area-toggle-btn ${isSelected ? 'selected' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleArea(area.id);
                          }}
                          title={
                            selectedAreaIds?.includes(area.id)
                              ? `Deselect ${area.name}`
                              : `Add ${area.name} to comparison`
                          }
                          aria-label={
                            selectedAreaIds?.includes(area.id)
                              ? `Deselect ${area.name}`
                              : `Add ${area.name} to comparison`
                          }
                        >
                          {isSelected ? (
                            <Check size={12} />
                          ) : (
                            <Plus size={12} />
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Architectural Insights: Circular Dependencies */}
          {snapshot.insights && (
            <div className="insights-section">
              <div className="section-title">
                <Repeat
                  size={14}
                  color={snapshot.insights.cycle_groups.length > 0 ? '#f59e0b' : '#2dd4bf'}
                />
                <h4>Circular Dependencies ({snapshot.insights.cycle_groups.length})</h4>
              </div>
              {snapshot.insights.cycle_groups.length === 0 ? (
                <div className="insight-clean-card">
                  <CheckCircle2 size={14} color="#2dd4bf" />
                  <span>No circular dependencies detected. Graph is a clean DAG.</span>
                </div>
              ) : (
                <div className="cycle-groups-list">
                  <p className="insight-warning-text">
                    {snapshot.insights.cycle_groups.length} cycle group(s) involving{' '}
                    {snapshot.insights.total_cycle_files} files (click group to inspect &amp; highlight):
                  </p>
                  {snapshot.insights.cycle_groups.map((cg) => {
                    const classification =
                      cg.classification || (cg.is_type_only ? 'TypeOnly' : 'RuntimeRelevant');
                    const badgeText =
                      classification === 'RuntimeRelevant'
                        ? 'runtime'
                        : classification === 'MixedStructural'
                          ? 'mixed'
                          : 'type-only';
                    return (
                      <div
                        key={cg.id}
                        className="cycle-group-card clickable"
                        onClick={() => onSelectCycleGroup?.(cg)}
                        title={`Select and inspect Cycle Group #${cg.id}`}
                      >
                        <div className="cycle-group-header">
                          <span className="cycle-group-name">Cycle Group #{cg.id}</span>
                          <span className={`type-badge small ${badgeText}`}>{badgeText}</span>
                          <span className="cycle-files-count">
                            {cg.files.length} files ({cg.edge_count} edges)
                          </span>
                        </div>
                        <div className="cycle-path-display mono">
                          {cg.example_cycle.map((f, idx) => (
                            <React.Fragment key={idx}>
                              <button
                                type="button"
                                className="cycle-node-link clickable"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const target = snapshot.nodes.find(
                                    (n) => n.id === f || n.relative_path === f
                                  );
                                  if (target) onSelectNode(target);
                                }}
                                title={`Inspect ${f}`}
                              >
                                {f.split('/').pop()}
                              </button>
                              {idx < cg.example_cycle.length - 1 && (
                                <span className="cycle-arrow">→</span>
                              )}
                            </React.Fragment>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Architectural Insights: Top Depended-On Files */}
          {snapshot.insights && snapshot.insights.highly_depended_files.length > 0 && (
            <div className="insights-section">
              <div className="section-title">
                <Layers size={14} color="#a78bfa" />
                <h4>Most Depended-On Files</h4>
              </div>
              <div className="depended-files-list">
                {snapshot.insights.highly_depended_files.slice(0, 5).map((f) => {
                  const node = snapshot.nodes.find(
                    (n) => n.id === f.file_id || n.relative_path === f.relative_path
                  );
                  return (
                    <button
                      key={f.file_id}
                      type="button"
                      className="depended-file-item clickable"
                      onClick={() => {
                        if (node) onSelectNode(node);
                      }}
                      title={`Inspect ${f.relative_path}`}
                    >
                      <span className="depended-file-path mono">{f.relative_path}</span>
                      <span className="depended-file-counts">
                        <strong>{f.dependent_count}</strong> uses
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Architectural Insights: Area Coupling */}
          {snapshot.insights && snapshot.insights.area_couplings.length > 0 && (
            <div className="insights-section area-coupling-section">
              <div className="section-title">
                <Layers size={14} color="#38bdf8" />
                <h4>Architectural Area Coupling</h4>
              </div>
              <div className="area-couplings-list" style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }}>
                {snapshot.insights.area_couplings.slice(0, 6).map((ac) => (
                  <div
                    key={ac.area_id}
                    className="area-coupling-card"
                    style={{
                      padding: '8px 10px',
                      borderRadius: '6px',
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="area-name-btn clickable font-medium text-xs mono"
                        onClick={() => onSelectArea?.(ac.area_id)}
                        style={{ background: 'none', border: 'none', color: 'var(--accent-brand)', cursor: 'pointer', padding: 0 }}
                        title={`Focus on area: ${ac.area_id}`}
                      >
                        {ac.area_id}
                      </button>
                      <span className="text-xs text-muted">
                        {ac.file_count} files
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '12px', marginTop: '4px', fontSize: '11px', color: 'var(--text-secondary)' }}>
                      <span><strong>{ac.internal_edge_count}</strong> internal</span>
                      <span><strong>{ac.outbound_edge_count}</strong> out</span>
                      <span><strong>{ac.inbound_edge_count}</strong> in</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}


        </div>
      </aside>
    );
  }

  // 3. SELECTED EDGE VIEW
  if (selectedEdge) {
    const summarySentence = getEdgeRelationshipSentence(selectedEdge);
    return (
      <aside className="inspector-panel">
        <div className="inspector-header">
          <div className="node-title-group">
            <Layers size={16} color="#2dd4bf" />
            <h3 className="file-name">Dependency Relationship</h3>
          </div>
        </div>

        <div key={selectedEdge.id} className="inspector-content animate-reveal">
        {renderNetworkLayoutPresetSection()}
          <div className="edge-plain-summary">
            {summarySentence}
          </div>

          <div className="relationship-card">
            <button
              type="button"
              className="rel-endpoint clickable"
              onClick={() => {
                const src = snapshot?.nodes.find((n) => n.id === selectedEdge.source_file_id);
                if (src) onSelectNode(src);
              }}
              title={`Inspect ${selectedEdge.source_file_id}`}
            >
              <FileCode size={14} color="#38bdf8" />
              <span className="mono">{selectedEdge.source_file_id}</span>
            </button>
            <div className="rel-arrow">
              <ArrowRight size={16} color="#2dd4bf" />
              <span className="rel-kind">
                {selectedEdge.relationship_kind === 'Operational' && selectedEdge.operational_edge
                  ? formatOperationalCategory(selectedEdge.operational_edge.category)
                  : selectedEdge.relationship_kind === 'ApiContract' && selectedEdge.interface_edge
                    ? formatInterfaceCategory(selectedEdge.interface_edge.category)
                    : selectedEdge.relationship_kind === 'Declared' && selectedEdge.declared_edge
                      ? formatDeclaredCategory(selectedEdge.declared_edge.category)
                      : summarizeEdgesSemantics([selectedEdge]).category === 'mixed'
                        ? 'Mixed'
                        : selectedEdge.relationship_kind}
              </span>
            </div>
            <button
              type="button"
              className="rel-endpoint clickable"
              onClick={() => {
                const tgt = snapshot?.nodes.find((n) => n.id === selectedEdge.target_file_id);
                if (tgt) onSelectNode(tgt);
              }}
              title={`Inspect ${selectedEdge.target_file_id}`}
            >
              <FileCode size={14} color="#a78bfa" />
              <span className="mono">{selectedEdge.target_file_id}</span>
            </button>
          </div>

          {selectedEdge.evidence.length > 0 && (
            <div className="evidence-section">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                <h4 style={{ margin: 0, whiteSpace: 'nowrap' }}>Import Evidence ({selectedEdge.evidence.length})</h4>
                <span className="type-badge" title="Resolution status" style={{ padding: '2px 7px', borderRadius: '4px', border: '1px solid var(--border-subtle, rgba(148,163,184,0.28))' }}>{selectedEdge.resolution_status}</span>
              </div>
              {selectedEdge.evidence.map((ev, idx) => (
                <div key={idx} className="evidence-card">
                  <div className="evidence-header">
                    <span className="specifier mono">"{ev.import_specifier}"</span>
                    <span className="location">
                      line {ev.line}:{ev.column}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                    <span className="type-badge">{ev.relationship_kind}</span>
                    {ev.is_type_only && <span className="type-badge">type-only</span>}
                    {ev.resolution_basis && ev.resolution_basis !== 'LegacyUnknown' && (
                      <span className="type-badge">{ev.resolution_basis}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {selectedEdge.declared_edge && (
            <div className="evidence-section" data-testid="declared-edge-evidence">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                <h4 style={{ margin: 0, whiteSpace: 'nowrap' }}>
                  {formatDeclaredCategory(selectedEdge.declared_edge.category)} ({selectedEdge.declared_edge.evidence.length})
                </h4>
                <span className="type-badge">{selectedEdge.declared_edge.resolution_status}</span>
              </div>
              {selectedEdge.declared_edge.evidence.map((ev, idx) => (
                <div key={idx} className="evidence-card">
                  <div className="evidence-header">
                    <span className="specifier mono">{ev.key_or_specifier} → {ev.target_literal}</span>
                    {ev.line != null && (
                      <span className="location">
                        line {ev.line}{ev.column != null ? `:${ev.column}` : ''}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                    <span className="type-badge">{ev.mechanism}</span>
                    <span className="type-badge">{ev.status_label}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {selectedEdge.interface_edge && (
            <div className="evidence-section" data-testid="interface-edge-evidence">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                <h4 style={{ margin: 0, whiteSpace: 'nowrap' }}>
                  {formatInterfaceCategory(selectedEdge.interface_edge.category)} ({selectedEdge.interface_edge.evidence.length})
                </h4>
                <span className="type-badge">{selectedEdge.interface_edge.resolution_status}</span>
              </div>
              {selectedEdge.interface_edge.evidence.map((ev, idx) => (
                <div key={idx} className="evidence-card">
                  <div className="evidence-header">
                    <span className="specifier mono">
                      {ev.http_method ? `${ev.http_method} ` : ''}{ev.route_or_contract}
                    </span>
                    {ev.line != null && (
                      <span className="location">
                        line {ev.line}{ev.column != null ? `:${ev.column}` : ''}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                    <span className="type-badge">{ev.mechanism}</span>
                    {ev.handler_symbol && <span className="type-badge mono">{ev.handler_symbol}</span>}
                    {ev.service_association && <span className="type-badge">{ev.service_association}</span>}
                    {ev.schema_ref && <span className="type-badge mono">{ev.schema_ref}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}

          {selectedEdge.operational_edge && (
            <div className="evidence-section" data-testid="operational-edge-evidence">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                <h4 style={{ margin: 0, whiteSpace: 'nowrap' }}>
                  {formatOperationalCategory(selectedEdge.operational_edge.category)} ({selectedEdge.operational_edge.evidence.length})
                </h4>
                <span className="type-badge">{selectedEdge.operational_edge.resolution_status}</span>
              </div>
              {selectedEdge.operational_edge.evidence.map((ev, idx) => (
                <div key={idx} className="evidence-card">
                  <div className="evidence-header">
                    <span className="specifier mono">{ev.target_literal}</span>
                    {ev.line != null && (
                      <span className="location">
                        line {ev.line}{ev.column != null ? `:${ev.column}` : ''}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                    <span className="type-badge">{ev.mechanism}</span>
                    {ev.job_id && <span className="type-badge">job: {ev.job_id}</span>}
                    {ev.working_directory && <span className="type-badge mono">cwd: {ev.working_directory}</span>}
                    {ev.conditional && <span className="type-badge">conditional</span>}
                    {ev.is_type_only && <span className="type-badge">type-only</span>}
                  </div>
                </div>
              ))}
            </div>
          )}

          {(() => {
            const reverseEdge = snapshot?.edges.find(
              (e) =>
                e.source_file_id === selectedEdge.target_file_id &&
                e.target_file_id === selectedEdge.source_file_id
            );
            const srcTargets = new Set(
              (snapshot?.edges ?? [])
                .filter((e) => e.source_file_id === selectedEdge.source_file_id)
                .map((e) => e.target_file_id)
            );
            const sharedDeps = (snapshot?.edges ?? [])
              .filter(
                (e) =>
                  e.source_file_id === selectedEdge.target_file_id &&
                  srcTargets.has(e.target_file_id)
              )
              .map((e) => e.target_file_id);
            const sharedCycle = snapshot?.insights?.cycle_groups.find(
              (c) =>
                c.files.includes(selectedEdge.source_file_id) &&
                c.files.includes(selectedEdge.target_file_id)
            );
            const relContext = activeRev
              ? ({ kind: 'committed', commit_id: activeRev } as const)
              : ({ kind: 'working_tree', published_revision: snapshot?.revision ?? 0 } as const);
            const relTaskKey = `rel:${activeRev ?? `wt:${snapshot?.revision ?? 0}`}:${selectedEdge.source_file_id}->${selectedEdge.target_file_id}`;

            return (
              <>
                {(reverseEdge || sharedDeps.length > 0 || sharedCycle) && (
                  <div className="evidence-section">
                    <h4>Structural Pair Context</h4>
                    <div className="evidence-card">
                      {reverseEdge && (
                        <div className="ai-micro-note">
                          Mutual dependency: target also imports source ({reverseEdge.evidence.length} ref).
                        </div>
                      )}
                      {sharedCycle && (
                        <div className="ai-micro-note">
                          Shared cycle group: {sharedCycle.files.length} files.
                        </div>
                      )}
                      {sharedDeps.length > 0 && (
                        <div className="ai-micro-note">
                          Shared direct dependencies: {sharedDeps.length}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {onOpenAiSettings && (
                  <AiTaskPanel
                    taskKey={relTaskKey}
                    buttonLabel="Explain relationship"
                    autoEligible
                    surfaceActive={surfaceActive}
                    selectionReference={makeDependencyEdgeRef(
                      snapshot?.nodes.find((n) => n.id === selectedEdge.source_file_id)
                        ?.relative_path ?? selectedEdge.source_file_id,
                      snapshot?.nodes.find((n) => n.id === selectedEdge.target_file_id)
                        ?.relative_path ?? selectedEdge.target_file_id,
                      selectedEdge.id
                    )}
                    prepareArgs={{
                      task_kind: 'relationship_overview',
                      context: relContext,
                      source_file: selectedEdge.source_file_id,
                      target_file: selectedEdge.target_file_id,
                      include_type_only: true,
                    }}
                    aiReady={aiReady}
                    onOpenAiSettings={onOpenAiSettings}
                    onInspectPath={(path) => {
                      const target = snapshot?.nodes.find((n) => n.relative_path === path || n.id === path);
                      if (target) onSelectNode(target);
                    }}
                  />
                )}
              </>
            );
          })()}
        </div>
      </aside>
    );
  }

  // 4. SELECTED FILE NODE VIEW
  const fileAreaId = selectedNode ? getAreaIdForPath(selectedNode.relative_path) : null;
  const isCandidateEntry =
    repoStructure?.entryPointCandidate !== null &&
    repoStructure?.entryPointCandidate?.nodeId === selectedNode?.id;

  const relationshipSentence = getNodeRelationshipSentence(selectedNode);
  const isUnsupported = selectedNode?.analysis_status === 'Unsupported';
  const isFailed = selectedNode?.analysis_status === 'Failed';
  const depCount = selectedNode?.direct_dependency_count ?? 0;
  const dependentCount = selectedNode?.direct_dependent_count ?? 0;

  return (
    <aside className="inspector-panel">
      <div className="inspector-header">
        <div className="node-title-group">
          <div
            className="color-dot"
            style={{
              backgroundColor: isCandidateEntry
                ? ENTRY_NODE_COLOR
                : getFileTypeColor(selectedNode?.relative_path),
            }}
          />
          <h3 className="file-name">{selectedNode?.filename}</h3>
        </div>
      </div>

      <div key={selectedNode?.id} className="inspector-content animate-reveal">
        {renderNetworkLayoutPresetSection()}
        <div className="file-path-wrap">
          <div className="file-path-bar mono">{selectedNode?.relative_path}</div>
          {selectedNode?.relative_path && (
            <button
              type="button"
              className="path-copy-btn"
              onClick={() => handleCopyPath(selectedNode.relative_path)}
              title={copiedPath ? 'Copied!' : 'Copy path to clipboard'}
              aria-label="Copy path"
            >
              {copiedPath ? <Check size={13} color="#2dd4bf" /> : <Copy size={13} />}
            </button>
          )}
        </div>

        {/* Plain-English summary banner */}
        <div className={`file-plain-summary-box ${isUnsupported ? 'unsupported' : isFailed ? 'failed' : ''}`}>
          <p className="file-plain-summary-text">{relationshipSentence}</p>
        </div>

        {/* Action Buttons - Clear Contextual Hierarchy */}
        <div className="inspector-action-buttons">
          {selectedNode && networkViewMode === '3d' && onExplore2D && !isUnsupported && (
            <button
              type="button"
              className="explore-2d-btn primary-action"
              onClick={() => onExplore2D(selectedNode)}
              title="Open focused 2D relationship neighborhood for this file"
            >
              <Compass size={14} />
              <span>Explore Relationships in 2D</span>
            </button>
          )}

          {selectedNode && networkViewMode === '2d' && onRefocus2D && selectedNode.id !== focusNodeId && (
            <button
              type="button"
              className="refocus-2d-btn primary-action"
              onClick={() => onRefocus2D(selectedNode.id)}
              title="Recenter 2D relationship neighborhood on this file"
            >
              <Compass size={14} />
              <span>Focus relationships here</span>
            </button>
          )}

          {selectedNode && networkViewMode === '2d' && onSwitchTo3D && (
            <button
              type="button"
              className="switch-3d-btn primary-action"
              onClick={onSwitchTo3D}
              title="Return to 3D Overview while preserving selection"
            >
              <Layers size={14} />
              <span>View in 3D Overview</span>
            </button>
          )}

          <div className="secondary-action-row">
            {selectedNode && onRevealNode && networkViewMode !== '2d' && (
              <button
                type="button"
                className="reveal-btn secondary-action"
                onClick={() => onRevealNode(selectedNode.id)}
                title="Locate and center this file in the 3D graph"
              >
                <LocateFixed size={13} />
                <span>Reveal in 3D</span>
              </button>
            )}

            {selectedNode && onViewFileHistory && (
              <button
                type="button"
                className="view-history-btn secondary-action"
                onClick={() => onViewFileHistory(selectedNode.relative_path)}
                title="Inspect historical Git commits for this file"
              >
                <Clock size={13} />
                <span>File History</span>
              </button>
            )}

            {selectedNode && onOpenPathExplorer && (
              <button
                type="button"
                className="view-path-btn secondary-action"
                onClick={() => onOpenPathExplorer(selectedNode)}
                title="Trace dependency paths to or from this file"
              >
                <Compass size={13} />
                <span>Trace Path</span>
              </button>
            )}
          </div>
        </div>

        <div className="meta-tags" style={{ marginTop: '12px' }}>
          {fileAreaId && (
            <button
              type="button"
              className="tag area-tag clickable"
              onClick={() => onSelectArea?.(fileAreaId)}
              title={`Focus on area: ${fileAreaId}`}
            >
              <Folder size={11} style={{ marginRight: '4px', display: 'inline-block', verticalAlign: 'middle' }} />
              Area: {fileAreaId}
            </button>
          )}
          {isCandidateEntry && (
            <span className="tag entry-tag">Entry Candidate</span>
          )}
          <span className="tag language-tag">{selectedNode?.language}</span>
          <span className="tag size-tag">
            {((selectedNode?.size_bytes || 0) / 1024).toFixed(1)} KB
          </span>
          <span className={`tag status-tag ${isUnsupported ? 'unsupported' : isFailed ? 'failed' : ''}`}>
            {selectedNode?.analysis_status}
          </span>
        </div>

        <div className="stats-grid" style={{ marginTop: '10px' }}>
          <div className="stat-card">
            <span className="stat-label">Files this file uses</span>
            <span className="stat-value">{depCount}</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Files that use this file</span>
            <span className="stat-value">{dependentCount}</span>
          </div>
        </div>

        {selectedNode && snapshot && (
          <AiTaskPanel
            taskKey={`file:${selectedNode.relative_path}:${activeRev ?? `wt:${workingTreeRevision ?? snapshot.revision}`}`}
            buttonLabel="Explain file"
            autoEligible
            surfaceActive={surfaceActive}
            selectionReference={makeFileRef(selectedNode.relative_path)}
            prepareArgs={{
              task_kind: 'file_overview',
              context: activeRev
                ? { kind: 'committed', commit_id: activeRev }
                : { kind: 'working_tree', published_revision: workingTreeRevision ?? snapshot.revision },
              target_file: selectedNode.relative_path,
            }}
            aiReady={aiReady}
            onOpenAiSettings={onOpenAiSettings}
            onInspectPath={(path) => {
              const target = snapshot.nodes.find((n) => n.relative_path === path);
              if (target && target.id !== selectedNode.id) {
                onSelectNode(target);
              }
            }}
          />
        )}

        {loading ? (
          <div className="loading-state">Analyzing relationships...</div>
        ) : (
          <>
            {isUnsupported && (
              <div className="limitations-box" style={{ marginTop: '12px' }}>
                <div className="limitations-title">
                  <Info size={14} color="#94a3b8" />
                  <span>Non-analyzed File Format</span>
                </div>
                <p className="limitations-desc">
                  PreBase tracks this file in the repository index. Static source import extraction is supported for TypeScript/JavaScript, Rust, and Python source files; declared manifest, config, and resource links (when present) appear below.
                </p>
              </div>
            )}
            {!isUnsupported && (
              <>
            {/* Dependencies */}
            <div className="relations-section">
              <div className="section-title">
                <Layers size={14} />
                <h4>Files this file uses ({inspection?.dependencies.length || 0})</h4>
              </div>
              {inspection?.dependencies.length === 0 ? (
                <p className="empty-hint">No internal dependencies imported.</p>
              ) : (
                <>
                  <ul className="relation-list">
                    {(showAllDeps ? inspection?.dependencies : inspection?.dependencies.slice(0, 20))?.map((dep) => (
                      <li key={dep.id} className="relation-item-wrap">
                        <button
                          type="button"
                          className="relation-item-btn"
                          onClick={() => onSelectNode(dep)}
                          title={`Inspect ${dep.relative_path}`}
                        >
                          <div
                            className="color-dot-small"
                            style={{ backgroundColor: getFileTypeColor(dep.relative_path) }}
                          />
                          <span className="rel-path mono">{dep.relative_path}</span>
                          <ExternalLink size={12} className="link-icon" />
                        </button>
                      </li>
                    ))}
                  </ul>
                  {inspection && inspection.dependencies.length > 20 && (
                    <button
                      type="button"
                      className="toggle-all-impact-btn"
                      onClick={() => setShowAllDeps(!showAllDeps)}
                      style={{
                        background: 'transparent',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: '4px',
                        color: 'var(--text-secondary)',
                        fontSize: '11px',
                        padding: '4px 8px',
                        marginTop: '4px',
                        cursor: 'pointer',
                        display: 'block',
                        width: '100%',
                        textAlign: 'center',
                      }}
                    >
                      {showAllDeps ? 'Show first 20' : `Show remaining ${inspection.dependencies.length - 20} files`}
                    </button>
                  )}
                </>
              )}
            </div>

            {/* Dependents */}
            <div className="relations-section">
              <div className="section-title">
                <ArrowRight size={14} />
                <h4>Files that use this file ({inspection?.dependents.length || 0})</h4>
              </div>
              {inspection?.dependents.length === 0 ? (
                <p className="empty-hint">Not imported by any internal files.</p>
              ) : (
                <>
                  <ul className="relation-list">
                    {(showAllDependents ? inspection?.dependents : inspection?.dependents.slice(0, 20))?.map((dep) => (
                      <li key={dep.id} className="relation-item-wrap">
                        <button
                          type="button"
                          className="relation-item-btn"
                          onClick={() => onSelectNode(dep)}
                          title={`Inspect ${dep.relative_path}`}
                        >
                          <div
                            className="color-dot-small"
                            style={{ backgroundColor: getFileTypeColor(dep.relative_path) }}
                          />
                          <span className="rel-path mono">{dep.relative_path}</span>
                          <ExternalLink size={12} className="link-icon" />
                        </button>
                      </li>
                    ))}
                  </ul>
                  {inspection && inspection.dependents.length > 20 && (
                    <button
                      type="button"
                      className="toggle-all-impact-btn"
                      onClick={() => setShowAllDependents(!showAllDependents)}
                      style={{
                        background: 'transparent',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: '4px',
                        color: 'var(--text-secondary)',
                        fontSize: '11px',
                        padding: '4px 8px',
                        marginTop: '4px',
                        cursor: 'pointer',
                        display: 'block',
                        width: '100%',
                        textAlign: 'center',
                      }}
                    >
                      {showAllDependents ? 'Show first 20' : `Show remaining ${inspection.dependents.length - 20} files`}
                    </button>
                  )}
                </>
              )}
            </div>

            {/* Symbol Intelligence: Definitions, Bindings & Cross-File References */}
            {inspection?.symbol_facts && (inspection.symbol_facts.definitions.length > 0 || inspection.symbol_facts.outgoing_occurrences.length > 0 || inspection.symbol_facts.incoming_occurrences.length > 0) && (
              <div className="relations-section" data-testid="file-symbol-facts">
                <div className="section-title">
                  <Code2 size={14} aria-hidden="true" />
                  <h4>Symbols &amp; References ({inspection.symbol_facts.definitions.length} defs · {inspection.symbol_facts.outgoing_occurrences.length} out · {inspection.symbol_facts.incoming_occurrences.length} in)</h4>
                </div>
                {inspection.symbol_facts.definitions.length > 0 && (
                  <ul className="relation-list" aria-label="Symbol definitions" style={{ marginBottom: '6px' }}>
                    {inspection.symbol_facts.definitions.slice(0, 12).map((def) => (
                      <li key={def.id} className="relation-item-wrap">
                        <div className="symbol-item-row" style={{ justifyContent: 'space-between' }}>
                          <span className="rel-path mono" title={`${def.kind} ${def.name} (lines ${def.start_line}-${def.end_line})`}>
                            {def.name}
                          </span>
                          <span className="type-badge small">{def.kind} · L{def.start_line}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {inspection.symbol_facts.outgoing_occurrences.length > 0 && (
                  <ul className="relation-list" aria-label="Outgoing symbol references" style={{ marginBottom: '6px' }}>
                    {inspection.symbol_facts.outgoing_occurrences.slice(0, 10).map((occ, idx) => (
                      <li key={`out-${idx}`} className="relation-item-wrap">
                        <button
                          type="button"
                          className="symbol-item-btn"
                          onClick={() => {
                            const tgt = snapshot?.nodes.find((n) => n.id === occ.target_file_id);
                            if (tgt) onSelectNode(tgt);
                          }}
                          title={occ.binding_chain && occ.binding_chain.length > 1 ? `Chain: ${occ.binding_chain.join(' → ')}` : `${occ.target_file_id}:${occ.target_line}`}
                        >
                          <span className="rel-path mono">L{occ.line} {occ.symbol_name} → {occ.target_file_id.split('/').pop()}:{occ.target_line}</span>
                          <span className="type-badge small">{occ.role}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {inspection.symbol_facts.incoming_occurrences.length > 0 && (
                  <ul className="relation-list" aria-label="Incoming symbol references">
                    {inspection.symbol_facts.incoming_occurrences.slice(0, 10).map((occ, idx) => (
                      <li key={`in-${idx}`} className="relation-item-wrap">
                        <button
                          type="button"
                          className="symbol-item-btn"
                          onClick={() => {
                            const src = snapshot?.nodes.find((n) => n.id === occ.source_file_id);
                            if (src) onSelectNode(src);
                          }}
                          title={`${occ.source_file_id}:${occ.line}`}
                        >
                          <span className="rel-path mono">{occ.source_file_id.split('/').pop()}:L{occ.line} → {occ.symbol_name}</span>
                          <span className="type-badge small">{occ.role}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            </>
            )}

            {/* Declared Build, Config & Resource Connections */}
            {inspection && ((inspection.declared_outgoing_edges?.length ?? 0) > 0 || (inspection.declared_incoming_edges?.length ?? 0) > 0 || (inspection.workspace_memberships?.length ?? 0) > 0) && (
              <div className="relations-section" data-testid="file-declared-facts">
                <div className="section-title">
                  <Layers size={14} aria-hidden="true" />
                  <h4>
                    Declared Connections ({inspection.declared_outgoing_edges?.length ?? 0} out · {inspection.declared_incoming_edges?.length ?? 0} in
                    {(inspection.workspace_memberships?.length ?? 0) > 0 ? ` · ${inspection.workspace_memberships!.length} members` : ''})
                  </h4>
                </div>
                {(inspection.declared_outgoing_edges?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Declared outgoing connections" style={{ marginBottom: '6px' }}>
                    {inspection.declared_outgoing_edges!.slice(0, 12).map((dedge) => {
                      const firstEv = dedge.evidence[0];
                      return (
                        <li key={dedge.id} className="relation-item-wrap">
                          <button
                            type="button"
                            className="symbol-item-btn"
                            onClick={() => {
                              const tgt = snapshot?.nodes.find((n) => n.id === dedge.target_file_id);
                              if (tgt) onSelectNode(tgt);
                            }}
                            title={firstEv ? `${firstEv.mechanism}: ${firstEv.key_or_specifier}${firstEv.supporting_witnesses?.length ? ` (${firstEv.supporting_witnesses.join('; ')})` : ''}` : dedge.target_file_id}
                          >
                            <span className="rel-path mono">→ {dedge.target_file_id.split('/').pop()}{firstEv ? ` (${firstEv.key_or_specifier})` : ''}</span>
                            <span className="type-badge small">{dedge.category.replace('_', ' ')}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {(inspection.declared_incoming_edges?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Declared incoming connections" style={{ marginBottom: '6px' }}>
                    {inspection.declared_incoming_edges!.slice(0, 12).map((dedge) => {
                      const firstEv = dedge.evidence[0];
                      return (
                        <li key={`in-${dedge.id}`} className="relation-item-wrap">
                          <button
                            type="button"
                            className="symbol-item-btn"
                            onClick={() => {
                              const src = snapshot?.nodes.find((n) => n.id === dedge.source_file_id);
                              if (src) onSelectNode(src);
                            }}
                            title={firstEv ? `${firstEv.mechanism}: ${firstEv.key_or_specifier}` : dedge.source_file_id}
                          >
                            <span className="rel-path mono">{dedge.source_file_id.split('/').pop()} →</span>
                            <span className="type-badge small">{dedge.category.replace('_', ' ')}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {(inspection.workspace_memberships?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Workspace memberships">
                    {inspection.workspace_memberships!.slice(0, 10).map((wm, idx) => (
                      <li key={`wm-${idx}`} className="relation-item-wrap">
                        <div className="symbol-item-row" style={{ justifyContent: 'space-between' }}>
                          <span className="rel-path mono" title={`${wm.root_file_id} → ${wm.member_file_id}`}>
                            {wm.member_file_id}
                          </span>
                          <span className="type-badge small">{wm.ecosystem} member</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {inspection && ((inspection.interface_outgoing_edges?.length ?? 0) > 0 || (inspection.interface_incoming_edges?.length ?? 0) > 0) && (
              <div className="relations-section" data-testid="inspector-interface-connections">
                <div className="section-title">
                  <Layers size={14} />
                  <h4>
                    API &amp; Contract Connections ({inspection.interface_outgoing_edges?.length ?? 0} out · {inspection.interface_incoming_edges?.length ?? 0} in)
                  </h4>
                </div>
                {(inspection.interface_outgoing_edges?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="API outgoing connections" style={{ marginBottom: '6px' }}>
                    {inspection.interface_outgoing_edges!.slice(0, 12).map((iedge) => {
                      const firstEv = iedge.evidence[0];
                      return (
                        <li key={`iface-out-${iedge.id}`} className="relation-item-wrap">
                          <button
                            type="button"
                            className="symbol-item-btn"
                            onClick={() => {
                              const tgt = snapshot?.nodes.find((n) => n.id === iedge.target_file_id);
                              if (tgt) onSelectNode(tgt);
                            }}
                            title={firstEv ? `${firstEv.mechanism}: ${firstEv.http_method ?? ''} ${firstEv.route_or_contract}` : iedge.target_file_id}
                          >
                            <span className="rel-path mono">
                              → {iedge.target_file_id.split('/').pop()}
                              {firstEv ? ` (${firstEv.http_method ? `${firstEv.http_method} ` : ''}${firstEv.route_or_contract})` : ''}
                            </span>
                            <span className="type-badge small">{formatInterfaceCategory(iedge.category)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {(inspection.interface_incoming_edges?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="API incoming connections" style={{ marginBottom: '6px' }}>
                    {inspection.interface_incoming_edges!.slice(0, 12).map((iedge) => {
                      const firstEv = iedge.evidence[0];
                      return (
                        <li key={`iface-in-${iedge.id}`} className="relation-item-wrap">
                          <button
                            type="button"
                            className="symbol-item-btn"
                            onClick={() => {
                              const src = snapshot?.nodes.find((n) => n.id === iedge.source_file_id);
                              if (src) onSelectNode(src);
                            }}
                            title={firstEv ? `${firstEv.mechanism}: ${firstEv.http_method ?? ''} ${firstEv.route_or_contract}` : iedge.source_file_id}
                          >
                            <span className="rel-path mono">
                              {iedge.source_file_id.split('/').pop()} →
                              {firstEv ? ` (${firstEv.http_method ? `${firstEv.http_method} ` : ''}${firstEv.route_or_contract})` : ''}
                            </span>
                            <span className="type-badge small">{formatInterfaceCategory(iedge.category)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            {inspection && ((inspection.operational_outgoing_edges?.length ?? 0) > 0 || (inspection.operational_incoming_edges?.length ?? 0) > 0 || (inspection.workflow_jobs?.length ?? 0) > 0 || (inspection.inline_tests?.length ?? 0) > 0 || (inspection.service_orders?.length ?? 0) > 0) && (
              <div className="relations-section" data-testid="inspector-operational-connections">
                <div className="section-title">
                  <Layers size={14} />
                  <h4>
                    Tests &amp; Workflows ({inspection.operational_outgoing_edges?.length ?? 0} out · {inspection.operational_incoming_edges?.length ?? 0} in)
                  </h4>
                </div>
                {(inspection.workflow_jobs?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Workflow jobs" style={{ marginBottom: '6px' }}>
                    {inspection.workflow_jobs!.slice(0, 12).map((job) => (
                      <li key={`wf-${job.job_id}`} className="relation-item-wrap">
                        <div className="symbol-item-row" style={{ justifyContent: 'space-between' }}>
                          <span className="rel-path mono">
                            job: {job.job_id}
                            {job.needs && job.needs.length > 0 ? ` (needs: ${job.needs.join(', ')})` : ''}
                          </span>
                          <span className="type-badge small">{job.step_count ?? 0} steps</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {(inspection.inline_tests?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Inline tests" style={{ marginBottom: '6px' }}>
                    {inspection.inline_tests!.slice(0, 8).map((t, idx) => (
                      <li key={`it-${idx}`} className="relation-item-wrap">
                        <div className="symbol-item-row" style={{ justifyContent: 'space-between' }}>
                          <span className="rel-path mono">{t.name}</span>
                          <span className="type-badge small">{t.kind} · L{t.line}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {(inspection.operational_outgoing_edges?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Operational outgoing connections" style={{ marginBottom: '6px' }}>
                    {inspection.operational_outgoing_edges!.slice(0, 12).map((oedge) => (
                      <li key={`op-out-${oedge.id}`} className="relation-item-wrap">
                        <button
                          type="button"
                          className="symbol-item-btn"
                          onClick={() => {
                            const tgt = snapshot?.nodes.find((n) => n.id === oedge.target_file_id);
                            if (tgt) onSelectNode(tgt);
                          }}
                          title={oedge.target_file_id}
                        >
                          <span className="rel-path mono">→ {oedge.target_file_id.split('/').pop()}</span>
                          <span className="type-badge small">{formatOperationalCategory(oedge.category)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {(inspection.operational_incoming_edges?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Operational incoming connections" style={{ marginBottom: '6px' }}>
                    {inspection.operational_incoming_edges!.slice(0, 12).map((oedge) => (
                      <li key={`op-in-${oedge.id}`} className="relation-item-wrap">
                        <button
                          type="button"
                          className="symbol-item-btn"
                          onClick={() => {
                            const src = snapshot?.nodes.find((n) => n.id === oedge.source_file_id);
                            if (src) onSelectNode(src);
                          }}
                          title={oedge.source_file_id}
                        >
                          <span className="rel-path mono">{oedge.source_file_id.split('/').pop()} →</span>
                          <span className="type-badge small">{formatOperationalCategory(oedge.category)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {(inspection.service_orders?.length ?? 0) > 0 && (
                  <ul className="relation-list" aria-label="Compose services">
                    {inspection.service_orders!.slice(0, 8).map((svc) => (
                      <li key={`svc-${svc.service_name}`} className="relation-item-wrap">
                        <div className="symbol-item-row" style={{ justifyContent: 'space-between' }}>
                          <span className="rel-path mono">
                            service: {svc.service_name}
                            {svc.depends_on && svc.depends_on.length > 0 ? ` (depends_on: ${svc.depends_on.join(', ')})` : ''}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Related Checks & Verification Commands */}
            {(relatedChecksLoading || relatedChecks) && (
              <div className="relations-section" data-testid="inspector-related-checks">
                <div className="section-title">
                  <CheckCircle2 size={14} color="#34d399" />
                  <h4>Related Checks</h4>
                </div>
                {relatedChecksLoading ? (
                  <div className="loading-state" style={{ fontSize: '11px', padding: '6px 0' }}>
                    Querying related tests &amp; workflows...
                  </div>
                ) : relatedChecks ? (
                  <>
                    {!relatedChecks.coverage.operational_available && (
                      <div className="impact-cycle-alert" style={{ marginBottom: '6px' }}>
                        <span>Operational &amp; test indexing is not available on this snapshot.</span>
                      </div>
                    )}
                    {relatedChecks.direct_references.length > 0 && (
                      <ul className="relation-list" aria-label="Direct test references" style={{ marginBottom: '6px' }}>
                        {relatedChecks.direct_references.slice(0, 8).map((dref, idx) => (
                          <li key={`dref-${idx}`} className="relation-item-wrap">
                            <button
                              type="button"
                              className="symbol-item-btn"
                              onClick={() => {
                                const tgt = snapshot?.nodes.find((n) => n.id === dref.test_file);
                                if (tgt) onSelectNode(tgt);
                              }}
                              title={`${dref.test_file} (${dref.mechanism})`}
                            >
                              <span className="rel-path mono">{dref.test_file.split('/').pop()}</span>
                              <span className="type-badge small">{dref.classification}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {relatedChecks.possible_impact.length > 0 && (
                      <ul className="relation-list" aria-label="Possible test impact" style={{ marginBottom: '6px' }}>
                        {relatedChecks.possible_impact.slice(0, 6).map((pimp, idx) => (
                          <li key={`pimp-${idx}`} className="relation-item-wrap">
                            <button
                              type="button"
                              className="symbol-item-btn"
                              onClick={() => {
                                const tgt = snapshot?.nodes.find((n) => n.id === pimp.test_file);
                                if (tgt) onSelectNode(tgt);
                              }}
                              title={pimp.path.join(' → ')}
                            >
                              <span className="rel-path mono">{pimp.test_file.split('/').pop()}</span>
                              <span className="type-badge small">hop {pimp.depth}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {relatedChecks.check_invocations.length > 0 && (
                      <ul className="relation-list" aria-label="Workflow check invocations" style={{ marginBottom: '6px' }}>
                        {relatedChecks.check_invocations.slice(0, 6).map((inv, idx) => (
                          <li key={`inv-${idx}`} className="relation-item-wrap">
                            <button
                              type="button"
                              className="symbol-item-btn"
                              onClick={() => {
                                const tgt = snapshot?.nodes.find((n) => n.id === inv.owner_file);
                                if (tgt) onSelectNode(tgt);
                              }}
                              title={`${inv.owner_file}${inv.job_id ? ` [${inv.job_id}]` : ''}`}
                            >
                              <span className="rel-path mono">
                                {inv.owner_file.split('/').pop()}
                                {inv.job_id ? ` (${inv.job_id})` : ''}
                              </span>
                              <span className="type-badge small">
                                {inv.conditional ? 'conditional' : inv.relationship.replace('_', ' ')}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {relatedChecks.suggested_commands.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' }}>
                        {relatedChecks.suggested_commands.slice(0, 4).map((cmd, idx) => {
                          const cmdText = formatArgvCliCommand(cmd.argv).command;
                          const isCopied = copiedCheckCmdIdx === idx;
                          return (
                            <div
                              key={`cmd-${idx}`}
                              className="area-summary-card"
                              style={{ padding: '6px 8px', margin: 0 }}
                              data-testid={`suggested-check-cmd-${idx}`}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', marginBottom: '4px' }}>
                                <span className="type-badge small">
                                  {cmd.classification} · Not run
                                </span>
                                <button
                                  type="button"
                                  className="network-preset-btn"
                                  style={{ padding: '2px 6px', fontSize: '10px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                                  onClick={() => {
                                    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                                      void navigator.clipboard.writeText(cmdText);
                                      setCopiedCheckCmdIdx(idx);
                                      window.setTimeout(() => setCopiedCheckCmdIdx((cur) => (cur === idx ? null : cur)), 1500);
                                    }
                                  }}
                                  title="Copy suggested command (review before executing)"
                                >
                                  {isCopied ? <Check size={11} /> : <Copy size={11} />}
                                  <span>{isCopied ? 'Copied' : 'Copy'}</span>
                                </button>
                              </div>
                              <code className="mono" style={{ fontSize: '11px', display: 'block', wordBreak: 'break-all' }}>
                                {cmdText}
                              </code>
                              <div style={{ fontSize: '10px', color: 'var(--text-muted)', marginTop: '3px' }}>
                                Not run; review before executing ({cmd.reason}).
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {relatedChecks.coverage.operational_available &&
                      relatedChecks.direct_references.length === 0 &&
                      relatedChecks.possible_impact.length === 0 &&
                      relatedChecks.check_invocations.length === 0 &&
                      relatedChecks.suggested_commands.length === 0 && (
                        <div style={{ fontSize: '11px', color: 'var(--text-muted)', padding: '2px 0' }}>
                          No related tests or workflow checks detected for this file.
                        </div>
                      )}
                  </>
                ) : null}
              </div>
            )}

            {/* Historical Co-Change (On-Demand Git Correlation; Not a Dependency) */}
            {selectedNode && (
              <div className="relations-section" data-testid="inspector-cochange">
                <div className="section-title" style={{ justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Clock size={14} color="#a78bfa" />
                    <h4>Changed together</h4>
                  </div>
                  {networkViewMode === '3d' && onSwitchTo2D && (
                    <button
                      type="button"
                      className="network-preset-btn"
                      style={{ padding: '2px 6px', fontSize: '10px' }}
                      onClick={onSwitchTo2D}
                      title="Historical co-change overlays are rendered in 2D Graph"
                    >
                      View in 2D
                    </button>
                  )}
                </div>
                {!cochangeData && !cochangeLoading && !cochangeError && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <p style={{ margin: 0, fontSize: '11px', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                      Files changed together in first-parent Git history; correlation only, not a static dependency.
                    </p>
                    <button
                      type="button"
                      className="network-preset-btn"
                      data-testid="analyze-cochange-btn"
                      style={{ alignSelf: 'flex-start', padding: '5px 10px', fontSize: '11px' }}
                      onClick={() => {
                        cochangeAbortRef.current?.abort();
                        const ctrl = new AbortController();
                        cochangeAbortRef.current = ctrl;
                        const tok = requestTokenRef.current;
                        setCochangeLoading(true);
                        setCochangeError(null);
                        setSelectedCochangePair(null);
                        api
                          .getCochange(
                            { kind: 'file', entity: selectedNode.relative_path, rev: activeRev, commits: 200, minSupport: 2, limit: 25 },
                            ctrl.signal
                          )
                          .then((res) => {
                            if (tok !== requestTokenRef.current || ctrl.signal.aborted) return;
                            setCochangeData(res);
                            setCochangeLoading(false);
                          })
                          .catch((err) => {
                            if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
                            if (tok !== requestTokenRef.current) return;
                            setCochangeError(err instanceof Error ? err.message : 'Unable to sample Git history');
                            setCochangeLoading(false);
                          });
                      }}
                    >
                      Analyze history
                    </button>
                  </div>
                )}
                {cochangeLoading && (
                  <div className="loading-state" style={{ fontSize: '11px', padding: '6px 0' }}>
                    Sampling first-parent Git history...
                  </div>
                )}
                {cochangeError && (
                  <div className="impact-cycle-alert" style={{ marginBottom: '6px' }}>
                    <span>{cochangeError}</span>
                  </div>
                )}
                {cochangeData && (() => {
                  const completenessInfo = describeCochangeCompleteness(cochangeData);
                  const cliShort = formatCochangeCliCommand(
                    selectedNode.relative_path,
                    cochangeData.sample.anchor_commit.slice(0, 12)
                  );
                  const cliFull = formatCochangeCliCommand(
                    selectedNode.relative_path,
                    cochangeData.sample.anchor_commit
                  );
                  return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div style={{ fontSize: '11px', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                      {cochangeData.sample.coverage_summary}
                    </div>
                    {completenessInfo.notice && (
                      <div
                        data-testid="cochange-completeness-notice"
                        className={completenessInfo.isPartial ? 'impact-cycle-alert' : undefined}
                        style={
                          completenessInfo.isPartial
                            ? { fontSize: '11px', lineHeight: 1.4, marginBottom: '2px' }
                            : { fontSize: '11px', color: 'var(--text-muted)', lineHeight: 1.4 }
                        }
                      >
                        <span>{completenessInfo.notice}</span>
                      </div>
                    )}
                    <details style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                      <summary style={{ cursor: 'pointer' }}>History sample details</summary>
                      <div style={{ marginTop: '4px', lineHeight: 1.45 }}>
                        Anchor: <code className="mono">{cochangeData.sample.anchor_commit.slice(0, 7)}</code> ·
                        Policy: {cochangeData.sample.policy_version} ·
                        Usable: {cochangeData.sample.included_commits}/{cochangeData.sample.visited_commits} ·
                        Skipped merges: {cochangeData.sample.skipped_merges}, bulk: {cochangeData.sample.skipped_bulk}
                      </div>
                    </details>
                    {cochangeData.associations.length === 0 ? (
                      <div data-testid="cochange-empty-message" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                        {completenessInfo.emptyMessage}
                      </div>
                    ) : (
                      <ul className="relation-list" aria-label="Co-changed files">
                        {cochangeData.associations.slice(0, 12).map((assoc) => {
                          const peer = assoc.entity_a === selectedNode.relative_path ? assoc.entity_b : assoc.entity_a;
                          const selfCount = assoc.entity_a === selectedNode.relative_path ? assoc.changes_a : assoc.changes_b;
                          const isSelectedPair = selectedCochangePair?.pair_id === assoc.pair_id;
                          return (
                            <li key={assoc.pair_id} className="relation-item-wrap">
                              <button
                                type="button"
                                className="symbol-item-btn"
                                onClick={() => setSelectedCochangePair(isSelectedPair ? null : assoc)}
                                title={`${peer} — ${assoc.shared_changes} shared changes (${selfCount} changes to this file)`}
                              >
                                <span className="rel-path mono">{peer.split('/').pop()}</span>
                                <span className="type-badge small">
                                  {assoc.shared_changes} shared{assoc.jaccard != null ? ` · J=${assoc.jaccard.toFixed(2)}` : ''}
                                </span>
                              </button>
                              {isSelectedPair && (
                                <div className="area-summary-card" style={{ marginTop: '4px', padding: '7px 8px' }}>
                                  <div className="mono" style={{ fontSize: '10px', wordBreak: 'break-all', marginBottom: '4px' }}>
                                    {peer}
                                  </div>
                                  <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '6px' }}>
                                    {assoc.shared_changes} shared changes · {selfCount} changes to this file
                                  </div>
                                  <ul style={{ margin: '0 0 6px 0', paddingLeft: '14px', fontSize: '10px', lineHeight: 1.45 }}>
                                    {assoc.evidence.slice(0, 5).map((ev) => (
                                      <li key={ev.commit_sha}>
                                        <code className="mono">{ev.commit_sha.slice(0, 7)}</code> {ev.summary || '(no message)'}
                                        {onViewCommitInHistory && (
                                          <button
                                            type="button"
                                            className="network-preset-btn"
                                            style={{ marginLeft: '6px', padding: '1px 5px', fontSize: '9px' }}
                                            onClick={() => onViewCommitInHistory(ev.commit_sha)}
                                          >
                                            View commit
                                          </button>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                                    <code className="mono" style={{ fontSize: '10px', wordBreak: 'break-all' }}>
                                      {cliShort.command}
                                    </code>
                                    <button
                                      type="button"
                                      className="network-preset-btn"
                                      style={{ padding: '2px 6px', fontSize: '10px', flexShrink: 0 }}
                                      title={`Copy ${cliFull.shellLabel}`}
                                      onClick={() => {
                                        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                                          void navigator.clipboard.writeText(cliFull.command);
                                          setCopiedCochangeCli(true);
                                          window.setTimeout(() => setCopiedCochangeCli(false), 1500);
                                        }
                                      }}
                                    >
                                      {copiedCochangeCli ? 'Copied' : 'Copy CLI'}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                  );
                })()}
              </div>
            )}

            {/* Downstream Transitive Impact Analysis */}
            {impactLoading ? (
              <div className="relations-section impact-section">
                <div className="section-title">
                  <ArrowDownLeft size={14} color="#f59e0b" />
                  <h4>Downstream Impact</h4>
                </div>
                <div className="loading-state" style={{ fontSize: '11px', padding: '6px 0' }}>
                  Analyzing impact cascade...
                </div>
              </div>
            ) : (
              impactAnalysis && (
                <div className="relations-section impact-section">
                  <div
                    className="section-title"
                    onClick={() => setIsImpactExpanded(!isImpactExpanded)}
                    style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                    title={isImpactExpanded ? 'Collapse impact cascade' : 'Expand impact cascade'}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <ArrowDownLeft size={14} color="#f59e0b" />
                      <h4>
                        Downstream Impact ({impactAnalysis.total_impact_count}{' '}
                        {impactAnalysis.total_impact_count === 1 ? 'file' : 'files'})
                      </h4>
                    </div>
                    {isImpactExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </div>
                  {isImpactExpanded && (
                    <>
                      {impactAnalysis.is_part_of_cycle && (
                        <div className="impact-cycle-alert">
                          <Repeat size={12} color="#f59e0b" />
                          <span>Part of a circular dependency group</span>
                        </div>
                      )}
                      <div className="impact-stats-row">
                        <div className="impact-stat">
                          <span className="impact-stat-num">{impactAnalysis.direct_dependents_count}</span>
                          <span className="impact-stat-text">Direct dependents</span>
                        </div>
                        <div className="impact-stat">
                          <span className="impact-stat-num">{impactAnalysis.transitive_dependents_count}</span>
                          <span className="impact-stat-text">Transitive cascade</span>
                        </div>
                      </div>
                      {impactAnalysis.impacted_files.length > 0 && (
                        <div className="impact-files-list">
                          <span className="impact-list-heading">Cascade order:</span>
                          {(showAllImpact ? impactAnalysis.impacted_files : impactAnalysis.impacted_files.slice(0, 10)).map((imp) => {
                            const impNode = snapshot?.nodes.find(
                              (n) => n.id === imp.file_id || n.relative_path === imp.relative_path
                            );
                            return (
                              <button
                                key={imp.file_id}
                                type="button"
                                className="impact-item-btn clickable"
                                onClick={() => {
                                  if (impNode) onSelectNode(impNode);
                                }}
                                title={`Inspect ${imp.relative_path}`}
                              >
                                <span className="depth-badge">d{imp.depth}</span>
                                <span className="impact-path mono">{imp.relative_path}</span>
                                {imp.is_type_only && <span className="type-badge small">type</span>}
                              </button>
                            );
                          })}
                          {impactAnalysis.impacted_files.length > 10 && (
                            <button
                              type="button"
                              className="toggle-all-impact-btn"
                              onClick={() => setShowAllImpact(!showAllImpact)}
                              style={{
                                background: 'transparent',
                                border: '1px solid var(--border)',
                                borderRadius: '4px',
                                color: 'var(--text-secondary)',
                                fontSize: '11px',
                                padding: '4px 8px',
                                marginTop: '6px',
                                cursor: 'pointer',
                                display: 'block',
                                width: '100%',
                                textAlign: 'center',
                              }}
                            >
                              {showAllImpact
                                ? 'Show top 10 files'
                                : `Show all ${impactAnalysis.impacted_files.length} cascade files`}
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )
            )}

            {/* Source preview snippet */}
            {sourcePreview && (
              <div className="source-preview-section">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <h4 style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)' }}>Source Preview</h4>
                  <button
                    type="button"
                    className="path-copy-btn"
                    onClick={() => handleCopyCode(sourcePreview)}
                    title={copiedCode ? 'Copied code!' : 'Copy source snippet'}
                    aria-label="Copy source code"
                  >
                    {copiedCode ? <Check size={12} color="#2dd4bf" /> : <Copy size={12} />}
                  </button>
                </div>
                <pre className="source-code-block">
                  <code>{sourcePreview.slice(0, 1200)}</code>
                  {sourcePreview.length > 1200 && '...'}
                </pre>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
