import React, { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '../transport/api';
import { AiApiError, AiOperationEvent, AiRequestResult, AiTriggerMode, PreparedRequestPreview } from '../types/ai';
import type { AiTaskPrepareArgs } from './AiTaskPanel';

export type AiOperationPhase = 'idle' | 'preparing' | 'review' | 'executing' | 'succeeded' | 'failed' | 'canceled';
export interface AiOperationState {
  phase: AiOperationPhase;
  preview: PreparedRequestPreview | null;
  result: AiRequestResult | null;
  error: { message: string; action?: string } | null;
  forceRegenerate: boolean;
  startedAt: number | null;
  events: AiOperationEvent[];
  stageLabel: string | null;
  triggerMode: AiTriggerMode;
}

/** The publication number is evidence provenance, not a new working-tree task. */
export function aiLogicalTaskKey(_taskKey: string, args: AiTaskPrepareArgs, repoId?: string): string {
  return JSON.stringify([
    repoId ?? '',
    { ...args, ...(args.area ? { area: { area_id: args.area.area_id } } : {}), context: args.context?.kind === 'working_tree' ? { kind: 'working_tree' } : args.context },
  ]);
}

export class AiTaskOperation {
  state: AiOperationState;
  private listeners = new Set<() => void>();
  private generation = 0;
  private controller: AbortController | null = null;
  private autoSendAllowed = false;
  private autoSummarySendAllowed = false;
  private blocked = false;
  private expectedRepoId: string | undefined;
  constructor(initialResult: AiRequestResult | null = null, blocked = false) {
    this.blocked = blocked;
    this.state = { phase: initialResult ? 'succeeded' : 'idle', preview: null, result: initialResult,
      error: null, forceRegenerate: false, startedAt: null, events: [], stageLabel: null, triggerMode: 'manual' };
    if (blocked) this.state = { ...this.state, phase: 'failed', error: { message: 'Too many active AI tasks. Cancel an active request before continuing.' } };
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.state;
  private update(change: Partial<AiOperationState>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }
  setAutoSendAllowed(allowed: boolean) { this.autoSendAllowed = allowed; }
  setAutoSummarySendAllowed(allowed: boolean) { this.autoSummarySendAllowed = allowed; }
  private fail(error: unknown) {
    this.update({ phase: 'failed', preview: null, error: error instanceof AiApiError
      ? { message: error.message, action: error.action }
      : { message: 'AI request could not be completed.', action: 'Prepare a fresh request and retry.' } });
  }
  async prepare(
    args: AiTaskPrepareArgs,
    forceRegenerate: boolean,
    expectedRepoId?: string,
    triggerMode: AiTriggerMode = 'manual',
  ) {
    if (this.blocked) return;
    if (this.state.phase === 'preparing' || this.state.phase === 'executing') {
      // Explicit manual action preempts an in-flight automatic preparation (never vice versa).
      if (triggerMode === 'manual' && this.state.triggerMode === 'automatic_summary') {
        if (this.state.phase === 'executing') this.controller?.abort();
        if (this.state.preview) void api.cancelAiRequest(this.state.preview.preparation_id).catch(() => {});
        ++this.generation;
      } else {
        return;
      }
    }
    // A replacement preview revokes the earlier authorization record.
    if (this.state.preview) void api.cancelAiRequest(this.state.preview.preparation_id).catch(() => {});
    this.expectedRepoId = expectedRepoId;
    const generation = ++this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.update({ phase: 'preparing', preview: null, error: null, forceRegenerate, startedAt: Date.now(), triggerMode });
    try {
      const payload = triggerMode === 'automatic_summary' ? { ...args, trigger_mode: 'automatic_summary' as const } : args;
      const preview = await api.prepareAiTask(payload, controller.signal);
      if (generation !== this.generation) {
        void api.cancelAiRequest(preview.preparation_id).catch(() => {});
        return;
      }
      if (preview.task_kind !== args.task_kind) throw new Error('Unexpected prepared task');
      this.update({ phase: 'review', preview });
      const effectiveAutoSend = triggerMode === 'automatic_summary'
        ? this.autoSummarySendAllowed
        : this.autoSendAllowed;
      if (effectiveAutoSend) await this.execute(false);
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }
  async execute(consentConfirmed: boolean, rememberForRepo = false) {
    const preview = this.state.preview;
    const triggerMode = preview?.trigger_mode ?? this.state.triggerMode;
    const effectiveAutoSend = triggerMode === 'automatic_summary'
      ? this.autoSummarySendAllowed
      : this.autoSendAllowed;
    if (!preview || this.state.phase !== 'review' || (!consentConfirmed && !effectiveAutoSend)) return;
    const generation = ++this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.update({ phase: 'executing', error: null, startedAt: Date.now(), events: [], stageLabel: 'Waiting for Gemini' });
    try {
      const execPayload = {
        preparation_id: preview.preparation_id,
        payload_digest: preview.payload_digest,
        consent_confirmed: consentConfirmed,
        force_regenerate: this.state.forceRegenerate,
        remember_for_repo: rememberForRepo,
      };
      const result = typeof api.executeAiStream === 'function'
        ? await api.executeAiStream(
            execPayload,
            (ev) => {
              if (generation !== this.generation) return;
              const nextEvents = [...this.state.events.slice(-99), ev];
              const nextLabel =
                ev.kind === 'provider_stream_progress' && ev.bytes_received
                  ? `${ev.message} (${(ev.bytes_received / 1024).toFixed(1)} KB)`
                  : ev.message;
              this.update({ events: nextEvents, stageLabel: nextLabel });
            },
            controller.signal
          )
        : await api.executeAiDiagnostic(execPayload, controller.signal);
      if (generation !== this.generation) return;
      if (result.output.task_kind !== preview.task_kind || result.provenance.task_kind !== preview.task_kind ||
          result.provenance.payload_digest !== preview.payload_digest ||
          result.provenance.model_id !== preview.model_id ||
          (this.expectedRepoId !== undefined && result.provenance.repo_id !== this.expectedRepoId) ||
          JSON.stringify(result.provenance.context) !== JSON.stringify(preview.manifest.context)) {
        throw new AiApiError({ code: 'invalid_response', message: 'AI response did not match the prepared request.',
          action: 'Prepare a fresh request.', retryable: false });
      }
      this.update({ phase: 'succeeded', result, preview: null, error: null });
    } catch (error) {
      if (generation === this.generation) this.fail(error);
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }
  cancel(reason = 'Canceled locally; server cancellation requested.') {
    const wasExecuting = this.state.phase === 'executing';
    const preview = this.state.preview;
    ++this.generation;
    // Let an in-flight preparation return its ID so it can be revoked; it sends no source to Gemini.
    if (this.state.phase !== 'preparing') this.controller?.abort();
    this.controller = null;
    if (preview) void api.cancelAiRequest(preview.preparation_id).catch(() => {});
    this.update({ phase: 'canceled', preview: null, error: { message: reason + (wasExecuting
      ? ' If already sent, Google may still have processed or billed the request.' : '') } });
  }
  dismissResult() { this.update({ result: null, phase: this.state.phase === 'succeeded' ? 'idle' : this.state.phase }); }
  invalidate() {
    if (this.state.phase !== 'idle') this.cancel('AI configuration changed. Prepare again under the current settings.');
    this.update({ result: null });
  }
  get pending() { return this.state.phase === 'preparing' || this.state.phase === 'executing'; }
}

export class AiTaskSession {
  private version = 0;
  private listeners = new Set<() => void>();
  private overflow = new AiTaskOperation(null, true);
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.version;
  private publish = () => { ++this.version; this.listeners.forEach((listener) => listener()); };
  private operations = new Map<string, AiTaskOperation>();
  private attemptedAutoKeys = new Set<string>();
  operation(key: string, initial: AiRequestResult | null) {
    let operation = this.operations.get(key);
    if (!operation) {
      // Bound retained source/results. Active requests are never evicted silently.
      if (this.operations.size >= 8) {
        const settled = [...this.operations].find(([, entry]) => !entry.pending);
        if (settled) {
          if (settled[1].state.preview) settled[1].cancel('Prepared request released from workspace memory.');
          this.operations.delete(settled[0]);
        }
        else return this.overflow;
      }
      operation = new AiTaskOperation(initial);
      operation.subscribe(this.publish);
      this.operations.set(key, operation);
    }
    return operation;
  }
  hasAutoAttempted(key: string) { return this.attemptedAutoKeys.has(key); }
  markAutoAttempted(key: string) { this.attemptedAutoKeys.add(key); }
  clearAutoAttempted(key: string) { this.attemptedAutoKeys.delete(key); }
  resetAutoAttempts() { this.attemptedAutoKeys.clear(); this.publish(); }
  get hasActiveAutoOperation() {
    return [...this.operations.values()].some(
      (entry) => entry.pending && entry.state.triggerMode === 'automatic_summary',
    );
  }
  get activeCount() { return [...this.operations.values()].filter((entry) => entry.pending).length; }
  cancelAutoSummaries(reason = 'Automatic summaries were turned off.') {
    this.attemptedAutoKeys.clear();
    this.operations.forEach((entry) => {
      if (entry.state.triggerMode === 'automatic_summary' && (entry.pending || entry.state.phase === 'review')) {
        entry.cancel(reason);
      }
    });
  }
  cancelActive() { this.operations.forEach((entry) => { if (entry.pending) entry.cancel(); }); }
  invalidate() {
    this.attemptedAutoKeys.clear();
    this.operations.forEach((entry) => entry.invalidate());
  }
  dispose() {
    this.attemptedAutoKeys.clear();
    this.operations.forEach((operation) => { if (operation.pending || operation.state.preview) operation.cancel('Workspace closed.'); });
    this.operations.clear();
  }
}
const SessionContext = createContext<AiTaskSession | null>(null);
const OpenInChatContext = createContext<((result: AiRequestResult) => void) | undefined>(undefined);
const AskAboutContext = createContext<
  ((promptText: string, attachedPaths?: string[], contextReferences?: import('../types/ai').GraphContextReference[]) => void) | undefined
>(undefined);

export function useAiOpenInChat() {
  return useContext(OpenInChatContext);
}

export function useAiAskAbout() {
  return useContext(AskAboutContext);
}
/** React StrictMode replays effects synchronously. Defer teardown until that replay can reclaim the same session. */
export function createAiSessionLifetime(dispose: () => void) {
  let lease = 0;
  return () => {
    const current = ++lease;
    return () => { queueMicrotask(() => { if (lease === current) dispose(); }); };
  };
}
export function AiTaskSessionProvider({
  children,
  configGeneration = null,
  autoSummaryGeneration = null,
  autoSummariesEnabled = false,
  onOpenInChat,
  onAskAbout,
}: {
  children: React.ReactNode;
  configGeneration?: number | null;
  autoSummaryGeneration?: number | null;
  autoSummariesEnabled?: boolean;
  onOpenInChat?: (result: AiRequestResult) => void;
  onAskAbout?: (
    promptText: string,
    attachedPaths?: string[],
    contextReferences?: import('../types/ai').GraphContextReference[]
  ) => void;
}) {
  const session = useRef(new AiTaskSession());
  const lifetime = useRef(createAiSessionLifetime(() => session.current.dispose()));
  const generation = useRef(configGeneration);
  const autoGen = useRef(autoSummaryGeneration);
  const autoEnabledRef = useRef(autoSummariesEnabled);
  useEffect(() => lifetime.current(), []);
  useEffect(() => {
    if (generation.current !== null && configGeneration !== null && generation.current !== configGeneration) session.current.invalidate();
    generation.current = configGeneration;
  }, [configGeneration]);
  useEffect(() => {
    const prevGen = autoGen.current;
    const prevEnabled = autoEnabledRef.current;
    autoGen.current = autoSummaryGeneration;
    autoEnabledRef.current = autoSummariesEnabled;
    if (prevEnabled && !autoSummariesEnabled) {
      session.current.cancelAutoSummaries('Automatic summaries disabled in Settings.');
    } else if (prevGen !== null && autoSummaryGeneration !== null && prevGen !== autoSummaryGeneration) {
      if (!autoSummariesEnabled) {
        session.current.cancelAutoSummaries('Automatic summary settings changed.');
      } else {
        // Policy/approval changed while enabled: allow previously unapproved views to re-evaluate,
        // without canceling any manual operations or cached results.
        session.current.resetAutoAttempts();
      }
    }
  }, [autoSummaryGeneration, autoSummariesEnabled]);
  return (
    <SessionContext.Provider value={session.current}>
      <OpenInChatContext.Provider value={onOpenInChat}>
        <AskAboutContext.Provider value={onAskAbout}>{children}</AskAboutContext.Provider>
      </OpenInChatContext.Provider>
    </SessionContext.Provider>
  );
}
export function AiTaskSessionStatus() {
  const session = useContext(SessionContext);
  useSyncExternalStore(session?.subscribe ?? (() => () => {}), session?.snapshot ?? (() => 0), () => 0);
  if (!session || !session.activeCount) return null;
  return <div className="ai-workspace-status" role="status"><span>{session.activeCount} AI request{session.activeCount === 1 ? '' : 's'} in progress. Results stay with their captured context.</span>
    <button type="button" onClick={() => session.cancelActive()}>Cancel active requests</button></div>;
}
export function useAiTaskOperation(key: string, initial: AiRequestResult | null) {
  const session = useContext(SessionContext);
  const fallback = useRef<AiTaskSession>();
  if (!fallback.current) fallback.current = new AiTaskSession();
  const activeSession = session ?? fallback.current;
  const lifetime = useRef(createAiSessionLifetime(() => fallback.current?.dispose()));
  const operation = activeSession.operation(key, initial);
  const state = useSyncExternalStore(operation.subscribe, operation.snapshot, operation.snapshot);
  const sessionVersion = useSyncExternalStore(activeSession.subscribe, activeSession.snapshot, activeSession.snapshot);
  useEffect(() => { if (!session) return lifetime.current(); }, [session]);
  return { operation, state, session: activeSession, sessionVersion };
}
