import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  GitCompare,
  Layers,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { api } from '../transport/api';
import {
  CompareHistoryGraphNode,
  CompareHistoryGraphResult,
  ComparePatchMatchesResult,
  PatchMatchGroup,
} from '../types/temporal';
import { formatRelativeTime } from '../graphs/temporal/temporalLayout';

interface HistoryCompareGraphProps {
  baseCommit: string | null;
  targetCommit: string;
  baseLabel: string;
  targetLabel: string;
  onSelectCommitHash?: (commitHash: string) => void;
  onOpenRevision?: (commitHash: string, label: string) => void;
}

const RELATION_SUMMARY: Record<string, string> = {
  same_commit: 'Same commit',
  base_ancestor_of_target: 'Base A is an ancestor of Target B',
  target_ancestor_of_base: 'Target B is an ancestor of Base A',
  diverged: 'Diverged branches with shared ancestry',
  unrelated: 'Disjoint histories (no shared merge base found)',
};

const UNAVAILABLE_REASON_LABEL: Record<string, string> = {
  merge_commit: 'merge commit (multi-parent)',
  binary_or_mode_only: 'binary or mode-only change',
  empty_diff: 'empty commit diff',
  excluded_files_only: 'excluded/redacted files only',
  patch_too_large: 'diff exceeded size safety cap',
};

