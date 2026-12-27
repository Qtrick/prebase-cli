use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::{distributions::Alphanumeric, Rng};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

use crate::ai::context::{
    prepare_diagnostic_bundle, verify_working_tree_freshness, BuiltEvidenceBundle,
};
use crate::ai::credentials::{
    canonical_model_policy_key, is_model_disabled, key_ephemeral_fingerprint,
    normalize_bare_model_id, sanitize_preferences, AiPreferencesStore, CredentialStore,
    CredentialStoreError, KeyringCredentialStore, SecretString,
};
use crate::ai::evidence::{
    prepare_analysis_issue_advice_bundle, prepare_area_overview_bundle,
    prepare_branch_comparison_bundle, prepare_commit_comparison_bundle,
    prepare_commit_grouping_bundle, prepare_file_overview_bundle, prepare_multi_branch_bundle,
    prepare_relationship_overview_bundle, prepare_repository_chat_bundle,
    prepare_repository_overview_bundle, resolve_chat_context,
};
use crate::ai::gemini::{
    build_generate_request_body, build_repository_chat_step_body,
    compute_max_tokens_retry_plan_with_effort, is_eligible_model, mark_recommended_model,
    plan_execution_for_model_with_effort, select_model_for_task_with_policy, validate_model_id,
    validate_repository_chat, GeminiGenerateInput, GeminiGenerationOutput, GeminiTransport,
    PlannedExecution, ReqwestGeminiTransport,
};
use crate::ai::tools::{
    execute_read_only_tool, gemini_function_declarations_for_context, ToolExecutionContext,
    MAX_TOOL_CALLS, MAX_TOOL_ROUNDS,
};
use crate::ai::types::{
    AiCacheStats, AiContextSelector, AiError, AiErrorCode, AiExecutionPlanSummary,
    AiOperationEvent, AiOperationEventKind, AiPreferences, AiProvenance, AiProviderId,
    AiRequestResult, AiSessionUsageSummary, AiSettingsResponse, AiTaskKind, AiTaskOutput,
    AiTriggerMode, AiUsageMetadata, AreaScopeInput, BudgetSelection, ChatHistoryTurn,
    CommitGroupingScopeKind, ConnectionStatus, CredentialPersistenceMode, CredentialSourceKind,
    CredentialState, DiagnosticMode, ExecutionOptions, GraphContextReference, ModelMetadata,
    ModelSelection, PreparedRequestPreview, ReasoningEffort, RepoAutoSummaryApproval,
    RepositoryChatResponse, ToggleModelAvailability, TransmissionPolicy, HARD_MAX_INPUT_TOKENS,
};
use crate::state::AppState;

pub const MAX_PREPARED_REQUESTS: usize = 32;
pub const PREPARATION_TTL: Duration = Duration::from_secs(180);
pub const MAX_AI_CACHE_ENTRIES: usize = 24;
pub const MAX_AI_CACHE_BYTES: usize = 2 * 1024 * 1024;
pub const AI_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
pub const MODEL_CATALOG_TTL: Duration = Duration::from_secs(30 * 60);
pub const MAX_CONCURRENT_AI_EXECUTIONS: usize = 2;

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn random_token_id(prefix: &str) -> String {
    let rand_part: String = rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(24)
        .map(char::from)
        .collect();
    format!("{prefix}_{rand_part}")
}

#[derive(Debug, Clone)]
pub enum AiPrepareTaskRequest {
    Diagnostic {
        context: AiContextSelector,
        target_file: Option<String>,
        mode: DiagnosticMode,
    },
    RepositoryOverview {
        context: AiContextSelector,
    },
    ArchitecturalAreaOverview {
        context: AiContextSelector,
        area: AreaScopeInput,
    },
    BranchComparisonSummary {
        base_commit: String,
        target_commit: String,
        mode: prebase_git::ComparisonMode,
        selected_merge_base: Option<String>,
    },
    CommitComparisonSummary {
        commit_hash: String,
        parent_index: Option<usize>,
    },
    FileOverview {
        context: AiContextSelector,
        target_file: String,
    },
    RelationshipOverview {
        context: AiContextSelector,
        source_file: String,
        target_file: String,
        include_type_only: bool,
    },
    MultiBranchOverview {
        reference_commit: String,
        reference_label: Option<String>,
        candidates: Vec<crate::architecture::MultiBranchCandidateInput>,
        semantics: Option<String>,
    },
    RepositoryChat {
        context: AiContextSelector,
        question: String,
        attached_paths: Vec<String>,
        context_references: Vec<GraphContextReference>,
        history: Vec<ChatHistoryTurn>,
    },
    CommitGrouping {
        scope_kind: CommitGroupingScopeKind,
        anchor_commit: Option<String>,
        base_commit: Option<String>,
        target_commit: Option<String>,
        file_filter: Option<String>,
        commit_ids: Vec<String>,
    },
    AnalysisIssueAdvice {
        context: AiContextSelector,
        issue: super::types::AnalysisIssueSpec,
    },
}

impl AiPrepareTaskRequest {
    pub fn task_kind(&self) -> AiTaskKind {
        match self {
            Self::Diagnostic { .. } => AiTaskKind::Diagnostic,
            Self::RepositoryOverview { .. } => AiTaskKind::RepositoryOverview,
            Self::ArchitecturalAreaOverview { .. } => AiTaskKind::ArchitecturalAreaOverview,
            Self::BranchComparisonSummary { .. } => AiTaskKind::BranchComparisonSummary,
            Self::CommitComparisonSummary { .. } => AiTaskKind::CommitComparisonSummary,
            Self::FileOverview { .. } => AiTaskKind::FileOverview,
            Self::RelationshipOverview { .. } => AiTaskKind::RelationshipOverview,
            Self::MultiBranchOverview { .. } => AiTaskKind::MultiBranchOverview,
            Self::RepositoryChat { .. } => AiTaskKind::RepositoryChat,
            Self::CommitGrouping { .. } => AiTaskKind::CommitGrouping,
            Self::AnalysisIssueAdvice { .. } => AiTaskKind::AnalysisIssueAdvice,
        }
    }

    pub fn is_synthetic(&self) -> bool {
        matches!(
            self,
            Self::Diagnostic {
                mode: DiagnosticMode::Synthetic,
                ..
            } | Self::Diagnostic {
                context: AiContextSelector::Synthetic,
                ..
            }
        )
    }
}

struct StoredPreparation {
    client_id: String,
    repo_id: String,
    task_kind: AiTaskKind,
    trigger_mode: AiTriggerMode,
    config_generation: u64,
    policy_generation: u64,
    commit_grouping_generation: u64,
    auto_summary_generation: u64,
    key_fingerprint: Option<[u8; 32]>,
    model_id: String,
    model_version: Option<String>,
    is_alias: bool,
    supports_function_calling: bool,
    catalog_epoch: u64,
    planned: PlannedExecution,
    plan_summary: AiExecutionPlanSummary,
    transmission_policy_at_prep: TransmissionPolicy,
    bundle: BuiltEvidenceBundle,
    payload_digest: String,
    created_at: Instant,
}

#[derive(Clone, PartialEq, Eq)]
struct AiCacheKey {
    repo_id: String,
    config_generation: u64,
    policy_generation: u64,
    commit_grouping_generation: u64,
    key_fingerprint: Option<[u8; 32]>,
    model_id: String,
    model_version: Option<String>,
    alias_catalog_epoch: Option<u64>,
    budget_mode: String,
    output_allowance: u32,
    requested_effort: ReasoningEffort,
    thinking_level: Option<String>,
    thinking_budget: Option<i32>,
    thinking_label: Option<String>,
    task_kind: AiTaskKind,
    schema_version: &'static str,
    prompt_version: &'static str,
    payload_digest: String,
}

struct CachedAiEntry {
    key: AiCacheKey,
    result: AiRequestResult,
    generated_by_auto: bool,
    approx_bytes: usize,
    inserted_at: Instant,
    last_accessed: Instant,
}

struct ActiveRequestEntry {
    client_id: String,
    task_kind: AiTaskKind,
    trigger_mode: AiTriggerMode,
    cancel_tx: watch::Sender<bool>,
}

struct AiServiceInner {
    prefs: AiPreferences,
    session_key: Option<SecretString>,
    credential_state: CredentialState,
    credential_source: CredentialSourceKind,
    connection_status: ConnectionStatus,
    last_connection_message: Option<String>,
    config_generation: u64,
    policy_generation: u64,
    commit_grouping_generation: u64,
    auto_summary_generation: u64,
    cache_epoch: u64,
    catalog_epoch: u64,
    models: Vec<ModelMetadata>,
    models_cached_at_unix: Option<u64>,
    models_partial: bool,
    preparations: HashMap<String, StoredPreparation>,
    cache: Vec<CachedAiEntry>,
    active_requests: HashMap<String, ActiveRequestEntry>,
    outbound_attempts: u32,
    cache_hits: u32,
    metadata_refresh_count: u32,
    last_metadata_error_at: Option<Instant>,
}

pub struct AiService {
    credential_store: Arc<dyn CredentialStore>,
    transport: Arc<dyn GeminiTransport>,
    prefs_store: AiPreferencesStore,
    process_nonce: [u8; 16],
    vault_op_lock: Arc<tokio::sync::Mutex<()>>,
    refresh_lock: tokio::sync::Mutex<()>,
    execution_semaphore: Arc<Semaphore>,
    inner: Mutex<AiServiceInner>,
}

#[derive(Debug, Default)]
struct AiStageTimings {
    key_ms: u128,
    first_content_ms: Option<u128>,
    provider_ms: u128,
    validate_ms: u128,
}

struct AiEventEmitter {
    operation_id: String,
    started: Instant,
    seq: u64,
    tx: Option<tokio::sync::mpsc::Sender<AiOperationEvent>>,
}

impl AiEventEmitter {
    fn new(operation_id: String, tx: Option<tokio::sync::mpsc::Sender<AiOperationEvent>>) -> Self {
        Self {
            operation_id,
            started: Instant::now(),
            seq: 0,
            tx,
        }
    }

    fn emit(
        &mut self,
        kind: AiOperationEventKind,
        stage: Option<&str>,
        message: impl Into<String>,
        attempt: Option<u32>,
        bytes_received: Option<usize>,
    ) {
        let Some(ref tx) = self.tx else {
            return;
        };
        self.seq += 1;
        let _ = tx.try_send(AiOperationEvent {
            operation_id: self.operation_id.clone(),
            seq: self.seq,
            kind,
            stage: stage.map(str::to_string),
            message: message.into(),
            attempt,
            elapsed_ms: Some(self.started.elapsed().as_millis().min(u64::MAX as u128) as u64),
            bytes_received,
            result: None,
            error: None,
        });
    }

    async fn emit_terminal_result(&mut self, result: AiRequestResult) {
        let Some(ref tx) = self.tx else {
            return;
        };
        self.seq += 1;
        let event = AiOperationEvent {
            operation_id: self.operation_id.clone(),
            seq: self.seq,
            kind: AiOperationEventKind::AnswerReady,
            stage: Some("complete".to_string()),
            message: if result.cached {
                "Loaded cached answer.".to_string()
            } else {
                "Validated response ready.".to_string()
            },
            attempt: Some(result.usage.attempts_used),
            elapsed_ms: Some(self.started.elapsed().as_millis().min(u64::MAX as u128) as u64),
            bytes_received: None,
            result: Some(result),
            error: None,
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), tx.send(event)).await;
    }

    async fn emit_terminal_error(&mut self, err: AiError) {
        let Some(ref tx) = self.tx else {
            return;
        };
        self.seq += 1;
        let kind = if err.code == AiErrorCode::Canceled {
            AiOperationEventKind::Canceled
        } else {
            AiOperationEventKind::Failed
        };
        let event = AiOperationEvent {
            operation_id: self.operation_id.clone(),
            seq: self.seq,
            kind,
            stage: Some("terminal".to_string()),
            message: err.message.clone(),
            attempt: None,
            elapsed_ms: Some(self.started.elapsed().as_millis().min(u64::MAX as u128) as u64),
            bytes_received: None,
            result: None,
            error: Some(err),
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), tx.send(event)).await;
    }
}

impl AiService {
    pub fn production() -> Self {
        let transport: Arc<dyn GeminiTransport> = match ReqwestGeminiTransport::production() {
            Ok(t) => Arc::new(t),
            Err(e) => {
                tracing::error!("Failed to initialize ReqwestGeminiTransport: {}", e.message);
                Arc::new(FailedTransport)
            }
        };
        Self::new(
            Arc::new(KeyringCredentialStore::new()),
            transport,
            AiPreferencesStore::default(),
        )
    }

