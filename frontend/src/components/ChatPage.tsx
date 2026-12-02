import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  FileCode2,
  MessageSquarePlus,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { api } from '../transport/api';
import {
  AiApiError,
  AiContextSelector,
  AiSettingsResponse,
  ChatHistoryTurn,
  EvidenceItem,
  PreparedRequestPreview,
} from '../types/ai';
import { formatCitationLabel } from '../utils/aiCitations';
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
  onSelectThread: (threadId: string) => void;
  onUpdateThreads: React.Dispatch<React.SetStateAction<ChatThread[]>>;
  onSetActiveThreadId: React.Dispatch<React.SetStateAction<string | null>>;
  onInspectFile: (path: string, context?: AiContextSelector) => void;
  onOpenAiSettings: () => void;
  draftPromptSeed?: { text: string; attachedPaths: string[]; nonce: number } | null;
  onConsumeDraftSeed?: () => void;
}

const EXAMPLE_PROMPTS = [
  'How are the main modules in this repository organized?',
  'Trace how requests enter the server and reach the graph engine.',
  'Which files have the highest dependency fan-in and why?',
  'What parts of this repository are excluded or partially analyzed?',
];

export const ChatPage: React.FC<ChatPageProps> = ({
  currentContext,
  currentContextLabel,
  threads,
  activeThreadId,
  onSelectThread,
  onUpdateThreads,
  onSetActiveThreadId,
  onInspectFile,
  onOpenAiSettings,
  draftPromptSeed,
  onConsumeDraftSeed,
}) => {
  const [composerText, setComposerText] = useState('');
  const [draftAttachedPaths, setDraftAttachedPaths] = useState<string[]>([]);
  const [aiSettings, setAiSettings] = useState<AiSettingsResponse | null>(null);
  const [selectedEvidence, setSelectedEvidence] = useState<{
    item: EvidenceItem;
    allItems: EvidenceItem[];
    context: AiContextSelector;
  } | null>(null);
  const [rememberAutoSend, setRememberAutoSend] = useState(false);
  const [expandedActivityTurnId, setExpandedActivityTurnId] = useState<string | null>(null);

  const activeAbortRef = useRef<AbortController | null>(null);
  const activePrepIdRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId]
  );

  const loadSettings = useCallback(async () => {
    try {
      const s = await api.getAiSettings();
      setAiSettings(s);
    } catch {
      // Leave null; user can retry or open settings
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (!draftPromptSeed) return;
    setComposerText(draftPromptSeed.text);
    setDraftAttachedPaths(draftPromptSeed.attachedPaths);
    onConsumeDraftSeed?.();
    textareaRef.current?.focus();
  }, [draftPromptSeed, onConsumeDraftSeed]);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      if (activePrepIdRef.current) {
        void api.cancelAiRequest(activePrepIdRef.current).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeThread?.turns.length, activeThread?.turns[activeThread.turns.length - 1]?.stageLabel]);

  const effectiveAttachedPaths = activeThread ? activeThread.attachedPaths : draftAttachedPaths;

  const isRunning = Boolean(
    activeThread?.turns.some((t) => t.role === 'assistant' && t.isStreaming)
  );

  const contextMismatch = Boolean(
    activeThread && formatContextKey(activeThread.context) !== formatContextKey(currentContext)
  );

  const handleNewChat = () => {
    const newThread: ChatThread = {
      id: `thread-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      title: 'New conversation',
      context: currentContext,
      contextLabel: currentContextLabel,
      attachedPaths: draftAttachedPaths,
      turns: [],
      createdAt: Date.now(),
    };
    onUpdateThreads((prev) => [newThread, ...prev].slice(0, MAX_CHAT_THREADS));
    onSetActiveThreadId(newThread.id);
    setDraftAttachedPaths([]);
    textareaRef.current?.focus();
  };

  const handleUseCurrentView = () => {
    if (!activeThread) return;
    onUpdateThreads((prev) =>
      prev.map((t) =>
        t.id === activeThread.id
          ? { ...t, context: currentContext, contextLabel: currentContextLabel }
          : t
      )
    );
  };

  const handleRemoveAttachedPath = (path: string) => {
    if (activeThread) {
      onUpdateThreads((prev) =>
        prev.map((t) =>
          t.id === activeThread.id
            ? { ...t, attachedPaths: t.attachedPaths.filter((p) => p !== path) }
            : t
        )
      );
    } else {
      setDraftAttachedPaths((prev) => prev.filter((p) => p !== path));
    }
  };

  const updateAssistantTurn = useCallback(
    (threadId: string, turnId: string, updater: (turn: ChatTurn) => ChatTurn) => {
      onUpdateThreads((prev) =>
        prev.map((t) =>
          t.id === threadId
            ? {
                ...t,
                turns: t.turns.map((turn) => (turn.id === turnId ? updater(turn) : turn)),
              }
            : t
        )
      );
    },
    [onUpdateThreads]
  );

  const executePreparedTurn = useCallback(
    async (
      threadId: string,
      turnId: string,
      preview: PreparedRequestPreview,
      rememberForRepo: boolean
    ) => {
      const controller = new AbortController();
      activeAbortRef.current = controller;
      activePrepIdRef.current = preview.preparation_id;

      updateAssistantTurn(threadId, turnId, (turn) => ({
        ...turn,
        pendingPreview: null,
        isStreaming: true,
        stageLabel: 'Sending to Gemini',
        events: [],
        error: null,
      }));

      try {
        const result = await api.executeAiStream(
          {
            preparation_id: preview.preparation_id,
            payload_digest: preview.payload_digest,
            consent_confirmed: true,
            remember_for_repo: rememberForRepo,
          },
          (ev) => {
            updateAssistantTurn(threadId, turnId, (turn) => ({
              ...turn,
              stageLabel: ev.message,
              events: [...(turn.events ?? []), ev],
            }));
          },
          controller.signal
        );
        const summary =
          result.output.task_kind === 'repository_chat'
            ? result.output.summary
            : result.diagnostic?.brief_observation ?? 'Answer ready.';
        updateAssistantTurn(threadId, turnId, (turn) => ({
          ...turn,
          isStreaming: false,
          stageLabel: null,
          text: summary,
          result,
        }));
      } catch (err) {
        if (controller.signal.aborted) {
          updateAssistantTurn(threadId, turnId, (turn) => ({
            ...turn,
            isStreaming: false,
            stageLabel: null,
            error: { message: 'Request stopped.' },
          }));
        } else {
          const message =
            err instanceof AiApiError ? err.message : 'Unable to complete repository chat request.';
          const action = err instanceof AiApiError ? err.action : 'Retry your question.';
          updateAssistantTurn(threadId, turnId, (turn) => ({
            ...turn,
            isStreaming: false,
            stageLabel: null,
            error: { message, action },
          }));
        }
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
          activePrepIdRef.current = null;
        }
      }
    },
    [updateAssistantTurn]
  );

  const handleStop = () => {
    activeAbortRef.current?.abort();
    if (activePrepIdRef.current) {
      void api.cancelAiRequest(activePrepIdRef.current).catch(() => {});
    }
  };

  const handleSend = async () => {
    const question = composerText.trim();
    if (!question || isRunning) return;

    let targetThread = activeThread;
    if (!targetThread) {
      targetThread = {
        id: `thread-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        title: deriveThreadTitle(question),
        context: currentContext,
        contextLabel: currentContextLabel,
        attachedPaths: draftAttachedPaths,
        turns: [],
        createdAt: Date.now(),
      };
      onUpdateThreads((prev) => [targetThread!, ...prev].slice(0, MAX_CHAT_THREADS));
      onSetActiveThreadId(targetThread.id);
      setDraftAttachedPaths([]);
    }

    const threadId = targetThread.id;
    const history: ChatHistoryTurn[] = targetThread.turns
      .filter((t) => !t.isStreaming && !t.error && t.text.trim().length > 0)
      .slice(-12)
      .map((t) => ({ role: t.role, text: t.text }));

    const userTurn: ChatTurn = {
      id: `turn-${Date.now()}-u`,
      role: 'user',
      text: question,
    };
    const assistantTurnId = `turn-${Date.now()}-a`;
    const assistantTurn: ChatTurn = {
      id: assistantTurnId,
      role: 'assistant',
      text: '',
      isStreaming: true,
      stageLabel: 'Searching repository evidence',
      events: [],
    };

    setComposerText('');
    onUpdateThreads((prev) =>
      prev.map((t) => {
        if (t.id !== threadId) return t;
        const nextTurns = [...t.turns, userTurn, assistantTurn].slice(-MAX_TURNS_PER_THREAD);
        return {
          ...t,
          title: t.turns.length === 0 ? deriveThreadTitle(question) : t.title,
          turns: nextTurns,
        };
      })
    );

    const controller = new AbortController();
    activeAbortRef.current = controller;
    try {
      const preview = await api.prepareAiTask(
        {
          task_kind: 'repository_chat',
          context: targetThread.context,
          question,
          attached_paths: targetThread.attachedPaths,
          history,
        },
        controller.signal
      );

      const settings = aiSettings ?? (await api.getAiSettings().catch(() => null));
      if (settings) setAiSettings(settings);

      const repoApproved = Boolean(
        settings &&
          settings.transmission_policy?.mode === 'send_on_requested_action' &&
          settings.repo_id &&
          settings.approved_auto_send_repos?.includes(settings.repo_id)
      );

      if (repoApproved) {
        await executePreparedTurn(threadId, assistantTurnId, preview, false);
      } else {
        updateAssistantTurn(threadId, assistantTurnId, (turn) => ({
          ...turn,
          isStreaming: false,
          stageLabel: null,
          pendingPreview: preview,
        }));
      }
    } catch (err) {
      if (controller.signal.aborted) {
        updateAssistantTurn(threadId, assistantTurnId, (turn) => ({
          ...turn,
          isStreaming: false,
          stageLabel: null,
          error: { message: 'Request stopped.' },
        }));
      } else {
        const message =
          err instanceof AiApiError ? err.message : 'Unable to prepare repository chat request.';
        const action = err instanceof AiApiError ? err.action : 'Check AI Settings and retry.';
        updateAssistantTurn(threadId, assistantTurnId, (turn) => ({
          ...turn,
          isStreaming: false,
          stageLabel: null,
          error: { message, action },
        }));
      }
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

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
                if (item) {
                  setSelectedEvidence({ item, allItems, context: ctx });
                }
              }}
            >
              {formatted.label}
            </button>
          );
        })}
      </div>
    );
  };

  const aiUnavailable =
    aiSettings &&
    (!aiSettings.enabled ||
      (aiSettings.credential_state !== 'session_only' && aiSettings.credential_state !== 'stored'));

  return (
    <div className="chat-page" data-testid="chat-page">
      <aside className="chat-thread-rail" aria-label="Chat threads">
        <div className="chat-rail-header">
          <span className="chat-rail-title">Ask PreBase</span>
          <button
            type="button"
            className="chat-new-btn"
            onClick={handleNewChat}
            title="Start a new chat thread"
          >
            <MessageSquarePlus size={14} />
            New chat
          </button>
        </div>
        <div className="chat-thread-list">
          {threads.length === 0 ? (
            <p className="chat-rail-empty">Session threads appear here (ephemeral, in-memory only).</p>
          ) : (
            threads.map((thread) => (
              <button
                key={thread.id}
                type="button"
                className={`chat-thread-item ${thread.id === activeThreadId ? 'active' : ''}`}
                aria-current={thread.id === activeThreadId ? 'true' : undefined}
                onClick={() => onSelectThread(thread.id)}
              >
                <span className="chat-thread-item-title">{thread.title}</span>
                <span className="chat-thread-item-meta">{thread.contextLabel}</span>
              </button>
            ))
          )}
        </div>
      </aside>

      <section className="chat-main-pane">
        {contextMismatch && activeThread && (
          <div className="chat-context-banner" role="status">
            <span>
              Thread pinned to <strong>{activeThread.contextLabel}</strong>. Current view:{' '}
              <strong>{currentContextLabel}</strong>.
            </span>
            <button type="button" className="chat-context-switch-btn" onClick={handleUseCurrentView}>
              Use current view
            </button>
          </div>
        )}

        {aiUnavailable && (
          <div className="chat-setup-banner">
            <span>
              Gemini AI is not configured yet. Add your own Gemini API key in AI Settings to ask
              questions.
            </span>
            <button type="button" className="chat-context-switch-btn" onClick={onOpenAiSettings}>
              Open AI Settings
            </button>
          </div>
        )}

        <div className="chat-messages-scroll">
          {!activeThread || activeThread.turns.length === 0 ? (
            <div className="chat-empty-state">
              <div className="chat-empty-icon">
                <Sparkles size={22} />
              </div>
              <h2>Ask about {currentContextLabel}</h2>
              <p>
                PreBase retrieves relevant files, dependency neighbors, and coverage locally before
                sending bounded evidence to Gemini under your own API key.
              </p>
              <div className="chat-example-grid">
                {EXAMPLE_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="chat-example-btn"
                    onClick={() => {
                      setComposerText(prompt);
                      textareaRef.current?.focus();
                    }}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="chat-turns-list">
              {activeThread.turns.map((turn) => (
                <div key={turn.id} className={`chat-turn chat-turn-${turn.role}`}>
                  <div className="chat-turn-avatar">
                    {turn.role === 'assistant' ? <Bot size={15} /> : <span>You</span>}
                  </div>
                  <div className="chat-turn-body">
                    {turn.role === 'user' && <p className="chat-user-text">{turn.text}</p>}

                    {turn.role === 'assistant' && turn.isStreaming && (
                      <div className="chat-streaming-state">
                        <span className="ai-spinner" aria-hidden="true" />
                        <span>{turn.stageLabel || 'Thinking...'}</span>
                        {turn.events && turn.events.length > 0 && (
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
                            Activity ({turn.events.length})
                          </button>
                        )}
                      </div>
                    )}

                    {expandedActivityTurnId === turn.id && turn.events && (
                      <ul className="ai-activity-list">
                        {turn.events.map((ev, idx) => (
                          <li key={idx}>
                            <span>{ev.message}</span>
                          </li>
                        ))}
                      </ul>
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
                              void executePreparedTurn(
                                activeThread.id,
                                turn.id,
                                turn.pendingPreview!,
                                rememberAutoSend
                              )
                            }
                          >
                            Authorize &amp; Send
                          </button>
                          <button
                            type="button"
                            className="ai-secondary-btn"
                            onClick={() =>
                              updateAssistantTurn(activeThread.id, turn.id, (prevTurn) => ({
                                ...prevTurn,
                                pendingPreview: null,
                                error: { message: 'Transmission canceled before sending.' },
                              }))
                            }
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {turn.error && (
                      <div className="ai-error-box">
                        <p>{turn.error.message}</p>
                        {turn.error.action && <p className="ai-error-action">{turn.error.action}</p>}
                      </div>
                    )}

                    {turn.result && (
                      <div className="chat-answer-card ai-reveal-block">
                        <div className="ai-result-head">
                          <div className="ai-result-badges">
                            <span className="ai-badge-generated">AI-Generated</span>
                            <span className="ai-badge-model">{turn.result.provenance.model_id}</span>
                          </div>
                          <div className="ai-result-meta">
                            <span>{turn.result.manifest.context_label}</span>
                          </div>
                        </div>
                        <p className="chat-answer-summary">{turn.text}</p>

                        {turn.result.output.task_kind === 'repository_chat' && (
                          <div className="chat-answer-blocks">
                            {turn.result.output.blocks.map((block, bIdx) => (
                              <div key={bIdx} className="chat-answer-block">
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
                              </div>
                            ))}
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
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        <div className="chat-composer-shell">
          {effectiveAttachedPaths.length > 0 && (
            <div className="chat-attached-chips">
              {effectiveAttachedPaths.map((p) => (
                <span key={p} className="chat-attached-chip">
                  <FileCode2 size={12} />
                  <span>{p}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${p}`}
                    onClick={() => handleRemoveAttachedPath(p)}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="chat-composer-row">
            <textarea
              ref={textareaRef}
              className="chat-composer-input"
              aria-label="Ask a question about the repository"
              rows={2}
              placeholder={`Ask about ${activeThread?.contextLabel ?? currentContextLabel}... (Enter to send, Shift+Enter for newline)`}
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isRunning}
            />
            {isRunning ? (
              <button
                type="button"
                className="chat-stop-btn"
                onClick={handleStop}
                title="Stop request"
              >
                <Square size={14} />
                Stop
              </button>
            ) : (
              <button
                type="button"
                className="chat-send-btn"
                onClick={() => void handleSend()}
                disabled={!composerText.trim()}
                title="Send question"
              >
                <Send size={14} />
                Send
              </button>
            )}
          </div>
        </div>
      </section>

      {selectedEvidence && (
        <aside className="chat-evidence-drawer" aria-label="Cited evidence details">
          <div className="chat-evidence-drawer-header">
            <strong>{formatCitationLabel(selectedEvidence.item.id, selectedEvidence.item, selectedEvidence.allItems).label}</strong>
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
    </div>
  );
};
