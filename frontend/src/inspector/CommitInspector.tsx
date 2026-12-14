import React, { useEffect, useMemo, useState, useRef } from 'react';
import { CommitDetails, CommitSummary, FileChange, GitStatus } from '../types/temporal';
import { RepositoryViewContext } from '../components/BranchSelector';
import { FileNode, GraphSnapshot } from '../types/graph';
import { api } from '../transport/api';
import { useCopyFeedback } from '../utils/clipboard';
import { AiTaskPanel } from '../components/AiTaskPanel';
import { deriveHotspotBucketId } from '../utils/comparisonHotspots';
import {
  X,
  GitCommit,
  GitBranch,
  Clock,
  User,
  Calendar,
  FileCode,
  ArrowRight,
  Copy,
  Check,
  Loader2,
  AlertCircle,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';

interface CommitInspectorProps {
  selectedCommit: CommitSummary | null;
  snapshot: GraphSnapshot | null;
  onClose: () => void;
  onNavigateToNetwork: (node: FileNode) => void;
  gitStatus?: GitStatus | null;
  totalCommits?: number | null;
  loadedCommitsCount?: number;
  temporalFilterPath?: string | null;
  onClearFilter?: () => void;
  hasMoreCommits?: boolean;
  isLoadingMore?: boolean;
  onLoadMore?: () => void;
  viewContext?: RepositoryViewContext;
  aiReady?: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    repoId?: string;
  } | null;
  onOpenAiSettings?: () => void;
  onCompareCommit?: (commit: CommitSummary) => void;
  onStartPairCompareWithBase?: (commit: CommitSummary) => void;
  onStartHistoryCompare?: () => void;
  surfaceActive?: boolean;
}

