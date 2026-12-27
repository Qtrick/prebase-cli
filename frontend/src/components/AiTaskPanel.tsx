import React, { useEffect, useRef, useState } from 'react';
import { aiLogicalTaskKey, useAiAskAbout, useAiOpenInChat, useAiTaskOperation } from './AiTaskSession';
import {
  AiContextSelector,
  AiRequestResult,
  AiTaskKind,
  AnalysisIssueSpec,
  AreaScopeInput,
  ClaimType,
  CommitGroupingScopeKind,
  EvidenceItem,
  GraphContextReference,
  GroundedClaim,
  StartingPointSuggestion,
} from '../types/ai';
import { buildDefaultQuestionForRef } from '../utils/graphContextRefs';
import { ComparisonMode } from '../types/temporal';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { formatCitationLabel } from '../utils/aiCitations';
import { useCopyFeedback } from '../utils/clipboard';
import { countApprovedExcerpts, formatAgentHandoffMarkdown } from '../utils/agentHandoff';

export interface AiTaskPrepareArgs {
  task_kind: Exclude<AiTaskKind, 'diagnostic'>;
  context?: AiContextSelector;
  target_file?: string | null;
  source_file?: string | null;
  include_type_only?: boolean;
  area?: AreaScopeInput;
  base_commit?: string;
  target_commit?: string;
  comparison_mode?: ComparisonMode;
  selected_merge_base?: string | null;
  commit_hash?: string;
  parent_index?: number | null;
  reference_commit?: string;
  reference_label?: string;
  candidates?: Array<{ branch_id: string; label: string; commit: string }>;
  semantics?: string;
  grouping_scope_kind?: CommitGroupingScopeKind;
  anchor_commit?: string;
  file_filter?: string | null;
  commit_ids?: string[];
  issue?: AnalysisIssueSpec;
}

export const AUTO_SUMMARY_DWELL_MS = 320;

interface AiTaskPanelProps {
  taskKey: string;
  buttonLabel: string;
  prepareArgs: AiTaskPrepareArgs;
  aiReady: {
    enabled: boolean;
    configured: boolean;
    sendOnRequestedAction?: boolean;
    autoSummariesEnabled?: boolean;
    autoSummaryApprovedForRepo?: boolean;
    autoSummaryGeneration?: number;
    repoId?: string;
  } | null;
  onOpenAiSettings: () => void;
  onInspectPath?: (path: string, side?: string | null) => void;
  onOpenInChat?: (result: AiRequestResult) => void;
  initialResult?: AiRequestResult | null;
  selectionReference?: GraphContextReference;
  surfaceActive?: boolean;
  autoEligible?: boolean;
}

const TASK_TITLES: Record<AiTaskKind, string> = {
  diagnostic: 'AI diagnostic',
  repository_overview: 'Repository summary',
  architectural_area_overview: 'Area summary',
  branch_comparison_summary: 'Branch comparison summary',
  commit_comparison_summary: 'Commit summary',
  file_overview: 'File summary',
  relationship_overview: 'Relationship summary',
  multi_branch_overview: 'Multi-branch summary',
  repository_chat: 'Ask PreBase',
  commit_grouping: 'Commit theme grouping',
  analysis_issue_advice: 'Issue investigation',
};

const CLAIM_BADGE: Record<ClaimType, { label: string; cls: string }> = {
  documented_intent: { label: 'Doc', cls: 'doc' },
  observed_implementation: { label: 'Code', cls: 'code' },
  inferred: { label: 'Inferred', cls: 'inferred' },
  limitation: { label: 'Limit', cls: 'limit' },
};