export const HistoryCompareGraph: React.FC<HistoryCompareGraphProps> = ({
  baseCommit,
  targetCommit,
  baseLabel,
  targetLabel,
  onSelectCommitHash,
  onOpenRevision,
}) => {
  const [graph, setGraph] = useState<CompareHistoryGraphResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [matchPatchesEnabled, setMatchPatchesEnabled] = useState(false);
  const [patchMatches, setPatchMatches] = useState<ComparePatchMatchesResult | null>(null);
  const [patchLoading, setPatchLoading] = useState(false);
  const [patchError, setPatchError] = useState<string | null>(null);
  const [activePatchId, setActivePatchId] = useState<string | null>(null);

  const graphReqRef = useRef(0);
  const patchReqRef = useRef(0);

  useEffect(() => {
    if (!targetCommit) return;
    const reqId = ++graphReqRef.current;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    setMatchPatchesEnabled(false);
    setPatchMatches(null);
    setPatchError(null);
    setActivePatchId(null);

    api
      .getCompareHistoryGraph(
        {
          base: baseCommit,
          target: targetCommit,
          limit_per_side: 120,
          shared_limit: 24,
        },
        ctrl.signal,
      )
      .then((res) => {
        if (reqId !== graphReqRef.current) return;
        setGraph(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqId !== graphReqRef.current) return;
        setError(err instanceof Error ? err.message : 'Failed to load comparison graph');
        setLoading(false);
      });

    return () => ctrl.abort();
  }, [baseCommit, targetCommit]);

  const baseOnlyNodes = useMemo(
    () => (graph ? graph.nodes.filter((n) => n.side === 'base_only') : []),
    [graph],
  );
  const targetOnlyNodes = useMemo(
    () => (graph ? graph.nodes.filter((n) => n.side === 'target_only') : []),
    [graph],
  );
  const sharedNodes = useMemo(
    () => (graph ? graph.nodes.filter((n) => n.side === 'shared') : []),
    [graph],
  );

  const canMatchPatches = Boolean(
    graph &&
      baseCommit &&
      baseCommit !== targetCommit &&
      graph.total_base_only > 0 &&
      graph.total_target_only > 0,
  );

  useEffect(() => {
    if (!matchPatchesEnabled || !canMatchPatches || !baseCommit || !graph) {
      return;
    }
    const reqId = ++patchReqRef.current;
    const ctrl = new AbortController();
    setPatchLoading(true);
    setPatchError(null);

    api
      .getComparePatchMatches(
        {
          base: baseCommit,
          target: targetCommit,
          base_commits: baseOnlyNodes.slice(0, 60).map((n) => n.hash),
          target_commits: targetOnlyNodes.slice(0, 60).map((n) => n.hash),
        },
        ctrl.signal,
      )
      .then((res) => {
        if (reqId !== patchReqRef.current) return;
        setPatchMatches(res);
        setPatchLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqId !== patchReqRef.current) return;
        setPatchError(err instanceof Error ? err.message : 'Failed to compute patch correspondence');
        setPatchLoading(false);
      });

    return () => ctrl.abort();
  }, [matchPatchesEnabled, canMatchPatches, baseCommit, targetCommit, graph, baseOnlyNodes, targetOnlyNodes]);

  const patchGroupsByCommit = useMemo(() => {
    const map = new Map<string, PatchMatchGroup[]>();
    if (!patchMatches) return map;
    for (const grp of patchMatches.groups) {
      for (const h of [...grp.base_commits, ...grp.target_commits]) {
        const list = map.get(h) ?? [];
        list.push(grp);
        map.set(h, list);
      }
    }
    return map;
  }, [patchMatches]);

  const unavailableByCommit = useMemo(() => {
    const map = new Map<string, string>();
    if (!patchMatches) return map;
    for (const u of patchMatches.unavailable) {
      map.set(u.commit_hash, u.reason);
    }
    return map;
  }, [patchMatches]);

  const renderCommitCard = (node: CompareHistoryGraphNode) => {
    const groups = patchGroupsByCommit.get(node.hash) ?? [];
    const unavailReason = unavailableByCommit.get(node.hash);
    const isPatchHighlighted =
      activePatchId !== null && groups.some((g) => g.patch_id === activePatchId);

    return (
      <div
        key={node.hash}
        className={`compare-graph-node side-${node.side} ${isPatchHighlighted ? 'patch-highlighted' : ''}`}
      >
        <div className="compare-graph-node-top">
          <button
            type="button"
            className="compare-graph-node-btn"
            onClick={() => onSelectCommitHash?.(node.hash)}
            title={`Inspect commit ${node.hash}`}
          >
            <code className="mono">{node.short_hash}</code>
            {node.is_base_endpoint && <span className="cg-pill base">Base A</span>}
            {node.is_target_endpoint && <span className="cg-pill target">Target B</span>}
            {node.is_merge_base && <span className="cg-pill shared">Merge base</span>}
            {node.parent_hashes.length > 1 && <span className="cg-pill merge">Merge</span>}
          </button>
          {onOpenRevision && (
            <button
              type="button"
              className="cg-open-rev-btn"
              title={`Open snapshot at ${node.short_hash}`}
              aria-label={`Open snapshot at ${node.short_hash}`}
              onClick={() => onOpenRevision(node.hash, node.short_hash)}
            >
              <ExternalLink size={11} />
            </button>
          )}
        </div>
        <div className="compare-graph-node-summary" title={node.summary || undefined}>
          {node.summary || '(no commit message)'}
        </div>
        <div className="compare-graph-node-meta">
          <span>{node.author_name}</span>
          <span>{formatRelativeTime(node.author_timestamp)}</span>
          {groups.map((grp) => (
            <button
              key={grp.patch_id}
              type="button"
              className={`cg-patch-pill ${grp.is_ambiguous ? 'ambiguous' : ''} ${
                activePatchId === grp.patch_id ? 'active' : ''
              }`}
              onClick={() =>
                setActivePatchId((prev) => (prev === grp.patch_id ? null : grp.patch_id))
              }
              title={
                grp.is_ambiguous
                  ? `Ambiguous patch-id ${grp.patch_id.slice(0, 8)} (${grp.base_commits.length} Base ↔ ${grp.target_commits.length} Target; not Git ancestry)`
                  : `Equivalent patch-id ${grp.patch_id.slice(0, 8)} (patch content similarity, not Git ancestry)`
              }
            >
              <span>
                Patch {grp.patch_id.slice(0, 7)}
                {grp.is_ambiguous
                  ? ` · Ambiguous (${grp.base_commits.length}↔${grp.target_commits.length})`
                  : ''}
              </span>
            </button>
          ))}
          {unavailReason && (
            <span
              className="cg-unavail-pill"
              title={`Patch-ID unavailable: ${UNAVAILABLE_REASON_LABEL[unavailReason] ?? unavailReason}`}
            >
              No patch-ID ({UNAVAILABLE_REASON_LABEL[unavailReason] ?? unavailReason})
            </span>
          )}
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div className="compare-graph-state">
        <Loader2 size={15} className="spin" />
        <span>Building bounded comparison commit graph...</span>
      </div>
    );
  }

  if (error || !graph) {
    return (
      <div className="compare-graph-error" role="alert">
        <AlertTriangle size={14} />
        <span>{error ?? 'Comparison graph unavailable.'}</span>
      </div>
    );
  }

  return (
    <div className="compare-graph-panel" data-testid="compare-history-graph">
      <div className="compare-graph-header">
        <div className="compare-graph-rel-banner">
          <GitCompare size={14} />
          <span>{RELATION_SUMMARY[graph.relation] ?? graph.relation}</span>
          {graph.same_tree && <span className="cg-pill same-tree">Identical tree</span>}
          {graph.merge_bases.length > 1 && (
            <span className="cg-pill shared">{graph.merge_bases.length} merge bases</span>
          )}
        </div>
        <div className="compare-graph-actions">
          {canMatchPatches && (
            <label className="compare-patch-toggle">
              <input
                type="checkbox"
                checked={matchPatchesEnabled}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setMatchPatchesEnabled(checked);
                  if (!checked) {
                    ++patchReqRef.current;
                    setPatchLoading(false);
                    setPatchMatches(null);
                    setPatchError(null);
                    setActivePatchId(null);
                  }
                }}
              />
              <span>Match equivalent patches</span>
            </label>
          )}
        </div>
      </div>

      {(graph.base_only_truncated || graph.target_only_truncated || graph.shared_truncated) && (
        <div className="compare-graph-trunc-note" role="status">
          Bounded slice shown: {baseOnlyNodes.length} of {graph.total_base_only} Base-only commits ·{' '}
          {targetOnlyNodes.length} of {graph.total_target_only} Target-only commits
          {graph.shared_truncated ? ` · shared trunk capped at ${sharedNodes.length}` : ''}.
        </div>
      )}

      {matchPatchesEnabled && (
        <div className="compare-patch-status-bar">
          {patchLoading ? (
            <span className="compare-patch-loading">
              <Loader2 size={12} className="spin" /> Computing git patch-id --stable correspondence (up to 60 commits/side)...
            </span>
          ) : patchError ? (
            <span className="compare-patch-err">{patchError}</span>
          ) : patchMatches ? (
            <div className="compare-patch-summary">
              <div className="compare-patch-summary-line">
                <Sparkles size={12} />
                <span>
                  {patchMatches.groups.length === 0
                    ? `No matching patches across ${patchMatches.scanned_base_count} Base & ${patchMatches.scanned_target_count} Target commits.`
                    : `${patchMatches.groups.length} equivalent patch group${patchMatches.groups.length === 1 ? '' : 's'} (content-equivalent via git patch-id --stable, not ancestry).`}
                </span>
              </div>
              {patchMatches.groups.length > 0 && (
                <div className="compare-patch-groups-list">
                  {patchMatches.groups.map((grp) => (
                    <button
                      key={grp.patch_id}
                      type="button"
                      className={`cg-patch-correspondence-row ${
                        activePatchId === grp.patch_id ? 'active' : ''
                      }`}
                      onClick={() =>
                        setActivePatchId((prev) => (prev === grp.patch_id ? null : grp.patch_id))
                      }
                    >
                      <span className="cg-dotted-sample" aria-hidden="true" />
                      <code className="mono">{grp.patch_id.slice(0, 8)}</code>
                      <span>
                        Base [{grp.base_commits.map((h) => h.slice(0, 7)).join(', ')}] ↔ Target [
                        {grp.target_commits.map((h) => h.slice(0, 7)).join(', ')}]
                      </span>
                      {grp.is_ambiguous && <span className="cg-pill merge">Ambiguous</span>}
                      {grp.partial_due_to_exclusions && (
                        <span className="cg-pill shared">Excludes ignored paths</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      {/* Diverged / Side-by-Side Comparison Lanes */}
      <div className="compare-graph-lanes-grid">
        <div className="compare-graph-lane-col base">
          <div className="compare-graph-lane-head">
            <span className="cg-pill base">Base A</span>
            <span className="mono compare-graph-lane-name">{baseLabel || 'Root'}</span>
            <span className="compare-graph-lane-count">{graph.total_base_only} unique</span>
          </div>
          {baseOnlyNodes.length === 0 ? (
            <div className="compare-graph-lane-empty">
              {baseCommit ? 'No commits unique to Base A.' : 'Root commit baseline (empty initial tree).'}
            </div>
          ) : (
            <div className="compare-graph-node-list">{baseOnlyNodes.map(renderCommitCard)}</div>
          )}
        </div>

        <div className="compare-graph-lane-col target">
          <div className="compare-graph-lane-head">
            <span className="cg-pill target">Target B</span>
            <span className="mono compare-graph-lane-name">{targetLabel}</span>
            <span className="compare-graph-lane-count">{graph.total_target_only} unique</span>
          </div>
          {targetOnlyNodes.length === 0 ? (
            <div className="compare-graph-lane-empty">No commits unique to Target B.</div>
          ) : (
            <div className="compare-graph-node-list">{targetOnlyNodes.map(renderCommitCard)}</div>
          )}
        </div>
      </div>

      {/* Shared Ancestry Trunk */}
      <div className="compare-graph-shared-trunk">
        <div className="compare-graph-lane-head">
          <Layers size={13} />
          <span>Shared ancestry trunk</span>
          <span className="compare-graph-lane-count">{sharedNodes.length} shown</span>
        </div>
        {sharedNodes.length === 0 ? (
          <div className="compare-graph-lane-empty">
            No shared ancestor commits within bounded repository history.
          </div>
        ) : (
          <div className="compare-graph-node-list shared">{sharedNodes.map(renderCommitCard)}</div>
        )}
      </div>

      {/* Accessible Comparison Graph Data Table */}
      <table className="sr-only" aria-label="Comparison commit graph nodes">
        <thead>
          <tr>
            <th>Commit</th>
            <th>Side</th>
            <th>Author</th>
            <th>Summary</th>
          </tr>
        </thead>
        <tbody>
          {graph.nodes.map((n) => (
            <tr key={n.hash}>
              <td>{n.short_hash}</td>
              <td>{n.side}</td>
              <td>{n.author_name}</td>
              <td>{n.summary}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
