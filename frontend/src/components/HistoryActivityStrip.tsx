import React, { useMemo } from 'react';
import { CommitMembershipStatus, CommitSummary } from '../types/temporal';
import { buildActivityStripBins, MAX_ACTIVITY_STRIP_BINS } from '../graphs/temporal/evolutionLayout';

interface HistoryActivityStripProps {
  commits: readonly CommitSummary[];
  totalCommits: number | null;
  selectedCommitHash: string | null;
  activeThemeMemberHashes?: ReadonlySet<string> | null;
  searchMatchHashes?: ReadonlySet<string> | null;
  membershipByHash?: ReadonlyMap<string, CommitMembershipStatus> | null;
  onJumpToCommitHash: (hash: string) => void;
}

export const HistoryActivityStrip: React.FC<HistoryActivityStripProps> = ({
  commits,
  totalCommits,
  selectedCommitHash,
  activeThemeMemberHashes,
  searchMatchHashes,
  membershipByHash,
  onJumpToCommitHash,
}) => {
  const bins = useMemo(
    () =>
      buildActivityStripBins(commits, {
        selectedCommitHash,
        themeMatchHashes: activeThemeMemberHashes,
        searchMatchHashes,
        membershipByHash,
        maxBins: MAX_ACTIVITY_STRIP_BINS,
      }),
    [commits, selectedCommitHash, activeThemeMemberHashes, searchMatchHashes, membershipByHash],
  );

  const maxCount = useMemo(
    () => Math.max(1, ...bins.map((b) => b.commitCount)),
    [bins],
  );

  if (commits.length === 0) return null;

  return (
    <div className="history-activity-strip" role="region" aria-label="Loaded commit activity strip">
      <div className="history-activity-strip-head">
        <span className="history-activity-strip-label">
          Loaded commits ({commits.length}
          {totalCommits !== null && totalCommits > commits.length ? ` of ${totalCommits}` : ''})
        </span>
        <span className="history-activity-strip-hint">Click slice to jump</span>
      </div>
      <div className="history-activity-strip-bars" role="list">
        {bins.map((bin) => {
          const heightPct = Math.max(22, Math.round((bin.commitCount / maxCount) * 100));
          const classes = ['history-activity-bin'];
          if (bin.selectedInside) classes.push('selected');
          if (bin.themeMatchCount > 0) classes.push('theme-hit');
          if (bin.searchMatchCount > 0) classes.push('search-hit');
          if (bin.comparisonMatchCount > 0) classes.push('compare-hit');
          const title = `Commits ${bin.startIndex + 1}–${bin.endIndexExclusive} (${bin.commitCount} commit${bin.commitCount === 1 ? '' : 's'}${bin.mergeCount > 0 ? `, ${bin.mergeCount} merge` : ''}${bin.themeMatchCount > 0 ? `, ${bin.themeMatchCount} theme` : ''})`;
          return (
            <div key={bin.binIndex} role="listitem" className="history-activity-bin-item">
              <button
                type="button"
                className={classes.join(' ')}
                title={title}
                aria-label={title}
                onClick={() => onJumpToCommitHash(bin.leadCommitHash)}
              >
                <span className="history-activity-bin-fill" style={{ height: `${heightPct}%` }} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};
