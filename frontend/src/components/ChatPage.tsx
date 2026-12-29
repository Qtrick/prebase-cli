import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Folder,
  GitCommitHorizontal,
  Layers,
  Link2,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Plus,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import {
  AiContextSelector,
  AiSettingsResponse,
  EvidenceItem,
  GraphContextReference,
  ModelSelection,
  PreparedRequestPreview,
  ReasoningEffort,
} from '../types/ai';
import {
  formatGraphRefLabel,
  formatGraphRefTitle,
  graphRefKey,
  makeFileRef,
} from '../utils/graphContextRefs';
import { formatCitationLabel } from '../utils/aiCitations';
import { isDocumentMotionEnabled } from '../utils/motionPolicy';
import { getEnabledChatModels } from '../utils/modelSelection';
import { ModelPicker } from './ModelPicker';
import {
  ChatThread,
  ChatTurn,
  deriveThreadTitle,
  formatContextKey,
  importResultToChatThread,
  MAX_CHAT_THREADS,
  MAX_TURNS_PER_THREAD,
} from '../utils/chatThreads';

export {
  MAX_CHAT_THREADS,
  MAX_TURNS_PER_THREAD,
  deriveThreadTitle,
  formatContextKey,
  importResultToChatThread,
};
export type { ChatThread, ChatTurn };

export interface ChatPageProps {
  currentContext: AiContextSelector;
  currentContextLabel: string;
  threads: ChatThread[];
  activeThreadId: string | null;
  composerText: string;
  draftAttachedPaths: string[];
  draftContextRefs?: GraphContextReference[];
  aiSettings: AiSettingsResponse | null;
  paneClosing?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: () => void;
  onClosePane?: () => void;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  onComposerTextChange: (text: string) => void;
  onAttachPath?: (path: string) => void;
  onRemoveDraftPath: (path: string) => void;
  onRemoveThreadPath: (threadId: string, path: string) => void;
  onRemoveDraftContextRef?: (key: string) => void;
  onRemoveThreadContextRef?: (threadId: string, key: string) => void;
  attachablePaths?: string[];
  activeModelSelection?: ModelSelection;
  activeReasoningEffort?: ReasoningEffort;
  onSelectModelAndEffort?: (selection: ModelSelection, effort: ReasoningEffort) => void;
  onOpenModelSettings?: () => void;
  modelNotice?: string | null;
  onSendQuestion: () => void;
  onExecutePrepared: (
    threadId: string,
    turnId: string,
    preview: PreparedRequestPreview,
    consentConfirmed: boolean,
    rememberForRepo: boolean
  ) => void;
  onCancelPendingPreview: (threadId: string, turnId: string) => void;
  onStopThread: (threadId: string) => void;
  onInspectFile: (path: string, context?: AiContextSelector) => void;
  showSuggestions?: boolean;
}

interface ChatStarterOption {
  label: string;
  prompt: string;
}

const GENERAL_STARTERS: readonly ChatStarterOption[] = [
  {
    label: 'Explore architecture',
    prompt: 'How are the main areas and modules organized, and what evidence supports that?',
  },
  {
    label: 'Trace dependencies',
    prompt: 'Where should I start tracing dependencies and connections between key modules, and what can the index verify?',
  },
  {
    label: 'Find relevant tests',
    prompt: 'Which tests or workflows are relevant to the current focus, and what does PreBase know versus not know about execution?',
  },
  {
    label: 'Explain analysis gaps',
    prompt: 'Which parts of this repository are not analyzed or are partially analyzed, and what might that mean for the map?',
  },
];

const COMPARISON_STARTERS: readonly ChatStarterOption[] = [
  {
    label: 'Summarize changes',
    prompt: 'What key relationships or modules changed between the pinned base and target revisions?',
  },
  {
    label: 'Explore impact',
    prompt: 'Which downstream areas or workflows are most affected by this diff, based on indexed evidence?',
  },
  {
    label: 'Check risks',
    prompt: 'What coverage gaps, uncertain edges, or limitations apply to this comparison?',
  },
];

