import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  AlertTriangle,
  X,
} from 'lucide-react';
import {
  AiContextSelector,
  AiSettingsResponse,
  CommitGroupingResponse,
  CommitGroupingScopeKind,
  EvidenceItem,
} from '../types/ai';
import { CommitMembershipStatus, CommitSummary } from '../types/temporal';
import { ComparisonScopeKind } from '../utils/comparisonGraph';
import { aiLogicalTaskKey, useAiTaskOperation } from './AiTaskSession';
import type { AiTaskPrepareArgs } from './AiTaskPanel';

export interface HistoryGroupingPanelProps {
  commits: CommitSummary[];
  totalCommits?: number | null;
  anchorCommit: string;
  temporalFilterPath: string | null;
  historyComparison: {
    scopeKind?: ComparisonScopeKind;
    baseCommitId: string;
    targetCommitId: string;
  } | null;
  membershipByHash: Map<string, CommitMembershipStatus> | null;
  selectedCommitHash: string | null;
  activeThemeGroupId: string | null;
  onSelectThemeGroup: (groupId: string | null, memberHashes: string[]) => void;
  onSelectCommitHash: (hash: string) => void;
  onSetComparisonBase: (hash: string) => void;
  onSetComparisonTarget: (hash: string) => void;
  onOpenAiSettings: () => void;
  aiReady: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    repoId?: string;
  } | null;
  aiSettings: AiSettingsResponse | null;
}

