import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../transport/api';
import {
  AiApiError,
  AiContextSelector,
  AiSettingsResponse,
  ChatHistoryTurn,
  GraphContextReference,
  ModelSelection,
  PreparedRequestPreview,
  ReasoningEffort,
} from '../types/ai';
import { reconcileDraftModelSelection } from './modelSelection';
import {
  ChatThread,
  ChatTurn,
  deriveThreadTitle,
  formatContextKey,
  importResultToChatThread,
  MAX_CHAT_THREADS,
  MAX_TURNS_PER_THREAD,
} from './chatThreads';
import {
  dedupAndCapGraphRefs,
  deriveAttachedPathsFromRefs,
  graphRefKey,
  makeFileRef,
} from './graphContextRefs';

export interface FloatingCompareRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkspaceLayoutPrefs {
  leftPaneOpen: boolean;
  leftPaneWidth: number;
  rightPaneWidth: number;
  agentPaneMode: 'closed' | 'docked' | 'expanded';
  historyComparePaneWidth: number;
  historyComparePaneMode: 'docked' | 'expanded' | 'hidden';
  floatingCompareRect: FloatingCompareRect | null;
  comparisonGraphMode: '2d' | '3d';
}

const LAYOUT_PREFS_KEY = 'prebase_workspace_layout_v1';
export const MIN_LEFT_PANE_WIDTH = 240;
export const MAX_LEFT_PANE_WIDTH = 440;
export const DEFAULT_LEFT_PANE_WIDTH = 300;
export const MIN_RIGHT_PANE_WIDTH = 300;
export const MAX_RIGHT_PANE_WIDTH = 560;
export const DEFAULT_RIGHT_PANE_WIDTH = 380;
export const MIN_HISTORY_TIMELINE_WIDTH = 280;
export const MIN_HISTORY_COMPARE_WIDTH = 320;
export const MAX_HISTORY_COMPARE_WIDTH = 960;
export const DEFAULT_HISTORY_COMPARE_WIDTH = 480;
export const MIN_FLOATING_COMPARE_WIDTH = 360;
export const MIN_FLOATING_COMPARE_HEIGHT = 280;
export const DEFAULT_FLOATING_COMPARE_WIDTH = 760;
export const DEFAULT_FLOATING_COMPARE_HEIGHT = 540;

export function clampPaneWidth(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.round(Math.max(min, Math.min(max, val)));
}

export function clampFloatingRect(
  raw: unknown,
  viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280,
  viewportH = typeof window !== 'undefined' ? window.innerHeight : 800
): FloatingCompareRect {
  const safeW = Math.max(320, Number.isFinite(viewportW) ? viewportW : 1280);
  const safeH = Math.max(240, Number.isFinite(viewportH) ? viewportH : 800);
  const topMargin = 48;
  const bottomMargin = 48;
  const sideMargin = 12;
  const maxAvailW = Math.max(280, safeW - sideMargin * 2);
  const maxAvailH = Math.max(220, safeH - topMargin - bottomMargin);
  const minW = Math.min(MIN_FLOATING_COMPARE_WIDTH, maxAvailW);
  const minH = Math.min(MIN_FLOATING_COMPARE_HEIGHT, maxAvailH);
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const width = clampPaneWidth(
    obj.width,
    minW,
    maxAvailW,
    Math.min(DEFAULT_FLOATING_COMPARE_WIDTH, maxAvailW)
  );
  const height = clampPaneWidth(
    obj.height,
    minH,
    maxAvailH,
    Math.min(DEFAULT_FLOATING_COMPARE_HEIGHT, maxAvailH)
  );
  const defaultX = Math.max(sideMargin, Math.round((safeW - width) / 2));
  const defaultY = Math.max(topMargin, Math.round((safeH - height) / 2));
  const maxX = Math.max(sideMargin, safeW - width - sideMargin);
  const maxY = Math.max(topMargin, safeH - height - bottomMargin);
  const x = clampPaneWidth(obj.x, sideMargin, maxX, defaultX);
  const y = clampPaneWidth(obj.y, topMargin, maxY, defaultY);
  return { x, y, width, height };
}

