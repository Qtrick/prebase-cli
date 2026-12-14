import React, { useMemo, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { BranchSimilarityResponse } from '../transport/api';
import { computeClassicalMds2D } from '../utils/branchSimilarityMds';
import { useAiAskAbout } from '../components/AiTaskSession';

export type SimilarityLens = 'history' | 'tree' | 'architecture';

interface BranchSimilarityMapProps {
  data: BranchSimilarityResponse;
  onOpenCandidate: (branchRef: string, commitId: string, label: string) => void;
  activeLens?: SimilarityLens;
  onLensChange?: (lens: SimilarityLens) => void;
  candidateActionLabel?: (refLabel: string) => string;
}

const LENS_LABELS: Record<SimilarityLens, string> = {
  history: 'History',
  tree: 'File content',
  architecture: 'Static architecture',
};

export const BranchSimilarityMap: React.FC<BranchSimilarityMapProps> = ({
  data,
  onOpenCandidate,
  activeLens,
  onLensChange,
  candidateActionLabel,
}) => {
  const [internalLens, setInternalLens] = useState<SimilarityLens>('architecture');
  const lens = activeLens ?? internalLens;
  const setLens = (next: SimilarityLens) => {
    setInternalLens(next);
    onLensChange?.(next);
  };
  const [selectedIdx, setSelectedIdx] = useState<number>(data.nodes.length > 1 ? 1 : 0);
  const askAbout = useAiAskAbout();

  const matrix = useMemo(() => {
    const n = data.nodes.length;
    const mat: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
    for (const pair of data.pairs) {
      const dist =
        lens === 'history'
          ? pair.ancestry_jaccard
          : lens === 'tree'
            ? pair.tree_identity_jaccard
            : pair.architecture_edge_jaccard;
      if (pair.a_index < n && pair.b_index < n) {
        mat[pair.a_index][pair.b_index] = dist;
        mat[pair.b_index][pair.a_index] = dist;
      }
    }
    return mat;
  }, [data, lens]);

  const layout = useMemo(() => computeClassicalMds2D(matrix, 0), [matrix]);

  const svgPoints = useMemo(() => {
    const pts = layout.points;
    if (pts.length === 0) return [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const rawSpanX = maxX - minX;
    const rawSpanY = maxY - minY;
    const pad = 34;
    const w = 280 - pad * 2;
    const h = 180 - pad * 2;
    const basePts = pts.map((p) => ({
      x: rawSpanX < 1e-6 ? pad + w / 2 : pad + ((p.x - minX) / rawSpanX) * w,
      y: rawSpanY < 1e-6 ? pad + h / 2 : pad + ((p.y - minY) / rawSpanY) * h,
    }));
    // Deterministically separate degenerate / zero-distance coincident points so markers & labels never overlap
    const spreadRadius = rawSpanX < 1e-6 && rawSpanY < 1e-6 ? 34 : 18;
    const result = basePts.map((pt) => ({ ...pt, dx: 0, dy: 0 }));
    for (let i = 0; i < result.length; i++) {
      const cluster: number[] = [i];
      for (let j = i + 1; j < result.length; j++) {
        if (Math.hypot(result[j].x - result[i].x, result[j].y - result[i].y) < 16) {
          cluster.push(j);
        }
      }
      if (cluster.length > 1) {
        cluster.forEach((memberIdx, k) => {
          if (result[memberIdx].dx !== 0 || result[memberIdx].dy !== 0) return;
          const angle = (k * 2 * Math.PI) / cluster.length - Math.PI / 2;
          result[memberIdx].dx = Math.cos(angle) * spreadRadius;
          result[memberIdx].dy = Math.sin(angle) * spreadRadius;
        });
      }
    }
    return result.map((pt) => ({
      x: Math.max(24, Math.min(256, pt.x + pt.dx)),
      y: Math.max(24, Math.min(162, pt.y + pt.dy)),
    }));
  }, [layout]);

  const effectiveSelectedIdx =
    selectedIdx >= 0 && selectedIdx < data.nodes.length
      ? selectedIdx
      : data.nodes.length > 1
        ? 1
        : 0;
  const selectedNode = data.nodes[effectiveSelectedIdx] ?? data.nodes[0];
  const refNode = data.nodes[0];

  return (
    <div className="similarity-map-box" data-testid="branch-similarity-map">
      <div className="similarity-lens-bar" role="tablist" aria-label="Similarity lens">
        {(['history', 'tree', 'architecture'] as SimilarityLens[]).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={lens === k}
            className={`similarity-lens-btn ${lens === k ? 'active' : ''}`}
            onClick={() => setLens(k)}
          >
            {LENS_LABELS[k]}
          </button>
        ))}
      </div>

      <svg
        className="similarity-svg"
        viewBox="0 0 280 180"
        aria-hidden="true"
      >
        {svgPoints.length > 1 &&
          svgPoints.map((pt, idx) => {
            if (idx === 0) return null;
            const isSel = idx === effectiveSelectedIdx;
            return (
              <line
                key={`line-${idx}`}
                x1={svgPoints[0].x}
                y1={svgPoints[0].y}
                x2={pt.x}
                y2={pt.y}
                stroke={isSel ? 'var(--accent-sky, #38bdf8)' : 'rgba(148, 163, 184, 0.35)'}
                strokeWidth={isSel ? 1.8 : 1}
                strokeDasharray={isSel ? undefined : '3 3'}
              />
            );
          })}
        {svgPoints.map((pt, idx) => {
          const node = data.nodes[idx];
          const isRef = idx === 0;
          const isSel = idx === effectiveSelectedIdx;
          const label = node.labels[0] ?? node.commit.slice(0, 7);
          return (
            <g
              key={node.node_id}
              className="similarity-node"
              onClick={() => setSelectedIdx(idx)}
              style={{ cursor: 'pointer' }}
            >
              <circle
                cx={pt.x}
                cy={pt.y}
                r={isRef ? 7 : isSel ? 6.5 : 5.5}
                fill={
                  isRef
                    ? 'var(--accent-purple, #a78bfa)'
                    : isSel
                      ? 'var(--accent-sky, #38bdf8)'
                      : 'var(--text-secondary, #64748b)'
                }
                stroke="var(--bg-primary, #0f172a)"
                strokeWidth={1.5}
              />
              <text
                x={pt.x}
                y={pt.y - 10}
                textAnchor="middle"
                fontSize="9"
                fill="currentColor"
              >
                {label.length > 16 ? `${label.slice(0, 14)}..` : label}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="similarity-node-selector" role="group" aria-label="Snapshot similarity nodes">
        {data.nodes.map((node, idx) => {
          const label = node.labels[0] ?? node.commit.slice(0, 7);
          const isRef = idx === 0;
          const isSel = idx === effectiveSelectedIdx;
          return (
            <button
              key={node.node_id}
              type="button"
              className={`similarity-node-pill ${isSel ? 'active' : ''}`}
              aria-pressed={isSel}
              onClick={() => setSelectedIdx(idx)}
            >
              {label}{isRef ? ' (ref)' : ''}
            </button>
          );
        })}
      </div>

      <div className="similarity-meta-row">
        <span>
          Projection: {layout.method === 'classical-mds' ? '2D Classical MDS' : 'Reference-Radial'}{' '}
          (stress {layout.stress.toFixed(2)})
        </span>
        {selectedNode && refNode && effectiveSelectedIdx !== 0 && (
          <button
            type="button"
            className="ai-secondary-btn"
            onClick={() =>
              onOpenCandidate(
                selectedNode.branch_ids[0] ?? selectedNode.labels[0],
                selectedNode.commit,
                selectedNode.labels[0] ?? selectedNode.commit.slice(0, 7)
              )
            }
          >
            {candidateActionLabel ? candidateActionLabel(refNode.labels[0]) : `Compare with ${refNode.labels[0]}`}
          </button>
        )}
      </div>

      {askAbout && (
        <button
          type="button"
          className="ai-secondary-btn ai-ask-btn"
          onClick={() => {
            const labels = data.nodes.map((n) => n.labels.join(', ')).join('; ');
            askAbout(
              `Compare the architectural and history differences across these branches: ${labels}.`
            );
          }}
        >
          <MessageSquare size={12} />
          <span>Ask about branches</span>
        </button>
      )}

      {data.caveats.length > 0 && (
        <ul className="similarity-caveats">
          {data.caveats.map((c, idx) => (
            <li key={idx}>{c}</li>
          ))}
        </ul>
      )}

      <details className="ai-tech-details">
        <summary>How distance is measured ({data.metric_version})</summary>
        <p className="ai-micro-note">
          Each lens computes symmetric Jaccard distance (0 = identical, 1 = disjoint) independently
          for every pair of commits: History compares reachable commits, File content compares
          tracked (path, blob) pairs, and Static architecture compares canonical dependency edges.
        </p>
        <table className="similarity-table" aria-label="Branch similarity distances">
          <thead>
            <tr>
              <th>Pair</th>
              <th>History</th>
              <th>Files</th>
              <th>Arch</th>
            </tr>
          </thead>
          <tbody>
            {data.pairs.map((p) => {
              const aLabel = data.nodes[p.a_index]?.labels[0] ?? `n${p.a_index}`;
              const bLabel = data.nodes[p.b_index]?.labels[0] ?? `n${p.b_index}`;
              return (
                <tr key={`${p.a_index}-${p.b_index}`}>
                  <td>
                    {aLabel} ↔ {bLabel}
                  </td>
                  <td className="mono">{p.ancestry_jaccard.toFixed(2)}</td>
                  <td className="mono">{p.tree_identity_jaccard.toFixed(2)}</td>
                  <td className="mono">{p.architecture_edge_jaccard.toFixed(2)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
    </div>
  );
};