export const AiTaskPanel: React.FC<AiTaskPanelProps> = ({
  taskKey,
  buttonLabel,
  prepareArgs,
  aiReady,
  onOpenAiSettings,
  onInspectPath,
  onOpenInChat,
  initialResult = null,
  selectionReference,
  surfaceActive = true,
  autoEligible = false,
}) => {
  const contextOpenInChat = useAiOpenInChat();
  const contextAskAbout = useAiAskAbout();
  const effectiveOpenInChat = onOpenInChat ?? contextOpenInChat;
  const logicalKey = aiLogicalTaskKey(taskKey, prepareArgs, aiReady?.repoId);
  const { operation, state, session, sessionVersion } = useAiTaskOperation(
    logicalKey, initialResult
  );
  const { preview, result, error: errorInfo } = state;
  const preparing = state.phase === 'preparing';
  const executing = state.phase === 'executing';
  const [rememberRepo, setRememberRepo] = useState(false);
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({});
  const [activeEvidenceId, setActiveEvidenceId] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(true);
  const [showAllClaims, setShowAllClaims] = useState<Record<string, boolean>>({});
  const [showInspectNext, setShowInspectNext] = useState(false);
  const [showLimits, setShowLimits] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [documentVisible, setDocumentVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  );
  const dwellTimerRef = useRef<number | null>(null);
  const prepareArgsRef = useRef(prepareArgs);
  prepareArgsRef.current = prepareArgs;

  operation.setAutoSendAllowed(Boolean(aiReady?.enabled && aiReady.configured && aiReady.sendOnRequestedAction));
  operation.setAutoSummarySendAllowed(Boolean(
    aiReady?.enabled &&
    aiReady.configured &&
    aiReady.autoSummariesEnabled &&
    aiReady.autoSummaryApprovedForRepo
  ));

  useEffect(() => {
    if (aiReady && (!aiReady.enabled || !aiReady.configured)) operation.invalidate();
  }, [aiReady?.enabled, aiReady?.configured, operation]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!autoEligible || !surfaceActive || !aiReady?.enabled || !aiReady.configured || !aiReady.autoSummariesEnabled) {
      return;
    }
    const syncVisibility = () => {
      setDocumentVisible(document.visibilityState !== 'hidden');
    };
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [autoEligible, surfaceActive, aiReady?.enabled, aiReady?.configured, aiReady?.autoSummariesEnabled]);

  useEffect(() => {
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    const autoReady = Boolean(
      autoEligible &&
      surfaceActive &&
      documentVisible &&
      aiReady?.enabled &&
      aiReady.configured &&
      aiReady.autoSummariesEnabled
    );
    if (!autoReady) return;
    if (
      state.phase !== 'idle' ||
      result !== null ||
      session.hasAutoAttempted(logicalKey) ||
      session.hasActiveAutoOperation
    ) {
      return;
    }
    const expectedRepoId = aiReady?.repoId;
    const timer = window.setTimeout(() => {
      dwellTimerRef.current = null;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (
        session.hasAutoAttempted(logicalKey) ||
        session.hasActiveAutoOperation ||
        operation.state.phase !== 'idle' ||
        operation.state.result !== null
      ) {
        return;
      }
      session.markAutoAttempted(logicalKey);
      void operation.prepare(prepareArgsRef.current, false, expectedRepoId, 'automatic_summary');
    }, AUTO_SUMMARY_DWELL_MS);
    dwellTimerRef.current = timer;
    return () => {
      if (dwellTimerRef.current === timer) {
        dwellTimerRef.current = null;
      }
      window.clearTimeout(timer);
    };
  }, [
    autoEligible,
    surfaceActive,
    documentVisible,
    aiReady?.enabled,
    aiReady?.configured,
    aiReady?.autoSummariesEnabled,
    aiReady?.autoSummaryApprovedForRepo,
    aiReady?.autoSummaryGeneration,
    aiReady?.repoId,
    logicalKey,
    state.phase,
    result,
    operation,
    session,
    sessionVersion,
  ]);

  useEffect(() => {
    setRememberRepo(false);
    setActiveEvidenceId(null);
    setExpandedEvidence({});
  }, [operation, preview?.preparation_id]);

  useEffect(() => {
    setShowAllClaims({});
    setShowInspectNext(false);
    setShowLimits(false);
  }, [result?.request_id]);
  useEffect(() => {
    if (!preparing && !executing) return;
    const tick = () => setElapsed(Math.floor((Date.now() - (state.startedAt ?? Date.now())) / 1000));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [preparing, executing, state.startedAt]);
  function handlePrepare(forceRegenerate = false) {
    if (!aiReady || !aiReady.enabled || !aiReady.configured) { onOpenAiSettings(); return; }
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    setShowDetails(true);
    void operation.prepare(prepareArgs, forceRegenerate, aiReady.repoId, 'manual');
  }
  function handleCancel() { operation.cancel(); }
  const capturedRevision = result?.provenance.context.kind === 'working_tree'
    ? result.provenance.context.published_revision : null;
  const currentRevision = prepareArgs.context?.kind === 'working_tree' ? prepareArgs.context.published_revision : null;
  const reviewStale = preview?.manifest.context.kind === 'working_tree' &&
    currentRevision !== null && preview.manifest.context.published_revision !== currentRevision;

  const evidenceById = new Map<string, EvidenceItem>();
  if (result) {
    for (const item of result.cited_items) {
      evidenceById.set(item.id, item);
    }
  }
  const [showHandoffPreview, setShowHandoffPreview] = useState(false);
  const [includeHandoffExcerpts, setIncludeHandoffExcerpts] = useState(false);
  const [handoffCopyStatus, setHandoffCopyStatus] = useState<'idle' | 'unavailable' | 'rejected'>('idle');
  const { copied: handoffCopied, copy: copyHandoffText } = useCopyFeedback();

  const renderCitations = (ids: string[]) => {
    const uniqueIds = Array.from(new Set(ids));
    return (
      <span className="ai-cite-group">
        {uniqueIds.map((id) => {
          const item = evidenceById.get(id);
          const formatted = formatCitationLabel(id, item, result?.cited_items ?? []);
          return (
            <button
              key={id}
              type="button"
              className={`ai-cite-chip mono ${activeEvidenceId === id ? 'active' : ''}`}
              aria-pressed={activeEvidenceId === id}
              onClick={() => setActiveEvidenceId((prev) => (prev === id ? null : id))}
              title={formatted.title}
              aria-label={`Source: ${formatted.title}`}
            >
              {formatted.label}
            </button>
          );
        })}
      </span>
    );
  };

  const renderClaims = (claims: GroundedClaim[], sectionKey?: string, defaultLimit?: number) => {
    const expanded = !sectionKey || !defaultLimit || Boolean(showAllClaims[sectionKey]);
    const visible = expanded ? claims : claims.slice(0, defaultLimit);
    const hiddenCount = claims.length - visible.length;
    return (
      <>
        <ul className="ai-claim-list">
          {visible.map((c, idx) => {
            const badge = CLAIM_BADGE[c.claim_type];
            return (
              <li key={idx} className="ai-claim-item">
                {c.claim_type !== 'observed_implementation' && (
                  <span className={`ai-claim-badge ${badge.cls}`}>{badge.label}</span>
                )}
                <span className="ai-claim-text">{c.claim}</span>
                {renderCitations(c.evidence_ids)}
              </li>
            );
          })}
        </ul>
        {sectionKey && defaultLimit && claims.length > defaultLimit && (
          <button
            type="button"
            className="ai-disclosure-btn"
            aria-expanded={expanded}
            onClick={() =>
              setShowAllClaims((prev) => ({ ...prev, [sectionKey]: !prev[sectionKey] }))
            }
          >
            {expanded ? 'Show fewer' : `+ ${hiddenCount} more`}
          </button>
        )}
      </>
    );
  };

  const renderStartingPoints = (points: StartingPointSuggestion[], heading: string) => {
    if (points.length === 0) return null;
    return (
      <div className="ai-subblock">
        <div className="ai-subblock-title">{heading}</div>
        <ul className="ai-claim-list">
          {points.map((sp, idx) => (
            <li key={idx} className="ai-claim-item">
              {onInspectPath ? (
                <button
                  type="button"
                  className="ai-target-link mono"
                  onClick={() => {
                    const firstEv = sp.evidence_ids
                      .map((id) => evidenceById.get(id))
                      .find(Boolean);
                    onInspectPath(sp.target, firstEv?.side ?? null);
                  }}
                >
                  {sp.target}
                </button>
              ) : (
                <span className="mono">{sp.target}</span>
              )}
              <span className="ai-claim-text">{sp.reason}</span>
              {renderCitations(sp.evidence_ids)}
            </li>
          ))}
        </ul>
      </div>
    );
  };

  const resultSummary = result ? (result.output.task_kind === 'file_overview' ? result.output.purpose.claim :
    result.output.task_kind === 'relationship_overview' || result.output.task_kind === 'multi_branch_overview' ? result.output.summary.claim :
    result.output.task_kind === 'repository_chat' ? result.output.summary :
    result.output.task_kind === 'commit_grouping' ? `${result.output.groups.length} commit theme group${result.output.groups.length === 1 ? '' : 's'}` :
    result.output.task_kind === 'analysis_issue_advice' ? result.output.likely_cause :
    result.output.task_kind === 'branch_comparison_summary' || result.output.task_kind === 'commit_comparison_summary' ? result.output.headline :
    result.output.task_kind === 'diagnostic' ? result.output.brief_observation : result.output.summary) : '';

  const activeEvidence = activeEvidenceId ? evidenceById.get(activeEvidenceId) ?? null : null;
  const isAutoPreview = (preview?.trigger_mode ?? state.triggerMode) === 'automatic_summary';
  const autoConsentActive = isAutoPreview
    ? Boolean(aiReady?.autoSummaryApprovedForRepo)
    : Boolean(aiReady?.sendOnRequestedAction);

  if (!aiReady || !aiReady.enabled) {
    return null;
  }

  return (
    <div className="ai-task-panel">
      <div className="ai-task-bar">
        {!aiReady || !aiReady.enabled || !aiReady.configured ? (
          <button
            type="button"
            className="ai-task-trigger-btn muted"
            onClick={onOpenAiSettings}
          >
            <Sparkles size={12} />
            <span>{!aiReady ? 'Check AI Settings' : !aiReady.configured ? 'Configure Gemini key' : 'Enable AI in Settings'}</span>
          </button>
        ) : (
          <button
            type="button"
            className="ai-task-trigger-btn"
            onClick={() => void handlePrepare(false)}
            disabled={preparing || executing}
          >
            <Sparkles size={12} />
            <span>{result ? `Refresh: ${buttonLabel}` : buttonLabel}</span>
          </button>
        )}
        {contextAskAbout && selectionReference && (
          <button
            type="button"
            className="ai-secondary-btn ai-ask-btn"
            onClick={() => {
              const attached =
                selectionReference.kind === 'file' ? [selectionReference.path] : [];
              contextAskAbout(
                buildDefaultQuestionForRef(selectionReference),
                attached,
                [selectionReference]
              );
            }}
            title="Ask a follow-up question in Chat"
          >
            <MessageSquare size={12} />
            <span>Ask about this</span>
          </button>
        )}
      </div>

      {(preparing || executing) && (
        <div className="ai-pending-row" role="status">
          <span className="ai-operation-status">
            <Loader2 size={12} className="spin" />
            <span>
              {preparing
                ? 'Checking model & preparing local evidence'
                : state.stageLabel ?? 'Generating explanation'}{' '}
              · {elapsed}s
            </span>
          </span>
          <button type="button" className="ai-secondary-btn ai-compact-cancel" onClick={handleCancel}>
            Cancel
          </button>
        </div>
      )}

      {state.events.length > 0 && (
        <details className="ai-tech-details">
          <summary>Activity ({state.events.length})</summary>
          <ul className="ai-verify-list">
            {state.events.map((ev) => (
              <li key={ev.seq}>
                {ev.message}
                {ev.bytes_received ? ` (${(ev.bytes_received / 1024).toFixed(1)} KB)` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}

      {errorInfo && (
        <div className="ai-error-banner" role="alert">
          <AlertTriangle size={13} />
          <div className="ai-error-content">
            <div className="ai-error-msg">{errorInfo.message}</div>
            {errorInfo.action && <div className="ai-error-action">{errorInfo.action}</div>}
          </div>
        </div>
      )}

      {preview && !autoConsentActive && !executing && (
        <div className="ai-preview-box" role="region" aria-label="Prepared AI request preview">
          <div className="ai-preview-header">
            <ShieldCheck size={13} className="ai-accent-icon" />
            <strong>Preview (Local Only — Not Sent Yet)</strong>
            <span className="mono ai-dim">
              {preview.manifest.item_count} items · ~{preview.manifest.estimated_input_tokens} tok · {preview.model_id}
            </span>
          </div>
          <div className="ai-micro-note">
            <span>Context: {preview.manifest.context_label}</span>
          </div>
          <details className="ai-tech-details">
            <summary>Technical details</summary>
            <div className="ai-micro-note">
              <span>{preview.manifest.source_bytes} B</span> ·{' '}
              <span className="mono">{preview.destination}</span>
              {preview.execution_plan && (
                <>
                  {' '}· <span>{preview.execution_plan.selection_reason}</span> ·{' '}
                  <span>Max out: {preview.execution_plan.planned_output_tokens} tok</span>
                  {preview.execution_plan.thinking_config ? ` · ${preview.execution_plan.thinking_config}` : ''}
                </>
              )}
            </div>
          </details>
          <div className="ai-micro-note">{preview.privacy_notice}</div>
          {preview.manifest.context_stale_warning && (
            <div className="ai-warn-note">{preview.manifest.context_stale_warning}</div>
          )}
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
              {preview.items.map((item) => {
                const expanded = Boolean(expandedEvidence[item.id]);
                return (
                  <div key={item.id} className="ai-evidence-item">
                    <button
                      type="button"
                      className="ai-evidence-toggle"
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedEvidence((prev) => ({
                          ...prev,
                          [item.id]: !prev[item.id],
                        }))
                      }
                    >
                      {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      <span className="mono ai-ev-id">{item.id}</span>
                      <span className="ai-ev-main">
                        <span>{item.kind.replace(/_/g, ' ')}</span>
                        {item.side && <span className="mono ai-dim">[{item.side}]</span>}
                        {item.path && <span className="mono ai-dim">{item.path}</span>}
                        {item.start_line != null && (
                          <span className="mono ai-dim">
                            L{item.start_line}–{item.end_line}
                          </span>
                        )}
                      </span>
                    </button>
                    {expanded && <pre className="ai-evidence-pre mono">{item.text}</pre>}
                  </div>
                );
              })}
            </div>
          )}

          {reviewStale && <p className="ai-warn-note" role="status">Working tree changed before sending. Cancel and prepare a fresh request.</p>}
          <label className="ai-consent-check">
            <input
              type="checkbox"
              checked={rememberRepo}
              onChange={(e) => setRememberRepo(e.target.checked)}
            />
            <span>
              {isAutoPreview
                ? 'Allow automatic summaries for this repository'
                : "Don't ask again for this repository"}
            </span>
          </label>
          <p className="ai-micro-note">
            {isAutoPreview
              ? 'Prepares and sends automatic summaries for this repository without per-summary confirmation. Change anytime in '
              : 'Sends immediately when you trigger AI in this repository. Change anytime in '}
            <button type="button" className="ai-inline-link" onClick={onOpenAiSettings}>
              AI Settings
            </button>.
          </p>
          <div className="ai-preview-actions">
            <button
              type="button"
              className="ai-primary-btn"
              disabled={reviewStale}
              onClick={() => void operation.execute(true, rememberRepo)}
            >
              Send to Gemini
            </button>
            <button
              type="button"
              className="ai-secondary-btn"
              onClick={handleCancel}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {result && (
        <div className="ai-result-box ai-reveal-block" role="region" aria-label="AI explanation result">
          <div className="ai-result-head">
            <div className="ai-result-title-group">
              <h4 className="ai-result-title">
                {TASK_TITLES[result.output.task_kind] ?? 'AI summary'}
              </h4>
            </div>
            <div className="ai-result-head-actions">
              {effectiveOpenInChat && (
                <button
                  type="button"
                  className="ai-icon-btn"
                  onClick={() => effectiveOpenInChat(result)}
                  title="Open in chat"
                  aria-label="Open in chat"
                >
                  <MessageSquare size={12} />
                </button>
              )}
              <button
                type="button"
                className="ai-icon-btn"
                disabled={preparing || executing || Boolean(preview)}
                onClick={() => void handlePrepare(true)}
                title="Prepare fresh regeneration"
                aria-label="Regenerate AI summary"
              >
                <RefreshCw size={12} />
              </button>
              <button
                type="button"
                className="ai-icon-btn"
                aria-expanded={showDetails}
                onClick={() => setShowDetails((p) => !p)}
                title={showDetails ? 'Collapse details' : 'Expand details'}
                aria-label="Toggle AI summary details"
              >
                {showDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>
              <button
                type="button"
                className="ai-icon-btn"
                onClick={() => operation.dismissResult()}
                title="Dismiss summary"
                aria-label="Dismiss AI summary"
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <div className="ai-result-meta">
            <span className="ai-status-pill muted">{result.cached ? 'Cached' : 'Fresh'}</span>
            <span className="mono ai-dim">
              {result.provenance.model_id}
              {result.provenance.model_version &&
              result.provenance.model_version !== result.provenance.model_id
                ? ` (${result.provenance.model_version})`
                : ''}
            </span>
          </div>

          {capturedRevision !== null && currentRevision !== null && capturedRevision !== currentRevision && (
            <p className="ai-captured-context" role="status">From working tree r{capturedRevision}; current r{currentRevision}. Refresh to explain the latest context.</p>
          )}
          <p className="ai-result-obs">{resultSummary}</p>
          <div hidden={!showDetails}>
              {result.output.task_kind === 'repository_overview' && (
                <div className="ai-structured-body">

                  {result.output.capabilities.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Capabilities &amp; Intent</div>
                      {renderClaims(result.output.capabilities, 'repo_caps', 3)}
                    </div>
                  )}
                  {result.output.components.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Key Components</div>
                      <ul className="ai-claim-list">
                        {result.output.components.map((comp, i) => (
                          <li key={i} className="ai-claim-item">
                            <strong className="ai-comp-name">{comp.name}</strong>
                            <span className="ai-claim-text">{comp.role}</span>
                            {renderCitations(comp.evidence_ids)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.output.workflows.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Observed Workflows</div>
                      {result.output.workflows.map((wf, i) => (
                        <div key={i} className="ai-workflow-item">
                          <div className="ai-workflow-title">
                            {wf.title} {renderCitations(wf.evidence_ids)}
                          </div>
                          <ol className="ai-workflow-steps">
                            {wf.steps.map((step, sIdx) => (
                              <li key={sIdx}>{step}</li>
                            ))}
                          </ol>
                        </div>
                      ))}
                    </div>
                  )}
                  {renderStartingPoints(result.output.starting_points, 'Where to Start')}
                  {result.output.limitations.length > 0 && (
                    <ul className="ai-result-limits">
                      {result.output.limitations.map((l, i) => (
                        <li key={i}>{l}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}



              {result.output.task_kind === 'architectural_area_overview' && (
                <div className="ai-structured-body">

                  {result.output.responsibilities.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Responsibilities</div>
                      {renderClaims(result.output.responsibilities)}
                    </div>
                  )}
                  <div className="ai-subblock">
                    <div className="ai-subblock-title">Contribution</div>
                    <p className="ai-claim-text">{result.output.contribution}</p>
                  </div>
                  {result.output.connections.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Static Connections</div>
                      <ul className="ai-claim-list">
                        {result.output.connections.map((conn, i) => (
                          <li key={i} className="ai-claim-item">
                            <span className="ai-claim-badge code">{conn.direction}</span>
                            <span className="mono">{conn.target}</span>
                            <span className="ai-claim-text">{conn.description}</span>
                            {renderCitations(conn.evidence_ids)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {renderStartingPoints(result.output.starting_points, 'Inspect Next')}
                  {result.output.limitations.length > 0 && (
                    <ul className="ai-result-limits">
                      {result.output.limitations.map((l, i) => (
                        <li key={i}>{l}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}



              {(result.output.task_kind === 'branch_comparison_summary' ||
                result.output.task_kind === 'commit_comparison_summary') && (
                <div className="ai-structured-body">

                  {result.output.notable_changes.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">What changed</div>
                      {renderClaims(result.output.notable_changes, 'comp_changes', 3)}
                    </div>
                  )}
                  {result.output.functional_significance.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Potential impact</div>
                      {renderClaims(result.output.functional_significance, 'comp_impact', 2)}
                    </div>
                  )}
                  {(result.output.inspect_next.length > 0 || result.output.limitations.length > 0) && (
                    <div className="ai-disclosure-row">
                      {result.output.inspect_next.length > 0 && (
                        <button
                          type="button"
                          className="ai-disclosure-btn"
                          aria-expanded={showInspectNext}
                          onClick={() => setShowInspectNext((v) => !v)}
                        >
                          Inspect next ({result.output.inspect_next.length})
                        </button>
                      )}
                      {result.output.limitations.length > 0 && (
                        <button
                          type="button"
                          className="ai-disclosure-btn"
                          aria-expanded={showLimits}
                          onClick={() => setShowLimits((v) => !v)}
                        >
                          Limitations ({result.output.limitations.length})
                        </button>
                      )}
                    </div>
                  )}
                  {showInspectNext && renderStartingPoints(result.output.inspect_next, 'Inspect Next')}
                  {showLimits && result.output.limitations.length > 0 && (
                    <ul className="ai-result-limits">
                      {result.output.limitations.map((l, i) => (
                        <li key={i}>{l}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {result.output.task_kind === 'analysis_issue_advice' && (
                <div className="ai-structured-body">
                  <p className="ai-micro-note">AI suggestion, not verified — read-only guidance.</p>
                  {result.output.insufficient_evidence && (
                    <p className="ai-warn-note" role="status">
                      Insufficient local source evidence to propose specific changes.
                    </p>
                  )}
                  {result.output.suggestions.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Possible fixes</div>
                      <ul className="ai-claim-list">
                        {result.output.suggestions.map((sug, i) => (
                          <li key={i} className="ai-claim-item">
                            <strong>{sug.title}:</strong>{' '}
                            <span className="ai-claim-text">{sug.rationale}</span>
                            {renderCitations(sug.evidence_ids)}
                            {sug.suggested_change && (
                              <pre className="ai-evidence-pre mono">{sug.suggested_change}</pre>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.output.how_to_verify.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">How to verify</div>
                      <ul className="ai-verify-list">
                        {result.output.how_to_verify.map((v, i) => (
                          <li key={i}>{v}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.output.limitations.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Caveats &amp; scope</div>
                      <ul className="ai-result-limits">
                        {result.output.limitations.map((l, i) => (
                          <li key={i}>{l}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {(() => {
                    const handoff = result.output.agent_handoff;
                    const warning = result.output.agent_handoff_warning;
                    const excerptCount = countApprovedExcerpts(result.cited_items ?? []);
                    const handoffMarkdown = handoff
                      ? formatAgentHandoffMarkdown({
                          result,
                          includeExcerpts: includeHandoffExcerpts,
                          fallbackIssue: prepareArgs.issue,
                        })
                      : null;

                    return (
                      <section
                        className="ai-agent-handoff"
                        aria-label="Agent handoff"
                        data-testid="agent-handoff-section"
                      >
                        <div className="ai-handoff-header">
                          <div className="ai-subblock-title" style={{ marginBottom: 0 }}>
                            Agent handoff
                          </div>
                          {handoff && (
                            <span className="ai-handoff-meta">
                              {handoff.mode.replace(/_/g, ' ')} · {result.cited_items.length} evidence ref
                              {result.cited_items.length === 1 ? '' : 's'}
                            </span>
                          )}
                        </div>

                        {handoff && handoffMarkdown ? (
                          <>
                            <p className="ai-micro-note" style={{ margin: '4px 0 8px' }}>
                              Portable Markdown task for external coding agents (read-only; no code modified).
                            </p>
                            <div className="ai-handoff-actions">
                              <button
                                type="button"
                                className="ai-action-btn primary"
                                data-testid="copy-agent-prompt-btn"
                                onClick={async () => {
                                  setHandoffCopyStatus('idle');
                                  const res = await copyHandoffText(handoffMarkdown);
                                  if (res !== 'copied') {
                                    setHandoffCopyStatus(res);
                                    setShowHandoffPreview(true);
                                  }
                                }}
                              >
                                {handoffCopied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                                <span>{handoffCopied ? 'Copied' : 'Copy agent prompt'}</span>
                              </button>
                              <button
                                type="button"
                                className="ai-action-btn"
                                data-testid="preview-agent-prompt-btn"
                                aria-expanded={showHandoffPreview}
                                onClick={() => setShowHandoffPreview((prev) => !prev)}
                              >
                                <Eye size={13} aria-hidden="true" />
                                <span>{showHandoffPreview ? 'Hide preview' : 'Preview prompt'}</span>
                              </button>
                            </div>

                            <div role="status" aria-live="polite" className="ai-handoff-status">
                              {handoffCopied && (
                                <span className="ai-copy-ok">Copied agent prompt to clipboard.</span>
                              )}
                              {handoffCopyStatus !== 'idle' && (
                                <span className="ai-warn-note">
                                  Clipboard access {handoffCopyStatus}. Select and copy the preview below manually.
                                </span>
                              )}
                            </div>

                            {excerptCount > 0 ? (
                              <label className="ai-handoff-excerpt-toggle">
                                <input
                                  type="checkbox"
                                  checked={includeHandoffExcerpts}
                                  onChange={(e) => setIncludeHandoffExcerpts(e.target.checked)}
                                />
                                <span>
                                  Include approved source excerpts ({excerptCount}) — shares excerpt text with pasted agent
                                </span>
                              </label>
                            ) : (
                              <p className="ai-micro-note" style={{ marginTop: '6px' }}>
                                No source excerpts attached to this artifact.
                              </p>
                            )}

                            {showHandoffPreview && (
                              <pre
                                className="ai-handoff-preview mono"
                                data-testid="agent-handoff-preview"
                                tabIndex={0}
                              >
                                {handoffMarkdown}
                              </pre>
                            )}
                          </>
                        ) : warning ? (
                          <p className="ai-warn-note" role="status" style={{ marginTop: '4px' }}>
                            {warning} Refresh with AI to regenerate.
                          </p>
                        ) : (
                          <p className="ai-micro-note" role="status" style={{ marginTop: '4px' }}>
                            Agent handoff unavailable for this cached response. Refresh with AI to generate one.
                          </p>
                        )}
                      </section>
                    );
                  })()}
                </div>
              )}



              {result.output.task_kind === 'file_overview' && (
                <div className="ai-structured-body ai-file-intel-body">
                  <div className="ai-subblock">
                    <div className="ai-subblock-title">Purpose</div>
                    {renderClaims([result.output.purpose])}
                  </div>
                  <div className="ai-subblock">
                    <div className="ai-subblock-title">Product Contribution</div>
                    {renderClaims([result.output.product_contribution])}
                  </div>
                  {result.output.responsibilities.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Responsibilities</div>
                      {renderClaims(result.output.responsibilities)}
                    </div>
                  )}
                  {result.output.key_symbols.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Important Definitions</div>
                      <ul className="ai-claim-list">
                        {result.output.key_symbols.map((sym, i) => {
                          const badge = CLAIM_BADGE[sym.claim_type];
                          return (
                            <li key={i} className="ai-claim-item">
                              <span className={`ai-claim-badge ${badge.cls}`}>{badge.label}</span>
                              <span className="mono ai-symbol-name">{sym.name}</span>
                              <span className="ai-claim-text">{sym.role}</span>
                              {renderCitations(sym.evidence_ids)}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                  {result.output.relationship_notes.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Relationships Context</div>
                      {renderClaims(result.output.relationship_notes)}
                    </div>
                  )}
                  {result.output.potential_impact.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">What Changes Could Affect (Conditional)</div>
                      <ul className="ai-claim-list">
                        {result.output.potential_impact.map((imp, i) => {
                          const badge = CLAIM_BADGE[imp.claim_type];
                          return (
                            <li key={i} className="ai-claim-item ai-impact-card">
                              <span className={`ai-claim-badge ${badge.cls}`}>{badge.label}</span>
                              <span className="ai-impact-scenario">{imp.change_scenario}:</span>
                              <span className="ai-claim-text">{imp.consequence}</span>
                              {imp.affected_paths.length > 0 && onInspectPath && (
                                <span className="ai-affected-paths">
                                  {imp.affected_paths.map((p) => (
                                    <button
                                      key={p}
                                      type="button"
                                      className="ai-target-link mono"
                                      onClick={() => onInspectPath(p, null)}
                                    >
                                      {p}
                                    </button>
                                  ))}
                                </span>
                              )}
                              {renderCitations(imp.evidence_ids)}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                  {result.output.verify_next.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Verify Next (Suggested Checks)</div>
                      <ul className="ai-verify-list">
                        {result.output.verify_next.map((v, i) => (
                          <li key={i}>{v}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.output.limitations.length > 0 && (
                    <ul className="ai-result-limits">
                      {result.output.limitations.map((l, i) => (
                        <li key={i}>{l}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}



              {result.output.task_kind === 'relationship_overview' && (
                <div className="ai-structured-body">
                  <div className="ai-subblock">
                    <div className="ai-subblock-title">Relationship Summary</div>
                    {renderClaims([result.output.summary])}
                  </div>
                  {result.output.symbol_and_import_usage.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Observed Symbol &amp; Import Usage</div>
                      {renderClaims(result.output.symbol_and_import_usage)}
                    </div>
                  )}
                  {result.output.data_and_control_influence.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Data &amp; Control Influence</div>
                      {renderClaims(result.output.data_and_control_influence)}
                    </div>
                  )}
                  <div className="ai-subblock">
                    <div className="ai-subblock-title">Product Significance</div>
                    {renderClaims([result.output.product_significance])}
                  </div>
                  {result.output.conceptual_or_uncertain_link && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Conceptual / Uncertain Link</div>
                      {renderClaims([result.output.conceptual_or_uncertain_link])}
                    </div>
                  )}
                  {result.output.verify_next.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Verify Next</div>
                      <ul className="ai-verify-list">
                        {result.output.verify_next.map((v, i) => (
                          <li key={i}>{v}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.output.limitations.length > 0 && (
                    <ul className="ai-result-limits">
                      {result.output.limitations.map((l, i) => (
                        <li key={i}>{l}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}


              {result.output.task_kind === 'multi_branch_overview' && (
                <div className="ai-structured-body">
                  {result.output.branch_highlights.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Branch Highlights</div>
                      <ul className="ai-claim-list">
                        {result.output.branch_highlights.map((bh, idx) => {
                          const badge = CLAIM_BADGE[bh.claim_type];
                          return (
                            <li key={idx} className="ai-claim-item">
                              <span className={`ai-claim-badge ${badge.cls}`}>{badge.label}</span>
                              <span className="mono ai-dim">{bh.branch_id}</span>
                              <span className="ai-claim-text">{bh.claim}</span>
                              {renderCitations(bh.evidence_ids)}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                  {result.output.cross_branch_overlaps.length > 0 && (
                    <div className="ai-subblock">
                      <div className="ai-subblock-title">Cross-Branch Overlaps</div>
                      {renderClaims(result.output.cross_branch_overlaps)}
                    </div>
                  )}
                  {renderStartingPoints(result.output.inspect_next, 'Inspect Next')}
                  {result.output.limitations.length > 0 && (
                    <ul className="ai-result-limits">
                      {result.output.limitations.map((l, i) => (
                        <li key={i}>{l}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {activeEvidence && (
                <div className="ai-evidence-drawer">
                  <div className="ai-evidence-drawer-head">
                    <span className="mono ai-ev-id">[{activeEvidence.id}]</span>
                    <span>{activeEvidence.reason}</span>
                    {activeEvidence.path && onInspectPath && (
                      <button
                        type="button"
                        className="ai-target-link mono"
                        onClick={() =>
                          onInspectPath(activeEvidence.path!, activeEvidence.side ?? null)
                        }
                      >
                        Open {activeEvidence.path}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ai-icon-btn"
                      onClick={() => setActiveEvidenceId(null)}
                      aria-label="Close evidence detail"
                    >
                      <X size={12} />
                    </button>
                  </div>
                  <pre className="ai-evidence-pre mono">{activeEvidence.text}</pre>
                </div>
              )}

              <details className="ai-tech-details ai-compact-footer">
                <summary>Sources, context &amp; model details</summary>
                <div className="ai-result-meta mono">
                  <span>{result.provenance.context_label}</span>
                  {result.provenance.trigger_mode === 'automatic_summary' && <span>Auto</span>}
                  <span>{result.manifest.analysis_coverage_summary}</span>
                  <span>
                    Usage: in={result.usage.prompt_token_count ?? 'unknown'} · out=
                    {result.usage.candidates_token_count ?? 'unknown'}
                    {result.usage.attempts_used && result.usage.attempts_used > 1
                      ? ` · attempts=${result.usage.attempts_used}`
                      : ''}
                  </span>
                </div>
              </details>
          </div>
        </div>
      )}
    </div>
  );
};
