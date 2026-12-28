import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  DependencyPathResult,
  FileNode,
  GraphSnapshot,
  PathDirection,
  RelationshipScope,
  ScopedDependencyPathResult,
} from '../types/graph';
import { api } from '../transport/api';
import { AiTaskPanel } from '../components/AiTaskPanel';
import { AiContextSelector } from '../types/ai';
import {
  Route,
  ArrowRight,
  ArrowLeftRight,
  X,
  Compass,
  Layers,
  FileCode,
  AlertCircle,
  CheckCircle2,
  Info,
} from 'lucide-react';

interface PathExplorerProps {
  initialSourceNode: FileNode | null;
  initialTargetNode?: FileNode | null;
  initialResult?: DependencyPathResult | null;
  initialDirection?: PathDirection;
  initialIncludeTypes?: boolean;
  initialShowSourceDropdown?: boolean;
  initialShowTargetDropdown?: boolean;
  initialExpandedEdgeId?: string | null;
  initialLoading?: boolean;
  initialError?: string | null;
  snapshot: GraphSnapshot | null;
  onSelectNode: (node: FileNode) => void;
  onClose: () => void;
  onActivePathChange?: (result: DependencyPathResult | null) => void;
  relationshipScope?: RelationshipScope;
  onSwitchTo3D?: () => void;
  onExplore2D?: (node: FileNode) => void;
  pathOutOfScopeIn2D?: boolean;
  onRevealPathIn2D?: () => void;
  activeRev?: string | null;
  aiContext?: AiContextSelector;
  aiReady?: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    repoId?: string;
  } | null;
  onOpenAiSettings?: () => void;
}