export const ChatPage: React.FC<ChatPageProps> = ({
  currentContext,
  currentContextLabel,
  threads,
  activeThreadId,
  composerText,
  draftAttachedPaths,
  draftContextRefs,
  aiSettings,
  paneClosing = false,
  isExpanded = false,
  onToggleExpand,
  onClosePane,
  onSelectThread,
  onNewThread,
  onComposerTextChange,
  onAttachPath,
  onRemoveDraftPath,
  onRemoveThreadPath,
  onRemoveDraftContextRef,
  onRemoveThreadContextRef,
  attachablePaths = [],
  activeModelSelection = { mode: 'automatic' },
  activeReasoningEffort = 'automatic',
  onSelectModelAndEffort,
  onOpenModelSettings,
  modelNotice = null,
  onSendQuestion,
  onExecutePrepared,
  onCancelPendingPreview,
  onStopThread,
  onInspectFile,
  showSuggestions = true,
}) => {
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [threadMenuOpen, setThreadMenuOpen] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [attachFilter, setAttachFilter] = useState('');
  const [rememberAutoSend, setRememberAutoSend] = useState(false);
  const [expandedActivityTurnId, setExpandedActivityTurnId] = useState<string | null>(null);
  const [selectedEvidence, setSelectedEvidence] = useState<{
    item: EvidenceItem;
    allItems: EvidenceItem[];
    context: AiContextSelector;
  } | null>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const threadMenuRef = useRef<HTMLDivElement | null>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const attachBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setSelectedEvidence(null);
    setExpandedActivityTurnId(null);
    setThreadMenuOpen(false);
    setIsNearBottom(true);
    setHasUnreadBelow(false);
  }, [activeThreadId]);

  useEffect(() => {
    if (!threadMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setThreadMenuOpen(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (threadMenuRef.current && !threadMenuRef.current.contains(e.target as Node)) {
        setThreadMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [threadMenuOpen]);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId]
  );

  const effectiveAttachedPaths = activeThread ? activeThread.attachedPaths : draftAttachedPaths;
  const effectiveContextRefs: GraphContextReference[] = useMemo(() => {
    if (activeThread) {
      return activeThread.contextReferences && activeThread.contextReferences.length > 0
        ? activeThread.contextReferences
        : activeThread.attachedPaths.map(makeFileRef);
    }
    if (draftContextRefs && draftContextRefs.length > 0) return draftContextRefs;
    return draftAttachedPaths.map(makeFileRef);
  }, [activeThread, draftContextRefs, draftAttachedPaths]);

  const renderContextIcon = (kind: GraphContextReference['kind']) => {
    switch (kind) {
      case 'file':
        return <FileCode2 size={12} />;
      case 'dependency_edge':
      case 'area_connection':
        return <Link2 size={12} />;
      case 'area':
      case 'area_set':
        return <Layers size={12} />;
      case 'folder':
        return <Folder size={12} />;
      case 'file_pair':
        return <GitCommitHorizontal size={12} />;
    }
  };
  const isRunning = Boolean(
    activeThread?.turns.some((t) => t.role === 'assistant' && t.isStreaming)
  );
  const hasPendingPreview = Boolean(activeThread?.turns.some((t) => Boolean(t.pendingPreview)));
  const contextMismatch = Boolean(
    activeThread && formatContextKey(activeThread.context) !== formatContextKey(currentContext)
  );

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist <= 48;
    setIsNearBottom(near);
    if (near) setHasUnreadBelow(false);
  };

  useEffect(() => {
    if (isNearBottom) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
      setHasUnreadBelow(false);
    } else if (activeThread && activeThread.turns.length > 0) {
      setHasUnreadBelow(true);
    }
  }, [
    activeThread?.turns.length,
    activeThread?.turns[activeThread.turns.length - 1]?.stageLabel,
    activeThread?.turns[activeThread.turns.length - 1]?.text,
    isNearBottom,
  ]);

  const jumpToLatest = () => {
    messagesEndRef.current?.scrollIntoView({
      behavior: isDocumentMotionEnabled() ? 'smooth' : 'auto',
      block: 'end',
    });
    setIsNearBottom(true);
    setHasUnreadBelow(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (
        !isRunning &&
        !hasPendingPreview &&
        !aiUnconfigured &&
        !noModelsEnabled &&
        composerText.trim()
      ) {
        setIsNearBottom(true);
        onSendQuestion();
      }
    }
  };

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 136)}px`;
  }, [composerText]);

  useEffect(() => {
    if (!attachMenuOpen) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!attachMenuRef.current?.contains(target) && !attachBtnRef.current?.contains(target)) {
        setAttachMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAttachMenuOpen(false);
        attachBtnRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, [attachMenuOpen]);

  const noModelsEnabled = Boolean(
    aiSettings && aiSettings.models.length > 0 && getEnabledChatModels(aiSettings).length === 0
  );

  useEffect(() => {
    if (paneClosing) {
      setAttachMenuOpen(false);
    }
  }, [paneClosing]);

  const filteredAttachablePaths = useMemo(() => {
    const q = attachFilter.trim().toLowerCase();
    return attachablePaths
      .filter((p) => !effectiveAttachedPaths.includes(p))
      .filter((p) => !q || p.toLowerCase().includes(q))
      .slice(0, 24);
  }, [attachablePaths, effectiveAttachedPaths, attachFilter]);

  const renderEvidenceBadges = (
    evidenceIds: string[],
    allItems: EvidenceItem[],
    ctx: AiContextSelector
  ) => {
    if (!evidenceIds.length) return null;
    return (
      <div className="ai-citation-row">
        {evidenceIds.map((id) => {
          const item = allItems.find((ev) => ev.id === id);
          const formatted = formatCitationLabel(id, item, allItems);
          return (
            <button
              key={id}
              type="button"
              className="ai-citation-chip"
              title={formatted.title}
              onClick={() => {
                if (item) setSelectedEvidence({ item, allItems, context: ctx });
              }}
            >
              {formatted.label}
            </button>
          );
        })}
      </div>
    );
  };

  const aiUnconfigured =
    aiSettings &&
    aiSettings.credential_state !== 'session_only' &&
    aiSettings.credential_state !== 'stored';

  return (
    <div className={`chat-pane-shell ${isExpanded ? 'expanded' : 'docked'}`} data-testid="chat-page">
      <header className="agent-pane-header">
        <div className="agent-header-left">
          <Sparkles size={14} className="agent-header-icon" />
          <span className="agent-header-title">Ask PreBase</span>
          {threads.length > 0 && (
            <div className="agent-thread-picker-wrap" ref={threadMenuRef}>
              <button
                type="button"
                className="agent-thread-picker-btn"
                aria-expanded={threadMenuOpen}
                aria-label="Switch conversation thread"
                onClick={() => setThreadMenuOpen((p) => !p)}
              >
                <span className="agent-thread-picker-label">
                  {activeThread ? activeThread.title : `Threads (${threads.length})`}
                </span>
                <ChevronDown size={12} />
              </button>
              {threadMenuOpen && (
                <div className="agent-thread-popover" role="menu" aria-label="Session threads">
                  {threads.map((th) => {
                    const thRunning = th.turns.some((t) => t.isStreaming);
                    return (
                      <button
                        key={th.id}
                        type="button"
                        role="menuitem"
                        aria-current={th.id === activeThreadId ? 'true' : undefined}
                        className={`chat-thread-item ${th.id === activeThreadId ? 'active' : ''}`}
                        onClick={() => {
                          onSelectThread(th.id);
                          setThreadMenuOpen(false);
                        }}
                      >
                        <span className="chat-thread-item-title">
                          {thRunning ? '● ' : ''}
                          {th.title}
                        </span>
                        <span className="chat-thread-item-meta">{th.contextLabel}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="agent-header-actions">
          <button
            type="button"
            className="ai-icon-btn"
            onClick={() => {
              onNewThread();
              setThreadMenuOpen(false);
              textareaRef.current?.focus();
            }}
            title="New conversation"
            aria-label="New conversation"
          >
            <MessageSquarePlus size={14} />
          </button>
          {onToggleExpand && (
            <button
              type="button"
              className="ai-icon-btn"
              onClick={onToggleExpand}
              title={isExpanded ? 'Dock to side pane' : 'Expand reading view'}
              aria-label={isExpanded ? 'Dock to side pane' : 'Expand reading view'}
            >
              {isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          )}
          {onClosePane && (
            <button
              type="button"
              className="ai-icon-btn"
              onClick={onClosePane}
              title="Close Ask PreBase"
              aria-label="Close Ask PreBase"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </header>

      {contextMismatch && activeThread && (
        <div className="chat-context-banner" role="status">
          <div className="chat-context-banner-text">
            <span className="chat-context-pinned">
              Pinned to <strong>{activeThread.contextLabel}</strong>
            </span>
            <span className="chat-context-current">
              Current view: {currentContextLabel}
            </span>
          </div>
          <button
            type="button"
            className="chat-context-switch-btn"
            onClick={() => onNewThread()}
          >
            New chat on current view
          </button>
        </div>
      )}

      {aiUnconfigured && (
        <div className="chat-setup-banner">
          <span>Configure your Gemini API key in Settings &gt; AI to send questions.</span>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="chat-messages-scroll"
        onScroll={handleScroll}
      >
        {!activeThread || activeThread.turns.length === 0 ? (
          <div className="chat-empty-state" data-testid="chat-empty-state">
            <div className="chat-empty-hero">
              <h2>What would you like to understand?</h2>
              <p className="chat-empty-context-note">
                <span className="chat-empty-context-pill" title={currentContextLabel}>{currentContextLabel}</span>
                <span>Uses approved repository context; conversations stay in this session.</span>
              </p>
            </div>
            {showSuggestions && composerText.trim().length === 0 && (
              <div className="chat-starter-chips" role="group" aria-label="Suggested starting questions">
                {(currentContext.kind === 'branch_comparison' ||
                currentContext.kind === 'commit_comparison'
                  ? COMPARISON_STARTERS
                  : GENERAL_STARTERS
                ).map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className="chat-starter-chip"
                    onClick={() => {
                      onComposerTextChange(item.prompt);
                      textareaRef.current?.focus();
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="chat-turns-list">
            {activeThread.turns.map((turn) => (
              <article
                key={turn.id}
                className={`chat-turn chat-turn-${turn.role}`}
                aria-label={turn.role === 'user' ? 'Your message' : 'Assistant response'}
              >
                <span className="sr-only">
                  {turn.role === 'user' ? 'You:' : 'Ask PreBase:'}
                </span>
                <div className="chat-turn-body">
                  {turn.role === 'user' && (
                    <div className="chat-user-bubble">
                      {turn.contextReferences && turn.contextReferences.length > 0 && (
                        <div className="chat-turn-context-chips">
                          {turn.contextReferences.map((ref) => {
                            const key = graphRefKey(ref);
                            const label = formatGraphRefLabel(ref, turn.contextReferences);
                            return (
                              <span
                                key={key}
                                className="chat-turn-context-chip"
                                title={formatGraphRefTitle(ref)}
                              >
                                {renderContextIcon(ref.kind)}
                                <span>{label}</span>
                              </span>
                            );
                          })}
                        </div>
                      )}
                      <p className="chat-user-text">{turn.text}</p>
                    </div>
                  )}

                  {turn.role === 'assistant' &&
                    (turn.isStreaming || (turn.events && turn.events.length > 0)) && (
                      <div className="chat-activity-stack">
                        {turn.isStreaming && (
                          <div className="chat-streaming-state" role="status">
                            <span className="ai-spinner" aria-hidden="true" />
                            <span>{turn.stageLabel || 'Thinking...'}</span>
                          </div>
                        )}
                        {turn.events && turn.events.length > 0 && (
                          <div className="chat-activity-disclosure">
                            <button
                              type="button"
                              className="ai-activity-toggle"
                              aria-expanded={expandedActivityTurnId === turn.id}
                              onClick={() =>
                                setExpandedActivityTurnId(
                                  expandedActivityTurnId === turn.id ? null : turn.id
                                )
                              }
                            >
                              {expandedActivityTurnId === turn.id ? (
                                <ChevronDown size={12} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={12} aria-hidden="true" />
                              )}
                              <span>
                                {turn.isStreaming
                                  ? `Activity (${turn.events.length})`
                                  : `Inspected ${turn.events.length} step${turn.events.length === 1 ? '' : 's'}`}
                              </span>
                            </button>
                            {expandedActivityTurnId === turn.id && (
                              <ul className="ai-activity-list">
                                {turn.events.map((ev, idx) => (
                                  <li key={idx}>
                                    <span>{ev.message}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                  {turn.pendingPreview && (
                    <div className="chat-preview-card">
                      <div className="ai-preview-header">
                        <ShieldCheck size={14} />
                        <strong>Preview (Local Only — Not Sent Yet)</strong>
                      </div>
                      <p className="ai-preview-meta">
                        {turn.pendingPreview.manifest.item_count} evidence items · ~
                        {turn.pendingPreview.manifest.estimated_input_tokens} tok · Model:{' '}
                        {turn.pendingPreview.model_id}
                      </p>
                      <p className="ai-privacy-notice">{turn.pendingPreview.privacy_notice}</p>
                      <label className="ai-remember-checkbox">
                        <input
                          type="checkbox"
                          checked={rememberAutoSend}
                          onChange={(e) => setRememberAutoSend(e.target.checked)}
                        />
                        <span>Remember send-on-request for this repository</span>
                      </label>
                      <div className="chat-preview-actions">
                        <button
                          type="button"
                          className="ai-primary-btn"
                          onClick={() =>
                            onExecutePrepared(
                              activeThread.id,
                              turn.id,
                              turn.pendingPreview!,
                              true,
                              rememberAutoSend
                            )
                          }
                        >
                          Send to Gemini
                        </button>
                        <button
                          type="button"
                          className="ai-secondary-btn"
                          onClick={() => onCancelPendingPreview(activeThread.id, turn.id)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {turn.error && (
                    <div className="ai-error-box" role="alert">
                      <p>{turn.error.message}</p>
                      {turn.error.action && <p className="ai-error-action">{turn.error.action}</p>}
                    </div>
                  )}

                  {turn.result && (
                    <div className="chat-assistant-flow ai-reveal-block">
                      <p className="chat-answer-summary">{turn.text}</p>

                      {turn.result.output.task_kind === 'repository_chat' && (
                        <div className="chat-answer-sections">
                          {turn.result.output.blocks.map((block, bIdx) => (
                            <section key={bIdx} className="chat-answer-section">
                              <div className="chat-block-header">
                                {block.heading && <h4>{block.heading}</h4>}
                                <span className={`ai-claim-badge ai-claim-${block.claim_type}`}>
                                  {block.claim_type.replace(/_/g, ' ')}
                                </span>
                              </div>
                              {block.text && <p>{block.text}</p>}
                              {block.items.length > 0 &&
                                (block.kind === 'steps' ? (
                                  <ol className="ai-workflow-steps">
                                    {block.items.map((item, iIdx) => (
                                      <li key={iIdx}>{item}</li>
                                    ))}
                                  </ol>
                                ) : (
                                  <ul className="ai-claim-list">
                                    {block.items.map((item, iIdx) => (
                                      <li key={iIdx}>{item}</li>
                                    ))}
                                  </ul>
                                ))}
                              {renderEvidenceBadges(
                                block.evidence_ids,
                                turn.result!.cited_items,
                                turn.result!.manifest.context
                              )}
                            </section>
                          ))}
                          {turn.result.output.suggested_paths.length > 0 && (
                            <section className="chat-answer-section">
                              <h4>Inspect next</h4>
                              <ul className="ai-claim-list">
                                {turn.result.output.suggested_paths.map((sp, sIdx) => (
                                  <li key={sIdx} className="ai-start-item">
                                    <button
                                      type="button"
                                      className="ai-target-link mono"
                                      title={sp.target}
                                      onClick={() =>
                                        onInspectFile(sp.target, turn.result!.manifest.context)
                                      }
                                    >
                                      {sp.target}
                                    </button>
                                    <span className="ai-claim-text">{sp.reason}</span>
                                  </li>
                                ))}
                              </ul>
                            </section>
                          )}
                          {turn.result.output.limitations.length > 0 && (
                            <div className="chat-limitations">
                              <strong>Limitations</strong>
                              <ul>
                                {turn.result.output.limitations.map((lim, idx) => (
                                  <li key={idx}>{lim}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}

                      {(turn.result.output.task_kind === 'branch_comparison_summary' ||
                        turn.result.output.task_kind === 'commit_comparison_summary') && (
                        <div className="chat-imported-sections">
                          {turn.result.output.notable_changes.length > 0 && (
                            <section className="chat-answer-section">
                              <h4>Notable changes</h4>
                              <ul className="ai-claim-list">
                                {turn.result.output.notable_changes.map((nc, idx) => (
                                  <li key={idx}>
                                    <span className={`ai-claim-badge ai-claim-${nc.claim_type}`}>
                                      {nc.claim_type.replace(/_/g, ' ')}
                                    </span>{' '}
                                    <span>{nc.claim}</span>
                                    {renderEvidenceBadges(
                                      nc.evidence_ids,
                                      turn.result!.cited_items,
                                      turn.result!.manifest.context
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </section>
                          )}
                          {turn.result.output.inspect_next.length > 0 && (
                            <section className="chat-answer-section">
                              <h4>Inspect next</h4>
                              <ul className="ai-claim-list">
                                {turn.result.output.inspect_next.map((fp, idx) => (
                                  <li key={idx} className="ai-start-item">
                                    <button
                                      type="button"
                                      className="ai-target-link mono"
                                      onClick={() =>
                                        onInspectFile(fp.target, turn.result!.manifest.context)
                                      }
                                    >
                                      {fp.target}
                                    </button>
                                    <span className="ai-claim-text">{fp.reason}</span>
                                  </li>
                                ))}
                              </ul>
                            </section>
                          )}
                          {turn.result.output.limitations.length > 0 && (
                            <div className="chat-limitations">
                              <strong>Limitations</strong>
                              <ul>
                                {turn.result.output.limitations.map((lim, idx) => (
                                  <li key={idx}>{lim}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}

                      <footer className="chat-answer-provenance">
                        <span className="chat-provenance-text">
                          {turn.result.provenance.model_id} · {turn.result.manifest.context_label}
                          {turn.result.cached ? ' · Cached' : ''}
                        </span>
                        <button
                          type="button"
                          className="chat-copy-answer-btn"
                          title="Copy answer"
                          aria-label="Copy answer"
                          onClick={() => {
                            const out = turn.result?.output;
                            const parts = [turn.text];
                            if (out?.task_kind === 'repository_chat') {
                              for (const b of out.blocks) {
                                if (b.heading) parts.push(`\n## ${b.heading}`);
                                if (b.text) parts.push(b.text);
                                for (const it of b.items) parts.push(`- ${it}`);
                              }
                            }
                            void navigator.clipboard?.writeText(parts.join('\n'));
                            setCopiedTurnId(turn.id);
                            window.setTimeout(() => setCopiedTurnId(null), 1500);
                          }}
                        >
                          {copiedTurnId === turn.id ? <Check size={12} /> : <Copy size={12} />}
                          <span>{copiedTurnId === turn.id ? 'Copied' : 'Copy'}</span>
                        </button>
                      </footer>
                    </div>
                  )}
                </div>
              </article>
            ))}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {hasUnreadBelow && (
        <button type="button" className="chat-jump-latest-btn" onClick={jumpToLatest}>
          <ArrowDown size={12} />
          <span>Jump to latest</span>
        </button>
      )}

      {selectedEvidence && (
        <aside className="chat-evidence-drawer" aria-label="Cited evidence details">
          <div className="chat-evidence-drawer-header">
            <strong>
              {
                formatCitationLabel(
                  selectedEvidence.item.id,
                  selectedEvidence.item,
                  selectedEvidence.allItems
                ).label
              }
            </strong>
            <button
              type="button"
              aria-label="Close evidence drawer"
              onClick={() => setSelectedEvidence(null)}
            >
              <X size={14} />
            </button>
          </div>
          <p className="chat-evidence-reason">{selectedEvidence.item.reason}</p>
          {selectedEvidence.item.path && (
            <button
              type="button"
              className="chat-view-file-btn"
              onClick={() =>
                onInspectFile(selectedEvidence.item.path!, selectedEvidence.context)
              }
            >
              View file in captured revision
            </button>
          )}
          <pre className="chat-evidence-code">{selectedEvidence.item.text}</pre>
        </aside>
      )}

      <div className="chat-composer-dock">
        {modelNotice && (
          <div className="chat-model-notice" role="status">
            {modelNotice}
          </div>
        )}
        {noModelsEnabled && (
          <div className="chat-model-notice" role="status">
            No models enabled. Enable at least one model in Settings &gt; Models.
          </div>
        )}
        <div className="chat-composer-shell">
          {effectiveContextRefs.length > 0 && (
            <div className="chat-attached-chips">
              {effectiveContextRefs.map((ref) => {
                const key = graphRefKey(ref);
                const display = formatGraphRefLabel(ref, effectiveContextRefs);
                const title = formatGraphRefTitle(ref);
                return (
                  <span key={key} className="chat-attached-chip" title={title} data-context-kind={ref.kind}>
                    {renderContextIcon(ref.kind)}
                    <span className="chat-attached-basename">{display}</span>
                    <button
                      type="button"
                      aria-label={`Remove context ${display}`}
                      onClick={() => {
                        if (activeThread) {
                          if (onRemoveThreadContextRef) {
                            onRemoveThreadContextRef(activeThread.id, key);
                          } else if (ref.kind === 'file') {
                            onRemoveThreadPath(activeThread.id, ref.path);
                          }
                        } else if (onRemoveDraftContextRef) {
                          onRemoveDraftContextRef(key);
                        } else if (ref.kind === 'file') {
                          onRemoveDraftPath(ref.path);
                        }
                      }}
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="chat-composer-input"
            aria-label="Ask PreBase about this repository"
            rows={1}
            placeholder="Ask about your codebase…"
            value={composerText}
            onChange={(e) => onComposerTextChange(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isRunning || hasPendingPreview}
          />

          <div className="chat-composer-actions">
            <div className="chat-attach-anchor">
              <button
                ref={attachBtnRef}
                type="button"
                className="chat-attach-btn"
                aria-label="Attach repository file"
                aria-expanded={attachMenuOpen}
                title="Attach repository file"
                disabled={isRunning || hasPendingPreview || !onAttachPath || attachablePaths.length === 0}
                onClick={() => setAttachMenuOpen((prev) => !prev)}
              >
                <Plus size={14} />
              </button>
              {attachMenuOpen && (
                <div
                  ref={attachMenuRef}
                  className="chat-attach-popover"
                  role="dialog"
                  aria-label="Attach repository file"
                >
                  <input
                    type="search"
                    className="chat-attach-filter"
                    placeholder="Filter indexed files..."
                    aria-label="Filter repository files"
                    value={attachFilter}
                    onChange={(e) => setAttachFilter(e.target.value)}
                    autoFocus
                  />
                  <div className="chat-attach-list">
                    {filteredAttachablePaths.length === 0 ? (
                      <div className="chat-attach-empty">No matching indexed files</div>
                    ) : (
                      filteredAttachablePaths.map((p) => (
                        <button
                          key={p}
                          type="button"
                          className="chat-attach-item"
                          title={p}
                          onClick={() => {
                            onAttachPath?.(p);
                            setAttachMenuOpen(false);
                            setAttachFilter('');
                            textareaRef.current?.focus();
                          }}
                        >
                          <FileCode2 size={12} />
                          <span className="chat-attach-item-path">{p}</span>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <ModelPicker
              aiSettings={aiSettings}
              modelSelection={activeModelSelection}
              reasoningEffort={activeReasoningEffort}
              disabled={isRunning || hasPendingPreview || paneClosing}
              onSelect={(sel, eff) => onSelectModelAndEffort?.(sel, eff)}
              onOpenModelSettings={() => onOpenModelSettings?.()}
            />

            {isRunning && activeThread ? (
              <button
                type="button"
                className="chat-stop-btn chat-icon-action-btn"
                onClick={() => onStopThread(activeThread.id)}
                title="Stop generation"
                aria-label="Stop generation"
              >
                <Square size={12} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="chat-send-btn chat-icon-action-btn"
                onClick={() => {
                  setIsNearBottom(true);
                  onSendQuestion();
                }}
                disabled={
                  !composerText.trim() ||
                  hasPendingPreview ||
                  Boolean(aiUnconfigured) ||
                  noModelsEnabled
                }
                title="Send question"
                aria-label="Send question"
              >
                <ArrowUp size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
