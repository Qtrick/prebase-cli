import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch, Loader2 } from 'lucide-react';
import { AiTaskPanel } from '../components/AiTaskPanel';
import {
  api,
  BranchSimilarityResponse,
  MultiBranchComparisonResponse,
} from '../transport/api';
import { BranchSimilarityMap } from './BranchSimilarityMap';
import { BranchInfo, ComparisonMode } from '../types/temporal';
import { deriveComparisonBranchChoices } from '../utils/branchChoices';

interface MultiBranchPanelProps {
  referenceCommit: string;
  referenceRef: string;
  mode: ComparisonMode;
  aiReady?: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    repoId?: string;
  } | null;
  surfaceActive?: boolean;
  onOpenAiSettings?: () => void;
  onOpenCandidate: (branchRef: string, commitId: string, label: string) => void;
  onInspectPath?: (path: string) => void;
}

export const MultiBranchPanel: React.FC<MultiBranchPanelProps> = ({
  referenceCommit,
  referenceRef,
  mode,
  aiReady = null,
  surfaceActive = true,
  onOpenAiSettings,
  onOpenCandidate,
  onInspectPath,
}) => {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [selectedRefs, setSelectedRefs] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);
  const [result, setResult] = useState<MultiBranchComparisonResponse | null>(null);
  const [similarityResult, setSimilarityResult] = useState<BranchSimilarityResponse | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'map'>('list');
  const [error, setError] = useState<string | null>(null);
  const compareAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    compareAbortRef.current?.abort();
    compareAbortRef.current = null;
    setBranches([]);
    setSelectedRefs([]);
    setResult(null);
    setSimilarityResult(null);
    setError(null);
    setComparing(false);
    return () => {
      compareAbortRef.current?.abort();
      compareAbortRef.current = null;
    };
  }, [referenceCommit, referenceRef, mode]);

  useEffect(() => {
    if (!open || branches.length > 0) return;
    let active = true;
    const controller = new AbortController();
    setLoadingBranches(true);
    api
      .getGitBranches(controller.signal)
      .then((catalog) => {
        if (!active) return;
        const derived = deriveComparisonBranchChoices(catalog.branches, catalog.current_ref);
        const rawByRef = new Map(catalog.branches.map((b) => [b.full_ref, b]));
        const candidates = derived.primaryChoices
          .filter((c) => c.fullRef !== referenceRef && c.commitId !== referenceCommit)
          .map((c) => rawByRef.get(c.fullRef))
          .filter((b): b is BranchInfo => Boolean(b));
        setBranches(candidates);
        setSelectedRefs(candidates.slice(0, 4).map((b) => b.full_ref));
      })
      .catch((err) => {
        if (active && !(err instanceof DOMException && err.name === 'AbortError')) {
          setError('Unable to load branch catalog.');
        }
      })
      .finally(() => {
        if (active) setLoadingBranches(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [open, branches.length, referenceRef, referenceCommit]);

  const toggleBranch = (fullRef: string) => {
    setSelectedRefs((prev) => {
      if (prev.includes(fullRef)) return prev.filter((r) => r !== fullRef);
      if (prev.length >= 4) return prev;
      return [...prev, fullRef];
    });
  };

  const selectedCandidates = branches
    .filter((b) => selectedRefs.includes(b.full_ref))
    .map((b) => ({
      branch_id: b.name,
      label: b.name,
      commit: b.commit_id,
    }));

  async function handleRunCompare() {
    if (selectedCandidates.length === 0) return;
    compareAbortRef.current?.abort();
    const controller = new AbortController();
    compareAbortRef.current = controller;
    setComparing(true);
    setError(null);
    try {
      const simBranches = [
        { branch_id: referenceRef, label: referenceRef.replace(/^refs\/heads\//, ''), commit: referenceCommit },
        ...selectedCandidates,
      ];
      const [resp, simResp] = await Promise.all([
        api.compareMultiBranch(
          {
            reference_commit: referenceCommit,
            reference_label: referenceRef,
            candidates: selectedCandidates,
            mode,
          },
          controller.signal
        ),
        api.compareBranchSimilarity({ branches: simBranches }, controller.signal).catch(() => null),
      ]);
      if (compareAbortRef.current !== controller) return;
      setResult(resp);
      setSimilarityResult(simResp);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (compareAbortRef.current !== controller) return;
      setError(err instanceof Error ? err.message : 'Multi-branch comparison failed.');
    } finally {
      if (compareAbortRef.current === controller) {
        compareAbortRef.current = null;
        setComparing(false);
      }
    }
  }

  return (
    <div className="comp-section-block">
      <button
        type="button"
        className="comp-lane-toggle"
        aria-expanded={open}
        onClick={() => setOpen((p) => !p)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <GitBranch size={13} />
        <span>Compare Multiple Branches (up to 4)</span>
      </button>

      {open && (
        <div className="comp-commit-lane-body">
          {loadingBranches && (
            <div className="comp-empty-note">
              <Loader2 size={12} className="spin" /> Loading branches...
            </div>
          )}
          {!loadingBranches && branches.length === 0 && (
            <div className="comp-empty-note">
              No other branches with distinct commits available.
            </div>
          )}
          {branches.length > 0 && (
            <>
              <div className="comp-hotspot-list">
                {branches.slice(0, 12).map((b) => {
                  const checked = selectedRefs.includes(b.full_ref);
                  return (
                    <label key={b.full_ref} className="ai-consent-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && selectedRefs.length >= 4}
                        onChange={() => toggleBranch(b.full_ref)}
                      />
                      <span className="mono">{b.name}</span>
                      <span className="mono ai-dim">({b.short_commit_id})</span>
                    </label>
                  );
                })}
              </div>
              <div className="ai-preview-actions">
                <button
                  type="button"
                  className="ai-primary-btn"
                  disabled={comparing || selectedCandidates.length === 0}
                  onClick={() => void handleRunCompare()}
                >
                  {comparing ? 'Comparing...' : `Compare ${selectedCandidates.length} branches`}
                </button>
              </div>
            </>
          )}

          {error && <div className="inspector-error">{error}</div>}

          {result && (
            <div className="comp-hotspot-list">
              {similarityResult && (
                <div className="similarity-view-toggle" role="tablist" aria-label="Multi-branch view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === 'list'}
                    className={`similarity-lens-btn ${viewMode === 'list' ? 'active' : ''}`}
                    onClick={() => setViewMode('list')}
                  >
                    Branch deltas
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === 'map'}
                    className={`similarity-lens-btn ${viewMode === 'map' ? 'active' : ''}`}
                    onClick={() => setViewMode('map')}
                  >
                    Similarity map
                  </button>
                </div>
              )}

              {viewMode === 'map' && similarityResult ? (
                <BranchSimilarityMap data={similarityResult} onOpenCandidate={onOpenCandidate} />
              ) : (
                <>
                  {result.candidates.map((cand) => (
                <button
                  key={cand.branch_id}
                  type="button"
                  className="area-relation-btn"
                  onClick={() => onOpenCandidate(cand.branch_id, cand.commit, cand.label)}
                  title="Open 2-branch comparison for this branch"
                >
                  <GitBranch size={13} />
                  <span className="comp-commit-row-text">
                    <span className="comp-commit-row-title">{cand.label}</span>
                    <span className="comp-commit-row-meta mono">
                      {cand.changed_file_count} files · +{cand.total_additions}/-{cand.total_deletions} ·
                      rels +{cand.relationship_counts.added}/-{cand.relationship_counts.removed}/~
                      {cand.relationship_counts.changed}
                    </span>
                  </span>
                </button>
              ))}

              {result.shared_paths.length > 0 && (
                <div className="comp-empty-note">
                  <strong>Shared changed paths ({result.shared_paths.length}):</strong>{' '}
                  {result.shared_paths
                    .slice(0, 5)
                    .map((p) => `${p.key} (${p.branch_ids.join(', ')})`)
                    .join('; ')}
                </div>
              )}
              {result.shared_areas.length > 0 && (
                <div className="comp-empty-note">
                  <strong>Shared areas ({result.shared_areas.length}):</strong>{' '}
                  {result.shared_areas
                    .slice(0, 5)
                    .map((a) => `${a.key} (${a.branch_ids.join(', ')})`)
                    .join('; ')}
                </div>
              )}
              {result.shared_edges.length > 0 && (
                <div className="comp-empty-note">
                  <strong>Shared dependency edges ({result.shared_edges.length}):</strong>{' '}
                  {result.shared_edges
                    .slice(0, 3)
                    .map((e) => `${e.key} (${e.branch_ids.join(', ')})`)
                    .join('; ')}
                </div>
              )}
                </>
              )}

              {onOpenAiSettings && (
                <AiTaskPanel
                  taskKey={`multi_branch:${result.reference_commit}:${result.candidates.map((c) => c.branch_id).join(',')}`}
                  buttonLabel="Summarize multi-branch"
                  autoEligible
                  prepareArgs={{
                    task_kind: 'multi_branch_overview',
                    reference_commit: result.reference_commit,
                    reference_label: result.reference_label ?? undefined,
                    candidates: result.candidates.map((c) => ({
                      branch_id: c.branch_id,
                      label: c.label,
                      commit: c.commit,
                    })),
                    semantics: result.semantics,
                  }}
                  aiReady={aiReady}
                  surfaceActive={surfaceActive && open}
                  onOpenAiSettings={onOpenAiSettings}
                  onInspectPath={onInspectPath}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