export const PathExplorer: React.FC<PathExplorerProps> = ({
  initialSourceNode,
  initialTargetNode = null,
  initialResult = null,
  initialDirection = 'outgoing',
  initialIncludeTypes = true,
  initialShowSourceDropdown = false,
  initialShowTargetDropdown = false,
  initialExpandedEdgeId = null,
  initialLoading = false,
  initialError = null,
  snapshot,
  onSelectNode,
  onClose,
  onActivePathChange,
  relationshipScope: initialRelationshipScope = 'source',
  onSwitchTo3D,
  onExplore2D,
  pathOutOfScopeIn2D = false,
  onRevealPathIn2D,
  activeRev = null,
  aiContext,
  aiReady = null,
  onOpenAiSettings,
}) => {
  const [sourceId, setSourceId] = useState<string>(initialSourceNode?.id || '');
  const [targetId, setTargetId] = useState<string>(initialTargetNode?.id || '');
  const [sourceQuery, setSourceQuery] = useState<string>(initialSourceNode?.relative_path || '');
  const [targetQuery, setTargetQuery] = useState<string>(initialTargetNode?.relative_path || '');
  const [direction, setDirection] = useState<PathDirection>(initialDirection);
  const [includeTypes, setIncludeTypes] = useState<boolean>(initialIncludeTypes);
  const [pathScope, setPathScope] = useState<RelationshipScope>(initialRelationshipScope);
  const [loading, setLoading] = useState<boolean>(initialLoading);
  const [result, setResult] = useState<DependencyPathResult | null>(initialResult);
  const [error, setError] = useState<string | null>(initialError);
  const [expandedEdgeId, setExpandedEdgeId] = useState<string | null>(initialExpandedEdgeId);

  const [showSourceDropdown, setShowSourceDropdown] = useState(initialShowSourceDropdown);
  const [showTargetDropdown, setShowTargetDropdown] = useState(initialShowTargetDropdown);

  const [sourceOption, setSourceOption] = useState(0);
  const [targetOption, setTargetOption] = useState(0);

  const abortControllerRef = useRef<AbortController | null>(null);

  // Clean unmounting: cancel any pending in-flight path discovery requests
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  // A new external source replaces the field; typing must not restore the initial selection.
  useEffect(() => {
    if (initialSourceNode) {
      setSourceId(initialSourceNode.id);
      setSourceQuery(initialSourceNode.relative_path);
    }
  }, [initialSourceNode?.id]);

  const nodes = snapshot?.nodes || [];

  const filteredSourceNodes = useMemo(() => {
    const q = sourceQuery.toLowerCase();
    return nodes
      .filter((n) => n.relative_path.toLowerCase().includes(q))
      .slice(0, 8);
  }, [nodes, sourceQuery]);

  const filteredTargetNodes = useMemo(() => {
    const q = targetQuery.toLowerCase();
    return nodes
      .filter((n) => n.relative_path.toLowerCase().includes(q))
      .slice(0, 8);
  }, [nodes, targetQuery]);

  const handleSwapEndpoints = () => {
    const prevSrcId = sourceId;
    const prevSrcQuery = sourceQuery;
    setSourceId(targetId);
    setSourceQuery(targetQuery);
    setTargetId(prevSrcId);
    setTargetQuery(prevSrcQuery);
  };

  const executeSearch = async (
    src: string,
    tgt: string,
    dir: PathDirection,
    types: boolean,
    scope: RelationshipScope = pathScope
  ) => {
    if (!src || !tgt) return;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setLoading(true);
    setError(null);

    try {
      const raw = await api.getDependencyPath(src, tgt, dir, types, controller.signal, activeRev, scope);
      if (controller.signal.aborted || abortControllerRef.current !== controller) return;
      let res: DependencyPathResult;
      if (scope !== 'source' && raw.status === 'found') {
        const scoped = raw as unknown as Extract<ScopedDependencyPathResult, { status: 'found' }>;
        res = {
          status: 'found',
          path: {
            nodes: scoped.path.nodes,
            hops: scoped.path.hops,
            is_type_only: scoped.path.is_type_only,
            edges: scoped.path.hops_detail.map((h, idx) => ({
              id: `scoped-${idx}-${h.source_file_id}->${h.target_file_id}`,
              source_file_id: h.source_file_id,
              target_file_id: h.target_file_id,
              relationship_kind: 'Import',
              resolution_status: 'ResolvedInternal',
              evidence: [
                {
                  source_file_id: h.source_file_id,
                  import_specifier: `[${h.layer}] ${h.label}`,
                  line: 0,
                  column: 0,
                  relationship_kind: 'Import',
                  is_type_only: false,
                },
              ],
            })),
          },
        };
      } else {
        res = raw;
      }
      setResult(res);
      onActivePathChange?.(res);
    } catch (err: unknown) {
      if (controller.signal.aborted || abortControllerRef.current !== controller) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      setResult(null);
      onActivePathChange?.(null);
    } finally {
      if (abortControllerRef.current === controller) setLoading(false);
    }
  };

  useEffect(() => {
    abortControllerRef.current?.abort();
    setLoading(false);
    setError(null);
    if (sourceId && targetId && sourceId !== targetId) {
      void executeSearch(sourceId, targetId, direction, includeTypes, pathScope);
    } else if (sourceId && targetId && sourceId === targetId) {
      const res: DependencyPathResult = {
        status: 'same_file',
        file_id: sourceId,
        hops: 0,
      };
      setResult(res);
      onActivePathChange?.(res);
    } else {
      setResult(null);
      onActivePathChange?.(null);
    }
    return () => abortControllerRef.current?.abort();
  }, [sourceId, targetId, direction, includeTypes, pathScope, activeRev, snapshot?.revision]);

  const handleClear = () => {
    setTargetId('');
    setTargetQuery('');
    setResult(null);
    onActivePathChange?.(null);
  };

  return (
    <div className="path-explorer-panel" aria-label="Dependency Path Explorer">
      <div className="path-explorer-header">
        <div className="path-explorer-title">
          <Route size={16} color="#2dd4bf" />
          <span className="font-semibold">Dependency Path Explorer</span>
        </div>
        <div className="path-explorer-header-actions">
          <button
            type="button"
            className="btn-icon"
            onClick={handleSwapEndpoints}
            title="Swap source and target endpoints"
            aria-label="Swap endpoints"
          >
            <ArrowLeftRight size={14} />
          </button>
          <button
            type="button"
            className="btn-icon"
            onClick={onClose}
            title="Close Path Explorer"
            aria-label="Close"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="path-explorer-controls">
        <div className="path-field-group" style={{ marginBottom: '4px' }}>
          <span className="path-field-label">Relationship Scope</span>
          <div className="network-mode-switcher path-scope-switcher" role="radiogroup" aria-label="Path relationship scope" style={{ width: '100%' }}>
            {(['source', 'declared', 'api', 'operational', 'all'] as const).map((s) => (
              <button
                key={s}
                type="button"
                className={`mode-btn ${pathScope === s ? 'active' : ''}`}
                role="radio"
                aria-checked={pathScope === s}
                onClick={() => setPathScope(s)}
                style={{ flex: 1, justifyContent: 'center' }}
              >
                {s === 'source'
                  ? 'Source'
                  : s === 'declared'
                    ? 'Declared'
                    : s === 'api'
                      ? 'API'
                      : s === 'operational'
                        ? 'Checks'
                        : 'All'}
              </button>
            ))}
          </div>
        </div>
        {/* Source File Input */}
        <div className="path-field-group">
          <label htmlFor="source-file-input" className="path-field-label">
            From (Source)
          </label>
          <div className="path-input-wrapper">
            <input
              id="source-file-input"
              type="text"
              role="combobox"
              aria-autocomplete="list"
              className="path-search-input"
              placeholder="Search source file..."
              aria-expanded={showSourceDropdown && filteredSourceNodes.length > 0}
              aria-controls="path-source-options"
              aria-activedescendant={showSourceDropdown && filteredSourceNodes[sourceOption] ? `path-source-option-${sourceOption}` : undefined}
              onBlur={() => setShowSourceDropdown(false)}
              onKeyDown={event => {
                if (event.key === 'Escape') { setShowSourceDropdown(false); event.stopPropagation(); }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault(); setShowSourceDropdown(true);
                  setSourceOption(previous => Math.max(0, Math.min(filteredSourceNodes.length - 1, previous + (event.key === 'ArrowDown' ? 1 : -1))));
                }
                if (event.key === 'Enter' && showSourceDropdown && filteredSourceNodes[sourceOption]) {
                  event.preventDefault(); const node = filteredSourceNodes[sourceOption]; setSourceId(node.id); setSourceQuery(node.relative_path); setShowSourceDropdown(false);
                }
              }}
              value={sourceQuery}
              onChange={(e) => {
                setSourceQuery(e.target.value);
                setSourceId('');
                setSourceOption(0);
                setShowSourceDropdown(true);
              }}
              onFocus={() => setShowSourceDropdown(true)}
            />
            {showSourceDropdown && filteredSourceNodes.length > 0 && (
              <ul id="path-source-options" className="path-autocomplete-dropdown" role="listbox" aria-label="Matching source files">
                {filteredSourceNodes.map((n, index) => (
                  <li
                    key={n.id}
                    id={`path-source-option-${index}`}
                    className="path-autocomplete-item"
                    role="option"
                    aria-selected={index === sourceOption}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      setSourceId(n.id);
                      setSourceQuery(n.relative_path);
                      setShowSourceDropdown(false);
                    }}
                  >
                    <span className="filename font-medium">{n.filename}</span>
                    <span className="relpath text-muted text-xs">{n.relative_path}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Target File Input */}
        <div className="path-field-group">
          <label htmlFor="target-file-input" className="path-field-label">
            To (Destination)
          </label>
          <div className="path-input-wrapper">
            <input
              id="target-file-input"
              type="text"
              role="combobox"
              aria-autocomplete="list"
              className="path-search-input"
              placeholder="Search destination file..."
              aria-expanded={showTargetDropdown && filteredTargetNodes.length > 0}
              aria-controls="path-target-options"
              aria-activedescendant={showTargetDropdown && filteredTargetNodes[targetOption] ? `path-target-option-${targetOption}` : undefined}
              onBlur={() => setShowTargetDropdown(false)}
              onKeyDown={event => {
                if (event.key === 'Escape') { setShowTargetDropdown(false); event.stopPropagation(); }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault(); setShowTargetDropdown(true);
                  setTargetOption(previous => Math.max(0, Math.min(filteredTargetNodes.length - 1, previous + (event.key === 'ArrowDown' ? 1 : -1))));
                }
                if (event.key === 'Enter' && showTargetDropdown && filteredTargetNodes[targetOption]) {
                  event.preventDefault(); const node = filteredTargetNodes[targetOption]; setTargetId(node.id); setTargetQuery(node.relative_path); setShowTargetDropdown(false);
                }
              }}
              value={targetQuery}
              onChange={(e) => {
                setTargetQuery(e.target.value);
                setTargetId('');
                setTargetOption(0);
                setShowTargetDropdown(true);
              }}
              onFocus={() => setShowTargetDropdown(true)}
            />
            {showTargetDropdown && filteredTargetNodes.length > 0 && (
              <ul id="path-target-options" className="path-autocomplete-dropdown" role="listbox" aria-label="Matching destination files">
                {filteredTargetNodes.map((n, index) => (
                  <li
                    key={n.id}
                    id={`path-target-option-${index}`}
                    className="path-autocomplete-item"
                    role="option"
                    aria-selected={index === targetOption}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      setTargetId(n.id);
                      setTargetQuery(n.relative_path);
                      setShowTargetDropdown(false);
                    }}
                  >
                    <span className="filename font-medium">{n.filename}</span>
                    <span className="relpath text-muted text-xs">{n.relative_path}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Direction & Filter Settings */}
        <div className="path-options-row">
          <div className="direction-toggle-group" role="group" aria-label="Path search direction">
            <button
              type="button"
              aria-pressed={direction === 'outgoing'}
              onClick={() => setDirection('outgoing')}
              className={`direction-btn ${direction === 'outgoing' ? 'active' : ''}`}
              title="Find how source depends on destination"
            >
              Uses (A → B)
            </button>
            <button
              type="button"
              aria-pressed={direction === 'incoming'}
              onClick={() => setDirection('incoming')}
              className={`direction-btn ${direction === 'incoming' ? 'active' : ''}`}
              title="Find how destination depends on source"
            >
              Used by (B → A)
            </button>
          </div>

          <label className="type-toggle-label">
            <input
              type="checkbox"
              checked={includeTypes}
              onChange={(e) => setIncludeTypes(e.target.checked)}
            />
            <span>Include Types</span>
          </label>
        </div>
      </div>

      {/* Results Area */}
      <div className="path-results-container">
        {loading && (
          <div className="path-loading-state" role="status">
            <div className="spinner" />
            <span>Tracing dependency path...</span>
          </div>
        )}

        {error && (
          <div className="path-error-alert" role="alert">
            <AlertCircle size={14} color="#ef4444" />
            <span>{error}</span>
          </div>
        )}

        {!loading && result && (
          <>
            {result.status === 'same_file' && (
              <div className="path-status-card info">
                <Info size={14} color="#2dd4bf" />
                <span>Source and destination are the same file (0 hops).</span>
              </div>
            )}

            {result.status === 'not_found' && (
              <div className="path-status-card warning">
                <AlertCircle size={14} color="#f59e0b" />
                <span>
                  No directed source dependency path found between these files
                  {!includeTypes ? ' (type-only references are currently excluded)' : ''}.
                  {(() => {
                    const srcNode = snapshot?.nodes.find((n) => n.id === sourceId || n.relative_path === sourceQuery);
                    const tgtNode = snapshot?.nodes.find((n) => n.id === targetId || n.relative_path === targetQuery);
                    const notes: string[] = [];
                    if (srcNode && srcNode.analysis_status !== 'Analyzed') {
                      notes.push(`source status is ${srcNode.analysis_status}`);
                    }
                    if (tgtNode && tgtNode.analysis_status !== 'Analyzed') {
                      notes.push(`target status is ${tgtNode.analysis_status}`);
                    }
                    return notes.length > 0
                      ? ` Note: ${notes.join(', ')}; build/API/runtime links are not indexed yet.`
                      : ' Absence of an import path does not rule out build, API, or configuration links.';
                  })()}
                </span>
              </div>
            )}

            {result.status === 'missing_endpoint' && (
              <div className="path-status-card warning">
                <AlertCircle size={14} color="#f59e0b" />
                <span>
                  Endpoint &ldquo;{result.missing_file_id}&rdquo; is not in the indexed repository snapshot.
                </span>
              </div>
            )}

            {result.status === 'found' && (
              <div className="path-found-container">
                <div className="path-summary-banner">
                  <CheckCircle2 size={14} color="#2dd4bf" />
                  <span className="path-summary-text">
                    <strong>{result.path.nodes[0].split('/').pop()}</strong> connects to{' '}
                    <strong>{result.path.nodes[result.path.nodes.length - 1].split('/').pop()}</strong>{' '}
                    through {Math.max(0, result.path.nodes.length - 2)} intermediate file
                    {result.path.nodes.length - 2 === 1 ? '' : 's'} ({result.path.hops} hop
                    {result.path.hops === 1 ? '' : 's'}).
                  </span>
                </div>

                {result.path.is_type_only && (
                  <div className="path-type-note">
                    <span className="type-badge small">Type-Only Path</span>
                    <span className="text-xs text-muted">
                      This path consists entirely of type-only relationships.
                    </span>
                  </div>
                )}

                {/* Ordered Path List */}
                <ol className="path-step-list">
                  {result.path.nodes.map((nodeId, idx) => {
                    const isLast = idx === result.path.nodes.length - 1;
                    const edge = !isLast ? result.path.edges[idx] : null;
                    const nodeObj = nodes.find((n) => n.id === nodeId);
                    const filename = nodeId.split('/').pop() || nodeId;

                    return (
                      <li key={nodeId} className="path-step-item">
                        <div className="path-step-node">
                          <span className="path-step-index">{idx + 1}</span>
                          <button
                            type="button"
                            className="path-node-btn clickable"
                            onClick={() => {
                              if (nodeObj) onSelectNode(nodeObj);
                            }}
                            title={`Inspect ${nodeId}`}
                          >
                            <FileCode size={13} className="node-icon" />
                            <span className="node-filename font-medium">{filename}</span>
                            <span className="node-path text-xs text-muted">{nodeId}</span>
                          </button>
                          {nodeObj && onExplore2D && (
                            <button
                              type="button"
                              className="explore-2d-btn"
                              onClick={() => onExplore2D(nodeObj)}
                              title={`Focus ${filename} in 2D Relationships`}
                              style={{
                                background: 'transparent',
                                border: 'none',
                                color: 'var(--text-muted)',
                                padding: '2px 4px',
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                              }}
                            >
                              <Compass size={12} />
                            </button>
                          )}
                        </div>

                        {!isLast && edge && (
                          <div className="path-step-edge">
                            <div className="edge-connector-line">
                              <ArrowRight size={12} className="edge-arrow" />
                            </div>
                            <div className="edge-info-badge">
                              <span
                                className={`rel-kind-tag ${
                                  edge.relationship_kind === 'TypeOnly'
                                    ? 'type-only'
                                    : 'runtime'
                                }`}
                              >
                                {edge.relationship_kind}
                              </span>
                              {edge.evidence.length > 0 && (
                                <button
                                  type="button"
                                  className="evidence-toggle-btn"
                                  onClick={() =>
                                    setExpandedEdgeId(
                                      expandedEdgeId === edge.id ? null : edge.id
                                    )
                                  }
                                  title="View import evidence"
                                >
                                  {expandedEdgeId === edge.id ? 'Hide evidence' : 'Evidence'}
                                </button>
                              )}
                            </div>

                            {expandedEdgeId === edge.id && edge.evidence.length > 0 && (
                              <div className="edge-evidence-panel">
                                {edge.evidence.map((ev, eIdx) => (
                                  <div key={eIdx} className="evidence-item text-xs">
                                    <span className="mono specifier">{ev.import_specifier}</span>
                                    {ev.line && (
                                      <span className="line-info text-muted">
                                        line {ev.line}
                                        {ev.column ? `:${ev.column}` : ''}
                                      </span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>

                {pathOutOfScopeIn2D && (
                  <div
                    className="path-out-of-scope-notice"
                    role="status"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '8px 10px',
                      marginBottom: 10,
                      borderRadius: 6,
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-surface)',
                      fontSize: 12,
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <span>Outside current 2D scope.</span>
                    {onRevealPathIn2D && (
                      <button
                        type="button"
                        className="btn secondary"
                        onClick={onRevealPathIn2D}
                      >
                        Reveal in 2D
                      </button>
                    )}
                  </div>
                )}

                <div className="path-actions-footer" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {onSwitchTo3D && (
                    <button
                      type="button"
                      className="btn secondary"
                      onClick={onSwitchTo3D}
                      title="View path highlight in 3D Overview"
                    >
                      <Layers size={12} style={{ marginRight: '4px' }} />
                      View in 3D
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={handleClear}
                    title="Clear current path exploration"
                  >
                    Clear Path
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {sourceId && targetId && sourceId !== targetId && aiContext && onOpenAiSettings && (
          <div style={{ marginTop: '12px' }}>
            <AiTaskPanel
              taskKey={`path-rel:${activeRev ?? `wt:${snapshot?.revision ?? 0}`}:${sourceId}->${targetId}:${includeTypes}`}
              autoEligible
              selectionReference={{
                kind: 'file_pair',
                first_path:
                  snapshot?.nodes.find((n) => n.id === sourceId)?.relative_path ?? sourceId,
                second_path:
                  snapshot?.nodes.find((n) => n.id === targetId)?.relative_path ?? targetId,
              }}
              buttonLabel={
                result?.status === 'not_found'
                  ? 'Explore possible relationship'
                  : 'Explain relationship'
              }
              prepareArgs={{
                task_kind: 'relationship_overview',
                context: aiContext,
                source_file: sourceId,
                target_file: targetId,
                include_type_only: includeTypes,
              }}
              aiReady={aiReady}
              onOpenAiSettings={onOpenAiSettings}
              onInspectPath={(path) => {
                const target = snapshot?.nodes.find((n) => n.relative_path === path || n.id === path);
                if (target) onSelectNode(target);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
};