export const CommitInspector: React.FC<CommitInspectorProps> = ({
  selectedCommit,
  snapshot,
  onClose,
  onNavigateToNetwork,
  gitStatus,
  totalCommits,
  loadedCommitsCount,
  temporalFilterPath,
  onClearFilter,
  hasMoreCommits = false,
  isLoadingMore = false,
  onLoadMore,
  viewContext = { kind: 'working-tree' },
  aiReady = null,
  onOpenAiSettings,
  onCompareCommit,
  onStartPairCompareWithBase,
  onStartHistoryCompare,
  surfaceActive = true,
}) => {
  const [details, setDetails] = useState<CommitDetails | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { copied, copy } = useCopyFeedback();
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const requestTokenRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    if (!selectedCommit) {
      setDetails(null);
      setError(null);
      setNotice(null);
      return;
    }

    const currentToken = ++requestTokenRef.current;
    const abortController = new AbortController();

    setLoading(true);
    setDetails(null);
    setError(null);
    setNotice(null);
    setExpandedGroups({});

    api
      .getCommitDetails(selectedCommit.hash, abortController.signal)
      .then((res) => {
        if (currentToken === requestTokenRef.current) {
          setDetails(res);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (currentToken === requestTokenRef.current) {
          if (err instanceof Error && err.name === 'AbortError') return;
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
          setLoading(false);
        }
      });

    return () => {
      abortController.abort();
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    };
  }, [selectedCommit]);

  const handleCopyHash = () => {
    if (!selectedCommit) return;
    void copy(selectedCommit.hash);
  };

  const handleFileClick = (file: FileChange) => {
    if (!snapshot) return;

    // Check if file exists in the current repository network snapshot
    const match = snapshot.nodes.find(
      (n) => n.id === file.path || n.relative_path === file.path
    );

    if (match) {
      onNavigateToNetwork(match);
    } else {
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
      const contextLabel =
        viewContext.kind === 'committed'
          ? `the ${viewContext.displayRef} branch snapshot`
          : 'the current working tree';
      setNotice(`"${file.path}" is a historical commit path not present in ${contextLabel}.`);
      noticeTimerRef.current = setTimeout(() => {
        setNotice(null);
        noticeTimerRef.current = null;
      }, 4000);
    }
  };

  const groupedFiles = useMemo(() => {
    if (!details || details.files.length === 0) return [];
    const groups = new Map<string, FileChange[]>();
    for (const file of details.files) {
      const bucket = deriveHotspotBucketId(file.path);
      const list = groups.get(bucket);
      if (list) list.push(file);
      else groups.set(bucket, [file]);
    }
    return Array.from(groups.entries()).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  }, [details]);

  const toggleGroup = (bucket: string, currentlyExpanded: boolean) => {
    setExpandedGroups((prev) => ({ ...prev, [bucket]: !currentlyExpanded }));
  };

  if (!selectedCommit) {
    return (
      <aside className="inspector-panel">
        <div className="inspector-header">
          <div className="inspector-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Clock size={16} color="#38bdf8" />
            <span>Git History Overview</span>
          </div>
        </div>

        <div className="inspector-content animate-reveal">
          {temporalFilterPath && (
            <div className="stat-card" style={{ borderLeft: '3px solid var(--accent-sky)' }}>
              <div className="stat-row-between">
                <span className="stat-label">File History Filter</span>
                {onClearFilter && (
                  <button
                    className="copy-btn"
                    onClick={onClearFilter}
                    title="Show full repository history"
                    aria-label="Show full repository history"
                  >
                    <span>Clear Filter</span>
                  </button>
                )}
              </div>
              <span className="stat-value mono" style={{ fontSize: '12px' }}>{temporalFilterPath}</span>
            </div>
          )}

          {viewContext.kind === 'committed' ? (
            <div className="stat-card">
              <span className="stat-label">Viewed Committed Branch</span>
              <div className="meta-line" style={{ marginTop: '6px' }}>
                <GitBranch size={14} color="#818cf8" />
                <span className="mono" style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                  {viewContext.displayRef}
                </span>
              </div>
              <div className="meta-line" style={{ marginTop: '4px' }}>
                <GitCommit size={14} color="#94a3b8" />
                <span className="mono dim" style={{ fontSize: '11px' }}>
                  {viewContext.shortCommitId}
                </span>
              </div>
            </div>
          ) : (
            gitStatus && (
              <div className="stat-card">
                <span className="stat-label">Active Branch &amp; HEAD</span>
                <div className="meta-line" style={{ marginTop: '6px' }}>
                  <GitBranch size={14} color="#38bdf8" />
                  <span className="mono" style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                    {gitStatus.branch || 'HEAD (detached)'}
                  </span>
                </div>
                {gitStatus.head_commit && (
                  <div className="meta-line" style={{ marginTop: '4px' }}>
                    <GitCommit size={14} color="#94a3b8" />
                    <span className="mono dim" style={{ fontSize: '11px' }}>
                      {gitStatus.head_commit.slice(0, 7)}
                    </span>
                  </div>
                )}
              </div>
            )
          )}

          <div className="stat-card">
            <span className="stat-label">Timeline Commits</span>
            <div style={{ marginTop: '6px', fontSize: '13px', color: 'var(--text-primary)' }}>
              <strong>{loadedCommitsCount || 0}</strong> {totalCommits ? `of ${totalCommits}` : ''} commits loaded
            </div>
            {onStartHistoryCompare && (loadedCommitsCount ?? 0) > 0 && (
              <button
                type="button"
                className="secondary-action full-width"
                style={{ marginTop: '10px' }}
                onClick={onStartHistoryCompare}
              >
                <GitBranch size={13} />
                <span>Compare two commits</span>
              </button>
            )}
            {hasMoreCommits && onLoadMore && (
              <button
                type="button"
                className="load-more-btn"
                onClick={onLoadMore}
                disabled={isLoadingMore}
                style={{
                  marginTop: '10px',
                  width: '100%',
                  padding: '6px 12px',
                  background: 'var(--bg-hover)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: isLoadingMore ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                }}
              >
                {isLoadingMore ? (
                  <>
                    <Loader2 size={13} className="spinner" />
                    <span>Loading older commits...</span>
                  </>
                ) : (
                  <span>Load older commits</span>
                )}
              </button>
            )}
          </div>

          <div className="stat-card">
            <span className="stat-label">Navigation Guide</span>
            <ul style={{ margin: '8px 0 0 0', paddingLeft: '16px', fontSize: '12px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              <li>Click any commit dot or summary in the DAG to inspect file diffs and stats.</li>
              <li>Scroll vertically to browse history; use <kbd style={{ padding: '1px 5px', background: 'var(--bg-hover)', borderRadius: '3px', fontSize: '11px' }}>↑</kbd> and <kbd style={{ padding: '1px 5px', background: 'var(--bg-hover)', borderRadius: '3px', fontSize: '11px' }}>↓</kbd> arrow keys to navigate commits.</li>
              <li>Clicking an analyzed file in a commit opens the Network Graph focused on that file.</li>
            </ul>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <aside className="inspector-panel commit-inspector">
      {/* Header */}
      <div className="inspector-header">
        <div className="inspector-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <GitCommit size={16} color="#38bdf8" />
          <span className="mono">{selectedCommit.short_hash}</span>
        </div>
        <div className="header-action-group">
          <button className="close-btn" onClick={onClose} title="Close inspector" aria-label="Close inspector">
            <X size={16} />
          </button>
        </div>
      </div>

      <div key={selectedCommit.hash} className="inspector-content animate-reveal">
        {/* Notice toast if file clicked isn't in working tree */}
        {notice && (
          <div className="notice-banner">
            <AlertCircle size={15} color="#f59e0b" />
            <span>{notice}</span>
          </div>
        )}

        {/* Commit Hash and Copy */}
        <div className="commit-hash-row">
          <div className="commit-hash-display">
            <span className="commit-short-hash mono">{selectedCommit.short_hash}</span>
            <span className="commit-full-hash mono sha-text" title={selectedCommit.hash}>
              {selectedCommit.hash}
            </span>
          </div>
          <button
            className="copy-btn"
            onClick={handleCopyHash}
            title={`Copy full SHA: ${selectedCommit.hash}`}
            aria-label={`Copy full SHA: ${selectedCommit.hash}`}
          >
            {copied ? <Check size={13} color="var(--accent-brand)" /> : <Copy size={13} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>

        {/* Message */}
        <div className="commit-message-section">
          <p className="commit-message-body">
            {details ? details.message : selectedCommit.summary}
          </p>
        </div>

        {/* Author & Date */}
        <div className="commit-meta-details">
          <div className="meta-line">
            <User size={13} color="#94a3b8" />
            <span>
              <strong>{selectedCommit.author_name}</strong>{' '}
              <span className="dim">&lt;{selectedCommit.author_email}&gt;</span>
            </span>
          </div>
          {details && (
            <div className="meta-line">
              <Calendar size={13} color="#94a3b8" />
              <span className="dim">{details.author_date}</span>
            </div>
          )}
        </div>

        {loading ? (
          <div className="loading-box">
            <Loader2 size={24} className="spinner" color="#38bdf8" />
            <span>Loading changed files &amp; diff stats...</span>
          </div>
        ) : error ? (
          <div className="error-box">
            <AlertCircle size={16} color="#ef4444" />
            <span>{error}</span>
          </div>
        ) : details ? (
          <>
            {/* Comparison Basis for Merge Commits */}
            {details.comparison_basis && (
              <div className="merge-basis-bar">
                <span className="stat-label">Merge Comparison Basis: </span>
                <span className="stat-value" style={{ fontSize: '12px', color: 'var(--accent-sky)' }}>
                  {details.comparison_basis}
                </span>
              </div>
            )}

            {/* Diff Stats */}
            <div className="commit-diff-summary-bar">
              <div className="diff-stat-item">
                <span className="stat-label">Files Changed</span>
                <span className="stat-value">{details.stats.files_changed}</span>
              </div>
              <div className="diff-stat-item">
                <span className="stat-label">Lines</span>
                <span className="stat-value mono">
                  <span style={{ color: 'var(--semantic-added)' }}>+{details.stats.insertions}</span>{' '}
                  <span style={{ color: 'var(--semantic-removed)' }}>-{details.stats.deletions}</span>
                </span>
              </div>
            </div>

            {(onCompareCommit || onStartPairCompareWithBase) && selectedCommit && (
              <div className="commit-compare-actions-row">
                {onCompareCommit && (
                  <button
                    type="button"
                    className="secondary-action"
                    onClick={() => onCompareCommit(selectedCommit)}
                  >
                    <GitBranch size={13} />
                    <span>Compare with parent</span>
                  </button>
                )}
                {onStartPairCompareWithBase && (
                  <button
                    type="button"
                    className="secondary-action"
                    onClick={() => onStartPairCompareWithBase(selectedCommit)}
                  >
                    <ArrowRight size={13} />
                    <span>Compare with commit…</span>
                  </button>
                )}
              </div>
            )}
            {onOpenAiSettings && selectedCommit && (
              <AiTaskPanel
                taskKey={`commit:${selectedCommit.hash}`}
                buttonLabel="Summarize this commit"
                autoEligible
                surfaceActive={surfaceActive}
                prepareArgs={{
                  task_kind: 'commit_comparison_summary',
                  context: {
                    kind: 'commit_comparison',
                    commit_hash: selectedCommit.hash,
                    selected_parent_hash: details.parent_hashes?.[0] ?? null,
                    is_root_commit: (details.parent_hashes?.length ?? 0) === 0,
                  },
                  commit_hash: selectedCommit.hash,
                }}
                aiReady={aiReady}
                onOpenAiSettings={onOpenAiSettings}
                onInspectPath={(path) => {
                  const matchedFile = details.files.find((f) => f.path === path);
                  if (matchedFile) {
                    handleFileClick(matchedFile);
                  } else if (snapshot) {
                    const node = snapshot.nodes.find((n) => n.id === path || n.relative_path === path);
                    if (node) onNavigateToNetwork(node);
                  }
                }}
              />
            )}

            {/* Changed Files */}
            <div className="relations-section">
              <div className="section-title">
                <FileCode size={15} color="#38bdf8" />
                <span>Changed Files ({details.files.length})</span>
              </div>

              {details.files.length === 0 ? (
                <p className="dim empty-text">No file changes recorded for this commit.</p>
              ) : (
                <div className="commit-file-groups">
                  {groupedFiles.map(([bucket, files], groupIdx) => {
                    const isExpanded = expandedGroups[bucket] ?? (groupedFiles.length <= 2 || groupIdx === 0);
                    return (
                      <div key={bucket} className="commit-file-group">
                        <button
                          type="button"
                          className="commit-file-group-header"
                          onClick={() => toggleGroup(bucket, isExpanded)}
                          aria-expanded={isExpanded}
                        >
                          {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <span className="commit-file-group-name mono">{bucket}</span>
                          <span className="commit-file-group-count">{files.length}</span>
                        </button>
                        {isExpanded && (
                          <ul className="file-changes-list">
                            {files.map((file, idx) => {
                              const existsInNetwork = snapshot?.nodes.some(
                                (n) => n.id === file.path || n.relative_path === file.path
                              );

                              return (
                                <li
                                  key={`${bucket}:${idx}`}
                                  className={`file-change-item ${existsInNetwork ? 'interactive' : 'historical'}`}
                                  tabIndex={existsInNetwork ? 0 : undefined}
                                  role={existsInNetwork ? 'button' : undefined}
                                  onClick={() => handleFileClick(file)}
                                  onKeyDown={(e) => {
                                    if (existsInNetwork && (e.key === 'Enter' || e.key === ' ')) {
                                      e.preventDefault();
                                      handleFileClick(file);
                                    }
                                  }}
                                  title={
                                    existsInNetwork
                                      ? 'Click to locate file in Network Graph'
                                      : 'Historical commit path not present in active snapshot'
                                  }
                                >
                                  <span className={`status-badge ${file.status.toLowerCase()}`}>
                                    {file.status[0]}
                                  </span>

                                  <div className="file-change-paths">
                                    <span className="file-path mono">{file.path}</span>
                                    {file.old_path && (
                                      <span className="file-old-path mono">from {file.old_path}</span>
                                    )}
                                  </div>

                                  {existsInNetwork && (
                                    <span className="jump-hint">
                                      <ArrowRight size={13} />
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>
    </aside>
  );
};
