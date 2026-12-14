import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Loader2, Plus, X, ArrowLeftRight } from 'lucide-react';
import { api, BranchSimilarityResponse } from '../transport/api';
import { BranchInfo, CommitSummary } from '../types/temporal';
import { BranchSimilarityMap } from '../inspector/BranchSimilarityMap';

const MAX_SNAPSHOT_COHORT = 16;

interface CohortMember {
  commit: string;
  label: string;
  branchId: string;
}

interface SnapshotSimilarityLensProps {
  baseCommit: string | null;
  targetCommit: string;
  baseLabel: string;
  targetLabel: string;
  loadedCommits: readonly CommitSummary[];
  availableBranches?: readonly BranchInfo[];
  onSetComparisonEndpoints?: (base: string, target: string) => void;
  onOpenRevision?: (commitId: string, label: string) => void;
}

export const SnapshotSimilarityLens: React.FC<SnapshotSimilarityLensProps> = ({
  baseCommit,
  targetCommit,
  baseLabel,
  targetLabel,
  loadedCommits,
  availableBranches = [],
  onSetComparisonEndpoints,
  onOpenRevision,
}) => {
  const [cohort, setCohort] = useState<CohortMember[]>(() => {
    const initial: CohortMember[] = [];
    if (baseCommit) {
      initial.push({
        commit: baseCommit,
        label: baseLabel || baseCommit.slice(0, 7),
        branchId: `base:${baseCommit.slice(0, 12)}`,
      });
    }
    if (targetCommit && targetCommit !== baseCommit) {
      initial.push({
        commit: targetCommit,
        label: targetLabel || targetCommit.slice(0, 7),
        branchId: `target:${targetCommit.slice(0, 12)}`,
      });
    }
    return initial;
  });

  // Reset seed endpoints when primary comparison pair changes while keeping extra pinned members up to cap
  useEffect(() => {
    setCohort((prev) => {
      const next: CohortMember[] = [];
      const seen = new Set<string>();
      const pushUnique = (item: CohortMember) => {
        const key = item.commit.toLowerCase();
        if (seen.has(key) || next.length >= MAX_SNAPSHOT_COHORT) return;
        seen.add(key);
        next.push(item);
      };
      if (baseCommit) {
        pushUnique({
          commit: baseCommit,
          label: baseLabel || baseCommit.slice(0, 7),
          branchId: `base:${baseCommit.slice(0, 12)}`,
        });
      }
      if (targetCommit) {
        pushUnique({
          commit: targetCommit,
          label: targetLabel || targetCommit.slice(0, 7),
          branchId: `target:${targetCommit.slice(0, 12)}`,
        });
      }
      for (const old of prev) {
        pushUnique(old);
      }
      return next;
    });
  }, [baseCommit, targetCommit, baseLabel, targetLabel]);

  const [lens, setLens] = useState<'history' | 'tree' | 'architecture'>('history');
  const [addCandidateSha, setAddCandidateSha] = useState<string>('');
  const [data, setData] = useState<BranchSimilarityResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  const lastFetchedRef = useRef<{ cohortKey: string; includesArch: boolean } | null>(null);

  const candidateOptions = useMemo(() => {
    const inCohort = new Set(cohort.map((c) => c.commit.toLowerCase()));
    const opts: CohortMember[] = [];
    const seen = new Set<string>();
    for (const b of availableBranches) {
      const key = b.commit_id.toLowerCase();
      if (!inCohort.has(key) && !seen.has(key)) {
        seen.add(key);
        opts.push({
          commit: b.commit_id,
          label: `${b.name} (${b.short_commit_id})`,
          branchId: b.full_ref,
        });
      }
    }
    for (const c of loadedCommits) {
      const key = c.hash.toLowerCase();
      if (!inCohort.has(key) && !seen.has(key)) {
        seen.add(key);
        opts.push({
          commit: c.hash,
          label: `${c.short_hash} · ${c.summary.slice(0, 40)}`,
          branchId: `commit:${c.short_hash}`,
        });
      }
      if (opts.length >= 60) break;
    }
    return opts;
  }, [cohort, availableBranches, loadedCommits]);

  useEffect(() => {
    if (candidateOptions.length > 0 && !candidateOptions.some((o) => o.commit === addCandidateSha)) {
      setAddCandidateSha(candidateOptions[0].commit);
    } else if (candidateOptions.length === 0) {
      setAddCandidateSha('');
    }
  }, [candidateOptions, addCandidateSha]);

  const fetchSimilarity = useCallback(
    (requestedCohort: CohortMember[], includeArch: boolean) => {
      if (requestedCohort.length < 2) {
        setData(null);
        setLoading(false);
        lastFetchedRef.current = null;
        return;
      }
      const cohortKey = requestedCohort.map((c) => c.commit).join(',');
      if (
        lastFetchedRef.current &&
        lastFetchedRef.current.cohortKey === cohortKey &&
        (lastFetchedRef.current.includesArch || !includeArch)
      ) {
        setLoading(false);
        return;
      }
      const reqId = ++reqIdRef.current;
      const ctrl = new AbortController();
      setLoading(true);
      setError(null);

      // Compute fast History + Tree first; only request expensive Architecture AST across cohort on demand!
      const metrics: Array<'history' | 'tree' | 'architecture'> = includeArch
        ? ['history', 'tree', 'architecture']
        : ['history', 'tree'];

      api
        .compareBranchSimilarity(
          {
            branches: requestedCohort.map((m) => ({
              branch_id: m.branchId,
              label: m.label,
              commit: m.commit,
            })),
            metrics,
          },
          ctrl.signal,
        )
        .then((res) => {
          if (reqId !== reqIdRef.current) return;
          lastFetchedRef.current = { cohortKey, includesArch: includeArch };
          setData(res);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (reqId !== reqIdRef.current) return;
          setLoading(false);
          if (err instanceof Error && err.name === 'AbortError') return;
          setError(err instanceof Error ? err.message : 'Failed to compute snapshot similarity');
        });

      return () => ctrl.abort();
    },
    [],
  );

  // Trigger fetch whenever cohort changes or user switches to architecture without cached architecture metrics
  const hasArchMetrics = Boolean(
    data?.computed_metrics?.includes('architecture') || (data && !data.computed_metrics),
  );
  useEffect(() => {
    return fetchSimilarity(cohort, lens === 'architecture');
  }, [cohort, lens === 'architecture', fetchSimilarity]);

  const handleAddMember = () => {
    if (cohort.length >= MAX_SNAPSHOT_COHORT || !addCandidateSha) return;
    const picked = candidateOptions.find((o) => o.commit === addCandidateSha);
    if (!picked) return;
    setCohort((prev) =>
      prev.length >= MAX_SNAPSHOT_COHORT ||
      prev.some((p) => p.commit.toLowerCase() === picked.commit.toLowerCase())
        ? prev
        : [...prev, picked],
    );
  };

  const handleRemoveMember = (commitSha: string) => {
    setCohort((prev) => prev.filter((p) => p.commit.toLowerCase() !== commitSha.toLowerCase()));
  };

  const twoPointPair = cohort.length === 2 && data?.pairs.length === 1 ? data.pairs[0] : null;

  return (
    <div className="snapshot-similarity-panel" data-testid="snapshot-similarity-panel">
      <div className="snapshot-sim-cohort-head">
        <span>Snapshot cohort ({cohort.length}/{MAX_SNAPSHOT_COHORT} max)</span>
        <span className="snapshot-sim-subnote">Structural Jaccard distance (sim-v1)</span>
      </div>

      <div className="snapshot-sim-chips">
        {cohort.map((m) => (
          <div key={m.commit} className="snapshot-sim-chip">
            <span className="snapshot-sim-chip-lbl" title={m.commit}>
              {m.label}
            </span>
            {onSetComparisonEndpoints && baseCommit && m.commit !== baseCommit && (
              <button
                type="button"
                className="snapshot-sim-endpoint-btn"
                title={`Compare Base A with ${m.commit.slice(0, 7)}`}
                aria-label={`Set ${m.commit.slice(0, 7)} as Target B`}
                onClick={() => onSetComparisonEndpoints(baseCommit, m.commit)}
              >
                <ArrowLeftRight size={10} />
              </button>
            )}
            <button
              type="button"
              className="snapshot-sim-remove-btn"
              aria-label={`Remove ${m.label} from similarity cohort`}
              onClick={() => handleRemoveMember(m.commit)}
            >
              <X size={10} />
            </button>
          </div>
        ))}
      </div>

      <div className="snapshot-sim-add-row">
        <select
          className="snapshot-sim-select"
          value={addCandidateSha}
          disabled={cohort.length >= MAX_SNAPSHOT_COHORT || candidateOptions.length === 0}
          onChange={(e) => setAddCandidateSha(e.target.value)}
          aria-label="Add commit or branch to similarity cohort"
        >
          {candidateOptions.length === 0 ? (
            <option value="">No additional loaded commits available</option>
          ) : (
            candidateOptions.map((opt) => (
              <option key={opt.commit} value={opt.commit}>
                {opt.label}
              </option>
            ))
          )}
        </select>
        <button
          type="button"
          className="secondary-action"
          disabled={
            cohort.length >= MAX_SNAPSHOT_COHORT ||
            !addCandidateSha ||
            candidateOptions.length === 0
          }
          onClick={handleAddMember}
        >
          <Plus size={12} />
          <span>Add snapshot</span>
        </button>
      </div>

      {cohort.length < 2 && (
        <div className="snapshot-sim-empty">
          Add at least 2 distinct snapshots to measure similarity.
        </div>
      )}

      {loading && (
        <div className="snapshot-sim-loading" role="status">
          <Loader2 size={14} className="spin" />
          <span>
            {lens === 'architecture' && !hasArchMetrics
              ? `Analyzing static architecture across ${cohort.length} snapshots...`
              : `Computing snapshot similarity (${cohort.length} commits)...`}
          </span>
        </div>
      )}

      {error && (
        <div className="compare-graph-error" role="alert">
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {!loading && !error && twoPointPair && data && (
        <div className="snapshot-sim-two-point">
          <div className="similarity-lens-bar" role="tablist" aria-label="Similarity lens">
            {(['history', 'tree', 'architecture'] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={lens === k}
                className={`similarity-lens-btn ${lens === k ? 'active' : ''}`}
                onClick={() => setLens(k)}
              >
                {k === 'history' ? 'History' : k === 'tree' ? 'File content' : 'Static architecture'}
              </button>
            ))}
          </div>
          <div className="snapshot-sim-pair-metrics">
            <div className="snapshot-sim-metric-card">
              <span className="inspector-label">History overlap</span>
              <span className="mono">
                {Math.round((1 - twoPointPair.ancestry_jaccard) * 100)}% similar
              </span>
            </div>
            <div className="snapshot-sim-metric-card">
              <span className="inspector-label">File tree blobs</span>
              <span className="mono">
                {Math.round((1 - twoPointPair.tree_identity_jaccard) * 100)}% identical
              </span>
            </div>
            <div className="snapshot-sim-metric-card">
              <span className="inspector-label">Static architecture</span>
              <span className="mono">
                {lens === 'architecture' || hasArchMetrics
                  ? `${Math.round((1 - twoPointPair.architecture_edge_jaccard) * 100)}% similar`
                  : 'Click tab to analyze'}
              </span>
            </div>
          </div>
          <p className="snapshot-sim-subnote">
            Add a 3rd commit or branch above to render the 2D MDS spatial map across snapshots.
          </p>
        </div>
      )}

      {!loading && !error && data && data.nodes.length >= 3 && (
        <BranchSimilarityMap
          data={data}
          activeLens={lens}
          onLensChange={(nextLens) => setLens(nextLens)}
          candidateActionLabel={(refName) =>
            onSetComparisonEndpoints ? `Compare with ${refName}` : `Open snapshot`
          }
          onOpenCandidate={(_, commitId, label) => {
            if (onSetComparisonEndpoints && baseCommit && commitId !== baseCommit) {
              onSetComparisonEndpoints(baseCommit, commitId);
            } else {
              onOpenRevision?.(commitId, label);
            }
          }}
        />
      )}
    </div>
  );
};
