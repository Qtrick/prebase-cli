import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../transport/api';
import { createAiSessionLifetime } from './AiTaskSession';
import {
  AiApiError,
  AiContextSelector,
  AiRequestResult,
  AiSettingsResponse,
  CredentialPersistenceMode,
  DiagnosticMode,
  PreparedRequestPreview,
} from '../types/ai';
import { GraphSnapshot } from '../types/graph';
import { RepositoryViewContext } from './BranchSelector';
import {
  getManageableModels,
  isModelDisabledInSettings,
} from '../utils/modelSelection';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';

interface AiSettingsModalProps {
  isOpen: boolean;
  embedded?: boolean;
  visible?: boolean;
  keyResetToken?: number;
  onClose: () => void;
  viewContext: RepositoryViewContext;
  workingTreeRevision: number;
  activeSnapshot: GraphSnapshot | null;
  selectedNodeId: string | null;
  isCompareMode: boolean;
  repoId?: string;
  onExitCompare?: () => void;
  onSettingsUpdated?: (settings: AiSettingsResponse) => void;
  initialSettings?: AiSettingsResponse | null;
  initialShowAdvanced?: boolean;
}

export const AiSettingsModal: React.FC<AiSettingsModalProps> = ({
  isOpen,
  embedded = false,
  visible = isOpen,
  keyResetToken = 0,
  onClose,
  viewContext,
  workingTreeRevision,
  activeSnapshot,
  selectedNodeId,
  isCompareMode,
  repoId,
  onExitCompare,
  onSettingsUpdated,
  initialSettings = null,
  initialShowAdvanced = false,
}) => {
  const [settings, setSettings] = useState<AiSettingsResponse | null>(initialSettings);
  const [loadingSettings, setLoadingSettings] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [persistence, setPersistence] = useState<CredentialPersistenceMode>('native');
  const [savingKey, setSavingKey] = useState(false);
  const [testingModels, setTestingModels] = useState(false);
  const [togglingModelId, setTogglingModelId] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(initialShowAdvanced);

  const [diagMode, setDiagMode] = useState<DiagnosticMode>('synthetic');
  const [targetFile, setTargetFile] = useState<string>('');
  const [preparing, setPreparing] = useState(false);
  const [preview, setPreview] = useState<PreparedRequestPreview | null>(null);
  const [consentChecked, setConsentChecked] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<AiRequestResult | null>(null);
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({});
  const [errorInfo, setErrorInfo] = useState<{
    message: string;
    action?: string;
    code?: string;
  } | null>(null);

  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const executeAbortRef = useRef<AbortController | null>(null);
  const prepareAbortRef = useRef<AbortController | null>(null);
  const reqGenRef = useRef(0);
  const prepareGenRef = useRef(0);
  const executingPreparationRef = useRef<string | null>(null);
  const latestPreviewRef = useRef<PreparedRequestPreview | null>(null);
  latestPreviewRef.current = preview;
  const previousConfigRef = useRef<number | undefined>(settings?.config_generation);
  const lifetime = useRef(createAiSessionLifetime(() => {
    prepareAbortRef.current?.abort(); executeAbortRef.current?.abort();
    const preparationId = executingPreparationRef.current ?? latestPreviewRef.current?.preparation_id;
    if (preparationId) void api.cancelAiRequest(preparationId).catch(() => {});
  }));
  useEffect(() => lifetime.current(), []);
  useEffect(() => { setApiKeyInput(''); }, [visible, keyResetToken]);
  useEffect(() => {
    const generation = settings?.config_generation;
    if (generation !== undefined && previousConfigRef.current !== undefined && generation !== previousConfigRef.current) {
      const preparationId = executingPreparationRef.current ?? latestPreviewRef.current?.preparation_id;
      if (preparationId) void api.cancelAiRequest(preparationId).catch(() => {});
      executeAbortRef.current?.abort();
      executeAbortRef.current = null;
      executingPreparationRef.current = null;
      setExecuting(false); setResult(null);
      if (preparationId) setErrorInfo({ message: 'AI configuration changed. Prepare a fresh diagnostic.' });
    }
    previousConfigRef.current = generation;
  }, [settings?.config_generation]);

  const eligibleFiles = useMemo(() => {
    if (!activeSnapshot || isCompareMode) return [];
    return activeSnapshot.nodes
      .filter((n) => n.analysis_status !== 'Excluded' && n.analysis_status !== 'Unsupported')
      .map((n) => n.relative_path)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 120);
  }, [activeSnapshot, isCompareMode]);

  useEffect(() => {
    if (selectedNodeId && eligibleFiles.includes(selectedNodeId)) {
      setTargetFile(selectedNodeId);
    }
  }, [selectedNodeId, eligibleFiles]);

  // Clear stale preview whenever context, model, mode, or target changes
  const contextKey =
    viewContext.kind === 'committed'
      ? `committed:${viewContext.commitId}`
      : 'working_tree';

  useEffect(() => {
    prepareAbortRef.current?.abort();
    prepareAbortRef.current = null;
    prepareGenRef.current += 1;
    setPreparing(false);
    setPreview(null);
    setConsentChecked(false);
    setExpandedEvidence({});
  }, [contextKey, diagMode, targetFile, settings?.selected_model, settings?.config_generation, isCompareMode]);

  useEffect(() => {
    if (!isOpen) {
      reqGenRef.current += 1;
      prepareGenRef.current += 1;
      setApiKeyInput('');
      setPreparing(false);
      setExecuting(false);
      if (prepareAbortRef.current) {
        prepareAbortRef.current.abort();
        prepareAbortRef.current = null;
      }
      if (executeAbortRef.current) {
        executeAbortRef.current.abort();
        executeAbortRef.current = null;
      }
      return;
    }

    if (!visible) return;
    const gen = ++reqGenRef.current;
    const ctrl = new AbortController();
    setLoadingSettings(true);

    api
      .getAiSettings(ctrl.signal)
      .then((res) => {
        if (reqGenRef.current !== gen) return;
        setSettings(res);
        onSettingsUpdated?.(res);
      })
      .catch((err) => {
        if (ctrl.signal.aborted || reqGenRef.current !== gen) return;
        handleError(err);
      })
      .finally(() => {
        if (reqGenRef.current === gen) {
          setLoadingSettings(false);
        }
      });

    const t = window.setTimeout(() => closeBtnRef.current?.focus(), 0);
    return () => {
      ctrl.abort();
      window.clearTimeout(t);
    };
  }, [isOpen, visible]);

  useEffect(() => {
    if (!isOpen || !visible || embedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, visible, onClose, embedded]);

  if (!isOpen) return null;

  function handleError(err: unknown) {
    if (err instanceof AiApiError) {
      setErrorInfo({
        code: err.code,
        message: err.message,
        action: err.action,
      });
    } else if (err instanceof Error) {
      setErrorInfo({ message: err.message });
    } else {
      setErrorInfo({ message: 'Unexpected AI error occurred.' });
    }
  }

  function applySettings(next: AiSettingsResponse) {
    setSettings(next);
    onSettingsUpdated?.(next);
  }

  async function handleSaveKey(e: React.FormEvent) {
    e.preventDefault();
    if (!apiKeyInput.trim()) return;
    const keyToSubmit = apiKeyInput;
    setApiKeyInput('');
    setSavingKey(true);
    setErrorInfo(null);
    try {
      const next = await api.setAiCredentials(keyToSubmit, persistence);
      applySettings(next);
      setResult(null);
    } catch (err) {
      handleError(err);
    } finally {
      setSavingKey(false);
    }
  }

  async function handleRemoveKey() {
    setSavingKey(true);
    setErrorInfo(null);
    try {
      const next = await api.deleteAiCredentials();
      applySettings(next);
      setPreview(null);
      setResult(null);
    } catch (err) {
      handleError(err);
    } finally {
      setSavingKey(false);
    }
  }

  async function handleToggleEnabled(enabled: boolean) {
    setErrorInfo(null);
    try {
      const next = await api.updateAiSettings({ enabled });
      applySettings(next);
      if (!enabled) {
        setPreview(null);
      }
    } catch (err) {
      handleError(err);
    }
  }

  async function handleToggleCommitGrouping(commitGroupingEnabled: boolean) {
    setErrorInfo(null);
    try {
      const next = await api.updateAiSettings({
        commit_grouping_enabled: commitGroupingEnabled,
      });
      applySettings(next);
    } catch (err) {
      handleError(err);
    }
  }

  async function handleToggleAutoSummaries(autoSummariesEnabled: boolean) {
    setErrorInfo(null);
    try {
      const next = await api.updateAiSettings({
        auto_summaries_enabled: autoSummariesEnabled,
      });
      applySettings(next);
    } catch (err) {
      handleError(err);
    }
  }

  async function handleToggleAutoSummaryRepoApproval(approved: boolean) {
    setErrorInfo(null);
    const effectiveRepoId = repoId?.trim() || settings?.repo_id || '';
    if (!effectiveRepoId) {
      setErrorInfo({
        message: 'Repository identity is not ready yet; cannot change automatic summary permission.',
      });
      return;
    }
    try {
      const next = await api.updateAiSettings({
        auto_summary_repo_approval: { repo_id: effectiveRepoId, approved },
      });
      applySettings(next);
    } catch (err) {
      handleError(err);
    }
  }

  async function handleTestModels() {
    setTestingModels(true);
    setErrorInfo(null);
    try {
      const next = await api.testAiModels();
      applySettings(next);
    } catch (err) {
      handleError(err);
    } finally {
      setTestingModels(false);
    }
  }

  async function handleToggleModelAvailability(modelId: string, enabled: boolean) {
    setTogglingModelId(modelId);
    setErrorInfo(null);
    try {
      const next = await api.updateAiSettings({
        toggle_model_availability: { model_id: modelId, enabled },
      });
      applySettings(next);
    } catch (err) {
      handleError(err);
    } finally {
      setTogglingModelId(null);
    }
  }

  async function handleTransmissionPolicyToggle(reviewBeforeSending: boolean) {
    setErrorInfo(null);
    const effectiveRepoId = repoId?.trim() || settings?.repo_id || '';
    if (!reviewBeforeSending && !effectiveRepoId) {
      setErrorInfo({
        message: 'Repository identity is not ready yet; keeping review-before-sending enabled.',
      });
      return;
    }
    try {
      const next = await api.updateAiSettings({
        transmission_policy: reviewBeforeSending
          ? { mode: 'review_each_request' }
          : { mode: 'send_on_requested_action', repo_id: effectiveRepoId },
      });
      applySettings(next);
    } catch (err) {
      handleError(err);
    }
  }

  async function handleBudgetUpdate(patch: {
    budget_selection?: import('../types/ai').BudgetSelection;
    input_token_budget?: number;
    output_token_budget?: number;
    max_requests_per_session?: number;
    cache_enabled?: boolean;
  }) {
    setErrorInfo(null);
    try {
      const next = await api.updateAiSettings(patch);
      applySettings(next);
    } catch (err) {
      handleError(err);
    }
  }

  async function handleClearCache() {
    setErrorInfo(null);
    try {
      const next = await api.clearAiCache();
      applySettings(next);
    } catch (err) {
      handleError(err);
    }
  }

  function buildContextSelector(): AiContextSelector {
    if (diagMode === 'synthetic') {
      return { kind: 'synthetic' };
    }
    if (viewContext.kind === 'committed') {
      return { kind: 'committed', commit_id: viewContext.commitId };
    }
    return { kind: 'working_tree', published_revision: workingTreeRevision };
  }

  async function handlePrepare() {
    if (preparing || executing) return;
    if (preview) void api.cancelAiRequest(preview.preparation_id).catch(() => {});
    prepareAbortRef.current?.abort();
    const ctrl = new AbortController();
    prepareAbortRef.current = ctrl;
    const gen = ++prepareGenRef.current;

    setPreparing(true);
    setErrorInfo(null);
    setPreview(null);
    setConsentChecked(false);
    setExpandedEvidence({});
    try {
      const prep = await api.prepareAiDiagnostic(
        {
          context: buildContextSelector(),
          target_file: diagMode === 'synthetic' ? null : targetFile || null,
          mode: diagMode,
        },
        ctrl.signal
      );
      if (ctrl.signal.aborted || prepareGenRef.current !== gen) return;
      setPreview(prep);
    } catch (err) {
      if (ctrl.signal.aborted || prepareGenRef.current !== gen) return;
      handleError(err);
    } finally {
      if (prepareAbortRef.current === ctrl) {
        prepareAbortRef.current = null;
      }
      if (prepareGenRef.current === gen) {
        setPreparing(false);
      }
    }
  }

  async function handleExecute(forceRegenerate = false) {
    if (!preview || !consentChecked || executing) return;
    const ctrl = new AbortController();
    executeAbortRef.current = ctrl;
    executingPreparationRef.current = preview.preparation_id;
    setExecuting(true);
    setErrorInfo(null);
    try {
      const res = await api.executeAiDiagnostic(
        {
          preparation_id: preview.preparation_id,
          payload_digest: preview.payload_digest,
          consent_confirmed: true,
          force_regenerate: forceRegenerate,
        },
        ctrl.signal
      );
      if (ctrl.signal.aborted) return;
      if (res.output.task_kind !== 'diagnostic' || res.provenance.payload_digest !== preview.payload_digest || res.provenance.model_id !== preview.model_id) {
        throw new AiApiError({ code: 'invalid_response', message: 'Diagnostic response did not match its prepared request.', retryable: false, action: 'Prepare a fresh diagnostic.' });
      }
      setResult(res);
      setPreview(null);
      setConsentChecked(false);
      const latest = await api.getAiSettings(ctrl.signal);
      if (!ctrl.signal.aborted) {
        applySettings(latest);
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        handleError(err);
      }
      setPreview(null);
      setConsentChecked(false);
    } finally {
      if (executeAbortRef.current === ctrl) {
        executeAbortRef.current = null;
        executingPreparationRef.current = null;
        setExecuting(false);
      }
    }
  }

  function handleCancelExecute() {
    const preparationId = executingPreparationRef.current ?? preview?.preparation_id;
    if (preparationId) void api.cancelAiRequest(preparationId).catch(() => {});
    executingPreparationRef.current = null;
    if (executeAbortRef.current) {
      executeAbortRef.current.abort();
      executeAbortRef.current = null;
    }
    setExecuting(false);
    setPreview(null); setConsentChecked(false);
    setErrorInfo({
      code: 'canceled',
      message:
        'Request canceled locally. Note: if already dispatched, Google may still have processed or billed it.',
    });
  }

  const contextDisplayLabel =
    diagMode === 'synthetic'
      ? 'Synthetic (no repository data)'
      : isCompareMode
      ? 'Branch Comparison (select a single branch or exit compare)'
      : viewContext.kind === 'committed'
      ? `Committed · ${viewContext.displayRef} (${viewContext.shortCommitId})`
      : `Working tree (r${workingTreeRevision})`;

  const credLabel =
    settings?.credential_state === 'stored'
      ? `Stored (${settings.native_vault_backend})`
      : settings?.credential_state === 'session_only'
      ? 'Session-only (clears on exit)'
      : settings?.credential_state === 'unavailable_or_locked'
      ? 'Vault unavailable or locked'
      : 'Not configured';

  const canPrepareEvidence =
    diagMode === 'synthetic' || (!isCompareMode && activeSnapshot !== null);

  return (
    <div
      className={embedded ? "ai-settings-embedded" : "ai-modal-backdrop"}
      onClick={(e) => {
        if (!embedded && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={embedded ? "ai-settings-content" : "ai-modal-dialog"}
        role={embedded ? undefined : "dialog"}
        aria-modal={embedded ? undefined : true}
        aria-labelledby="ai-settings-title"
      >
        {!embedded && <div className="ai-modal-header">
          <div className="ai-modal-title-group">
            <Sparkles size={15} className="ai-accent-icon" />
            <h2 id="ai-settings-title">AI Settings</h2>
            <span
              className={`ai-status-pill ${
                settings?.enabled && settings?.credential_state !== 'unconfigured'
                  ? 'active'
                  : 'muted'
              }`}
            >
              {settings?.enabled ? 'Enabled' : 'Off'}
            </span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="ai-icon-btn"
            onClick={onClose}
            aria-label="Close AI settings"
          >
            <X size={15} />
          </button>
        </div>

        }
        <div className="ai-modal-body">
          <p className="ai-lead-copy">
            Use your own Gemini Developer API key (BYOK). Repository analysis stays local unless you
            explicitly approve an AI request.
          </p>

          {loadingSettings && !settings && (
            <div className="ai-inline-loading">
              <Loader2 size={14} className="spin" />
              <span>Loading AI configuration...</span>
            </div>
          )}

          {errorInfo && (
            <div className="ai-error-banner" role="alert">
              <AlertTriangle size={14} />
              <div className="ai-error-content">
                <div className="ai-error-msg">{errorInfo.message}</div>
                {errorInfo.action && <div className="ai-error-action">{errorInfo.action}</div>}
              </div>
            </div>
          )}

          {settings && (
            <>
              {/* 1. Provider & Enablement */}
              <section className="ai-section">
                <div className="ai-section-head">
                  <div>
                    <h3>Provider: Google Gemini Developer API</h3>
                    <span className="ai-sub-note">
                      Google bills your project directly; a consumer AI subscription does not
                      include Developer API quota.
                    </span>
                  </div>
                  <label className="ai-toggle-label">
                    <input
                      type="checkbox"
                      checked={settings.enabled}
                      onChange={(e) => void handleToggleEnabled(e.target.checked)}
                    />
                    <span>Enable AI features</span>
                  </label>
                </div>
                <p className="ai-help-text">
                  When off, PreBase hides AI actions and does not send requests to your configured AI
                  provider. Graphs, Git history, comparisons, and static Analysis remain local and
                  available. Disabling AI keeps your stored key in the vault (use Remove Key to
                  delete it) and cannot recall requests already sent to Google.
                </p>
                <div className="ai-optional-feature-row">
                  <label className="ai-toggle-label">
                    <input
                      type="checkbox"
                      checked={Boolean(settings.commit_grouping_enabled)}
                      disabled={!settings.enabled}
                      onChange={(e) => void handleToggleCommitGrouping(e.target.checked)}
                    />
                    <span>AI commit grouping</span>
                  </label>
                  <p className="ai-micro-note">
                    Optional History enhancement (default off). When enabled and explicitly
                    triggered, sends bounded commit subjects and non-excluded file paths (up to 60
                    commits) to Gemini to propose theme groups; History graph and commit comparisons
                    remain 100% deterministic.
                  </p>
                </div>
                <div className="ai-optional-feature-row">
                  <label className="ai-toggle-label">
                    <input
                      type="checkbox"
                      checked={Boolean(settings.auto_summaries_enabled)}
                      disabled={!settings.enabled}
                      onChange={(e) => void handleToggleAutoSummaries(e.target.checked)}
                    />
                    <span>Automatically generate summaries</span>
                  </label>
                  <p className="ai-micro-note">
                    Optional default-off convenience. Prepare summaries when you open repository,
                    file, area, or comparison views. Requests use your configured AI provider and
                    repository data-sharing permissions.
                  </p>
                </div>
              </section>

              {/* 2. Credential Management */}
              <section className="ai-section">
                <div className="ai-section-head">
                  <h3>API Key ({credLabel})</h3>
                  <div className="ai-links-inline">
                    <a
                      href="https://aistudio.google.com/apikey"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ai-ext-link"
                    >
                      Get / Revoke Key <ExternalLink size={11} />
                    </a>
                    {settings.credential_state !== 'unconfigured' && (
                      <button
                        type="button"
                        className="ai-danger-btn"
                        onClick={() => void handleRemoveKey()}
                        disabled={savingKey}
                      >
                        <Trash2 size={12} />
                        <span>Remove Key</span>
                      </button>
                    )}
                  </div>
                </div>

                <form className="ai-key-form" onSubmit={(e) => void handleSaveKey(e)}>
                  <div className="ai-key-input-row">
                    <KeyRound size={14} className="ai-muted-icon" />
                    <input
                      type="password"
                      className="ai-input"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder={
                        settings.credential_state === 'unconfigured'
                          ? 'Paste Gemini API key...'
                          : 'Paste new key to replace...'
                      }
                      autoComplete="off"
                      spellCheck={false}
                      aria-label="Gemini API key"
                    />
                    <select
                      className="ai-select"
                      value={persistence}
                      onChange={(e) =>
                        setPersistence(e.target.value as CredentialPersistenceMode)
                      }
                      aria-label="Key storage mode"
                    >
                      <option value="native">{settings.native_vault_backend}</option>
                      <option value="session">Session-only (memory)</option>
                    </select>
                    <button
                      type="submit"
                      className="ai-primary-btn"
                      disabled={savingKey || !apiKeyInput.trim()}
                    >
                      {savingKey ? 'Saving...' : 'Save Key'}
                    </button>
                  </div>
                  <p className="ai-micro-note">
                    Write-only: keys are never returned to the browser or stored in repository
                    files. Removing locally does not revoke the key in Google Cloud.
                  </p>
                </form>
              </section>

              {/* 3. Available Models */}
              <section className="ai-section" aria-label="Available Models">
                <div className="ai-section-head">
                  <div>
                    <h3>Models</h3>
                    <span className="setting-description">
                      Choose which verified compatible models appear in the chat selector and Automatic routing.
                    </span>
                  </div>
                  <button
                    type="button"
                    className="ai-secondary-btn"
                    onClick={() => void handleTestModels()}
                    disabled={
                      testingModels ||
                      !settings.enabled ||
                      settings.credential_state === 'unconfigured'
                    }
                  >
                    {testingModels ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <RefreshCw size={12} />
                    )}
                    <span>Refresh Models</span>
                  </button>
                </div>

                {(() => {
                  const manageableModels = getManageableModels(settings);
                  const query = modelFilter.trim().toLowerCase();
                  const visibleModels = query
                    ? manageableModels.filter(
                        (m) =>
                          m.display_name.toLowerCase().includes(query) ||
                          m.id.toLowerCase().includes(query)
                      )
                    : manageableModels;
                  const enabledCount = manageableModels.filter(
                    (m) => !isModelDisabledInSettings(m, settings)
                  ).length;

                  return (
                    <>
                      {manageableModels.length > 6 && (
                        <div className="ai-model-filter-row">
                          <input
                            type="search"
                            className="ai-input"
                            value={modelFilter}
                            onChange={(e) => setModelFilter(e.target.value)}
                            placeholder="Filter models..."
                            aria-label="Filter available models"
                          />
                        </div>
                      )}

                      {manageableModels.length === 0 ? (
                        <div className="ai-field-hint">
                          {settings.credential_state === 'unconfigured'
                            ? 'Add a Gemini API key above to discover compatible models.'
                            : !settings.enabled
                            ? 'Enable AI features above, then refresh models to populate this list.'
                            : 'No verified compatible models loaded yet. Click Refresh Models.'}
                        </div>
                      ) : (
                        <>
                          {enabledCount === 0 && (
                            <div className="ai-connection-status" role="status">
                              <AlertTriangle size={13} className="ai-warn-icon" />
                              <span>
                                No models enabled. Enable at least one model to use Ask PreBase or inspector explanations.
                              </span>
                            </div>
                          )}
                          <div className="ai-model-toggle-list" role="group" aria-label="Model availability">
                            {visibleModels.map((m) => {
                              const isEnabled = !isModelDisabledInSettings(m, settings);
                              const efforts = m.effort_profile?.supported_efforts ?? [];
                              return (
                                <label key={m.id} className="ai-model-toggle-row">
                                  <input
                                    type="checkbox"
                                    checked={isEnabled}
                                    disabled={togglingModelId === m.id}
                                    onChange={(e) =>
                                      void handleToggleModelAvailability(m.id, e.target.checked)
                                    }
                                    aria-label={`Enable ${m.display_name}`}
                                  />
                                  <span className="ai-model-toggle-main">
                                    <span className="ai-model-toggle-title">
                                      <span>{m.display_name}</span>
                                      {m.is_preview && <span className="ai-model-badge">Preview</span>}
                                    </span>
                                    <span className="ai-model-toggle-meta">
                                      <code className="mono">{m.id}</code>
                                      {efforts.length > 0 && ` · ${efforts.length} effort levels`}
                                    </span>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </>
                  );
                })()}

                {settings.last_connection_message && (
                  <div className="ai-connection-status">
                    {settings.connection_status === 'metadata_verified' ||
                    settings.connection_status === 'inference_succeeded' ? (
                      <CheckCircle2 size={13} className="ai-ok-icon" />
                    ) : (
                      <AlertTriangle size={13} className="ai-warn-icon" />
                    )}
                    <span>{settings.last_connection_message}</span>
                  </div>
                )}
              </section>

              {/* 4. Privacy & Data */}
              <section className="ai-section" aria-label="Privacy and Data">
                <div className="ai-section-head">
                  <h3>Privacy &amp; Data</h3>
                </div>
                {(() => {
                  const effectiveRepoId =
                    repoId?.trim() ||
                    settings.repo_id ||
                    (settings.transmission_policy?.mode === 'send_on_requested_action'
                      ? settings.transmission_policy.repo_id
                      : '');
                  const autoApprovedForRepo = Boolean(
                    effectiveRepoId &&
                      (settings.approved_auto_send_repos?.includes(effectiveRepoId) ||
                        (settings.transmission_policy?.mode === 'send_on_requested_action' &&
                          settings.transmission_policy.repo_id === effectiveRepoId))
                  );
                  const reviewEach = !autoApprovedForRepo;
                  const autoSummaryApprovedForRepo = Boolean(
                    effectiveRepoId && settings.approved_auto_summary_repos?.includes(effectiveRepoId)
                  );
                  return (
                    <>
                      <div className="ai-policy-row">
                        <label className="ai-toggle-label">
                          <input
                            type="checkbox"
                            checked={reviewEach}
                            onChange={(e) => void handleTransmissionPolicyToggle(e.target.checked)}
                          />
                          <span>Review data before sending (recommended)</span>
                        </label>
                        <p className="ai-micro-note">
                          {reviewEach
                            ? 'Every AI action shows a local payload preview before anything leaves your machine.'
                            : 'Scoped to this repository: clicking an AI action sends the bounded payload directly to Google Gemini without a second confirmation step.'}
                        </p>
                      </div>
                      <div className="ai-policy-row">
                        <label className="ai-toggle-label">
                          <input
                            type="checkbox"
                            checked={autoSummaryApprovedForRepo}
                            disabled={!settings.enabled || !effectiveRepoId}
                            onChange={(e) =>
                              void handleToggleAutoSummaryRepoApproval(e.target.checked)
                            }
                          />
                          <span>Allow automatic summaries for this repository</span>
                        </label>
                        <p className="ai-micro-note">
                          {autoSummaryApprovedForRepo
                            ? 'Automatic summary views for this repository may dispatch bounded requests directly without per-summary confirmation.'
                            : 'Separate per-repository consent (default off). Even if Automatically generate summaries is enabled, opening a summary surface will show a local preview until you allow automatic summaries for this repository.'}
                        </p>
                      </div>
                    </>
                  );
                })()}
              </section>

              {/* 4. Diagnostic Infrastructure Slice */}
              <section className="ai-section ai-diagnostic-section">
                <div className="ai-section-head">
                  <h3>Test AI Infrastructure (Diagnostic)</h3>
                  <span className="ai-context-chip mono">{contextDisplayLabel}</span>
                </div>

                {isCompareMode && diagMode !== 'synthetic' && (
                  <div className="ai-compare-guard">
                    <span>
                      Branch comparison shows a synthetic union. Switch to Synthetic mode or exit
                      comparison to inspect a single real revision.
                    </span>
                    {onExitCompare && (
                      <button
                        type="button"
                        className="ai-secondary-btn"
                        onClick={onExitCompare}
                      >
                        Exit Compare
                      </button>
                    )}
                  </div>
                )}

                <div className="ai-diag-controls">
                  <select
                    className="ai-select"
                    value={diagMode}
                    onChange={(e) => setDiagMode(e.target.value as DiagnosticMode)}
                    aria-label="Diagnostic mode"
                  >
                    <option value="synthetic">Synthetic (no repo data)</option>
                    <option value="evidence">Bounded Evidence + Source</option>
                    <option value="metadata_only">Metadata Only (no source)</option>
                  </select>

                  {diagMode !== 'synthetic' && !isCompareMode && (
                    <select
                      className="ai-select ai-target-select mono"
                      value={targetFile}
                      onChange={(e) => setTargetFile(e.target.value)}
                      aria-label="Diagnostic target file"
                    >
                      <option value="">Auto-select first eligible file</option>
                      {eligibleFiles.map((path) => (
                        <option key={path} value={path}>
                          {path}
                        </option>
                      ))}
                    </select>
                  )}

                  <button
                    type="button"
                    className="ai-secondary-btn"
                    onClick={() => void handlePrepare()}
                    disabled={preparing || !settings.enabled || !canPrepareEvidence}
                  >
                    {preparing ? <Loader2 size={12} className="spin" /> : null}
                    <span>Prepare Preview</span>
                  </button>
                </div>

                {/* Local Preparation Preview & Explicit Consent */}
                {preview && (
                  <div className="ai-preview-box">
                    <div className="ai-preview-header">
                      <ShieldCheck size={14} className="ai-accent-icon" />
                      <strong>Local Preview Ready (Not Sent Yet)</strong>
                      <span className="mono ai-dim">
                        {preview.manifest.item_count} items · {preview.manifest.source_bytes} B · ~
                        {preview.manifest.estimated_input_tokens} tokens
                      </span>
                    </div>
                    <p className="ai-micro-note">
                      Destination: <span className="mono">{preview.destination}</span> · Model:{' '}
                      <span className="mono">{preview.model_id}</span>
                    </p>
                    <p className="ai-micro-note">{preview.privacy_notice}</p>
                    {preview.manifest.context_stale_warning && (
                      <p className="ai-warn-note">{preview.manifest.context_stale_warning}</p>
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
                                onClick={() =>
                                  setExpandedEvidence((prev) => ({
                                    ...prev,
                                    [item.id]: !prev[item.id],
                                  }))
                                }
                              >
                                {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                <span className="mono ai-ev-id">{item.id}</span>
                                <span>{item.kind}</span>
                                {item.path && <span className="mono ai-dim">{item.path}</span>}
                                {item.start_line != null && (
                                  <span className="mono ai-dim">
                                    L{item.start_line}–{item.end_line}
                                  </span>
                                )}
                              </button>
                              {expanded && <pre className="ai-evidence-pre mono">{item.text}</pre>}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <label className="ai-consent-check">
                      <input
                        type="checkbox"
                        checked={consentChecked}
                        onChange={(e) => setConsentChecked(e.target.checked)}
                      />
                      <span>
                        I authorize sending this exact prepared payload to Google Gemini under my
                        API key.
                      </span>
                    </label>

                    <div className="ai-preview-actions">
                      {!executing ? (
                        <button
                          type="button"
                          className="ai-primary-btn"
                          disabled={!consentChecked}
                          onClick={() => void handleExecute(false)}
                        >
                          Confirm &amp; Send to Gemini
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ai-danger-btn"
                          onClick={handleCancelExecute}
                        >
                          <Loader2 size={12} className="spin" />
                          <span>Cancel Request</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* Validated Result */}
                {result && (
                  <div className="ai-result-box">
                    <div className="ai-result-head">
                      <span className="ai-status-pill active">AI-Generated</span>
                      <span className="ai-status-pill muted">
                        {result.cached ? 'Cached' : 'Fresh'}
                      </span>
                      <span className="mono ai-dim">
                        {result.provenance.model_id}
                        {result.provenance.model_version
                          ? ` (${result.provenance.model_version})`
                          : ''}
                      </span>
                      <button
                        type="button"
                        className="ai-icon-btn"
                        onClick={() => setResult(null)}
                        aria-label="Clear diagnostic result"
                      >
                        <X size={13} />
                      </button>
                    </div>
                    {result.diagnostic && (
                      <>
                        <p className="ai-result-obs">{result.diagnostic.brief_observation}</p>
                        {result.diagnostic.evidence_ids.length > 0 && (
                          <div className="ai-result-cites">
                            Cited: {result.diagnostic.evidence_ids.join(', ')}
                          </div>
                        )}
                        {result.diagnostic.limitations.length > 0 && (
                          <ul className="ai-result-limits">
                            {result.diagnostic.limitations.map((lim, i) => (
                              <li key={i}>{lim}</li>
                            ))}
                          </ul>
                        )}
                      </>
                    )}
                    <div className="ai-result-meta mono">
                      <span>Context: {result.provenance.context_label}</span>
                      <span>
                        Usage: in={result.usage.prompt_token_count ?? 'unknown'} · out=
                        {result.usage.candidates_token_count ?? 'unknown'} · total=
                        {result.usage.total_token_count ?? 'unknown'}
                      </span>
                    </div>
                  </div>
                )}
              </section>

              {/* 5. Budgets, Cache & Privacy Links */}
              <section className="ai-section">
                <button
                  type="button"
                  className="ai-collapse-btn"
                  onClick={() => setShowAdvanced((p) => !p)}
                >
                  {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>
                    Budgets, Local Cache ({settings.cache_stats.entry_count} entries) &amp; Official
                    Links
                  </span>
                </button>

                {showAdvanced && (
                  <div className="ai-advanced-grid">
                    <div className="ai-budget-mode-row">
                      <label className="ai-toggle-label">
                        <input
                          type="checkbox"
                          checked={settings.budget_selection?.mode !== 'manual'}
                          onChange={(e) =>
                            void handleBudgetUpdate({
                              budget_selection: e.target.checked
                                ? { mode: 'automatic' }
                                : {
                                    mode: 'manual',
                                    input_token_budget: settings.input_token_budget,
                                    output_token_budget: settings.output_token_budget,
                                  },
                            })
                          }
                        />
                        <span>Automatic adaptive token &amp; thinking budget (recommended)</span>
                      </label>
                    </div>
                    <div className="ai-budget-row">
                      <label>
                        Input Token Cap (max {settings.hard_max_input_tokens})
                        <input
                          type="number"
                          className="ai-input-sm"
                          min={512}
                          max={settings.hard_max_input_tokens}
                          disabled={settings.budget_selection?.mode !== 'manual'}
                          value={settings.input_token_budget}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            if (Number.isFinite(val) && val > 0) {
                              void handleBudgetUpdate({
                                budget_selection: {
                                  mode: 'manual',
                                  input_token_budget: val,
                                  output_token_budget: settings.output_token_budget,
                                },
                              });
                            }
                          }}
                        />
                      </label>
                      <label>
                        Output Token Cap (max {settings.hard_max_output_tokens})
                        <input
                          type="number"
                          className="ai-input-sm"
                          min={128}
                          max={settings.hard_max_output_tokens}
                          disabled={settings.budget_selection?.mode !== 'manual'}
                          value={settings.output_token_budget}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            if (Number.isFinite(val) && val > 0) {
                              void handleBudgetUpdate({
                                budget_selection: {
                                  mode: 'manual',
                                  input_token_budget: settings.input_token_budget,
                                  output_token_budget: val,
                                },
                              });
                            }
                          }}
                        />
                      </label>
                      <label>
                        Session Req Cap (max {settings.hard_max_requests_per_session})
                        <input
                          type="number"
                          className="ai-input-sm"
                          min={1}
                          max={settings.hard_max_requests_per_session}
                          value={settings.max_requests_per_session}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            if (Number.isFinite(val) && val > 0) {
                              void handleBudgetUpdate({ max_requests_per_session: val });
                            }
                          }}
                        />
                      </label>
                    </div>
                    <div className="ai-cache-row">
                      <label className="ai-toggle-label">
                        <input
                          type="checkbox"
                          checked={settings.cache_enabled}
                          onChange={(e) =>
                            void handleBudgetUpdate({ cache_enabled: e.target.checked })
                          }
                        />
                        <span>Enable local in-memory result cache</span>
                      </label>
                      <span className="mono ai-dim">
                        Attempts: {settings.session_usage.outbound_attempts}/
                        {settings.session_usage.max_requests_per_session} · Hits:{' '}
                        {settings.session_usage.cache_hits}
                      </span>
                      <button
                        type="button"
                        className="ai-secondary-btn"
                        onClick={() => void handleClearCache()}
                      >
                        Clear Local Cache
                      </button>
                    </div>
                    <div className="ai-links-inline">
                      <a
                        href="https://ai.google.dev/gemini-api/terms"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ai-ext-link"
                      >
                        Gemini API Terms <ExternalLink size={11} />
                      </a>
                      <a
                        href="https://ai.google.dev/gemini-api/docs/pricing"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ai-ext-link"
                      >
                        Pricing <ExternalLink size={11} />
                      </a>
                      <a
                        href="https://ai.google.dev/gemini-api/docs/rate-limits"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ai-ext-link"
                      >
                        Rate Limits <ExternalLink size={11} />
                      </a>
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