function formatCommitDateRange(members: CommitSummary[]): string | null {
  if (members.length === 0) return null;
  let minTs = members[0].author_timestamp;
  let maxTs = members[0].author_timestamp;
  for (const c of members) {
    if (c.author_timestamp < minTs) minTs = c.author_timestamp;
    if (c.author_timestamp > maxTs) maxTs = c.author_timestamp;
  }
  const format = (ts: number) =>
    new Date(ts * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const start = format(minTs);
  const end = format(maxTs);
  return start === end ? start : `${start} – ${end}`;
}

function contextsMatch(a: AiContextSelector, b: AiContextSelector): boolean {
  if (a.kind !== 'commit_history_scope' || b.kind !== 'commit_history_scope') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  const normSha = (v?: string | null) => (v ? v.trim().toLowerCase() : null);
  return (
    a.scope_kind === b.scope_kind &&
    normSha(a.anchor_commit) === normSha(b.anchor_commit) &&
    normSha(a.base_commit) === normSha(b.base_commit) &&
    normSha(a.target_commit) === normSha(b.target_commit) &&
    (a.file_filter ?? null) === (b.file_filter ?? null) &&
    a.commit_ids.length === b.commit_ids.length &&
    a.commit_ids.every((id, idx) => id.toLowerCase() === (b.commit_ids[idx]?.toLowerCase() ?? ''))
  );
}

export const HistoryGroupingPanel: React.FC<HistoryGroupingPanelProps> = ({
  commits,
  totalCommits,
  anchorCommit,
  temporalFilterPath,
  historyComparison,
  membershipByHash,
  selectedCommitHash,
  activeThemeGroupId,
  onSelectThemeGroup,
  onSelectCommitHash,
  onSetComparisonBase,
  onSetComparisonTarget,
  onOpenAiSettings,
  aiReady,
  aiSettings,
}) => {
  const [scopeKind, setScopeKind] = useState<CommitGroupingScopeKind>('loaded_history');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [expandedPreviewItems, setExpandedPreviewItems] = useState<Record<string, boolean>>({});
  const [rememberRepo, setRememberRepo] = useState(false);
  const [staleDismissed, setStaleDismissed] = useState(false);

  const featureEnabled = Boolean(
    aiReady?.enabled && aiReady?.configured && aiSettings?.commit_grouping_enabled
  );

  const canUseComparisonScope = Boolean(historyComparison?.scopeKind === 'commit_pair');

  useEffect(() => {
    if (!canUseComparisonScope && scopeKind === 'comparison_unique') {
      setScopeKind('loaded_history');
    }
  }, [canUseComparisonScope, scopeKind]);

  const effectiveScopeKind: CommitGroupingScopeKind =
    canUseComparisonScope && scopeKind === 'comparison_unique'
      ? 'comparison_unique'
      : 'loaded_history';

  const commitByHash = useMemo(() => {
    const map = new Map<string, CommitSummary>();
    for (const c of commits) {
      map.set(c.hash.toLowerCase(), c);
    }
    return map;
  }, [commits]);

  const scopedCommitIds = useMemo(() => {
    const baseList =
      effectiveScopeKind === 'comparison_unique'
        ? commits.filter((c) => {
            const st = membershipByHash?.get(c.hash);
            return st === 'base_only' || st === 'target_only';
          })
        : commits;
    return baseList.slice(0, 60).map((c) => c.hash.toLowerCase());
  }, [commits, effectiveScopeKind, membershipByHash]);

  const expectedContext: AiContextSelector = useMemo(
    () => ({
      kind: 'commit_history_scope',
      scope_kind: effectiveScopeKind,
      anchor_commit:
        effectiveScopeKind === 'loaded_history'
          ? anchorCommit || commits[0]?.hash || null
          : null,
      base_commit:
        effectiveScopeKind === 'comparison_unique'
          ? historyComparison?.baseCommitId ?? null
          : null,
      target_commit:
        effectiveScopeKind === 'comparison_unique'
          ? historyComparison?.targetCommitId ?? null
          : null,
      file_filter: temporalFilterPath ?? null,
      commit_ids: scopedCommitIds,
    }),
    [effectiveScopeKind, anchorCommit, commits, historyComparison, temporalFilterPath, scopedCommitIds]
  );

  const prepareArgs: AiTaskPrepareArgs = useMemo(
    () => ({
      task_kind: 'commit_grouping',
      grouping_scope_kind: effectiveScopeKind,
      anchor_commit:
        effectiveScopeKind === 'loaded_history'
          ? anchorCommit || commits[0]?.hash || undefined
          : undefined,
      base_commit:
        effectiveScopeKind === 'comparison_unique'
          ? historyComparison?.baseCommitId
          : undefined,
      target_commit:
        effectiveScopeKind === 'comparison_unique'
          ? historyComparison?.targetCommitId
          : undefined,
      file_filter: temporalFilterPath ?? null,
      commit_ids: scopedCommitIds,
    }),
    [effectiveScopeKind, anchorCommit, commits, historyComparison, temporalFilterPath, scopedCommitIds]
  );

  const logicalKey = useMemo(() => {
    // Keep a stable History grouping slot per repo so results remain inspectable with a stale notice
    // when pagination or filter changes rather than vanishing unexpectedly.
    return aiLogicalTaskKey(
      'history-commit-grouping',
      { task_kind: 'commit_grouping', anchor_commit: anchorCommit },
      aiReady?.repoId
    );
  }, [anchorCommit, aiReady?.repoId]);

  const { operation, state } = useAiTaskOperation(logicalKey, null);
  operation.setAutoSendAllowed(Boolean(aiReady?.sendOnRequestedAction));

  const preview = state.preview;
  const result = state.result;
  const groupingOutput: CommitGroupingResponse | null =
    result && result.output.task_kind === 'commit_grouping' ? result.output : null;
  const preparing = state.phase === 'preparing';
  const executing = state.phase === 'executing';

  useEffect(() => {
    if (!featureEnabled) {
      if (preparing || executing || state.preview) {
        operation.cancel('AI commit grouping was disabled in Settings.');
      }
      if (state.result) {
        operation.dismissResult();
      }
      if (activeThemeGroupId) {
        onSelectThemeGroup(null, []);
      }
    }
  }, [
    featureEnabled,
    preparing,
    executing,
    state.preview,
    state.result,
    activeThemeGroupId,
    onSelectThemeGroup,
    operation,
  ]);

  const isStale = useMemo(() => {
    if (!result) return false;
    return !contextsMatch(result.provenance.context, expectedContext);
  }, [result, expectedContext]);

  useEffect(() => {
    if (!isStale) {
      setStaleDismissed(false);
    }
  }, [isStale]);

  const evidenceById = useMemo(() => {
    const map = new Map<string, EvidenceItem>();
    for (const item of result?.cited_items ?? []) {
      map.set(item.id, item);
    }
    return map;
  }, [result]);

  if (!featureEnabled) {
    return null;
  }

  const triggerPrepare = (forceRegenerate = false) => {
    if (scopedCommitIds.length < 2) return;
    setExpandedPreviewItems({});
    setRememberRepo(false);
    void operation.prepare(prepareArgs, forceRegenerate, aiReady?.repoId);
  };

  const handleDismissAll = () => {
    onSelectThemeGroup(null, []);
    operation.dismissResult();
  };

  const renderCommitMemberRow = (cid: string, evidenceTitle?: string) => {
    const commit = commitByHash.get(cid.toLowerCase());
    const isSelected = selectedCommitHash?.toLowerCase() === cid.toLowerCase();
    return (
      <li
        key={cid}
        className={`history-theme-member ${isSelected ? 'selected' : ''}`}
      >
        <button
          type="button"
          className="history-theme-member-select"
          onClick={() => onSelectCommitHash(cid)}
          title={evidenceTitle ?? cid}
        >
          <span className="mono history-theme-sha">{cid.slice(0, 7)}</span>
          <span className="history-theme-subject">
            {commit?.summary ?? 'Commit outside current window'}
          </span>
        </button>
        <div className="history-theme-member-actions">
          <button
            type="button"
            className="history-theme-pair-btn"
            onClick={() => onSetComparisonBase(cid)}
            title="Set as Base A in History comparison"
          >
            Base
          </button>
          <button
            type="button"
            className="history-theme-pair-btn"
            onClick={() => onSetComparisonTarget(cid)}
            title="Set as Target B in History comparison"
          >
            Target
          </button>
        </div>
      </li>
    );
  };

  return (
    <section
      className="history-grouping-panel"
      aria-label="AI commit theme grouping"
    >
      <div className="history-grouping-head">
        <div className="history-grouping-title-row">
          <Sparkles size={13} aria-hidden="true" />
          <span className="history-grouping-title">Commit themes (AI)</span>
          {groupingOutput && (
            <button
              type="button"
              className="ai-icon-btn"
              onClick={handleDismissAll}
              title="Dismiss commit theme groups"
              aria-label="Dismiss commit theme groups"
            >
              <X size={12} />
            </button>
          )}
        </div>

        <div className="history-grouping-controls">
          {canUseComparisonScope && (
            <label className="history-grouping-scope">
              <span className="sr-only">Grouping scope</span>
              <select
                className="history-grouping-scope-select"
                aria-label="Commit grouping scope"
                value={effectiveScopeKind}
                onChange={(e) => setScopeKind(e.target.value as CommitGroupingScopeKind)}
                disabled={preparing || executing}
              >
                <option value="loaded_history">
                  Loaded history ({Math.min(commits.length, 60)})
                </option>
                <option value="comparison_unique">
                  Compared unique ({
                    commits.filter((c) => {
                      const s = membershipByHash?.get(c.hash);
                      return s === 'base_only' || s === 'target_only';
                    }).length
                  })
                </option>
              </select>
            </label>
          )}

          <button
            type="button"
            className="ai-task-trigger-btn history-grouping-trigger"
            onClick={() => triggerPrepare(Boolean(groupingOutput))}
            disabled={preparing || executing || scopedCommitIds.length < 2}
          >
            {preparing || executing ? (
              <Loader2 size={12} className="spin" />
            ) : groupingOutput ? (
              <RefreshCw size={12} />
            ) : (
              <Sparkles size={12} />
            )}
            <span>
              {preparing
                ? 'Preparing...'
                : executing
                  ? 'Grouping...'
                  : groupingOutput
                    ? 'Re-analyze themes'
                    : 'Analyze commit themes'}
            </span>
          </button>
        </div>
      </div>

      {scopedCommitIds.length < 2 && (
        <p className="ai-micro-note">
          At least 2 commits in the active scope are needed to analyze themes.
        </p>
      )}

      {state.error && (
        <div className="ai-error-banner" role="alert">
          <AlertTriangle size={13} />
          <div className="ai-error-content">
            <div className="ai-error-msg">{state.error.message}</div>
            {state.error.action && <div className="ai-error-action">{state.error.action}</div>}
          </div>
        </div>
      )}

      {preview && !aiReady?.sendOnRequestedAction && !executing && (
        <div className="ai-preview-box" role="region" aria-label="Prepared commit grouping preview">
          <div className="ai-preview-header">
            <ShieldCheck size={13} className="ai-accent-icon" />
            <strong>Preview (Local Only — Not Sent Yet)</strong>
            <span className="mono ai-dim">
              {preview.manifest.item_count} commits · ~{preview.manifest.estimated_input_tokens} tok
              · {preview.model_id}
            </span>
          </div>
          <div className="ai-micro-note">
            <span>{preview.manifest.analysis_coverage_summary}</span>
          </div>
          <div className="ai-micro-note">{preview.privacy_notice}</div>
          {preview.manifest.omitted_count > 0 && (
            <div className="ai-omissions">
              Omitted ({preview.manifest.omitted_count}):{' '}
              {preview.manifest.omissions
                .map((o) => (o.label ? `${o.label} (${o.reason})` : o.reason))
                .join('; ')}
            </div>
          )}
          {preview.items.length > 0 && (
            <div className="ai-evidence-list">
              {preview.items.slice(0, 12).map((item) => {
                const open = Boolean(expandedPreviewItems[item.id]);
                return (
                  <div key={item.id} className="ai-evidence-item">
                    <button
                      type="button"
                      className="ai-evidence-toggle"
                      aria-expanded={open}
                      onClick={() =>
                        setExpandedPreviewItems((prev) => ({
                          ...prev,
                          [item.id]: !prev[item.id],
                        }))
                      }
                    >
                      {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      <span className="mono ai-ev-id">{item.id}</span>
                      <span className="ai-ev-main mono">
                        {item.commit_id ? item.commit_id.slice(0, 7) : item.kind}
                      </span>
                    </button>
                    {open && <pre className="ai-evidence-pre mono">{item.text}</pre>}
                  </div>
                );
              })}
              {preview.items.length > 12 && (
                <div className="ai-micro-note">
                  Showing first 12 of {preview.items.length} prepared commit metadata records.
                </div>
              )}
            </div>
          )}
          <label className="ai-consent-check">
            <input
              type="checkbox"
              checked={rememberRepo}
              onChange={(e) => setRememberRepo(e.target.checked)}
            />
            <span>Don&apos;t ask again for this repository</span>
          </label>
          <p className="ai-micro-note">
            Change anytime in{' '}
            <button type="button" className="ai-inline-link" onClick={onOpenAiSettings}>
              AI Settings
            </button>
            .
          </p>
          <div className="ai-preview-actions">
            <button
              type="button"
              className="ai-primary-btn"
              onClick={() => void operation.execute(true, rememberRepo)}
            >
              Send to Gemini
            </button>
            <button
              type="button"
              className="ai-secondary-btn"
              onClick={() => operation.cancel()}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {groupingOutput && result && (
        <div className="history-grouping-results">
          <div className="history-grouping-coverage">
            <span>
              Analyzed {result.manifest.item_count} of {commits.length} loaded commits
              {totalCommits && totalCommits > commits.length
                ? ` (${totalCommits} total in history)`
                : ''}
            </span>
            {activeThemeGroupId && (
              <button
                type="button"
                className="history-grouping-clear-btn"
                onClick={() => onSelectThemeGroup(null, [])}
              >
                Clear highlight
              </button>
            )}
          </div>

          {isStale && !staleDismissed && (
            <div className="ai-warn-note history-grouping-stale" role="status">
              <span>Loaded history scope changed since this grouping ran.</span>
              <div className="history-grouping-stale-actions">
                <button
                  type="button"
                  className="ai-secondary-btn"
                  onClick={() => triggerPrepare(true)}
                >
                  Re-analyze
                </button>
                <button
                  type="button"
                  className="ai-secondary-btn"
                  onClick={() => setStaleDismissed(true)}
                >
                  Keep view
                </button>
              </div>
            </div>
          )}

          <div className="history-grouping-list">
            {groupingOutput.groups.map((group) => {
              const isExpanded = Boolean(expandedGroups[group.id]);
              const isHighlighted = activeThemeGroupId === group.id;
              const memberCommits = group.members
                .map((m) => commitByHash.get(m.commit_id.toLowerCase()))
                .filter((c): c is CommitSummary => Boolean(c));
              const dateSpan = formatCommitDateRange(memberCommits);

              let baseOnlyCount = 0;
              let targetOnlyCount = 0;
              if (membershipByHash) {
                for (const m of group.members) {
                  const st = membershipByHash.get(m.commit_id);
                  if (st === 'base_only') baseOnlyCount += 1;
                  else if (st === 'target_only') targetOnlyCount += 1;
                }
              }

              return (
                <div
                  key={group.id}
                  className={`history-theme-card ${isHighlighted ? 'highlighted' : ''}`}
                >
                  <div className="history-theme-card-head">
                    <button
                      type="button"
                      className="history-theme-expand-btn"
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedGroups((prev) => ({
                          ...prev,
                          [group.id]: !prev[group.id],
                        }))
                      }
                    >
                      {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span className="history-theme-label">{group.label}</span>
                    </button>
                    <button
                      type="button"
                      className={`history-theme-highlight-btn ${isHighlighted ? 'active' : ''}`}
                      aria-pressed={isHighlighted}
                      onClick={() =>
                        onSelectThemeGroup(
                          isHighlighted ? null : group.id,
                          isHighlighted ? [] : group.members.map((m) => m.commit_id)
                        )
                      }
                      title={
                        isHighlighted
                          ? 'Clear timeline highlight for this theme'
                          : 'Highlight member commits on the timeline'
                      }
                    >
                      {isHighlighted ? <EyeOff size={12} /> : <Eye size={12} />}
                      <span>{isHighlighted ? 'Highlighted' : 'Highlight'}</span>
                    </button>
                  </div>

                  <p className="history-theme-summary">{group.summary}</p>

                  <div className="history-theme-meta">
                    <span>
                      {group.members.length} commit{group.members.length === 1 ? '' : 's'}
                    </span>
                    {dateSpan && <span>{dateSpan}</span>}
                    {targetOnlyCount > 0 && (
                      <span className="mono">{targetOnlyCount} target-only</span>
                    )}
                    {baseOnlyCount > 0 && (
                      <span className="mono">{baseOnlyCount} base-only</span>
                    )}
                  </div>

                  {isExpanded && (
                    <ul className="history-theme-members">
                      {group.members.map((member) => {
                        const ev = member.evidence_ids
                          .map((id) => evidenceById.get(id))
                          .find(Boolean);
                        return renderCommitMemberRow(member.commit_id, ev?.text);
                      })}
                    </ul>
                  )}
                </div>
              );
            })}

            {groupingOutput.ungrouped.length > 0 && (
              <details className="history-theme-ungrouped">
                <summary>
                  Ungrouped ({groupingOutput.ungrouped.length})
                </summary>
                <ul className="history-theme-members">
                  {groupingOutput.ungrouped.map((cid) => renderCommitMemberRow(cid))}
                </ul>
              </details>
            )}
          </div>

          {groupingOutput.limitations.length > 0 && (
            <ul className="ai-result-limits">
              {groupingOutput.limitations.map((lim, idx) => (
                <li key={idx}>{lim}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
};
