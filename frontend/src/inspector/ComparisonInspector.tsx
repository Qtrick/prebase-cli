import React, { useEffect, useState, useRef } from 'react';
import { api } from '../transport/api';
import {
  CommitSummary,
  ComparisonFileEntry,
  FileDiffPatch,
} from '../types/temporal';
import { ActiveComparisonState } from '../utils/comparisonGraph';
import {
  ArrowLeft,
  ChevronRight,
  Eye,
  FileDiff,
  GitCommit,
  Loader2,
  PanelRightClose,
  X,
} from 'lucide-react';

interface ComparisonInspectorProps {
  comparison: ActiveComparisonState;
  selectedEntry: ComparisonFileEntry | null;
  onSelectEntry: (entry: ComparisonFileEntry | null) => void;
  onSelectCommit: (commit: CommitSummary) => void;
  onBackToBranchTips: () => void;
  onOpenRevision: (commitId: string, label: string) => void;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  onExit: () => void;
}

export const ComparisonInspector: React.FC<ComparisonInspectorProps> = ({
  comparison,
  selectedEntry,
  onSelectEntry,
  onSelectCommit,
  onBackToBranchTips,
  onOpenRevision,
  isCollapsed = false,
  onToggleCollapse,
  onExit,
}) => {
  const [sourceTab, setSourceTab] = useState<'diff' | 'base' | 'target'>('diff');
  const [diffPatch, setDiffPatch] = useState<FileDiffPatch | null>(null);
  const [blobContent, setBlobContent] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);

  const [overviewTab, setOverviewTab] = useState<'files' | 'commits'>('files');
  const [commitSide, setCommitSide] = useState<'target' | 'base'>('target');
  const [commits, setCommits] = useState<CommitSummary[]>([]);
  const [hasMoreCommits, setHasMoreCommits] = useState(false);
  const [commitsLoading, setCommitsLoading] = useState(false);

  const contentReqRef = useRef(0);
  const commitsReqRef = useRef(0);

  const isCommitMode = comparison.selectedCommit !== null;
  const effectiveBase = isCommitMode
    ? comparison.selectedCommit!.selected_parent_hash ?? null
    : comparison.result.effective_base_commit;
  const effectiveTarget = isCommitMode
    ? comparison.selectedCommit!.commit_hash
    : comparison.result.effective_target_commit;
  const activeFiles = isCommitMode
    ? comparison.selectedCommit!.files
    : comparison.result.files;

  useEffect(() => {
    setSourceTab('diff');
    setDiffPatch(null);
    setBlobContent(null);
    setContentError(null);
  }, [selectedEntry?.path, effectiveBase, effectiveTarget]);

  // Load diff or base/target blob for selected file
  useEffect(() => {
    if (!selectedEntry) return;
    const reqId = ++contentReqRef.current;
    const controller = new AbortController();
    setContentLoading(true);
    setContentError(null);

    if (sourceTab === 'diff') {
      api
        .getGitCompareDiff(
          effectiveBase,
          effectiveTarget,
          selectedEntry.path,
          selectedEntry.old_path,
          controller.signal
        )
        .then((res) => {
          if (reqId !== contentReqRef.current) return;
          setDiffPatch(res);
          setContentLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') return;
          if (reqId !== contentReqRef.current) return;
          setContentError(err instanceof Error ? err.message : 'Failed to load diff');
          setContentLoading(false);
        });
    } else {
      const targetRev = sourceTab === 'base' ? effectiveBase : effectiveTarget;
      const targetPath =
        sourceTab === 'base'
          ? selectedEntry.old_path || selectedEntry.path
          : selectedEntry.path;
      if (!targetRev) {
        setBlobContent(null);
        setContentLoading(false);
        return;
      }
      api
        .getSource(targetPath, controller.signal, targetRev)
        .then((res) => {
          if (reqId !== contentReqRef.current) return;
          setBlobContent(res.content);
          setContentLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') return;
          if (reqId !== contentReqRef.current) return;
          setContentError(err instanceof Error ? err.message : 'Source unavailable');
          setContentLoading(false);
        });
    }

    return () => controller.abort();
  }, [selectedEntry, sourceTab, effectiveBase, effectiveTarget]);

  // Load divergent commits for Base or Target side
  useEffect(() => {
    if (selectedEntry || overviewTab !== 'commits') return;
    const reqId = ++commitsReqRef.current;
    const controller = new AbortController();
    setCommitsLoading(true);

    api
      .getGitCompareCommits(
        comparison.baseCommitId,
        comparison.targetCommitId,
        commitSide,
        50,
        0,
        controller.signal
      )
      .then((page) => {
        if (reqId !== commitsReqRef.current) return;
        setCommits(page.commits);
        setHasMoreCommits(page.has_more);
        setCommitsLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqId !== commitsReqRef.current) return;
        setCommits([]);
        setCommitsLoading(false);
      });

    return () => controller.abort();
  }, [
    selectedEntry,
    overviewTab,
    commitSide,
    comparison.baseCommitId,
    comparison.targetCommitId,
  ]);

  const loadMoreCommits = () => {
    const reqId = ++commitsReqRef.current;
    setCommitsLoading(true);
    api
      .getGitCompareCommits(
        comparison.baseCommitId,
        comparison.targetCommitId,
        commitSide,
        50,
        commits.length
      )
      .then((page) => {
        if (reqId !== commitsReqRef.current) return;
        setCommits((prev) => [...prev, ...page.commits]);
        setHasMoreCommits(page.has_more);
        setCommitsLoading(false);
      })
      .catch(() => {
        if (reqId !== commitsReqRef.current) return;
        setCommitsLoading(false);
      });
  };

  return (
    <aside className={`inspector-panel ${isCollapsed ? 'collapsed' : ''}`}>
      <div className="inspector-header">
        <div className="node-title-group">
          <FileDiff size={16} className="comparison-icon" aria-hidden="true" />
          <h3 className="file-name">
            {selectedEntry
              ? selectedEntry.path.split('/').pop() || selectedEntry.path
              : isCommitMode
                ? `Commit ${comparison.selectedCommit!.short_hash}`
                : 'Branch Comparison'}
          </h3>
        </div>
        <div className="header-action-group">
          {onToggleCollapse && (
            <button
              type="button"
              className="icon-action-btn"
              onClick={onToggleCollapse}
              title="Collapse inspector"
              aria-label="Collapse inspector"
            >
              <PanelRightClose size={15} />
            </button>
          )}
          <button
            type="button"
            className="close-btn"
            onClick={selectedEntry ? () => onSelectEntry(null) : onExit}
            title={selectedEntry ? 'Back to comparison summary' : 'Exit comparison'}
            aria-label={selectedEntry ? 'Back to comparison summary' : 'Exit comparison'}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="inspector-content animate-reveal">
        {selectedEntry ? (
          <>
            <button
              type="button"
              className="folder-back-btn"
              onClick={() => onSelectEntry(null)}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              <span>All changed files ({activeFiles.length})</span>
            </button>

            <div className="comp-file-header">
              <span className={`comp-status-badge ${selectedEntry.status.toLowerCase()}`}>
                {selectedEntry.status}
              </span>
              {selectedEntry.is_binary ? (
                <span className="comp-stat-mono mono">Binary</span>
              ) : (
                <span className="comp-stat-mono mono">
                  <span className="comp-add-text">+{selectedEntry.additions ?? 0}</span>{' '}
                  <span className="comp-del-text">-{selectedEntry.deletions ?? 0}</span>
                </span>
              )}
            </div>

            <div className="comp-file-paths mono">
              {selectedEntry.old_path && (
                <div className="comp-old-path">From: {selectedEntry.old_path}</div>
              )}
              <div>{selectedEntry.path}</div>
            </div>

            <div className="comp-revision-jumps">
              {effectiveBase && selectedEntry.status !== 'Added' && (
                <button
                  type="button"
                  className="folder-back-btn"
                  onClick={() =>
                    onOpenRevision(effectiveBase, `${comparison.baseName} (base)`)
                  }
                >
                  <Eye size={12} aria-hidden="true" />
                  <span>Open Base</span>
                </button>
              )}
              {selectedEntry.status !== 'Removed' && (
                <button
                  type="button"
                  className="folder-back-btn"
                  onClick={() =>
                    onOpenRevision(effectiveTarget, `${comparison.targetName} (target)`)
                  }
                >
                  <Eye size={12} aria-hidden="true" />
                  <span>Open Target</span>
                </button>
              )}
            </div>

            <div className="comp-tabs" role="tablist" aria-label="File diff views">
              <button
                type="button"
                role="tab"
                aria-selected={sourceTab === 'diff'}
                className={`comp-tab-btn ${sourceTab === 'diff' ? 'active' : ''}`}
                onClick={() => setSourceTab('diff')}
              >
                Diff
              </button>
              {effectiveBase && selectedEntry.status !== 'Added' && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceTab === 'base'}
                  className={`comp-tab-btn ${sourceTab === 'base' ? 'active' : ''}`}
                  onClick={() => setSourceTab('base')}
                >
                  Base
                </button>
              )}
              {selectedEntry.status !== 'Removed' && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceTab === 'target'}
                  className={`comp-tab-btn ${sourceTab === 'target' ? 'active' : ''}`}
                  onClick={() => setSourceTab('target')}
                >
                  Target
                </button>
              )}
            </div>

            {contentLoading ? (
              <div className="branch-state-box" role="status">
                <Loader2 size={15} className="spinner" aria-hidden="true" />
                <span>Loading…</span>
              </div>
            ) : contentError ? (
              <div className="branch-state-box error" role="alert">
                {contentError}
              </div>
            ) : sourceTab === 'diff' ? (
              diffPatch?.is_binary ? (
                <div className="branch-state-box">Binary file changed — text diff unavailable.</div>
              ) : !diffPatch?.patch ? (
                <div className="branch-state-box">No textual line differences.</div>
              ) : (
                <div className="comp-diff-viewer mono">
                  {diffPatch.truncated && (
                    <div className="comp-diff-truncated">
                      Patch truncated at 512 KB preview limit.
                    </div>
                  )}
                  {diffPatch.patch.split('\n').map((line, i) => {
                    const cls = line.startsWith('+') && !line.startsWith('+++')
                      ? 'diff-line add'
                      : line.startsWith('-') && !line.startsWith('---')
                        ? 'diff-line del'
                        : line.startsWith('@@')
                          ? 'diff-line hunk'
                          : 'diff-line';
                    return (
                      <div key={i} className={cls}>
                        {line || ' '}
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              <pre className="comp-diff-viewer mono">{blobContent ?? ''}</pre>
            )}
          </>
        ) : (
          <>
            {isCommitMode && (
              <button
                type="button"
                className="folder-back-btn"
                onClick={onBackToBranchTips}
                style={{ marginBottom: '10px' }}
              >
                <ArrowLeft size={13} aria-hidden="true" />
                <span>Back to branch comparison</span>
              </button>
            )}

            {!isCommitMode && (
              <div className="comp-ancestry-note">
                {comparison.result.same_commit ? (
                  <span>Both branches point to the same commit.</span>
                ) : comparison.result.merge_bases.length === 0 ? (
                  <span>No common ancestor found in local history.</span>
                ) : comparison.result.merge_bases.length === 1 ? (
                  <span>
                    Common ancestor:{' '}
                    <span className="mono">
                      {comparison.result.merge_bases[0].slice(0, 7)}
                    </span>
                  </span>
                ) : (
                  <span>
                    {comparison.result.merge_bases.length} common ancestors (criss-cross merge).
                  </span>
                )}
              </div>
            )}

            <div className="comp-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={overviewTab === 'files'}
                className={`comp-tab-btn ${overviewTab === 'files' ? 'active' : ''}`}
                onClick={() => setOverviewTab('files')}
              >
                Files ({activeFiles.length})
              </button>
              {!isCommitMode && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={overviewTab === 'commits'}
                  className={`comp-tab-btn ${overviewTab === 'commits' ? 'active' : ''}`}
                  onClick={() => setOverviewTab('commits')}
                >
                  Commits ({comparison.result.unique_to_base_count + comparison.result.unique_to_target_count})
                </button>
              )}
            </div>

            {overviewTab === 'files' || isCommitMode ? (
              activeFiles.length === 0 ? (
                <div className="branch-state-box">
                  {comparison.result.same_tree
                    ? 'Trees are identical — no file differences.'
                    : 'No changed files.'}
                </div>
              ) : (
                <div className="area-edges-list">
                  {activeFiles.map((entry) => (
                    <button
                      key={`${entry.status}:${entry.old_path || ''}:${entry.path}`}
                      type="button"
                      className="area-relation-btn"
                      onClick={() => onSelectEntry(entry)}
                    >
                      <div className="area-rel-info">
                        <span className="area-rel-target mono">{entry.path}</span>
                        <span className="area-rel-meta">
                          {entry.status}
                          {entry.is_binary
                            ? ' · Binary'
                            : ` · +${entry.additions ?? 0} / -${entry.deletions ?? 0}`}
                        </span>
                      </div>
                      <ChevronRight size={13} className="link-icon" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              )
            ) : (
              <>
                <div className="comp-side-switcher">
                  <button
                    type="button"
                    className={`comp-filter-pill ${commitSide === 'target' ? 'active' : ''}`}
                    onClick={() => setCommitSide('target')}
                  >
                    Unique to {comparison.targetName} ({comparison.result.unique_to_target_count})
                  </button>
                  <button
                    type="button"
                    className={`comp-filter-pill ${commitSide === 'base' ? 'active' : ''}`}
                    onClick={() => setCommitSide('base')}
                  >
                    Unique to {comparison.baseName} ({comparison.result.unique_to_base_count})
                  </button>
                </div>

                {commitsLoading && commits.length === 0 ? (
                  <div className="branch-state-box" role="status">
                    <Loader2 size={15} className="spinner" aria-hidden="true" />
                    <span>Loading commits…</span>
                  </div>
                ) : commits.length === 0 ? (
                  <div className="branch-state-box">No unique commits on this side.</div>
                ) : (
                  <div className="area-edges-list">
                    {commits.map((c) => (
                      <button
                        key={c.hash}
                        type="button"
                        className="area-relation-btn"
                        onClick={() => onSelectCommit(c)}
                      >
                        <div className="area-rel-info">
                          <span className="area-rel-target">{c.summary}</span>
                          <span className="area-rel-meta mono">
                            <GitCommit size={10} style={{ display: 'inline', marginRight: 4 }} />
                            {c.short_hash} · {c.author_name}
                            {c.parent_hashes.length > 1 ? ' · Merge' : ''}
                          </span>
                        </div>
                        <ChevronRight size={13} className="link-icon" aria-hidden="true" />
                      </button>
                    ))}
                    {hasMoreCommits && (
                      <button
                        type="button"
                        className="folder-back-btn"
                        onClick={loadMoreCommits}
                        disabled={commitsLoading}
                      >
                        {commitsLoading ? 'Loading…' : 'Load more commits'}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