    pub fn new(
        credential_store: Arc<dyn CredentialStore>,
        transport: Arc<dyn GeminiTransport>,
        prefs_store: AiPreferencesStore,
    ) -> Self {
        let (prefs, load_warning) = prefs_store.load();
        let (credential_state, credential_source) = if prefs.has_stored_credential_hint {
            (CredentialState::Stored, CredentialSourceKind::NativeVault)
        } else {
            (CredentialState::Unconfigured, CredentialSourceKind::None)
        };

        let mut process_nonce = [0u8; 16];
        rand::thread_rng().fill(&mut process_nonce);

        Self {
            credential_store,
            transport,
            prefs_store,
            process_nonce,
            vault_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            refresh_lock: tokio::sync::Mutex::new(()),
            execution_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AI_EXECUTIONS)),
            inner: Mutex::new(AiServiceInner {
                prefs,
                session_key: None,
                credential_state,
                credential_source,
                connection_status: ConnectionStatus::Untested,
                last_connection_message: load_warning,
                config_generation: 1,
                policy_generation: 1,
                commit_grouping_generation: 1,
                auto_summary_generation: 1,
                cache_epoch: 1,
                catalog_epoch: 1,
                models: Vec::new(),
                models_cached_at_unix: None,
                models_partial: false,
                preparations: HashMap::new(),
                cache: Vec::new(),
                active_requests: HashMap::new(),
                outbound_attempts: 0,
                cache_hits: 0,
                metadata_refresh_count: 0,
                last_metadata_error_at: None,
            }),
        }
    }

    fn sync_preferences_from_disk(&self, inner: &mut AiServiceInner) {
        if !self.prefs_store.is_file_backed() {
            return;
        }
        let (mut disk_prefs, err) = self.prefs_store.load();
        if err.is_some() {
            disk_prefs.enabled = false;
        }
        sanitize_preferences(&mut disk_prefs);
        if disk_prefs != inner.prefs {
            let execution_policy_changed = disk_prefs.enabled != inner.prefs.enabled
                || disk_prefs.disabled_models != inner.prefs.disabled_models
                || disk_prefs.transmission_policy != inner.prefs.transmission_policy
                || disk_prefs.approved_auto_send_repos != inner.prefs.approved_auto_send_repos
                || disk_prefs.model_selection != inner.prefs.model_selection
                || disk_prefs.budget_selection != inner.prefs.budget_selection;
            if execution_policy_changed {
                inner.policy_generation = inner.policy_generation.wrapping_add(1);
                inner.config_generation = inner.config_generation.wrapping_add(1);
                inner.cache_epoch = inner.cache_epoch.wrapping_add(1);
                inner.preparations.clear();
                inner.cache.clear();
            }
            if (!disk_prefs.enabled && inner.prefs.enabled)
                || disk_prefs.disabled_models != inner.prefs.disabled_models
                || disk_prefs.transmission_policy != inner.prefs.transmission_policy
            {
                for active in inner.active_requests.values() {
                    let _ = active.cancel_tx.send(true);
                }
            }
            if disk_prefs.commit_grouping_enabled != inner.prefs.commit_grouping_enabled {
                inner.commit_grouping_generation = inner.commit_grouping_generation.wrapping_add(1);
                inner
                    .preparations
                    .retain(|_, p| p.task_kind != AiTaskKind::CommitGrouping);
                inner
                    .cache
                    .retain(|c| c.key.task_kind != AiTaskKind::CommitGrouping);
                if !disk_prefs.commit_grouping_enabled {
                    for active in inner.active_requests.values() {
                        if active.task_kind == AiTaskKind::CommitGrouping {
                            let _ = active.cancel_tx.send(true);
                        }
                    }
                }
            }
            if disk_prefs.auto_summaries_enabled != inner.prefs.auto_summaries_enabled
                || disk_prefs.approved_auto_summary_repos != inner.prefs.approved_auto_summary_repos
            {
                inner.auto_summary_generation = inner.auto_summary_generation.wrapping_add(1);
                inner
                    .preparations
                    .retain(|_, p| p.trigger_mode != AiTriggerMode::AutomaticSummary);
                if !disk_prefs.auto_summaries_enabled
                    || disk_prefs.approved_auto_summary_repos.len()
                        < inner.prefs.approved_auto_summary_repos.len()
                    || inner
                        .prefs
                        .approved_auto_summary_repos
                        .iter()
                        .any(|r| !disk_prefs.approved_auto_summary_repos.contains(r))
                {
                    inner.cache.retain(|c| !c.generated_by_auto);
                    for active in inner.active_requests.values() {
                        if active.trigger_mode == AiTriggerMode::AutomaticSummary {
                            let _ = active.cancel_tx.send(true);
                        }
                    }
                }
            }
            inner.prefs = disk_prefs;
        }
    }

    fn sync_and_require_enabled(&self, inner: &mut AiServiceInner) -> Result<(), AiError> {
        self.sync_preferences_from_disk(inner);
        if !inner.prefs.enabled {
            return Err(AiError::new(
                AiErrorCode::Disabled,
                "AI is currently disabled.",
                false,
                "Enable AI in Settings > AI to use AI features.",
            ));
        }
        Ok(())
    }

    fn sync_and_require_task_enabled_with_trigger(
        &self,
        inner: &mut AiServiceInner,
        task_kind: AiTaskKind,
        trigger_mode: AiTriggerMode,
    ) -> Result<(), AiError> {
        self.sync_and_require_enabled(inner)?;
        if task_kind == AiTaskKind::CommitGrouping {
            if trigger_mode == AiTriggerMode::AutomaticSummary {
                return Err(AiError::new(
                    AiErrorCode::Disabled,
                    "Automatic summary trigger cannot invoke commit grouping.",
                    false,
                    "Use explicit AI commit grouping when enabled.",
                ));
            }
            if !inner.prefs.commit_grouping_enabled {
                return Err(AiError::new(
                    AiErrorCode::Disabled,
                    "Optional AI commit grouping is disabled.",
                    false,
                    "Enable AI commit grouping in Settings > AI to analyze commit themes.",
                ));
            }
        }
        if trigger_mode == AiTriggerMode::AutomaticSummary {
            if !task_kind.is_summary_task() {
                return Err(AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Automatic summary trigger is restricted to supported summary tasks.",
                    false,
                    "Trigger this task manually instead.",
                ));
            }
            if !inner.prefs.auto_summaries_enabled {
                return Err(AiError::new(
                    AiErrorCode::Disabled,
                    "Automatic summary generation is disabled.",
                    false,
                    "Enable Automatically generate summaries in Settings > AI & privacy, or trigger manually.",
                ));
            }
        }
        Ok(())
    }

    pub fn get_settings(&self) -> AiSettingsResponse {
        let mut inner = self.inner.lock().unwrap();
        self.sync_preferences_from_disk(&mut inner);
        prune_expired(&mut inner);
        self.build_settings_response(&inner)
    }

    pub fn update_settings(
        &self,
        enabled: Option<bool>,
        selected_model: Option<Option<String>>,
        input_token_budget: Option<u32>,
        output_token_budget: Option<u32>,
        max_requests_per_session: Option<u32>,
        cache_enabled: Option<bool>,
    ) -> Result<AiSettingsResponse, AiError> {
        self.update_settings_full(
            enabled,
            selected_model,
            None,
            input_token_budget,
            output_token_budget,
            None,
            None,
            max_requests_per_session,
            cache_enabled,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_settings_full(
        &self,
        enabled: Option<bool>,
        selected_model: Option<Option<String>>,
        model_selection: Option<ModelSelection>,
        input_token_budget: Option<u32>,
        output_token_budget: Option<u32>,
        budget_selection: Option<BudgetSelection>,
        transmission_policy: Option<TransmissionPolicy>,
        max_requests_per_session: Option<u32>,
        cache_enabled: Option<bool>,
    ) -> Result<AiSettingsResponse, AiError> {
        self.update_settings_with_policy(
            enabled,
            selected_model,
            model_selection,
            input_token_budget,
            output_token_budget,
            budget_selection,
            transmission_policy,
            max_requests_per_session,
            cache_enabled,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_settings_with_policy(
        &self,
        enabled: Option<bool>,
        selected_model: Option<Option<String>>,
        model_selection: Option<ModelSelection>,
        input_token_budget: Option<u32>,
        output_token_budget: Option<u32>,
        budget_selection: Option<BudgetSelection>,
        transmission_policy: Option<TransmissionPolicy>,
        max_requests_per_session: Option<u32>,
        cache_enabled: Option<bool>,
        disabled_models: Option<Vec<String>>,
        toggle_model_availability: Option<ToggleModelAvailability>,
    ) -> Result<AiSettingsResponse, AiError> {
        self.update_settings_with_grouping(
            enabled,
            selected_model,
            model_selection,
            input_token_budget,
            output_token_budget,
            budget_selection,
            transmission_policy,
            max_requests_per_session,
            cache_enabled,
            disabled_models,
            toggle_model_availability,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_settings_with_grouping(
        &self,
        enabled: Option<bool>,
        selected_model: Option<Option<String>>,
        model_selection: Option<ModelSelection>,
        input_token_budget: Option<u32>,
        output_token_budget: Option<u32>,
        budget_selection: Option<BudgetSelection>,
        transmission_policy: Option<TransmissionPolicy>,
        max_requests_per_session: Option<u32>,
        cache_enabled: Option<bool>,
        disabled_models: Option<Vec<String>>,
        toggle_model_availability: Option<ToggleModelAvailability>,
        commit_grouping_enabled: Option<bool>,
    ) -> Result<AiSettingsResponse, AiError> {
        self.update_settings_with_auto_summary(
            enabled,
            selected_model,
            model_selection,
            input_token_budget,
            output_token_budget,
            budget_selection,
            transmission_policy,
            max_requests_per_session,
            cache_enabled,
            disabled_models,
            toggle_model_availability,
            commit_grouping_enabled,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_settings_with_auto_summary(
        &self,
        enabled: Option<bool>,
        selected_model: Option<Option<String>>,
        model_selection: Option<ModelSelection>,
        input_token_budget: Option<u32>,
        output_token_budget: Option<u32>,
        budget_selection: Option<BudgetSelection>,
        transmission_policy: Option<TransmissionPolicy>,
        max_requests_per_session: Option<u32>,
        cache_enabled: Option<bool>,
        disabled_models: Option<Vec<String>>,
        toggle_model_availability: Option<ToggleModelAvailability>,
        commit_grouping_enabled: Option<bool>,
        auto_summaries_enabled: Option<bool>,
        auto_summary_repo_approval: Option<RepoAutoSummaryApproval>,
    ) -> Result<AiSettingsResponse, AiError> {
        let mut inner = self.inner.lock().unwrap();
        self.sync_preferences_from_disk(&mut inner);
        prune_expired(&mut inner);
        let prev_prefs = inner.prefs.clone();
        let models_snapshot = inner.models.clone();

        let next_prefs = self.prefs_store.update(&mut inner.prefs, |next_prefs| {
            if let Some(en) = enabled {
                next_prefs.enabled = en;
            }
            if let Some(cg) = commit_grouping_enabled {
                next_prefs.commit_grouping_enabled = cg;
            }
            if let Some(auto_en) = auto_summaries_enabled {
                next_prefs.auto_summaries_enabled = auto_en;
            }
            if let Some(ref approval) = auto_summary_repo_approval {
                let trimmed = approval.repo_id.trim();
                if trimmed.is_empty() || trimmed.len() > 256 {
                    return Err(AiError::new(
                        AiErrorCode::InvalidPreparation,
                        "Repository identifier for automatic summaries is invalid.",
                        false,
                        "Select a valid repository.",
                    ));
                }
                if approval.approved {
                    if !next_prefs
                        .approved_auto_summary_repos
                        .iter()
                        .any(|r| r == trimmed)
                    {
                        next_prefs
                            .approved_auto_summary_repos
                            .push(trimmed.to_string());
                    }
                } else {
                    next_prefs
                        .approved_auto_summary_repos
                        .retain(|r| r != trimmed);
                }
            }
            if let Some(ref dm) = disabled_models {
                if dm.len() > 200 {
                    return Err(AiError::new(
                        AiErrorCode::ModelIncompatible,
                        "Too many disabled model entries.",
                        false,
                        "Limit model availability overrides to 200 entries.",
                    ));
                }
                let mut clean = Vec::new();
                for entry in dm {
                    let canonical =
                        canonical_model_policy_key(next_prefs.provider, entry).ok_or_else(|| {
                            AiError::new(
                                AiErrorCode::ModelIncompatible,
                                format!("Invalid model identifier `{entry}` in availability list."),
                                false,
                                "Use a valid Gemini model ID.",
                            )
                        })?;
                    if !clean.contains(&canonical) {
                        clean.push(canonical);
                    }
                }
                next_prefs.disabled_models = clean;
            }
            if let Some(ref toggle) = toggle_model_availability {
                let canonical = canonical_model_policy_key(next_prefs.provider, &toggle.model_id)
                    .ok_or_else(|| {
                        AiError::new(
                            AiErrorCode::ModelIncompatible,
                            format!("Invalid model identifier `{}`.", toggle.model_id),
                            false,
                            "Use a valid Gemini model ID.",
                        )
                    })?;
                if toggle.enabled {
                    next_prefs.disabled_models.retain(|m| m != &canonical);
                } else if !next_prefs.disabled_models.contains(&canonical) {
                    if next_prefs.disabled_models.len() >= 200 {
                        return Err(AiError::new(
                            AiErrorCode::ModelIncompatible,
                            "Too many disabled model entries.",
                            false,
                            "Re-enable an unused model before disabling another.",
                        ));
                    }
                    next_prefs.disabled_models.push(canonical);
                }
            }
            if let Some(ref ms) = model_selection {
                match ms {
                    ModelSelection::Automatic => {
                        next_prefs.model_selection = ModelSelection::Automatic;
                        next_prefs.selected_model = None;
                    }
                    ModelSelection::Preferred { model_id } => {
                        let valid = validate_model_id(model_id)?;
                        if is_model_disabled(
                            next_prefs.provider,
                            &valid,
                            &next_prefs.disabled_models,
                        ) {
                            return Err(AiError::new(
                                AiErrorCode::ModelIncompatible,
                                format!("Model `{valid}` is disabled in Settings > Models."),
                                false,
                                "Enable the model in Settings > Models or choose Automatic.",
                            ));
                        }
                        if !models_snapshot.is_empty()
                            && !models_snapshot
                                .iter()
                                .any(|cand| cand.id == valid && is_eligible_model(cand))
                        {
                            return Err(AiError::new(
                                AiErrorCode::ModelIncompatible,
                                format!(
                                    "Model `{valid}` is not verified as compatible in the current catalog."
                                ),
                                false,
                                "Select Automatic or a listed compatible model.",
                            ));
                        }
                        next_prefs.model_selection = ModelSelection::Preferred {
                            model_id: valid.clone(),
                        };
                        next_prefs.selected_model = Some(valid);
                    }
                }
            } else if let Some(ref model_opt) = selected_model {
                match model_opt {
                    Some(m) => {
                        let valid = validate_model_id(m)?;
                        if is_model_disabled(
                            next_prefs.provider,
                            &valid,
                            &next_prefs.disabled_models,
                        ) {
                            return Err(AiError::new(
                                AiErrorCode::ModelIncompatible,
                                format!("Model `{valid}` is disabled in Settings > Models."),
                                false,
                                "Enable the model in Settings > Models or choose Automatic.",
                            ));
                        }
                        let eligible = models_snapshot
                            .iter()
                            .any(|cand| cand.id == valid && is_eligible_model(cand));
                        if !eligible {
                            return Err(AiError::new(
                                AiErrorCode::ModelIncompatible,
                                format!(
                                    "Model `{valid}` is not verified as compatible in the current catalog."
                                ),
                                false,
                                "Select Automatic or a listed compatible model.",
                            ));
                        }
                        next_prefs.selected_model = Some(valid.clone());
                        next_prefs.model_selection = ModelSelection::Preferred { model_id: valid };
                    }
                    None => {
                        next_prefs.selected_model = None;
                        next_prefs.model_selection = ModelSelection::Automatic;
                    }
                }
            }
            if let Some(bs) = budget_selection {
                match bs {
                    BudgetSelection::Automatic => {
                        next_prefs.budget_selection = BudgetSelection::Automatic;
                    }
                    BudgetSelection::Manual {
                        input_token_budget: inp,
                        output_token_budget: out,
                    } => {
                        if inp < 512 || out < 128 {
                            return Err(AiError::new(
                                AiErrorCode::RequestTooLarge,
                                "Manual budgets must be at least 512 input and 128 output tokens.",
                                false,
                                "Use Automatic budget or choose valid manual limits.",
                            ));
                        }
                        next_prefs.budget_selection = BudgetSelection::Manual {
                            input_token_budget: inp,
                            output_token_budget: out,
                        };
                        next_prefs.input_token_budget = inp;
                        next_prefs.output_token_budget = out;
                    }
                }
            } else {
                if let Some(inp) = input_token_budget {
                    if inp == 0 {
                        return Err(AiError::new(
                            AiErrorCode::RequestTooLarge,
                            "Input token budget must be positive.",
                            false,
                            "Choose a budget between 512 and 32000 tokens.",
                        ));
                    }
                    next_prefs.input_token_budget = inp;
                    next_prefs.budget_selection = BudgetSelection::Manual {
                        input_token_budget: inp,
                        output_token_budget: next_prefs.output_token_budget,
                    };
                }
                if let Some(out) = output_token_budget {
                    if out == 0 {
                        return Err(AiError::new(
                            AiErrorCode::RequestTooLarge,
                            "Output token budget must be positive.",
                            false,
                            "Choose a budget between 128 and 16384 tokens.",
                        ));
                    }
                    next_prefs.output_token_budget = out;
                    next_prefs.budget_selection = BudgetSelection::Manual {
                        input_token_budget: next_prefs.input_token_budget,
                        output_token_budget: out,
                    };
                }
            }
            if let Some(ref tp) = transmission_policy {
                match tp {
                    TransmissionPolicy::SendOnRequestedAction { repo_id } => {
                        if repo_id.trim().is_empty() {
                            return Err(AiError::new(
                                AiErrorCode::InvalidPreparation,
                                "Automatic transmission policy requires a valid repository ID.",
                                false,
                                "Keep review before sending enabled.",
                            ));
                        }
                        let trimmed = repo_id.trim().to_string();
                        if !next_prefs.approved_auto_send_repos.contains(&trimmed) {
                            next_prefs.approved_auto_send_repos.push(trimmed);
                        }
                    }
                    TransmissionPolicy::ReviewEachRequest => {
                        if let TransmissionPolicy::SendOnRequestedAction { ref repo_id } =
                            next_prefs.transmission_policy
                        {
                            next_prefs.approved_auto_send_repos.retain(|r| r != repo_id);
                        }
                    }
                }
                next_prefs.transmission_policy = tp.clone();
            }
            if let Some(max_req) = max_requests_per_session {
                if max_req == 0 {
                    return Err(AiError::new(
                        AiErrorCode::BudgetExceeded,
                        "Max requests per session must be at least 1.",
                        false,
                        "Choose a value between 1 and 50.",
                    ));
                }
                next_prefs.max_requests_per_session = max_req;
            }
            if let Some(ce) = cache_enabled {
                next_prefs.cache_enabled = ce;
            }
            Ok(())
        })?;
        inner.prefs = next_prefs.clone();

        let policy_changed = next_prefs.enabled != prev_prefs.enabled
            || next_prefs.disabled_models != prev_prefs.disabled_models
            || next_prefs.transmission_policy != prev_prefs.transmission_policy
            || next_prefs.approved_auto_send_repos != prev_prefs.approved_auto_send_repos
            || next_prefs.model_selection != prev_prefs.model_selection
            || next_prefs.budget_selection != prev_prefs.budget_selection;

        if policy_changed {
            inner.policy_generation = inner.policy_generation.wrapping_add(1);
            inner.config_generation = inner.config_generation.wrapping_add(1);
            inner.preparations.clear();
        }
        if (!next_prefs.enabled && prev_prefs.enabled)
            || next_prefs.disabled_models != prev_prefs.disabled_models
            || next_prefs.transmission_policy != prev_prefs.transmission_policy
        {
            inner.cache_epoch = inner.cache_epoch.wrapping_add(1);
            inner.cache.clear();
            for active in inner.active_requests.values() {
                let _ = active.cancel_tx.send(true);
            }
        }
        if next_prefs.commit_grouping_enabled != prev_prefs.commit_grouping_enabled {
            inner.commit_grouping_generation = inner.commit_grouping_generation.wrapping_add(1);
            inner
                .preparations
                .retain(|_, p| p.task_kind != AiTaskKind::CommitGrouping);
            inner
                .cache
                .retain(|c| c.key.task_kind != AiTaskKind::CommitGrouping);
            if !next_prefs.commit_grouping_enabled {
                for active in inner.active_requests.values() {
                    if active.task_kind == AiTaskKind::CommitGrouping {
                        let _ = active.cancel_tx.send(true);
                    }
                }
            }
        }
        if next_prefs.auto_summaries_enabled != prev_prefs.auto_summaries_enabled
            || next_prefs.approved_auto_summary_repos != prev_prefs.approved_auto_summary_repos
            || (!next_prefs.enabled && prev_prefs.enabled)
        {
            inner.auto_summary_generation = inner.auto_summary_generation.wrapping_add(1);
            inner
                .preparations
                .retain(|_, p| p.trigger_mode != AiTriggerMode::AutomaticSummary);
            let revoked_auto = !next_prefs.enabled
                || !next_prefs.auto_summaries_enabled
                || prev_prefs
                    .approved_auto_summary_repos
                    .iter()
                    .any(|r| !next_prefs.approved_auto_summary_repos.contains(r));
            if revoked_auto {
                inner.cache.retain(|c| !c.generated_by_auto);
                for active in inner.active_requests.values() {
                    if active.trigger_mode == AiTriggerMode::AutomaticSummary {
                        let _ = active.cancel_tx.send(true);
                    }
                }
            }
        }

        Ok(self.build_settings_response(&inner))
    }

    pub async fn set_credential(
        &self,
        raw_key: String,
        persistence: CredentialPersistenceMode,
    ) -> Result<AiSettingsResponse, AiError> {
        let secret = SecretString::new(raw_key)?;
        let _vault_guard = self.vault_op_lock.lock().await;

        match persistence {
            CredentialPersistenceMode::Native => {
                let store = self.credential_store.clone();
                let secret_clone = secret.clone();
                let store_res = tokio::task::spawn_blocking(move || store.set_key(&secret_clone))
                    .await
                    .map_err(|_| {
                        AiError::new(
                            AiErrorCode::CredentialStoreUnavailable,
                            "Credential store worker failed.",
                            false,
                            "Retry or use session-only storage.",
                        )
                    })?;

                if let Err(err) = store_res {
                    let msg = match err {
                        CredentialStoreError::UnavailableOrLocked(m) => m,
                        _ => "Native OS credential store could not save the key.".to_string(),
                    };
                    let mut inner = self.inner.lock().unwrap();
                    if inner.credential_source == CredentialSourceKind::None {
                        inner.credential_state = CredentialState::UnavailableOrLocked;
                    }
                    return Err(AiError::new(
                        AiErrorCode::CredentialStoreUnavailable,
                        msg,
                        false,
                        "Unlock your OS credential store or choose Session-Only storage.",
                    ));
                }

                let mut inner = self.inner.lock().unwrap();
                inner.session_key = None;
                inner.credential_state = CredentialState::Stored;
                inner.credential_source = CredentialSourceKind::NativeVault;
                let _ = self.prefs_store.update(&mut inner.prefs, |p| {
                    p.has_stored_credential_hint = true;
                    Ok(())
                });
                Self::invalidate_for_credential_change(&mut inner);
                Ok(self.build_settings_response(&inner))
            }
            CredentialPersistenceMode::Session => {
                let mut inner = self.inner.lock().unwrap();
                inner.session_key = Some(secret);
                inner.credential_state = CredentialState::SessionOnly;
                inner.credential_source = CredentialSourceKind::SessionOnly;
                Self::invalidate_for_credential_change(&mut inner);
                Ok(self.build_settings_response(&inner))
            }
        }
    }

    pub async fn delete_credential(&self) -> Result<AiSettingsResponse, AiError> {
        let _vault_guard = self.vault_op_lock.lock().await;

        let had_native = {
            let inner = self.inner.lock().unwrap();
            inner.credential_source == CredentialSourceKind::NativeVault
                || inner.prefs.has_stored_credential_hint
        };

        if had_native {
            let store = self.credential_store.clone();
            let del_res = tokio::task::spawn_blocking(move || store.delete_key())
                .await
                .map_err(|_| {
                    AiError::new(
                        AiErrorCode::CredentialStoreUnavailable,
                        "Credential store worker failed while deleting key.",
                        false,
                        "Retry deleting the key.",
                    )
                })?;

            if let Err(err) = del_res {
                let mut inner = self.inner.lock().unwrap();
                inner.session_key = None;
                inner.prefs.enabled = false;
                Self::invalidate_for_credential_change(&mut inner);
                let msg = match err {
                    CredentialStoreError::UnavailableOrLocked(m) => m,
                    _ => "Failed to delete credential from OS store.".to_string(),
                };
                return Err(AiError::new(
                    AiErrorCode::CredentialStoreUnavailable,
                    msg,
                    false,
                    "AI has been disabled; unlock your OS vault and retry key removal.",
                ));
            }
        }

        let mut inner = self.inner.lock().unwrap();
        inner.session_key = None;
        inner.credential_state = CredentialState::Unconfigured;
        inner.credential_source = CredentialSourceKind::None;
        let _ = self.prefs_store.update(&mut inner.prefs, |p| {
            p.has_stored_credential_hint = false;
            Ok(())
        });
        Self::invalidate_for_credential_change(&mut inner);
        Ok(self.build_settings_response(&inner))
    }

    /// Coalesced metadata-only catalog readiness check.
    /// Does not consume generation `outbound_attempts` and sends zero repository data.
    pub async fn ensure_eligible_catalog(&self) -> Result<(), AiError> {
        {
            let mut inner = self.inner.lock().unwrap();
            prune_expired(&mut inner);
            self.sync_and_require_enabled(&mut inner)?;
            if inner.credential_state == CredentialState::Unconfigured {
                return Err(AiError::new(
                    AiErrorCode::Unconfigured,
                    "No Gemini API key is configured.",
                    false,
                    "Add your Gemini Developer API key in AI Settings.",
                ));
            }
            if !inner.models.is_empty() && inner.models_cached_at_unix.is_some() {
                return Ok(());
            }
        }

        let _refresh_guard = self.refresh_lock.lock().await;
        {
            let mut inner = self.inner.lock().unwrap();
            prune_expired(&mut inner);
            self.sync_and_require_enabled(&mut inner)?;
            if !inner.models.is_empty() && inner.models_cached_at_unix.is_some() {
                return Ok(());
            }
            if inner.metadata_refresh_count >= 60 {
                return Err(AiError::new(
                    AiErrorCode::BudgetExceeded,
                    "Session metadata refresh limit reached.",
                    false,
                    "Restart PreBase to refresh the model catalog again.",
                ));
            }
            if let Some(last_err) = inner.last_metadata_error_at {
                if last_err.elapsed() < Duration::from_secs(3) {
                    return Err(AiError::new(
                        AiErrorCode::UpstreamUnavailable,
                        "Recent model catalog refresh failed; waiting briefly before retrying.",
                        true,
                        "Retry in a few seconds or use Refresh Models in AI Settings.",
                    ));
                }
            }
        }

        self.refresh_catalog_internal(false).await.map(|_| ())
    }

    pub async fn test_connection_and_refresh_models(&self) -> Result<AiSettingsResponse, AiError> {
        {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_enabled(&mut inner)?;
        }
        let _refresh_guard = self.refresh_lock.lock().await;
        self.refresh_catalog_internal(true).await
    }

    async fn refresh_catalog_internal(
        &self,
        is_manual_refresh: bool,
    ) -> Result<AiSettingsResponse, AiError> {
        {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_enabled(&mut inner)?;
        }
        let (key, gen_at_start) = self.resolve_active_key().await?;
        let fp_at_start = key_ephemeral_fingerprint(&self.process_nonce, &key);

        {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_enabled(&mut inner)?;
            if inner.metadata_refresh_count >= 60 {
                return Err(AiError::new(
                    AiErrorCode::BudgetExceeded,
                    "Session metadata refresh limit reached.",
                    false,
                    "Restart PreBase to refresh the model catalog.",
                ));
            }
            inner.metadata_refresh_count += 1;
        }

        let res = self.transport.list_models(&key).await;

        let mut inner = self.inner.lock().unwrap();
        self.sync_and_require_enabled(&mut inner)?;
        if inner.config_generation != gen_at_start {
            return Err(AiError::new(
                AiErrorCode::ConfigurationChanged,
                "AI credentials or settings changed during model refresh.",
                false,
                "Retry testing connection.",
            ));
        }
        // Verify credential fingerprint wasn't mutated externally during await
        if matches!(inner.credential_source, CredentialSourceKind::SessionOnly) {
            let current_fp = inner
                .session_key
                .as_ref()
                .map(|k| key_ephemeral_fingerprint(&self.process_nonce, k));
            if current_fp != Some(fp_at_start) {
                return Err(AiError::new(
                    AiErrorCode::ConfigurationChanged,
                    "Session key changed during model refresh.",
                    false,
                    "Retry testing connection.",
                ));
            }
        }

        match res {
            Ok(catalog) => {
                let mut eligible_models: Vec<ModelMetadata> = catalog
                    .models
                    .into_iter()
                    .filter(is_eligible_model)
                    .collect();
                eligible_models.sort_by(|a, b| a.id.cmp(&b.id));
                eligible_models.dedup_by(|a, b| a.id == b.id);
                for m in eligible_models.iter_mut() {
                    m.disabled = is_model_disabled(
                        inner.prefs.provider,
                        &m.id,
                        &inner.prefs.disabled_models,
                    );
                }
                mark_recommended_model(&mut eligible_models);

                inner.catalog_epoch = inner.catalog_epoch.wrapping_add(1);
                inner.models = eligible_models;
                inner.models_cached_at_unix = Some(now_unix());
                inner.models_partial = catalog.partial;
                inner.last_metadata_error_at = None;
                inner.connection_status = ConnectionStatus::MetadataVerified;

                let mut reconciled_note: Option<String> = None;
                let saved_candidate = match &inner.prefs.model_selection {
                    ModelSelection::Preferred { model_id } => Some(model_id.clone()),
                    ModelSelection::Automatic => inner.prefs.selected_model.clone(),
                };
                if let Some(saved_id) = saved_candidate {
                    if !inner
                        .models
                        .iter()
                        .any(|m| m.id == saved_id && !m.disabled && !m.is_deprecated)
                    {
                        if !catalog.partial {
                            let _ = self.prefs_store.update(&mut inner.prefs, |p| {
                                p.selected_model = None;
                                p.model_selection = ModelSelection::Automatic;
                                Ok(())
                            });
                            inner.preparations.clear();
                            reconciled_note = Some(format!(
                                " Previously selected model `{saved_id}` is unsupported, disabled, or retired in the refreshed catalog."
                            ));
                        } else {
                            reconciled_note = Some(format!(
                                " Saved model `{saved_id}` was not seen in this partial catalog."
                            ));
                        }
                    }
                }
                let _ = is_manual_refresh;

                inner.last_connection_message = Some(if inner.models.is_empty() {
                    "No supported text analysis models were found for this key.".to_string()
                } else {
                    format!(
                        "Ready · {} compatible models available{}; generation quota is checked on explicit request.{}",
                        inner.models.len(),
                        if catalog.partial { " (partial catalog)" } else { "" },
                        reconciled_note.unwrap_or_default()
                    )
                });
                Ok(self.build_settings_response(&inner))
            }
            Err(err) => {
                inner.last_metadata_error_at = Some(Instant::now());
                inner.connection_status = ConnectionStatus::Failed;
                inner.last_connection_message = Some(err.message.clone());
                Err(err)
            }
        }
    }

    pub async fn prepare_diagnostic(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        context: AiContextSelector,
        target_file: Option<String>,
        mode: DiagnosticMode,
    ) -> Result<PreparedRequestPreview, AiError> {
        self.prepare_task(
            app_state,
            client_id,
            AiPrepareTaskRequest::Diagnostic {
                context,
                target_file,
                mode,
            },
        )
        .await
    }

    pub async fn prepare_task(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        req: AiPrepareTaskRequest,
    ) -> Result<PreparedRequestPreview, AiError> {
        self.prepare_task_with_options(app_state, client_id, req, None)
            .await
    }

    pub async fn prepare_task_with_options(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        req: AiPrepareTaskRequest,
        execution_options: Option<ExecutionOptions>,
    ) -> Result<PreparedRequestPreview, AiError> {
        self.prepare_task_with_options_and_trigger(
            app_state,
            client_id,
            req,
            execution_options,
            AiTriggerMode::Manual,
        )
        .await
    }

    pub async fn prepare_task_with_options_and_trigger(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        req: AiPrepareTaskRequest,
        execution_options: Option<ExecutionOptions>,
        trigger_mode: AiTriggerMode,
    ) -> Result<PreparedRequestPreview, AiError> {
        let prep_start = Instant::now();
        let mut catalog_ms: u128 = 0;
        let task_kind = req.task_kind();
        let requested_effort = execution_options
            .as_ref()
            .and_then(|o| o.reasoning_effort)
            .unwrap_or(ReasoningEffort::Automatic);
        let requested_selection = if task_kind == AiTaskKind::RepositoryChat {
            execution_options
                .as_ref()
                .and_then(|o| o.model_selection.clone())
        } else {
            None
        };
        let normalized_chat_selection = match requested_selection {
            Some(ModelSelection::Preferred { model_id }) => {
                let canonical = canonical_model_policy_key(AiProviderId::Gemini, &model_id)
                    .ok_or_else(|| {
                        AiError::new(
                            AiErrorCode::ModelIncompatible,
                            format!("Invalid model identifier `{model_id}`."),
                            false,
                            "Choose Automatic or a valid Gemini model ID.",
                        )
                    })?;
                let bare = canonical
                    .split_once(':')
                    .map(|(_, id)| id.to_string())
                    .or_else(|| normalize_bare_model_id(&model_id))
                    .ok_or_else(|| {
                        AiError::new(
                            AiErrorCode::ModelIncompatible,
                            format!("Invalid model identifier `{model_id}`."),
                            false,
                            "Choose Automatic or a valid Gemini model ID.",
                        )
                    })?;
                Some((ModelSelection::Preferred { model_id: bare }, true))
            }
            Some(ModelSelection::Automatic) => Some((ModelSelection::Automatic, false)),
            None => None,
        };
        {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_task_enabled_with_trigger(&mut inner, task_kind, trigger_mode)?;
            if trigger_mode == AiTriggerMode::AutomaticSummary
                && inner
                    .active_requests
                    .values()
                    .any(|r| r.trigger_mode == AiTriggerMode::AutomaticSummary)
            {
                return Err(AiError::new(
                    AiErrorCode::Busy,
                    "Another automatic summary is already running.",
                    true,
                    "Wait for the active automatic summary to finish or trigger manually.",
                ));
            }
        }
        if !req.is_synthetic() {
            {
                let inner = self.inner.lock().unwrap();
                if inner.credential_state == CredentialState::Unconfigured {
                    return Err(AiError::new(
                        AiErrorCode::Unconfigured,
                        "No Gemini API key is configured.",
                        false,
                        "Add your Gemini Developer API key in AI Settings.",
                    ));
                }
            }
            let cat_start = Instant::now();
            self.ensure_eligible_catalog().await?;
            catalog_ms = cat_start.elapsed().as_millis();
        }
        let (
            selected_model_meta,
            selection_mode,
            selection_reason,
            model_id,
            model_version,
            is_alias,
            catalog_epoch,
            budget_selection,
            transmission_policy_at_prep,
            input_budget,
            output_budget,
            config_gen,
            policy_gen,
            grouping_gen,
            auto_summary_gen,
        ) = {
            let mut inner = self.inner.lock().unwrap();
            prune_expired(&mut inner);
            self.sync_and_require_task_enabled_with_trigger(&mut inner, task_kind, trigger_mode)?;
            if inner.credential_state == CredentialState::Unconfigured {
                return Err(AiError::new(
                    AiErrorCode::Unconfigured,
                    "No Gemini API key is configured.",
                    false,
                    "Add your Gemini Developer API key in AI Settings.",
                ));
            }
            let (effective_selection, strict_explicit) =
                match (&normalized_chat_selection, task_kind) {
                    (Some((sel, strict)), AiTaskKind::RepositoryChat) => (sel.clone(), *strict),
                    _ => (inner.prefs.model_selection.clone(), false),
                };
            let (selected_model_meta, selection_mode, selection_reason) =
                select_model_for_task_with_policy(
                    task_kind,
                    &effective_selection,
                    &inner.models,
                    &inner.prefs.disabled_models,
                    strict_explicit,
                )?;
            let model_id = selected_model_meta.id.clone();
            let model_version = selected_model_meta.version.clone();
            let is_alias = selected_model_meta.is_alias;
            let (input_budget, output_budget) = match &inner.prefs.budget_selection {
                BudgetSelection::Automatic => {
                    (HARD_MAX_INPUT_TOKENS, inner.prefs.output_token_budget)
                }
                BudgetSelection::Manual {
                    input_token_budget,
                    output_token_budget,
                } => (*input_token_budget, *output_token_budget),
            };
            (
                selected_model_meta,
                selection_mode,
                selection_reason,
                model_id,
                model_version,
                is_alias,
                inner.catalog_epoch,
                inner.prefs.budget_selection.clone(),
                inner.prefs.transmission_policy.clone(),
                input_budget,
                output_budget,
                inner.config_generation,
                inner.policy_generation,
                inner.commit_grouping_generation,
                inner.auto_summary_generation,
            )
        };

        // Resolve active key (both native vault and session-only) for exact-key canary screening
        // and preparation fingerprint binding (zero network calls).
        let (resolved_key, key_fingerprint): (Option<SecretString>, Option<[u8; 32]>) =
            if req.is_synthetic() {
                (None, None)
            } else {
                let (key, key_gen) = self.resolve_active_key().await?;
                if key_gen != config_gen {
                    return Err(AiError::new(
                        AiErrorCode::ConfigurationChanged,
                        "AI settings changed during preparation.",
                        false,
                        "Prepare again.",
                    ));
                }
                let fp = key_ephemeral_fingerprint(&self.process_nonce, &key);
                (Some(key), Some(fp))
            };
        let canary = resolved_key.as_ref().map(|k| k.expose());

        let mut bundle = match req {
            AiPrepareTaskRequest::Diagnostic {
                context,
                target_file,
                mode,
            } => {
                prepare_diagnostic_bundle(
                    app_state,
                    &context,
                    target_file.as_deref(),
                    mode,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::RepositoryOverview { context } => {
                prepare_repository_overview_bundle(
                    app_state,
                    &context,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::FileOverview {
                context,
                target_file,
            } => {
                prepare_file_overview_bundle(
                    app_state,
                    &context,
                    &target_file,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::AnalysisIssueAdvice { context, issue } => {
                prepare_analysis_issue_advice_bundle(
                    app_state,
                    &context,
                    &issue,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::ArchitecturalAreaOverview { context, area } => {
                prepare_area_overview_bundle(
                    app_state,
                    &context,
                    &area,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::BranchComparisonSummary {
                base_commit,
                target_commit,
                mode,
                selected_merge_base,
            } => {
                prepare_branch_comparison_bundle(
                    app_state,
                    &base_commit,
                    &target_commit,
                    mode,
                    selected_merge_base.as_deref(),
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::CommitComparisonSummary {
                commit_hash,
                parent_index,
            } => {
                prepare_commit_comparison_bundle(
                    app_state,
                    &commit_hash,
                    parent_index,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::RelationshipOverview {
                context,
                source_file,
                target_file,
                include_type_only,
            } => {
                prepare_relationship_overview_bundle(
                    app_state,
                    &context,
                    &source_file,
                    &target_file,
                    include_type_only,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::MultiBranchOverview {
                reference_commit,
                reference_label,
                candidates,
                semantics,
            } => {
                prepare_multi_branch_bundle(
                    app_state,
                    crate::architecture::MultiBranchCompareRequest {
                        reference_commit,
                        reference_label,
                        candidates,
                        mode: semantics,
                    },
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::RepositoryChat {
                context,
                question,
                attached_paths,
                context_references,
                history,
            } => {
                if matches!(context, AiContextSelector::CommitHistoryScope { .. }) {
                    let inner = self.inner.lock().unwrap();
                    if !inner.prefs.commit_grouping_enabled {
                        return Err(AiError::new(
                            AiErrorCode::Disabled,
                            "AI commit grouping is disabled in Settings.",
                            false,
                            "Enable AI commit grouping in Settings to ask about commit theme groups.",
                        ));
                    }
                }
                prepare_repository_chat_bundle(
                    app_state,
                    context,
                    question,
                    attached_paths,
                    context_references,
                    history,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
            AiPrepareTaskRequest::CommitGrouping {
                scope_kind,
                anchor_commit,
                base_commit,
                target_commit,
                file_filter,
                commit_ids,
            } => {
                prepare_commit_grouping_bundle(
                    app_state,
                    scope_kind,
                    anchor_commit,
                    base_commit,
                    target_commit,
                    file_filter,
                    commit_ids,
                    input_budget,
                    output_budget,
                    canary,
                )
                .await?
            }
        };

        let planned = plan_execution_for_model_with_effort(
            task_kind,
            &selected_model_meta,
            selection_mode,
            selection_reason,
            &budget_selection,
            bundle.manifest.estimated_input_tokens,
            requested_effort,
        )?;
        bundle.manifest.max_output_tokens = planned.output_allowance;

        let plan_summary = AiExecutionPlanSummary {
            selection_mode: planned.selection_mode.clone(),
            selection_reason: planned.selection_reason.clone(),
            budget_mode: planned.budget_mode.clone(),
            planned_output_tokens: planned.output_allowance,
            thinking_config: planned.thinking_label.clone(),
            attempts_used: 1,
            requested_effort: Some(planned.requested_effort),
            resolved_effort: planned.resolved_effort,
        };

        let bound_payload_digest = {
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update(bundle.payload_digest.as_bytes());
            hasher.update(b"|");
            hasher.update(model_id.as_bytes());
            hasher.update(b"|");
            hasher.update(planned.requested_effort.as_str().as_bytes());
            hasher.update(b"|");
            if let Some(ref tl) = planned.thinking_label {
                hasher.update(tl.as_bytes());
            }
            format!("{:x}", hasher.finalize())
        };

        // Defense-in-depth check on final serialized outbound body before offering preview
        if let Some(canary_str) = canary {
            let gen_check = GeminiGenerateInput {
                task_kind,
                model_id: model_id.clone(),
                mode: bundle.manifest.mode,
                context_note: Some(bundle.manifest.context_label.clone()),
                items: bundle.items.clone(),
                max_output_tokens: planned.output_allowance,
                estimated_input_tokens: bundle.manifest.estimated_input_tokens,
                allowed_evidence_ids: bundle.allowed_evidence_ids.clone(),
                thinking_level: planned.thinking_level.clone(),
                thinking_budget: planned.thinking_budget,
            };
            if let Ok(bytes) = build_generate_request_body(&gen_check) {
                if String::from_utf8_lossy(&bytes).contains(canary_str) {
                    return Err(AiError::new(
                        AiErrorCode::NoEligibleEvidence,
                        "Prepared payload withheld because active API key pattern appeared in serialized content.",
                        false,
                        "Remove the key from repository files or use synthetic mode.",
                    ));
                }
            }
        }

        let prep_id = random_token_id("prep");
        let preview = PreparedRequestPreview {
            preparation_id: prep_id.clone(),
            payload_digest: bound_payload_digest.clone(),
            provider: AiProviderId::Gemini,
            destination: "https://generativelanguage.googleapis.com/v1beta".to_string(),
            model_id: model_id.clone(),
            task_kind,
            schema_version: task_kind.schema_version().to_string(),
            config_generation: config_gen,
            expires_in_secs: PREPARATION_TTL.as_secs(),
            manifest: bundle.manifest.clone(),
            items: bundle.items.clone(),
            privacy_notice: "Only the items shown below will be transmitted to Google Gemini Developer API under your own API key and Google project terms. Unpaid tiers may be used by Google for product improvement.".to_string(),
            execution_plan: Some(plan_summary.clone()),
            trigger_mode,
        };

        let mut inner = self.inner.lock().unwrap();
        self.sync_and_require_task_enabled_with_trigger(&mut inner, task_kind, trigger_mode)?;
        if inner.config_generation != config_gen
            || inner.policy_generation != policy_gen
            || (task_kind == AiTaskKind::CommitGrouping
                && inner.commit_grouping_generation != grouping_gen)
            || (trigger_mode == AiTriggerMode::AutomaticSummary
                && inner.auto_summary_generation != auto_summary_gen)
        {
            return Err(AiError::new(
                AiErrorCode::ConfigurationChanged,
                "AI settings changed during preparation.",
                false,
                "Prepare again.",
            ));
        }
        if inner.preparations.len() >= MAX_PREPARED_REQUESTS {
            if let Some(oldest_key) = inner
                .preparations
                .iter()
                .min_by_key(|(_, p)| p.created_at)
                .map(|(k, _)| k.clone())
            {
                inner.preparations.remove(&oldest_key);
            }
        }
        inner.preparations.insert(
            prep_id.clone(),
            StoredPreparation {
                client_id: client_id.to_string(),
                repo_id: app_state.repo_id.clone(),
                task_kind,
                trigger_mode,
                config_generation: config_gen,
                policy_generation: policy_gen,
                commit_grouping_generation: grouping_gen,
                auto_summary_generation: auto_summary_gen,
                key_fingerprint,
                model_id,
                model_version,
                is_alias,
                supports_function_calling: selected_model_meta.supports_function_calling(),
                catalog_epoch,
                planned,
                plan_summary,
                transmission_policy_at_prep,
                bundle,
                payload_digest: bound_payload_digest,
                created_at: Instant::now(),
            },
        );

        let prep_ms = prep_start.elapsed().as_millis();
        tracing::debug!(
            preparation_id = %preview.preparation_id,
            task_kind = ?task_kind,
            catalog_ms,
            prep_ms,
            "AI preparation completed"
        );
        Ok(preview)
    }

    pub fn set_repo_auto_send(&self, repo_id: &str, approved: bool) -> Result<(), AiError> {
        let trimmed = repo_id.trim();
        if trimmed.is_empty() || trimmed.len() > 256 {
            return Ok(());
        }
        let mut inner = self.inner.lock().unwrap();
        self.prefs_store.update(&mut inner.prefs, |next_prefs| {
            if approved {
                if !next_prefs
                    .approved_auto_send_repos
                    .iter()
                    .any(|r| r == trimmed)
                {
                    next_prefs
                        .approved_auto_send_repos
                        .push(trimmed.to_string());
                }
            } else {
                next_prefs.approved_auto_send_repos.retain(|r| r != trimmed);
                if matches!(
                    &next_prefs.transmission_policy,
                    TransmissionPolicy::SendOnRequestedAction { repo_id: r } if r == trimmed
                ) {
                    next_prefs.transmission_policy = TransmissionPolicy::ReviewEachRequest;
                }
            }
            Ok(())
        })?;
        Ok(())
    }

    pub async fn execute_preparation(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        preparation_id: &str,
        payload_digest: &str,
        consent_confirmed: bool,
        force_regenerate: bool,
    ) -> Result<AiRequestResult, AiError> {
        self.execute_preparation_with_remember(
            app_state,
            client_id,
            preparation_id,
            payload_digest,
            consent_confirmed,
            force_regenerate,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn execute_preparation_with_remember(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        preparation_id: &str,
        payload_digest: &str,
        consent_confirmed: bool,
        force_regenerate: bool,
        remember_for_repo: bool,
    ) -> Result<AiRequestResult, AiError> {
        self.execute_preparation_core(
            app_state,
            client_id,
            preparation_id,
            payload_digest,
            consent_confirmed,
            force_regenerate,
            remember_for_repo,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn execute_preparation_streaming(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        preparation_id: &str,
        payload_digest: &str,
        consent_confirmed: bool,
        force_regenerate: bool,
        remember_for_repo: bool,
        event_tx: tokio::sync::mpsc::Sender<AiOperationEvent>,
    ) {
        let _ = self
            .execute_preparation_core(
                app_state,
                client_id,
                preparation_id,
                payload_digest,
                consent_confirmed,
                force_regenerate,
                remember_for_repo,
                Some(event_tx),
            )
            .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_preparation_core(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        preparation_id: &str,
        payload_digest: &str,
        consent_confirmed: bool,
        force_regenerate: bool,
        remember_for_repo: bool,
        event_tx: Option<tokio::sync::mpsc::Sender<AiOperationEvent>>,
    ) -> Result<AiRequestResult, AiError> {
        let request_id = random_token_id("req");
        let mut emitter = AiEventEmitter::new(request_id.clone(), event_tx);
        emitter.emit(
            AiOperationEventKind::OperationStarted,
            Some("init"),
            "Starting AI execution",
            None,
            None,
        );
        let res = self
            .execute_preparation_inner(
                app_state,
                client_id,
                preparation_id,
                payload_digest,
                consent_confirmed,
                force_regenerate,
                remember_for_repo,
                request_id,
                &mut emitter,
            )
            .await;
        match &res {
            Ok(out) => emitter.emit_terminal_result(out.clone()).await,
            Err(err) => emitter.emit_terminal_error(err.clone()).await,
        }
        res
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_preparation_inner(
        &self,
        app_state: &Arc<AppState>,
        client_id: &str,
        preparation_id: &str,
        payload_digest: &str,
        consent_confirmed: bool,
        force_regenerate: bool,
        remember_for_repo: bool,
        request_id: String,
        emitter: &mut AiEventEmitter,
    ) -> Result<AiRequestResult, AiError> {
        let prep_cancel_id = preparation_id.to_string();
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        struct ActiveReqGuard<'a> {
            service: &'a AiService,
            request_id: String,
            prep_cancel_id: String,
        }
        impl Drop for ActiveReqGuard<'_> {
            fn drop(&mut self) {
                if let Ok(mut inner) = self.service.inner.lock() {
                    inner.active_requests.remove(&self.request_id);
                    inner.active_requests.remove(&self.prep_cancel_id);
                }
            }
        }
        // Validate owner, repo, policy, generation, and digest BEFORE removing preparation_id
        // so an invalid caller cannot consume another client's valid preparation.
        let (prep, cache_enabled, cache_epoch_at_start, maybe_cached) = {
            let mut inner = self.inner.lock().unwrap();
            prune_expired(&mut inner);
            self.sync_and_require_enabled(&mut inner)?;

            {
                let peek = inner.preparations.get(preparation_id).ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::InvalidPreparation,
                        "Prepared request not found, expired, or already consumed.",
                        false,
                        "Prepare a new preview.",
                    )
                })?;

                if peek.task_kind == AiTaskKind::CommitGrouping
                    && !inner.prefs.commit_grouping_enabled
                {
                    return Err(AiError::new(
                        AiErrorCode::Disabled,
                        "Optional AI commit grouping is disabled.",
                        false,
                        "Enable AI commit grouping in Settings > AI to analyze commit themes.",
                    ));
                }
                if peek.trigger_mode == AiTriggerMode::AutomaticSummary {
                    if !peek.task_kind.is_summary_task() {
                        return Err(AiError::new(
                            AiErrorCode::InvalidPreparation,
                            "Automatic summary trigger is restricted to supported summary tasks.",
                            false,
                            "Prepare a manual request instead.",
                        ));
                    }
                    if !inner.prefs.auto_summaries_enabled {
                        return Err(AiError::new(
                            AiErrorCode::Disabled,
                            "Automatic summary generation is disabled.",
                            false,
                            "Enable Automatically generate summaries in Settings > AI & privacy.",
                        ));
                    }
                    if inner
                        .active_requests
                        .values()
                        .any(|r| r.trigger_mode == AiTriggerMode::AutomaticSummary)
                    {
                        return Err(AiError::new(
                            AiErrorCode::Busy,
                            "Another automatic summary is already running.",
                            true,
                            "Wait for the active automatic summary to finish or trigger manually.",
                        ));
                    }
                }

                if peek.client_id != client_id || peek.repo_id != app_state.repo_id {
                    return Err(AiError::new(
                        AiErrorCode::InvalidPreparation,
                        "Prepared request does not belong to this client or repository.",
                        false,
                        "Prepare a new preview in this tab.",
                    ));
                }
                if peek.config_generation != inner.config_generation
                    || peek.policy_generation != inner.policy_generation
                    || (peek.task_kind == AiTaskKind::CommitGrouping
                        && peek.commit_grouping_generation != inner.commit_grouping_generation)
                    || (peek.trigger_mode == AiTriggerMode::AutomaticSummary
                        && peek.auto_summary_generation != inner.auto_summary_generation)
                {
                    return Err(AiError::new(
                        AiErrorCode::ConfigurationChanged,
                        "AI credentials, model, or settings changed after preparation.",
                        false,
                        "Prepare a fresh preview under the current settings.",
                    ));
                }
                let policy_allows_auto = match peek.trigger_mode {
                    AiTriggerMode::Manual => {
                        inner.prefs.allows_auto_send_for(&app_state.repo_id)
                            && peek.transmission_policy_at_prep == inner.prefs.transmission_policy
                    }
                    AiTriggerMode::AutomaticSummary => {
                        inner.prefs.allows_auto_summary_for(&app_state.repo_id)
                    }
                };
                if !consent_confirmed && !policy_allows_auto {
                    return Err(AiError::new(
                        AiErrorCode::ConsentRequired,
                        if peek.trigger_mode == AiTriggerMode::AutomaticSummary {
                            "Repository consent for automatic summaries is required before sending to Gemini."
                        } else {
                            "Explicit transmission consent is required before sending to Gemini."
                        },
                        false,
                        "Review the prepared manifest and confirm transmission.",
                    ));
                }
                if peek.payload_digest != payload_digest
                    && peek.bundle.payload_digest != payload_digest
                {
                    return Err(AiError::new(
                        AiErrorCode::InvalidPreparation,
                        "Prepared payload digest mismatch.",
                        false,
                        "Prepare a fresh preview.",
                    ));
                }
                if is_model_disabled(
                    inner.prefs.provider,
                    &peek.model_id,
                    &inner.prefs.disabled_models,
                ) {
                    return Err(AiError::new(
                        AiErrorCode::ModelIncompatible,
                        format!(
                            "Model `{}` was disabled in Settings > Models.",
                            peek.model_id
                        ),
                        false,
                        "Enable the model or prepare a fresh preview with an enabled model.",
                    ));
                }
                if !inner
                    .models
                    .iter()
                    .any(|m| m.id == peek.model_id && is_eligible_model(m))
                {
                    return Err(AiError::new(
                        AiErrorCode::ModelIncompatible,
                        format!(
                            "Model `{}` is no longer verified as compatible in the current catalog.",
                            peek.model_id
                        ),
                        false,
                        "Open Settings > Models, refresh models, and prepare a fresh preview.",
                    ));
                }
            }

            let prep_trigger_mode = inner
                .preparations
                .get(preparation_id)
                .map(|p| p.trigger_mode)
                .unwrap_or(AiTriggerMode::Manual);
            if remember_for_repo && consent_confirmed {
                let trimmed_repo = app_state.repo_id.trim();
                if !trimmed_repo.is_empty() && trimmed_repo.len() <= 256 {
                    if prep_trigger_mode == AiTriggerMode::AutomaticSummary {
                        if !inner
                            .prefs
                            .approved_auto_summary_repos
                            .iter()
                            .any(|r| r == trimmed_repo)
                        {
                            self.prefs_store.update(&mut inner.prefs, |next_prefs| {
                                if !next_prefs
                                    .approved_auto_summary_repos
                                    .iter()
                                    .any(|r| r == trimmed_repo)
                                {
                                    next_prefs
                                        .approved_auto_summary_repos
                                        .push(trimmed_repo.to_string());
                                }
                                Ok(())
                            })?;
                        }
                    } else if !inner
                        .prefs
                        .approved_auto_send_repos
                        .iter()
                        .any(|r| r == trimmed_repo)
                    {
                        self.prefs_store.update(&mut inner.prefs, |next_prefs| {
                            if !next_prefs
                                .approved_auto_send_repos
                                .iter()
                                .any(|r| r == trimmed_repo)
                            {
                                next_prefs
                                    .approved_auto_send_repos
                                    .push(trimmed_repo.to_string());
                            }
                            Ok(())
                        })?;
                    }
                }
            }
            let prep = inner.preparations.remove(preparation_id).unwrap();
            let prep_task_kind = prep.task_kind;
            let prep_trigger = prep.trigger_mode;
            // Register cancellation atomically with consuming the preparation, before key/vault awaits.
            inner.active_requests.insert(
                request_id.clone(),
                ActiveRequestEntry {
                    client_id: client_id.to_string(),
                    task_kind: prep_task_kind,
                    trigger_mode: prep_trigger,
                    cancel_tx: cancel_tx.clone(),
                },
            );
            inner.active_requests.insert(
                prep_cancel_id.clone(),
                ActiveRequestEntry {
                    client_id: client_id.to_string(),
                    task_kind: prep_task_kind,
                    trigger_mode: prep_trigger,
                    cancel_tx,
                },
            );

            let alias_catalog_epoch = if prep.is_alias || prep.model_version.is_none() {
                Some(prep.catalog_epoch)
            } else {
                None
            };
            let cache_key = AiCacheKey {
                repo_id: prep.repo_id.clone(),
                config_generation: prep.config_generation,
                policy_generation: prep.policy_generation,
                commit_grouping_generation: prep.commit_grouping_generation,
                key_fingerprint: prep.key_fingerprint,
                model_id: prep.model_id.clone(),
                model_version: prep.model_version.clone(),
                alias_catalog_epoch,
                budget_mode: prep.plan_summary.budget_mode.clone(),
                output_allowance: prep.planned.output_allowance,
                requested_effort: prep.planned.requested_effort,
                thinking_level: prep.planned.thinking_level.clone(),
                thinking_budget: prep.planned.thinking_budget,
                thinking_label: prep.planned.thinking_label.clone(),
                task_kind: prep.task_kind,
                schema_version: prep.task_kind.schema_version(),
                prompt_version: prep.task_kind.prompt_version(),
                payload_digest: prep.payload_digest.clone(),
            };

            let maybe_cached = if !force_regenerate && inner.prefs.cache_enabled {
                lookup_cache(&mut inner.cache, &cache_key)
            } else {
                None
            };

            (
                prep,
                inner.prefs.cache_enabled,
                inner.cache_epoch,
                maybe_cached,
            )
        };

        let _req_guard = ActiveReqGuard {
            service: self,
            request_id: request_id.clone(),
            prep_cancel_id,
        };

        // Re-verify working-tree freshness before either cache hit or outbound call
        if let AiContextSelector::WorkingTree { published_revision } = prep.bundle.context {
            let current_rev = app_state.get_published().map(|p| p.revision);
            if current_rev != Some(published_revision)
                || !verify_working_tree_freshness(
                    &app_state.root_path,
                    &prep.bundle.working_tree_file_digests,
                )
            {
                return Err(AiError::new(
                    AiErrorCode::ContextStale,
                    "Working tree files changed after preparation.",
                    false,
                    "Prepare again against the updated working tree.",
                ));
            }
        }

        let key_start = Instant::now();
        let (api_key, key_gen) = tokio::select! {
            biased;
            _ = cancel_rx.changed() => return Err(AiError::new(
                AiErrorCode::Canceled, "Request canceled before dispatch.", false, "Prepare again when ready.",
            )),
            result = self.resolve_active_key() => result?,
        };
        let mut timings = AiStageTimings {
            key_ms: key_start.elapsed().as_millis(),
            ..AiStageTimings::default()
        };
        if key_gen != prep.config_generation {
            return Err(AiError::new(
                AiErrorCode::ConfigurationChanged,
                "Credential changed before dispatch.",
                false,
                "Prepare again.",
            ));
        }
        if let Some(expected_fp) = prep.key_fingerprint {
            let actual_fp = key_ephemeral_fingerprint(&self.process_nonce, &api_key);
            if actual_fp != expected_fp {
                return Err(AiError::new(
                    AiErrorCode::ConfigurationChanged,
                    "Active API key changed in credential store after preparation.",
                    false,
                    "Prepare a fresh preview under the current key.",
                ));
            }
        }

        if let Some(mut cached_res) = maybe_cached {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_task_enabled_with_trigger(
                &mut inner,
                prep.task_kind,
                prep.trigger_mode,
            )?;
            if prep.trigger_mode == AiTriggerMode::AutomaticSummary
                && !consent_confirmed
                && !inner.prefs.allows_auto_summary_for(&app_state.repo_id)
            {
                return Err(AiError::new(
                    AiErrorCode::ConsentRequired,
                    "Repository consent for automatic summaries was revoked.",
                    false,
                    "Review or re-enable automatic summaries for this repository.",
                ));
            }
            if inner.prefs.cache_enabled
                && inner.config_generation == prep.config_generation
                && inner.cache_epoch == cache_epoch_at_start
                && (prep.trigger_mode != AiTriggerMode::AutomaticSummary
                    || inner.auto_summary_generation == prep.auto_summary_generation)
            {
                inner.cache_hits += 1;
                cached_res.cached = true;
                cached_res.provenance.trigger_mode = prep.trigger_mode;
                cached_res.request_id = random_token_id("req");
                emitter.emit(
                    AiOperationEventKind::StageCompleted,
                    Some("cache"),
                    "Loaded cached answer",
                    Some(0),
                    None,
                );
                return Ok(cached_res);
            }
        }

        let _permit: OwnedSemaphorePermit = self
            .execution_semaphore
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::Busy,
                    "Another AI request is already running.",
                    true,
                    "Wait for the active request to complete or cancel it.",
                )
            })?;

        {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_task_enabled_with_trigger(
                &mut inner,
                prep.task_kind,
                prep.trigger_mode,
            )?;
            if inner.config_generation != prep.config_generation
                || (prep.trigger_mode == AiTriggerMode::AutomaticSummary
                    && inner.auto_summary_generation != prep.auto_summary_generation)
            {
                return Err(AiError::new(
                    AiErrorCode::ConfigurationChanged,
                    "AI configuration changed before dispatch.",
                    false,
                    "Prepare again.",
                ));
            }
            if inner.outbound_attempts >= inner.prefs.max_requests_per_session {
                return Err(AiError::new(
                    AiErrorCode::BudgetExceeded,
                    "Session AI request limit reached.",
                    false,
                    "Increase the session limit or restart PreBase.",
                ));
            }
            inner.outbound_attempts += 1;
        }

        let mut gen_input = GeminiGenerateInput {
            task_kind: prep.task_kind,
            model_id: prep.model_id.clone(),
            mode: prep.bundle.manifest.mode,
            context_note: Some(prep.bundle.manifest.context_label.clone()),
            items: prep.bundle.items.clone(),
            max_output_tokens: prep.planned.output_allowance,
            estimated_input_tokens: prep.bundle.manifest.estimated_input_tokens,
            allowed_evidence_ids: prep.bundle.allowed_evidence_ids.clone(),
            thinking_level: prep.planned.thinking_level.clone(),
            thinking_budget: prep.planned.thinking_budget,
        };

        let mut plan_summary = prep.plan_summary.clone();
        let mut attempts_used: u32 = 1;

        let provider_start = Instant::now();
        let use_streaming = prep.planned.model.supports_streaming();
        emitter.emit(
            AiOperationEventKind::ProviderDispatched,
            Some("provider"),
            "Waiting for Gemini",
            Some(1),
            None,
        );
        let first_res = if prep.task_kind == AiTaskKind::RepositoryChat
            && prep.supports_function_calling
            && self.transport.supports_raw_step()
        {
            self.execute_repository_chat_tool_loop(
                app_state,
                &api_key,
                Some(api_key.expose()),
                &prep.bundle.manifest.context,
                prep.policy_generation,
                &mut gen_input,
                &mut cancel_rx,
                emitter,
                &mut timings,
                provider_start,
            )
            .await
        } else if use_streaming {
            let mut on_prog = |bytes_received: usize, is_first: bool| {
                if is_first && timings.first_content_ms.is_none() {
                    timings.first_content_ms = Some(provider_start.elapsed().as_millis());
                    emitter.emit(
                        AiOperationEventKind::ProviderFirstContent,
                        Some("provider"),
                        "Receiving response from Gemini",
                        Some(1),
                        Some(bytes_received),
                    );
                } else {
                    emitter.emit(
                        AiOperationEventKind::ProviderStreamProgress,
                        Some("provider"),
                        "Receiving response from Gemini",
                        Some(1),
                        Some(bytes_received),
                    );
                }
            };
            tokio::select! {
                biased;
                _ = cancel_rx.changed() => {
                    return Err(AiError::new(
                        AiErrorCode::Canceled,
                        "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                        false,
                        "Prepare a new request when ready.",
                    ));
                }
                res = self.transport.generate_diagnostic_streaming(&api_key, &gen_input, &mut on_prog) => res,
            }
        } else {
            tokio::select! {
                biased;
                _ = cancel_rx.changed() => {
                    return Err(AiError::new(
                        AiErrorCode::Canceled,
                        "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                        false,
                        "Prepare a new request when ready.",
                    ));
                }
                res = self.transport.generate_diagnostic(&api_key, &gen_input) => res,
            }
        };

        let mut output = match first_res {
            Ok(out) => out,
            Err(err)
                if err.code == AiErrorCode::Truncated
                    && plan_summary.budget_mode == "automatic" =>
            {
                if *cancel_rx.borrow() {
                    return Err(AiError::new(
                        AiErrorCode::Canceled,
                        "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                        false,
                        "Prepare a new request when ready.",
                    ));
                }
                let Some(retry_plan) = compute_max_tokens_retry_plan_with_effort(
                    &prep.planned.model,
                    gen_input.max_output_tokens,
                    gen_input.thinking_level.as_deref(),
                    gen_input.thinking_budget,
                    prep.planned.requested_effort,
                ) else {
                    return Err(err);
                };
                {
                    let mut inner = self.inner.lock().unwrap();
                    self.sync_and_require_task_enabled_with_trigger(
                        &mut inner,
                        prep.task_kind,
                        prep.trigger_mode,
                    )?;
                    if inner.config_generation != prep.config_generation
                        || inner.policy_generation != prep.policy_generation
                        || (prep.trigger_mode == AiTriggerMode::AutomaticSummary
                            && inner.auto_summary_generation != prep.auto_summary_generation)
                        || is_model_disabled(
                            inner.prefs.provider,
                            &prep.model_id,
                            &inner.prefs.disabled_models,
                        )
                    {
                        return Err(AiError::new(
                            AiErrorCode::ConfigurationChanged,
                            "AI configuration or model availability changed before automatic recovery retry.",
                            false,
                            "Prepare again.",
                        ));
                    }
                    if inner.outbound_attempts >= inner.prefs.max_requests_per_session {
                        return Err(err);
                    }
                    inner.outbound_attempts += 1;
                }
                attempts_used = 2;
                gen_input.max_output_tokens = retry_plan.output_allowance;
                gen_input.thinking_level = retry_plan.thinking_level;
                gen_input.thinking_budget = retry_plan.thinking_budget;
                plan_summary.planned_output_tokens = retry_plan.output_allowance;
                plan_summary.thinking_config = retry_plan.thinking_label;
                plan_summary.attempts_used = 2;

                tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => {
                        return Err(AiError::new(
                            AiErrorCode::Canceled,
                            "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                            false,
                            "Prepare a new request when ready.",
                        ));
                    }
                    res = self.transport.generate_diagnostic(&api_key, &gen_input) => res?,
                }
            }
            Err(err) => return Err(err),
        };
        output.usage.attempts_used = attempts_used;
        timings.provider_ms = provider_start.elapsed().as_millis();
        emitter.emit(
            AiOperationEventKind::Validating,
            Some("validate"),
            "Validating citations & screening output",
            Some(attempts_used),
            None,
        );
        let validate_start = Instant::now();
        if *cancel_rx.borrow() {
            return Err(AiError::new(
                AiErrorCode::Canceled,
                "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                false,
                "Prepare a new request when ready.",
            ));
        }

        // Defense-in-depth check that response does not echo active API key
        if let Ok(serialized_out) = serde_json::to_string(&output.output) {
            if serialized_out.contains(api_key.expose()) {
                return Err(AiError::new(
                    AiErrorCode::InvalidStructuredResponse,
                    "Provider response rejected because it echoed credential material.",
                    false,
                    "Rotate your API key if needed and retry.",
                ));
            }
        }

        let cited_ids = collect_cited_ids(&output.output);
        let cited_items: Vec<_> = gen_input
            .items
            .iter()
            .filter(|item| cited_ids.contains(&item.id))
            .cloned()
            .collect();
        let diagnostic = match &output.output {
            AiTaskOutput::Diagnostic(d) => Some(d.clone()),
            _ => None,
        };

        let result = AiRequestResult {
            request_id,
            cached: false,
            ai_generated: true,
            diagnostic,
            output: output.output,
            provenance: AiProvenance {
                repo_id: prep.repo_id.clone(),
                provider: AiProviderId::Gemini,
                model_id: prep.model_id.clone(),
                model_version: output.model_version.clone(),
                context: prep.bundle.context.clone(),
                context_label: prep.bundle.manifest.context_label.clone(),
                tree_id: prep.bundle.tree_id.clone(),
                mode: prep.bundle.manifest.mode,
                task_kind: prep.task_kind,
                schema_version: prep.task_kind.schema_version().to_string(),
                payload_digest: prep.payload_digest.clone(),
                captured_at_unix: now_unix(),
                execution_plan: Some(plan_summary.clone()),
                trigger_mode: prep.trigger_mode,
            },
            usage: output.usage,
            cited_items,
            manifest: prep.bundle.manifest,
        };

        let mut inner = self.inner.lock().unwrap();
        self.sync_and_require_task_enabled_with_trigger(
            &mut inner,
            prep.task_kind,
            prep.trigger_mode,
        )?;
        if inner.config_generation != prep.config_generation
            || (prep.task_kind == AiTaskKind::CommitGrouping
                && inner.commit_grouping_generation != prep.commit_grouping_generation)
            || (prep.trigger_mode == AiTriggerMode::AutomaticSummary
                && inner.auto_summary_generation != prep.auto_summary_generation)
        {
            return Err(AiError::new(
                AiErrorCode::ConfigurationChanged,
                "AI configuration changed while awaiting response; discarded stale result.",
                false,
                "Prepare a new request under current settings.",
            ));
        }
        inner.connection_status = ConnectionStatus::InferenceSucceeded;
        inner.last_connection_message = Some("Structured AI request succeeded.".to_string());

        if cache_enabled && inner.prefs.cache_enabled && inner.cache_epoch == cache_epoch_at_start {
            let alias_catalog_epoch = if prep.is_alias || prep.model_version.is_none() {
                Some(prep.catalog_epoch)
            } else {
                None
            };
            let cache_key = AiCacheKey {
                repo_id: prep.repo_id,
                config_generation: prep.config_generation,
                policy_generation: prep.policy_generation,
                commit_grouping_generation: prep.commit_grouping_generation,
                key_fingerprint: prep.key_fingerprint,
                model_id: prep.model_id,
                model_version: prep.model_version,
                alias_catalog_epoch,
                budget_mode: plan_summary.budget_mode,
                output_allowance: prep.planned.output_allowance,
                requested_effort: prep.planned.requested_effort,
                thinking_level: gen_input.thinking_level,
                thinking_budget: gen_input.thinking_budget,
                thinking_label: plan_summary.thinking_config.clone(),
                task_kind: prep.task_kind,
                schema_version: prep.task_kind.schema_version(),
                prompt_version: prep.task_kind.prompt_version(),
                payload_digest: prep.payload_digest,
            };
            insert_cache(
                &mut inner.cache,
                cache_key,
                result.clone(),
                prep.trigger_mode == AiTriggerMode::AutomaticSummary,
            );
        }

        timings.validate_ms = validate_start.elapsed().as_millis();
        tracing::debug!(
            request_id = %result.request_id,
            task_kind = ?prep.task_kind,
            attempts_used,
            key_ms = timings.key_ms,
            first_content_ms = timings.first_content_ms,
            provider_ms = timings.provider_ms,
            validate_ms = timings.validate_ms,
            "AI execution completed"
        );
        Ok(result)
    }

    pub fn cancel_request(&self, request_id: &str, client_id: &str) -> Result<bool, AiError> {
        let mut inner = self.inner.lock().unwrap();
        if let Some(preparation) = inner.preparations.get(request_id) {
            if preparation.client_id != client_id {
                return Err(AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Cannot cancel a preparation owned by another client.",
                    false,
                    "Cancel only requests initiated by this tab.",
                ));
            }
            inner.preparations.remove(request_id);
            return Ok(true);
        }
        if let Some(entry) = inner.active_requests.get(request_id) {
            if entry.client_id != client_id {
                return Err(AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Cannot cancel a request owned by another client.",
                    false,
                    "Cancel only requests initiated by this tab.",
                ));
            }
            let _ = entry.cancel_tx.send(true);
            return Ok(true);
        }
        Ok(false)
    }

    pub fn clear_cache(&self) -> AiSettingsResponse {
        let mut inner = self.inner.lock().unwrap();
        inner.cache_epoch = inner.cache_epoch.wrapping_add(1);
        inner.cache.clear();
        self.build_settings_response(&inner)
    }

    pub fn shutdown(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.cache_epoch = inner.cache_epoch.wrapping_add(1);
            for active in inner.active_requests.values() {
                let _ = active.cancel_tx.send(true);
            }
            inner.session_key = None;
            inner.preparations.clear();
            inner.cache.clear();
        }
    }

    async fn resolve_active_key(&self) -> Result<(SecretString, u64), AiError> {
        let (session_key, source, gen) = {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_enabled(&mut inner)?;
            (
                inner.session_key.clone(),
                inner.credential_source,
                inner.config_generation,
            )
        };

        if let Some(sk) = session_key {
            return Ok((sk, gen));
        }
        if source == CredentialSourceKind::None {
            return Err(AiError::new(
                AiErrorCode::Unconfigured,
                "No Gemini API key configured.",
                false,
                "Add your Gemini API key in AI Settings.",
            ));
        }

        let _vault_guard = self.vault_op_lock.lock().await;
        let store = self.credential_store.clone();
        let res = tokio::task::spawn_blocking(move || store.get_key())
            .await
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::CredentialStoreUnavailable,
                    "Credential store worker failed.",
                    false,
                    "Retry or use Session-Only storage.",
                )
            })?;

        match res {
            Ok(key) => Ok((key, gen)),
            Err(CredentialStoreError::NotFound) => {
                let mut inner = self.inner.lock().unwrap();
                inner.credential_state = CredentialState::Unconfigured;
                inner.credential_source = CredentialSourceKind::None;
                let _ = self.prefs_store.update(&mut inner.prefs, |p| {
                    p.has_stored_credential_hint = false;
                    Ok(())
                });
                Err(AiError::new(
                    AiErrorCode::Unconfigured,
                    "Stored Gemini API key was not found in the OS credential store.",
                    false,
                    "Add your Gemini API key in AI Settings.",
                ))
            }
            Err(err) => {
                let mut inner = self.inner.lock().unwrap();
                inner.credential_state = CredentialState::UnavailableOrLocked;
                let msg = match err {
                    CredentialStoreError::UnavailableOrLocked(m) => m,
                    _ => "Failed to read key from OS credential store.".to_string(),
                };
                Err(AiError::new(
                    AiErrorCode::CredentialStoreUnavailable,
                    msg,
                    false,
                    "Unlock your OS vault or switch to Session-Only storage.",
                ))
            }
        }
    }

    fn invalidate_for_credential_change(inner: &mut AiServiceInner) {
        inner.config_generation = inner.config_generation.wrapping_add(1);
        inner.cache_epoch = inner.cache_epoch.wrapping_add(1);
        inner.catalog_epoch = inner.catalog_epoch.wrapping_add(1);
        inner.connection_status = ConnectionStatus::Untested;
        inner.last_connection_message = None;
        inner.models.clear();
        inner.models_cached_at_unix = None;
        inner.models_partial = false;
        inner.preparations.clear();
        inner.cache.clear();
        for active in inner.active_requests.values() {
            let _ = active.cancel_tx.send(true);
        }
    }

    fn build_settings_response(&self, inner: &AiServiceInner) -> AiSettingsResponse {
        let approx_bytes: usize = inner.cache.iter().map(|c| c.approx_bytes).sum();
        let mut models_with_policy: Vec<ModelMetadata> = inner
            .models
            .iter()
            .cloned()
            .map(|mut m| {
                m.disabled =
                    is_model_disabled(inner.prefs.provider, &m.id, &inner.prefs.disabled_models);
                m
            })
            .collect();
        mark_recommended_model(&mut models_with_policy);
        let (effective_model_id, effective_model_reason) = if !models_with_policy.is_empty() {
            match select_model_for_task_with_policy(
                AiTaskKind::FileOverview,
                &inner.prefs.model_selection,
                &models_with_policy,
                &inner.prefs.disabled_models,
                false,
            ) {
                Ok((m, _, reason)) => (Some(m.id), Some(reason)),
                Err(e) => (None, Some(e.message)),
            }
        } else {
            (None, None)
        };
        AiSettingsResponse {
            repo_id: String::new(),
            enabled: inner.prefs.enabled,
            provider: inner.prefs.provider,
            selected_model: inner.prefs.selected_model.clone(),
            model_selection: inner.prefs.model_selection.clone(),
            budget_selection: inner.prefs.budget_selection.clone(),
            transmission_policy: inner.prefs.transmission_policy.clone(),
            approved_auto_send_repos: inner.prefs.approved_auto_send_repos.clone(),
            disabled_models: inner.prefs.disabled_models.clone(),
            commit_grouping_enabled: inner.prefs.commit_grouping_enabled,
            auto_summaries_enabled: inner.prefs.auto_summaries_enabled,
            approved_auto_summary_repos: inner.prefs.approved_auto_summary_repos.clone(),
            auto_summary_generation: inner.auto_summary_generation,
            policy_generation: inner.policy_generation,
            effective_model_id,
            effective_model_reason,
            credential_state: inner.credential_state,
            credential_source: inner.credential_source,
            native_vault_backend: self.credential_store.backend_name().to_string(),
            connection_status: inner.connection_status,
            last_connection_message: inner.last_connection_message.clone(),
            config_generation: inner.config_generation,
            input_token_budget: inner.prefs.input_token_budget,
            output_token_budget: inner.prefs.output_token_budget,
            max_requests_per_session: inner.prefs.max_requests_per_session,
            hard_max_input_tokens: crate::ai::types::HARD_MAX_INPUT_TOKENS,
            hard_max_output_tokens: crate::ai::types::HARD_MAX_OUTPUT_TOKENS,
            hard_max_requests_per_session: crate::ai::types::HARD_MAX_REQUESTS_PER_SESSION,
            cache_enabled: inner.prefs.cache_enabled,
            cache_stats: AiCacheStats {
                entry_count: inner.cache.len(),
                approx_bytes,
                max_entries: MAX_AI_CACHE_ENTRIES,
                max_bytes: MAX_AI_CACHE_BYTES,
            },
            session_usage: AiSessionUsageSummary {
                outbound_attempts: inner.outbound_attempts,
                max_requests_per_session: inner.prefs.max_requests_per_session,
                cache_hits: inner.cache_hits,
                metadata_refreshes: inner.metadata_refresh_count,
            },
            models: models_with_policy,
            models_cached_at_unix: inner.models_cached_at_unix,
            models_partial: inner.models_partial,
        }
    }
}

fn prune_expired(inner: &mut AiServiceInner) {
    let now = Instant::now();
    inner
        .preparations
        .retain(|_, p| now.duration_since(p.created_at) < PREPARATION_TTL);
    inner
        .cache
        .retain(|c| now.duration_since(c.inserted_at) < AI_CACHE_TTL);
    if let Some(cached_at) = inner.models_cached_at_unix {
        if now_unix().saturating_sub(cached_at) > MODEL_CATALOG_TTL.as_secs() {
            inner.models.clear();
            inner.models_cached_at_unix = None;
            inner.models_partial = false;
        }
    }
}

fn lookup_cache(cache: &mut [CachedAiEntry], key: &AiCacheKey) -> Option<AiRequestResult> {
    let now = Instant::now();
    for entry in cache.iter_mut() {
        if entry.key == *key && now.duration_since(entry.inserted_at) < AI_CACHE_TTL {
            entry.last_accessed = now;
            return Some(entry.result.clone());
        }
    }
    None
}

fn insert_cache(
    cache: &mut Vec<CachedAiEntry>,
    key: AiCacheKey,
    result: AiRequestResult,
    generated_by_auto: bool,
) {
    let approx_bytes = serde_json::to_vec(&result).map(|v| v.len()).unwrap_or(4096);
    if approx_bytes > MAX_AI_CACHE_BYTES {
        return;
    }
    cache.retain(|e| e.key != key);
    let now = Instant::now();
    cache.push(CachedAiEntry {
        key,
        result,
        generated_by_auto,
        approx_bytes,
        inserted_at: now,
        last_accessed: now,
    });

    while cache.len() > MAX_AI_CACHE_ENTRIES
        || cache.iter().map(|e| e.approx_bytes).sum::<usize>() > MAX_AI_CACHE_BYTES
    {
        if let Some((idx, _)) = cache
            .iter()
            .enumerate()
            .min_by_key(|(_, e)| e.last_accessed)
        {
            cache.remove(idx);
        } else {
            break;
        }
    }
}

fn collect_cited_ids(output: &AiTaskOutput) -> HashSet<String> {
    let mut ids = HashSet::new();
    match output {
        AiTaskOutput::Diagnostic(d) => {
            ids.extend(d.evidence_ids.iter().cloned());
        }
        AiTaskOutput::RepositoryOverview(r) => {
            for c in &r.capabilities {
                ids.extend(c.evidence_ids.iter().cloned());
            }
            for c in &r.components {
                ids.extend(c.evidence_ids.iter().cloned());
            }
            for w in &r.workflows {
                ids.extend(w.evidence_ids.iter().cloned());
            }
            for sp in &r.starting_points {
                ids.extend(sp.evidence_ids.iter().cloned());
            }
        }
        AiTaskOutput::ArchitecturalAreaOverview(a) => {
            for r in &a.responsibilities {
                ids.extend(r.evidence_ids.iter().cloned());
            }
            for c in &a.connections {
                ids.extend(c.evidence_ids.iter().cloned());
            }
            for sp in &a.starting_points {
                ids.extend(sp.evidence_ids.iter().cloned());
            }
        }
        AiTaskOutput::BranchComparisonSummary(s) | AiTaskOutput::CommitComparisonSummary(s) => {
            for c in &s.notable_changes {
                ids.extend(c.evidence_ids.iter().cloned());
            }
            for f in &s.functional_significance {
                ids.extend(f.evidence_ids.iter().cloned());
            }
            for sp in &s.inspect_next {
                ids.extend(sp.evidence_ids.iter().cloned());
            }
        }
        AiTaskOutput::FileOverview(f) => {
            ids.extend(f.purpose.evidence_ids.iter().cloned());
            ids.extend(f.product_contribution.evidence_ids.iter().cloned());
            for r in &f.responsibilities {
                ids.extend(r.evidence_ids.iter().cloned());
            }
            for s in &f.key_symbols {
                ids.extend(s.evidence_ids.iter().cloned());
            }
            for n in &f.relationship_notes {
                ids.extend(n.evidence_ids.iter().cloned());
            }
            for p in &f.potential_impact {
                ids.extend(p.evidence_ids.iter().cloned());
            }
        }
        AiTaskOutput::RelationshipOverview(r) => {
            ids.extend(r.summary.evidence_ids.iter().cloned());
            ids.extend(r.product_significance.evidence_ids.iter().cloned());
            for c in &r.symbol_and_import_usage {
                ids.extend(c.evidence_ids.iter().cloned());
            }
            for c in &r.data_and_control_influence {
                ids.extend(c.evidence_ids.iter().cloned());
            }
            if let Some(ref link) = r.conceptual_or_uncertain_link {
                ids.extend(link.evidence_ids.iter().cloned());
            }
        }
        AiTaskOutput::MultiBranchOverview(m) => {
            ids.extend(m.summary.evidence_ids.iter().cloned());
            for h in &m.branch_highlights {
                ids.extend(h.evidence_ids.iter().cloned());
            }
            for c in &m.cross_branch_overlaps {
                ids.extend(c.evidence_ids.iter().cloned());
            }
            for sp in &m.inspect_next {
                ids.extend(sp.evidence_ids.iter().cloned());
            }
        }
        AiTaskOutput::RepositoryChat(c) => {
            for b in &c.blocks {
                ids.extend(b.evidence_ids.iter().cloned());
            }
            for sp in &c.suggested_paths {
                ids.extend(sp.evidence_ids.iter().cloned());
            }
        }
        AiTaskOutput::CommitGrouping(g) => {
            for group in &g.groups {
                ids.extend(group.evidence_ids.iter().cloned());
                for member in &group.members {
                    ids.extend(member.evidence_ids.iter().cloned());
                }
            }
        }
        AiTaskOutput::AnalysisIssueAdvice(a) => {
            for s in &a.suggestions {
                ids.extend(s.evidence_ids.iter().cloned());
            }
            if let Some(ref h) = a.agent_handoff {
                ids.extend(h.evidence_ids.iter().cloned());
            }
        }
    }
    ids
}

impl AiService {
    #[allow(clippy::too_many_arguments)]
    async fn execute_repository_chat_tool_loop(
        &self,
        app_state: &Arc<AppState>,
        api_key: &SecretString,
        active_key_canary: Option<&str>,
        context: &AiContextSelector,
        prep_policy_generation: u64,
        gen_input: &mut GeminiGenerateInput,
        cancel_rx: &mut watch::Receiver<bool>,
        emitter: &mut AiEventEmitter,
        timings: &mut AiStageTimings,
        provider_start: Instant,
    ) -> Result<GeminiGenerationOutput, AiError> {
        let resolved = resolve_chat_context(app_state, context).await?;
        let tool_declarations = gemini_function_declarations_for_context(&resolved);
        let tool_ctx = ToolExecutionContext {
            state: app_state,
            resolved: &resolved,
            active_key_canary,
        };

        let initial_payload = serde_json::json!({
            "task": gen_input.task_kind,
            "mode": gen_input.mode,
            "context_note": gen_input.context_note,
            "items": gen_input.items,
        });
        let initial_text = serde_json::to_string(&initial_payload).map_err(|_| {
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to serialize initial repository chat evidence.",
                false,
                "Retry preparation.",
            )
        })?;
        let mut contents = vec![serde_json::json!({
            "role": "user",
            "parts": [{ "text": initial_text }]
        })];

        let mut next_evidence_seq = gen_input.items.len() + 1;
        let mut total_tool_calls: usize = 0;
        let mut seen_calls: HashSet<String> = HashSet::new();
        let mut last_step = None;

        for round in 0..MAX_TOOL_ROUNDS {
            {
                let mut inner = self.inner.lock().unwrap();
                self.sync_and_require_enabled(&mut inner)?;
                if matches!(context, AiContextSelector::CommitHistoryScope { .. })
                    && !inner.prefs.commit_grouping_enabled
                {
                    return Err(AiError::new(
                        AiErrorCode::ConfigurationChanged,
                        "AI commit grouping was disabled during execution.",
                        false,
                        "Re-enable AI commit grouping in Settings if needed.",
                    ));
                }
                if inner.policy_generation != prep_policy_generation
                    || is_model_disabled(
                        inner.prefs.provider,
                        &gen_input.model_id,
                        &inner.prefs.disabled_models,
                    )
                {
                    return Err(AiError::new(
                        AiErrorCode::ConfigurationChanged,
                        "AI policy or model availability changed during tool loop.",
                        false,
                        "Prepare a new request under the current settings.",
                    ));
                }
            }
            let body_bytes = build_repository_chat_step_body(
                gen_input,
                &contents,
                Some(tool_declarations.clone()),
                false,
            )?;
            let step = tokio::select! {
                biased;
                _ = cancel_rx.changed() => {
                    return Err(AiError::new(
                        AiErrorCode::Canceled,
                        "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                        false,
                        "Prepare a new request when ready.",
                    ));
                }
                res = self.transport.generate_raw_step(
                    api_key,
                    &gen_input.model_id,
                    body_bytes,
                    gen_input.estimated_input_tokens,
                ) => res?,
            };
            if timings.first_content_ms.is_none() {
                timings.first_content_ms = Some(provider_start.elapsed().as_millis());
                emitter.emit(
                    AiOperationEventKind::ProviderFirstContent,
                    Some("provider"),
                    "Receiving response from Gemini",
                    Some((round + 1) as u32),
                    None,
                );
            }

            let fn_calls: Vec<(String, serde_json::Value)> = step
                .raw_parts
                .iter()
                .filter_map(|p| {
                    let fc = p.get("functionCall")?;
                    let name = fc.get("name")?.as_str()?.to_string();
                    let args = fc
                        .get("args")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({}));
                    Some((name, args))
                })
                .collect();

            if fn_calls.is_empty() {
                last_step = Some(step);
                break;
            }

            // Preserve model parts verbatim (including opaque thoughtSignature)
            contents.push(serde_json::json!({
                "role": "model",
                "parts": step.raw_parts,
            }));

            let mut fn_response_parts = Vec::new();
            for (name, args) in fn_calls {
                if total_tool_calls >= MAX_TOOL_CALLS {
                    fn_response_parts.push(serde_json::json!({
                        "functionResponse": {
                            "name": name,
                            "response": { "error": "Tool call budget reached; synthesize final answer from gathered evidence." }
                        }
                    }));
                    continue;
                }
                let dedup_key = format!(
                    "{}:{}",
                    name,
                    serde_json::to_string(&args).unwrap_or_default()
                );
                if !seen_calls.insert(dedup_key) {
                    fn_response_parts.push(serde_json::json!({
                        "functionResponse": {
                            "name": name,
                            "response": { "note": "Duplicate tool call skipped; reuse prior result." }
                        }
                    }));
                    continue;
                }
                total_tool_calls += 1;

                emitter.emit(
                    AiOperationEventKind::ToolStarted,
                    Some(&name),
                    format!("Running {name}"),
                    Some((round + 1) as u32),
                    None,
                );

                match execute_read_only_tool(&tool_ctx, &name, &args, &mut next_evidence_seq).await
                {
                    Ok(outcome) => {
                        for ev in outcome.added_evidence {
                            gen_input.allowed_evidence_ids.insert(ev.id.clone());
                            gen_input.items.push(ev);
                        }
                        emitter.emit(
                            AiOperationEventKind::ToolCompleted,
                            Some(&name),
                            format!("{name}: {}", outcome.target_summary),
                            Some((round + 1) as u32),
                            None,
                        );
                        fn_response_parts.push(serde_json::json!({
                            "functionResponse": {
                                "name": name,
                                "response": outcome.response_json,
                            }
                        }));
                    }
                    Err(err) => {
                        emitter.emit(
                            AiOperationEventKind::ToolFailed,
                            Some(&name),
                            format!("{name} blocked: {}", err.message),
                            Some((round + 1) as u32),
                            None,
                        );
                        return Err(err);
                    }
                }
            }

            contents.push(serde_json::json!({
                "role": "user",
                "parts": fn_response_parts,
            }));
        }

        if let Some(step) = last_step {
            if let Ok(mut chat_resp) =
                serde_json::from_str::<RepositoryChatResponse>(&step.combined_text)
            {
                if validate_repository_chat(&mut chat_resp, &gen_input.allowed_evidence_ids).is_ok()
                {
                    return Ok(GeminiGenerationOutput {
                        output: AiTaskOutput::RepositoryChat(chat_resp),
                        model_version: step.model_version,
                        usage: step.usage.unwrap_or(AiUsageMetadata {
                            prompt_token_count: None,
                            candidates_token_count: None,
                            cached_content_token_count: None,
                            thoughts_token_count: None,
                            total_token_count: None,
                            estimated_input_tokens: gen_input.estimated_input_tokens,
                            attempts_used: 1,
                        }),
                    });
                }
            }
        }

        // Final structured JSON turn without tools to enforce strict schema & citations
        {
            let mut inner = self.inner.lock().unwrap();
            self.sync_and_require_enabled(&mut inner)?;
            if inner.policy_generation != prep_policy_generation
                || is_model_disabled(
                    inner.prefs.provider,
                    &gen_input.model_id,
                    &inner.prefs.disabled_models,
                )
            {
                return Err(AiError::new(
                    AiErrorCode::ConfigurationChanged,
                    "AI policy or model availability changed before final synthesis.",
                    false,
                    "Prepare a new request under the current settings.",
                ));
            }
        }
        let final_body = build_repository_chat_step_body(gen_input, &contents, None, true)?;
        let final_step = tokio::select! {
            biased;
            _ = cancel_rx.changed() => {
                return Err(AiError::new(
                    AiErrorCode::Canceled,
                    "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                    false,
                    "Prepare a new request when ready.",
                ));
            }
            res = self.transport.generate_raw_step(
                api_key,
                &gen_input.model_id,
                final_body,
                gen_input.estimated_input_tokens,
            ) => res?,
        };
        let mut chat_resp: RepositoryChatResponse = serde_json::from_str(&final_step.combined_text)
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::InvalidStructuredResponse,
                    "Gemini output did not conform to repository chat schema.",
                    false,
                    "Verify selected model supports structured JSON output.",
                )
            })?;
        validate_repository_chat(&mut chat_resp, &gen_input.allowed_evidence_ids)?;
        Ok(GeminiGenerationOutput {
            output: AiTaskOutput::RepositoryChat(chat_resp),
            model_version: final_step.model_version,
            usage: final_step.usage.unwrap_or(AiUsageMetadata {
                prompt_token_count: None,
                candidates_token_count: None,
                cached_content_token_count: None,
                thoughts_token_count: None,
                total_token_count: None,
                estimated_input_tokens: gen_input.estimated_input_tokens,
                attempts_used: 1,
            }),
        })
    }
}

struct FailedTransport;

impl GeminiTransport for FailedTransport {
    fn list_models<'a>(
        &'a self,
        _api_key: &'a SecretString,
    ) -> crate::ai::gemini::BoxFuture<'a, Result<crate::ai::gemini::ModelCatalogPageResult, AiError>>
    {
        Box::pin(async {
            Err(AiError::new(
                AiErrorCode::InternalError,
                "HTTPS client unavailable.",
                false,
                "Restart PreBase.",
            ))
        })
    }

    fn generate_diagnostic<'a>(
        &'a self,
        _api_key: &'a SecretString,
        _input: &'a GeminiGenerateInput,
    ) -> crate::ai::gemini::BoxFuture<'a, Result<crate::ai::gemini::GeminiGenerationOutput, AiError>>
    {
        Box::pin(async {
            Err(AiError::new(
                AiErrorCode::InternalError,
                "HTTPS client unavailable.",
                false,
                "Restart PreBase.",
            ))
        })
    }
}
