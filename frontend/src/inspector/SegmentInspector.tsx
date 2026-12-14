import React from 'react';
import { GitCommit, Layers, Maximize2, ArrowLeftRight, X } from 'lucide-react';
import { CommitSummary } from '../types/temporal';
import { EvolutionSegmentItem } from '../graphs/temporal/evolutionLayout';
import { formatRelativeTime } from '../graphs/temporal/temporalLayout';

interface SegmentInspectorProps {
  segment: EvolutionSegmentItem;
  isExpanded: boolean;
  activeThemeMemberHashes?: ReadonlySet<string> | null;
  onExpandToggle: (segmentId: string) => void;
  onSelectCommit: (commit: CommitSummary) => void;
  onCompareRange?: (baseHash: string, targetHash: string) => void;
  onClose: () => void;
}

export const SegmentInspector: React.FC<SegmentInspectorProps> = ({
  segment,
  isExpanded,
  activeThemeMemberHashes,
  onExpandToggle,
  onSelectCommit,
  onCompareRange,
  onClose,
}) => {
  const newest = segment.newestCommit;
  const oldest = segment.oldestCommit;
  const compareBaseHash = segment.oldestParentHash ?? oldest.hash;
  const compareBaseLabel = segment.oldestParentHash
    ? `parent ${segment.oldestParentHash.slice(0, 7)}`
    : oldest.short_hash;
  const themeMatches = activeThemeMemberHashes
    ? segment.members.filter((m) => activeThemeMemberHashes.has(m.hash)).length
    : 0;

  return (
    <div className="inspector-panel" data-testid="segment-inspector">
      <div className="inspector-header">
        <div className="inspector-title-row">
          <Layers size={15} />
          <span className="inspector-title">Linear Segment ({segment.members.length} commits)</span>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onClose}
          aria-label="Close segment inspector"
        >
          <X size={15} />
        </button>
      </div>

      <div className="inspector-section">
        <div className="segment-meta-grid">
          <div>
            <span className="inspector-label">Newest</span>
            <code className="mono">{newest.short_hash}</code>
          </div>
          <div>
            <span className="inspector-label">Oldest</span>
            <code className="mono">{oldest.short_hash}</code>
          </div>
          <div>
            <span className="inspector-label">Span</span>
            <span>
              {formatRelativeTime(oldest.author_timestamp)} – {formatRelativeTime(newest.author_timestamp)}
            </span>
          </div>
          {themeMatches > 0 && (
            <div>
              <span className="inspector-label">Theme overlay</span>
              <span>
                {themeMatches} of {segment.members.length} matched
              </span>
            </div>
          )}
        </div>

        {(segment.membershipMix.baseOnly > 0 ||
          segment.membershipMix.targetOnly > 0 ||
          segment.membershipMix.shared > 0) && (
          <div className="segment-mix-note">
            Comparison side:{' '}
            {segment.membershipMix.baseOnly > 0
              ? `${segment.membershipMix.baseOnly} Base-only `
              : ''}
            {segment.membershipMix.targetOnly > 0
              ? `${segment.membershipMix.targetOnly} Target-only `
              : ''}
            {segment.membershipMix.shared > 0
              ? `${segment.membershipMix.shared} Shared`
              : ''}
          </div>
        )}

        <div className="segment-actions-row">
          <button
            type="button"
            className="secondary-action"
            onClick={() => onExpandToggle(segment.segmentId)}
          >
            <Maximize2 size={13} />
            <span>{isExpanded ? 'Collapse segment' : 'Expand into commits'}</span>
          </button>

          {onCompareRange && compareBaseHash.toLowerCase() !== newest.hash.toLowerCase() && (
            <button
              type="button"
              className="secondary-action"
              onClick={() => onCompareRange(compareBaseHash, newest.hash)}
              title={`Compare ${compareBaseHash} -> ${newest.hash}`}
            >
              <ArrowLeftRight size={13} />
              <span>
                Compare ({compareBaseLabel} → {newest.short_hash})
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="inspector-section">
        <div className="inspector-label" style={{ marginBottom: 6 }}>
          Member commits (newest first)
        </div>
        <ul className="segment-member-list">
          {segment.members.map((m) => {
            const isThemeHit = activeThemeMemberHashes?.has(m.hash) ?? false;
            return (
              <li key={m.hash}>
                <button
                  type="button"
                  className={`segment-member-btn ${isThemeHit ? 'theme-hit' : ''}`}
                  onClick={() => onSelectCommit(m)}
                >
                  <GitCommit size={12} />
                  <code className="mono">{m.short_hash}</code>
                  <span className="segment-member-summary" title={m.summary}>{m.summary}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
};