export function readLayoutPrefs(): WorkspaceLayoutPrefs {
  const defaults: WorkspaceLayoutPrefs = {
    leftPaneOpen: true,
    leftPaneWidth: DEFAULT_LEFT_PANE_WIDTH,
    rightPaneWidth: DEFAULT_RIGHT_PANE_WIDTH,
    agentPaneMode: 'closed',
    historyComparePaneWidth: DEFAULT_HISTORY_COMPARE_WIDTH,
    historyComparePaneMode: 'docked',
    floatingCompareRect: null,
    comparisonGraphMode: '2d',
  };
  try {
    const raw = localStorage.getItem(LAYOUT_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return defaults;
    const mode = parsed.agentPaneMode;
    const historyMode = parsed.historyComparePaneMode;
    const graphMode = parsed.comparisonGraphMode;
    const rawFloat = parsed.floatingCompareRect;
    return {
      leftPaneOpen: typeof parsed.leftPaneOpen === 'boolean' ? parsed.leftPaneOpen : true,
      leftPaneWidth: clampPaneWidth(
        parsed.leftPaneWidth,
        MIN_LEFT_PANE_WIDTH,
        MAX_LEFT_PANE_WIDTH,
        DEFAULT_LEFT_PANE_WIDTH
      ),
      rightPaneWidth: clampPaneWidth(
        parsed.rightPaneWidth,
        MIN_RIGHT_PANE_WIDTH,
        MAX_RIGHT_PANE_WIDTH,
        DEFAULT_RIGHT_PANE_WIDTH
      ),
      agentPaneMode:
        mode === 'closed' || mode === 'docked' || mode === 'expanded' ? mode : 'closed',
      historyComparePaneWidth: clampPaneWidth(
        parsed.historyComparePaneWidth,
        MIN_HISTORY_COMPARE_WIDTH,
        MAX_HISTORY_COMPARE_WIDTH,
        DEFAULT_HISTORY_COMPARE_WIDTH
      ),
      historyComparePaneMode:
        historyMode === 'docked' || historyMode === 'expanded' || historyMode === 'hidden'
          ? historyMode
          : 'docked',
      floatingCompareRect:
        rawFloat && typeof rawFloat === 'object' ? clampFloatingRect(rawFloat) : null,
      comparisonGraphMode: graphMode === '3d' ? '3d' : '2d',
    };
  } catch {
    return defaults;
  }
}

export function writeLayoutPrefs(prefs: WorkspaceLayoutPrefs): void {
  try {
    localStorage.setItem(LAYOUT_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage denial/private mode
  }
}

interface ActiveChatOp {
  threadId: string;
  turnId: string;
  controller: AbortController;
  preparationId: string | null;
}

export function useChatController(
  currentContext: AiContextSelector,
  currentContextLabel: string,
  aiSettings: AiSettingsResponse | null
) {
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [composerText, setComposerText] = useState('');
  const [draftAttachedPaths, setDraftAttachedPaths] = useState<string[]>([]);
  const [draftContextRefs, setDraftContextRefs] = useState<GraphContextReference[]>([]);
  const [draftModelSelection, setDraftModelSelection] = useState<ModelSelection>({ mode: 'automatic' });
  const [draftReasoningEffort, setDraftReasoningEffort] = useState<ReasoningEffort>('automatic');
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  const activeOpsRef = useRef<Map<string, ActiveChatOp>>(new Map());
  const generationRef = useRef(0);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId]
  );

  const activeModelSelection: ModelSelection = activeThread?.modelSelection ?? draftModelSelection;
  const activeReasoningEffort: ReasoningEffort = activeThread?.reasoningEffort ?? draftReasoningEffort;

  const setActiveModelAndEffort = useCallback(
    (modelSelection: ModelSelection, reasoningEffort: ReasoningEffort = 'automatic') => {
      setModelNotice(null);
      const nextEffort: ReasoningEffort =
        modelSelection.mode === 'automatic' ? 'automatic' : reasoningEffort;
      if (activeThreadId) {
        setThreads((prev) =>
          prev.map((t) =>
            t.id === activeThreadId
              ? { ...t, modelSelection, reasoningEffort: nextEffort }
              : t
          )
        );
      } else {
        setDraftModelSelection(modelSelection);
        setDraftReasoningEffort(nextEffort);
      }
    },
    [activeThreadId]
  );

  useEffect(() => {
    if (!aiSettings) return;
    let nextNotice: string | null = null;
    if (draftModelSelection.mode === 'preferred') {
      const rec = reconcileDraftModelSelection(draftModelSelection, draftReasoningEffort, aiSettings);
      if (rec.notice) {
        setDraftModelSelection(rec.modelSelection);
        setDraftReasoningEffort(rec.reasoningEffort);
        nextNotice = rec.notice;
      }
    }
    let changed = false;
    const nextThreads = threads.map((t) => {
      if (!t.modelSelection || t.modelSelection.mode === 'automatic') return t;
      const rec = reconcileDraftModelSelection(
        t.modelSelection,
        t.reasoningEffort ?? 'automatic',
        aiSettings
      );
      const modelChanged =
        rec.modelSelection.mode !== t.modelSelection.mode ||
        (rec.modelSelection.mode === 'preferred' &&
          t.modelSelection.mode === 'preferred' &&
          rec.modelSelection.model_id !== t.modelSelection.model_id);
      if (modelChanged || rec.reasoningEffort !== (t.reasoningEffort ?? 'automatic')) {
        changed = true;
        if (t.id === activeThreadId && rec.notice) {
          nextNotice = rec.notice;
        }
        return {
          ...t,
          modelSelection: rec.modelSelection,
          reasoningEffort: rec.reasoningEffort,
        };
      }
      return t;
    });
    if (changed) {
      setThreads(nextThreads);
    }
    if (nextNotice) {
      setModelNotice(nextNotice);
    }
  }, [aiSettings, activeThreadId, draftModelSelection, draftReasoningEffort, threads]);

  const updateTurn = useCallback(
    (threadId: string, turnId: string, updater: (t: ChatTurn) => ChatTurn) => {
      setThreads((prev) =>
        prev.map((th) =>
          th.id === threadId
            ? { ...th, turns: th.turns.map((t) => (t.id === turnId ? updater(t) : t)) }
            : th
        )
      );
    },
    []
  );

  const createNewThread = useCallback(() => {
    const id = `thread-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const next: ChatThread = {
      id,
      title: 'New conversation',
      context: currentContext,
      contextLabel: currentContextLabel,
      attachedPaths: draftAttachedPaths,
      contextReferences: draftContextRefs,
      turns: [],
      createdAt: Date.now(),
      modelSelection: { mode: 'automatic' },
      reasoningEffort: 'automatic',
    };
    setThreads((prev) => [next, ...prev].slice(0, MAX_CHAT_THREADS));
    setActiveThreadId(id);
    setDraftAttachedPaths([]);
    setDraftContextRefs([]);
    setDraftModelSelection({ mode: 'automatic' });
    setDraftReasoningEffort('automatic');
    setModelNotice(null);
    return id;
  }, [currentContext, currentContextLabel, draftAttachedPaths, draftContextRefs]);

  const importResult = useCallback(
    (result: import('../types/ai').AiRequestResult, attachedPaths: string[] = []) => {
      const thread = importResultToChatThread(
        result,
        result.manifest.context,
        result.manifest.context_label,
        attachedPaths
      );
      setThreads((prev) => [thread, ...prev].slice(0, MAX_CHAT_THREADS));
      setActiveThreadId(thread.id);
    },
    []
  );

  const seedDraft = useCallback(
    (
      promptText: string,
      attachedPaths: string[] = [],
      contextReferences: GraphContextReference[] = []
    ) => {
      setComposerText((prev) => (prev.trim() ? prev : promptText));
      const incoming = dedupAndCapGraphRefs([
        ...contextReferences,
        ...attachedPaths.map(makeFileRef),
      ]).refs;
      if (incoming.length === 0) return;

      const activeThread = threads.find((t) => t.id === activeThreadId) ?? null;
      const canReuseActive = Boolean(
        activeThread &&
          formatContextKey(activeThread.context) === formatContextKey(currentContext) &&
          !activeOpsRef.current.has(activeThread.id) &&
          !activeThread.turns.some((t) => t.pendingPreview)
      );

      if (canReuseActive && activeThread) {
        const existing =
          activeThread.contextReferences ?? activeThread.attachedPaths.map(makeFileRef);
        const merged = dedupAndCapGraphRefs([...existing, ...incoming]);
        setThreads((prev) =>
          prev.map((t) => {
            if (t.id !== activeThread.id) return t;
            const cur = t.contextReferences ?? t.attachedPaths.map(makeFileRef);
            const nextMerged = dedupAndCapGraphRefs([...cur, ...incoming]);
            return {
              ...t,
              contextReferences: nextMerged.refs,
              attachedPaths: deriveAttachedPathsFromRefs(nextMerged.refs),
            };
          })
        );
        if (merged.capped) {
          setModelNotice('Context limit reached (6 items max). Remove an item to attach another.');
        }
        return;
      }

      if (activeThread) {
        // Active thread belongs to another revision/comparison or is busy: open a fresh draft.
        setActiveThreadId(null);
        setDraftContextRefs(incoming);
        setDraftAttachedPaths(deriveAttachedPathsFromRefs(incoming));
        return;
      }

      const merged = dedupAndCapGraphRefs([...draftContextRefs, ...incoming]);
      setDraftContextRefs(merged.refs);
      setDraftAttachedPaths(deriveAttachedPathsFromRefs(merged.refs));
      if (merged.capped) {
        setModelNotice('Context limit reached (6 items max). Remove an item to attach another.');
      }
    },
    [threads, activeThreadId, currentContext, draftContextRefs]
  );

  const removeDraftContextRef = useCallback(
    (key: string) => {
      const next = draftContextRefs.filter((r) => graphRefKey(r) !== key);
      setDraftContextRefs(next);
      setDraftAttachedPaths(deriveAttachedPathsFromRefs(next));
    },
    [draftContextRefs]
  );

  const removeThreadContextRef = useCallback((threadId: string, key: string) => {
    setThreads((prev) =>
      prev.map((t) => {
        if (t.id !== threadId) return t;
        const existing = t.contextReferences ?? t.attachedPaths.map(makeFileRef);
        const next = existing.filter((r) => graphRefKey(r) !== key);
        return {
          ...t,
          contextReferences: next,
          attachedPaths: deriveAttachedPathsFromRefs(next),
        };
      })
    );
  }, []);

  const executePreparedTurn = useCallback(
    async (
      threadId: string,
      turnId: string,
      preview: PreparedRequestPreview,
      consentConfirmed: boolean,
      rememberForRepo: boolean
    ) => {
      const opGen = generationRef.current;
      const controller = new AbortController();
      activeOpsRef.current.set(threadId, {
        threadId,
        turnId,
        controller,
        preparationId: preview.preparation_id,
      });

      updateTurn(threadId, turnId, (t) => ({
        ...t,
        pendingPreview: null,
        isStreaming: true,
        stageLabel: 'Waiting for Gemini',
        events: [],
        error: null,
      }));

      try {
        const result = await api.executeAiStream(
          {
            preparation_id: preview.preparation_id,
            payload_digest: preview.payload_digest,
            consent_confirmed: consentConfirmed,
            remember_for_repo: consentConfirmed ? rememberForRepo : false,
          },
          (ev) => {
            if (generationRef.current !== opGen) return;
            updateTurn(threadId, turnId, (t) => ({
              ...t,
              stageLabel: ev.message,
              events: [...(t.events ?? []), ev],
            }));
          },
          controller.signal
        );
        if (generationRef.current !== opGen) return;
        const summary =
          result.output.task_kind === 'repository_chat'
            ? result.output.summary
            : result.diagnostic?.brief_observation ?? 'Answer ready.';
        updateTurn(threadId, turnId, (t) => ({
          ...t,
          isStreaming: false,
          stageLabel: null,
          text: summary,
          result,
        }));
      } catch (err) {
        if (generationRef.current !== opGen) return;
        if (controller.signal.aborted) {
          updateTurn(threadId, turnId, (t) => ({
            ...t,
            isStreaming: false,
            stageLabel: null,
            error: { message: 'Request stopped.' },
          }));
        } else if (
          err instanceof AiApiError &&
          (err.code === 'consent_required' || err.code === 'configuration_changed')
        ) {
          // Server rejected auto-send (e.g. stale/revoked approval) -> show explicit review!
          updateTurn(threadId, turnId, (t) => ({
            ...t,
            isStreaming: false,
            stageLabel: null,
            pendingPreview: preview,
            error: { message: err.message, action: err.action },
          }));
        } else {
          const message =
            err instanceof AiApiError ? err.message : 'Unable to complete repository chat request.';
          const action = err instanceof AiApiError ? err.action : 'Retry your question.';
          updateTurn(threadId, turnId, (t) => ({
            ...t,
            isStreaming: false,
            stageLabel: null,
            error: { message, action },
          }));
        }
      } finally {
        const cur = activeOpsRef.current.get(threadId);
        if (cur?.controller === controller) {
          activeOpsRef.current.delete(threadId);
        }
      }
    },
    [updateTurn]
  );

  const sendQuestion = useCallback(
    async (explicitText?: string) => {
      const question = (explicitText ?? composerText).trim();
      if (!question || !aiSettings?.enabled) return;

      let targetThread = threads.find((t) => t.id === activeThreadId) ?? null;
      if (targetThread && activeOpsRef.current.has(targetThread.id)) return;
      if (targetThread?.turns.some((t) => t.pendingPreview)) return;

      if (!targetThread) {
        const id = `thread-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const initialRefs =
          draftContextRefs.length > 0
            ? draftContextRefs
            : draftAttachedPaths.map(makeFileRef);
        targetThread = {
          id,
          title: deriveThreadTitle(question),
          context: currentContext,
          contextLabel: currentContextLabel,
          attachedPaths: deriveAttachedPathsFromRefs(initialRefs),
          contextReferences: initialRefs,
          turns: [],
          createdAt: Date.now(),
          modelSelection: draftModelSelection,
          reasoningEffort: draftReasoningEffort,
        };
        setThreads((prev) => [targetThread!, ...prev].slice(0, MAX_CHAT_THREADS));
        setActiveThreadId(id);
        setDraftAttachedPaths([]);
        setDraftContextRefs([]);
      }

      const frozenModelSelection: ModelSelection = targetThread.modelSelection ?? { mode: 'automatic' };
      const frozenReasoningEffort: ReasoningEffort =
        frozenModelSelection.mode === 'automatic'
          ? 'automatic'
          : (targetThread.reasoningEffort ?? 'automatic');

      const frozenContextRefs = (
        targetThread.contextReferences ?? targetThread.attachedPaths.map(makeFileRef)
      ).slice();

      const threadId = targetThread.id;
      const history: ChatHistoryTurn[] = targetThread.turns
        .filter((t) => !t.isStreaming && !t.error && !t.pendingPreview && t.text.trim().length > 0)
        .slice(-12)
        .map((t) => ({ role: t.role, text: t.text }));

      const userTurn: ChatTurn = {
        id: `turn-${Date.now()}-u`,
        role: 'user',
        text: question,
        contextReferences: frozenContextRefs,
        contextLabel: targetThread.contextLabel,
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

      if (explicitText === undefined) setComposerText('');
      setThreads((prev) =>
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

      const opGen = generationRef.current;
      const controller = new AbortController();
      activeOpsRef.current.set(threadId, {
        threadId,
        turnId: assistantTurnId,
        controller,
        preparationId: null,
      });

      try {
        const preview = await api.prepareAiTask(
          {
            task_kind: 'repository_chat',
            context: targetThread.context,
            question,
            attached_paths: targetThread.attachedPaths,
            context_references: frozenContextRefs,
            history,
            execution_options: {
              model_selection: frozenModelSelection,
              reasoning_effort: frozenReasoningEffort,
            },
          },
          controller.signal
        );
        if (generationRef.current !== opGen) return;
        if (controller.signal.aborted) {
          updateTurn(threadId, assistantTurnId, (t) => ({
            ...t,
            isStreaming: false,
            stageLabel: null,
            error: { message: 'Request stopped.' },
          }));
          return;
        }

        const repoApproved = Boolean(
          aiSettings.transmission_policy?.mode === 'send_on_requested_action' &&
            aiSettings.repo_id &&
            aiSettings.approved_auto_send_repos?.includes(aiSettings.repo_id)
        );

        if (repoApproved) {
          // Auto-send MUST send consent_confirmed: false so the server enforces saved repo policy!
          await executePreparedTurn(threadId, assistantTurnId, preview, false, false);
        } else {
          activeOpsRef.current.delete(threadId);
          updateTurn(threadId, assistantTurnId, (t) => ({
            ...t,
            isStreaming: false,
            stageLabel: null,
            pendingPreview: preview,
          }));
        }
      } catch (err) {
        if (generationRef.current !== opGen) return;
        const cur = activeOpsRef.current.get(threadId);
        if (cur?.controller === controller) {
          activeOpsRef.current.delete(threadId);
        }
        if (controller.signal.aborted) {
          updateTurn(threadId, assistantTurnId, (t) => ({
            ...t,
            isStreaming: false,
            stageLabel: null,
            error: { message: 'Request stopped.' },
          }));
        } else {
          const message =
            err instanceof AiApiError ? err.message : 'Unable to prepare repository chat request.';
          const action = err instanceof AiApiError ? err.action : 'Check AI Settings and retry.';
          updateTurn(threadId, assistantTurnId, (t) => ({
            ...t,
            isStreaming: false,
            stageLabel: null,
            error: { message, action },
          }));
        }
      }
    },
    [
      activeThreadId,
      aiSettings,
      composerText,
      currentContext,
      currentContextLabel,
      draftAttachedPaths,
      executePreparedTurn,
      threads,
      updateTurn,
    ]
  );

  const stopThread = useCallback(
    (threadId: string) => {
      const op = activeOpsRef.current.get(threadId);
      if (!op) return;
      op.controller.abort();
      if (op.preparationId) {
        void api.cancelAiRequest(op.preparationId).catch(() => {});
      }
      activeOpsRef.current.delete(threadId);
      updateTurn(threadId, op.turnId, (t) => ({
        ...t,
        isStreaming: false,
        stageLabel: null,
        error: t.error ?? { message: 'Request stopped.' },
      }));
    },
    [updateTurn]
  );

  const cancelAll = useCallback(() => {
    generationRef.current += 1;
    for (const op of activeOpsRef.current.values()) {
      op.controller.abort();
      if (op.preparationId) {
        void api.cancelAiRequest(op.preparationId).catch(() => {});
      }
    }
    activeOpsRef.current.clear();
    setThreads((prev) =>
      prev.map((th) => ({
        ...th,
        turns: th.turns.map((t) =>
          t.isStreaming || t.pendingPreview
            ? {
                ...t,
                isStreaming: false,
                stageLabel: null,
                pendingPreview: null,
                error: { message: 'Canceled because AI was disabled.' },
              }
            : t
        ),
      }))
    );
  }, []);

  const hasActiveRequest = threads.some((th) =>
    th.turns.some((t) => t.role === 'assistant' && t.isStreaming)
  );

  return useMemo(
    () => ({
      threads,
      setThreads,
      activeThreadId,
      setActiveThreadId,
      composerText,
      setComposerText,
      draftAttachedPaths,
      setDraftAttachedPaths,
      draftContextRefs,
      setDraftContextRefs,
      removeDraftContextRef,
      removeThreadContextRef,
      activeModelSelection,
      activeReasoningEffort,
      setActiveModelAndEffort,
      modelNotice,
      setModelNotice,
      createNewThread,
      importResult,
      seedDraft,
      sendQuestion,
      executePreparedTurn,
      stopThread,
      cancelAll,
      updateTurn,
      hasActiveRequest,
    }),
    [
      threads,
      activeThreadId,
      composerText,
      draftAttachedPaths,
      draftContextRefs,
      removeDraftContextRef,
      removeThreadContextRef,
      activeModelSelection,
      activeReasoningEffort,
      setActiveModelAndEffort,
      modelNotice,
      createNewThread,
      importResult,
      seedDraft,
      sendQuestion,
      executePreparedTurn,
      stopThread,
      cancelAll,
      updateTurn,
      hasActiveRequest,
    ]
  );
}
