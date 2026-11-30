use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::{distributions::Alphanumeric, Rng};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

use crate::ai::context::{
    prepare_diagnostic_bundle, verify_working_tree_freshness, BuiltEvidenceBundle,
};
use crate::ai::credentials::{
    key_ephemeral_fingerprint, sanitize_preferences, AiPreferencesStore, CredentialStore,
    CredentialStoreError, KeyringCredentialStore, SecretString,
};
use crate::ai::evidence::{
    prepare_area_overview_bundle, prepare_branch_comparison_bundle,
    prepare_commit_comparison_bundle, prepare_file_overview_bundle,
    prepare_repository_overview_bundle,
};
use crate::ai::gemini::{
    build_generate_request_body, is_eligible_model, mark_recommended_model, validate_model_id,
    GeminiGenerateInput, GeminiTransport, ReqwestGeminiTransport,
};
use crate::ai::types::{
    AiCacheStats, AiContextSelector, AiError, AiErrorCode, AiPreferences, AiProvenance,
    AiProviderId, AiRequestResult, AiSessionUsageSummary, AiSettingsResponse, AiTaskKind,
    AiTaskOutput, AreaScopeInput, ConnectionStatus, CredentialPersistenceMode,
    CredentialSourceKind, CredentialState, DiagnosticMode, ModelMetadata, PreparedRequestPreview,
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
    config_generation: u64,
    key_fingerprint: Option<[u8; 32]>,
    model_id: String,
    model_version: Option<String>,
    is_alias: bool,
    catalog_epoch: u64,
    bundle: BuiltEvidenceBundle,
    created_at: Instant,
}

#[derive(Clone, PartialEq, Eq)]
struct AiCacheKey {
    repo_id: String,
    config_generation: u64,
    key_fingerprint: Option<[u8; 32]>,
    model_id: String,
    model_version: Option<String>,
    alias_catalog_epoch: Option<u64>,
    task_kind: AiTaskKind,
    schema_version: &'static str,
    prompt_version: &'static str,
    payload_digest: String,
}

struct CachedAiEntry {
    key: AiCacheKey,
    result: AiRequestResult,
    approx_bytes: usize,
    inserted_at: Instant,
    last_accessed: Instant,
}

struct ActiveRequestEntry {
    client_id: String,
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
}

pub struct AiService {
    credential_store: Arc<dyn CredentialStore>,
    transport: Arc<dyn GeminiTransport>,
    prefs_store: AiPreferencesStore,
    process_nonce: [u8; 16],
    vault_op_lock: Arc<tokio::sync::Mutex<()>>,
    execution_semaphore: Arc<Semaphore>,
    inner: Mutex<AiServiceInner>,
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
            execution_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AI_EXECUTIONS)),
            inner: Mutex::new(AiServiceInner {
                prefs,
                session_key: None,
                credential_state,
                credential_source,
                connection_status: ConnectionStatus::Untested,
                last_connection_message: load_warning,
                config_generation: 1,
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
            }),
        }
    }

    pub fn get_settings(&self) -> AiSettingsResponse {
        let mut inner = self.inner.lock().unwrap();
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
        let mut inner = self.inner.lock().unwrap();
        prune_expired(&mut inner);
        let mut next_prefs = inner.prefs.clone();
        let mut invalidate_preps = false;
        let mut cancel_active = false;

        if let Some(en) = enabled {
            if !en && next_prefs.enabled {
                cancel_active = true;
                invalidate_preps = true;
            }
            next_prefs.enabled = en;
        }
        if let Some(model_opt) = selected_model {
            match model_opt {
                Some(m) => {
                    let valid = validate_model_id(&m)?;
                    let eligible = inner
                        .models
                        .iter()
                        .any(|cand| cand.id == valid && is_eligible_model(cand));
                    if !eligible {
                        return Err(AiError::new(
                            AiErrorCode::ModelIncompatible,
                            format!(
                                "Model `{valid}` is not verified as compatible in the current catalog."
                            ),
                            false,
                            "Run Test Connection & Refresh Models and select a listed compatible model.",
                        ));
                    }
                    if next_prefs.selected_model.as_deref() != Some(&valid) {
                        invalidate_preps = true;
                    }
                    next_prefs.selected_model = Some(valid);
                }
                None => {
                    next_prefs.selected_model = None;
                    invalidate_preps = true;
                }
            }
        }
        if let Some(inp) = input_token_budget {
            if inp == 0 {
                return Err(AiError::new(
                    AiErrorCode::RequestTooLarge,
                    "Input token budget must be positive.",
                    false,
                    "Choose a budget between 512 and 8000 tokens.",
                ));
            }
            if next_prefs.input_token_budget != inp {
                invalidate_preps = true;
            }
            next_prefs.input_token_budget = inp;
        }
        if let Some(out) = output_token_budget {
            if out == 0 {
                return Err(AiError::new(
                    AiErrorCode::RequestTooLarge,
                    "Output token budget must be positive.",
                    false,
                    "Choose a budget between 128 and 1024 tokens.",
                ));
            }
            if next_prefs.output_token_budget != out {
                invalidate_preps = true;
            }
            next_prefs.output_token_budget = out;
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

        sanitize_preferences(&mut next_prefs);
        self.prefs_store.save(&next_prefs)?;
        inner.prefs = next_prefs;

        if invalidate_preps {
            inner.config_generation = inner.config_generation.wrapping_add(1);
            inner.preparations.clear();
        }
        if cancel_active {
            inner.cache_epoch = inner.cache_epoch.wrapping_add(1);
            for active in inner.active_requests.values() {
                let _ = active.cancel_tx.send(true);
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
                inner.prefs.has_stored_credential_hint = true;
                let _ = self.prefs_store.save(&inner.prefs);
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
        inner.prefs.has_stored_credential_hint = false;
        let _ = self.prefs_store.save(&inner.prefs);
        Self::invalidate_for_credential_change(&mut inner);
        Ok(self.build_settings_response(&inner))
    }

    pub async fn test_connection_and_refresh_models(&self) -> Result<AiSettingsResponse, AiError> {
        let (key, gen_at_start) = self.resolve_active_key().await?;

        {
            let mut inner = self.inner.lock().unwrap();
            if inner.outbound_attempts >= inner.prefs.max_requests_per_session {
                return Err(AiError::new(
                    AiErrorCode::BudgetExceeded,
                    "Session AI request budget reached.",
                    false,
                    "Increase the session cap in AI Settings or restart PreBase.",
                ));
            }
            inner.outbound_attempts += 1;
        }

        let res = self.transport.list_models(&key).await;

        let mut inner = self.inner.lock().unwrap();
        if inner.config_generation != gen_at_start {
            return Err(AiError::new(
                AiErrorCode::ConfigurationChanged,
                "AI credentials or settings changed during model refresh.",
                false,
                "Retry testing connection.",
            ));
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
                mark_recommended_model(&mut eligible_models);

                inner.catalog_epoch = inner.catalog_epoch.wrapping_add(1);
                inner.models = eligible_models;
                inner.models_cached_at_unix = Some(now_unix());
                inner.models_partial = catalog.partial;
                inner.connection_status = ConnectionStatus::MetadataVerified;

                let mut reconciled_note: Option<String> = None;
                if let Some(saved_id) = inner.prefs.selected_model.clone() {
                    if !inner.models.iter().any(|m| m.id == saved_id) {
                        if !catalog.partial {
                            inner.prefs.selected_model = None;
                            inner.preparations.clear();
                            let _ = self.prefs_store.save(&inner.prefs);
                            reconciled_note = Some(format!(
                                " Previously selected model `{saved_id}` is unsupported or unavailable in the refreshed catalog."
                            ));
                        } else {
                            reconciled_note = Some(format!(
                                " Saved model `{saved_id}` was not seen in this partial catalog; refresh again or select another compatible model."
                            ));
                        }
                    }
                } else if let Some(rec) = inner.models.iter().find(|m| m.is_recommended) {
                    inner.prefs.selected_model = Some(rec.id.clone());
                    let _ = self.prefs_store.save(&inner.prefs);
                }

                inner.last_connection_message = Some(if inner.models.is_empty() {
                    "Metadata verified, but no supported text analysis models were found for this key.".to_string()
                } else {
                    format!(
                        "Metadata verified ({} compatible text-analysis models{}; generation quota is verified only when running an explicit request).{}",
                        inner.models.len(),
                        if catalog.partial { "; partial catalog" } else { "" },
                        reconciled_note.unwrap_or_default()
                    )
                });
                Ok(self.build_settings_response(&inner))
            }
            Err(err) => {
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
        let task_kind = req.task_kind();
        let (
            model_id,
            model_version,
            is_alias,
            catalog_epoch,
            input_budget,
            output_budget,
            config_gen,
        ) = {
            let mut inner = self.inner.lock().unwrap();
            prune_expired(&mut inner);
            if !inner.prefs.enabled {
                return Err(AiError::new(
                    AiErrorCode::Disabled,
                    "AI is currently disabled.",
                    false,
                    "Enable AI in AI Settings first.",
                ));
            }
            if inner.credential_state == CredentialState::Unconfigured {
                return Err(AiError::new(
                    AiErrorCode::Unconfigured,
                    "No Gemini API key is configured.",
                    false,
                    "Add your Gemini Developer API key in AI Settings.",
                ));
            }
            let model_id = inner.prefs.selected_model.clone().ok_or_else(|| {
                AiError::new(
                    AiErrorCode::ModelIncompatible,
                    "No compatible Gemini model is selected.",
                    false,
                    "Run Test Connection & Refresh Models and select a compatible model.",
                )
            })?;
            let model_meta = inner
                .models
                .iter()
                .find(|m| m.id == model_id && is_eligible_model(m))
                .ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::ModelIncompatible,
                        format!(
                            "Selected model `{model_id}` is not verified as compatible in the current catalog."
                        ),
                        false,
                        "Open AI Settings, run Test Connection & Refresh Models, and select a compatible model.",
                    )
                })?;
            let model_version = model_meta.version.clone();
            let is_alias = model_meta.is_alias;
            (
                model_id,
                model_version,
                is_alias,
                inner.catalog_epoch,
                inner.prefs.input_token_budget,
                inner.prefs.output_token_budget,
                inner.config_generation,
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

        let bundle = match req {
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
        };

        // Defense-in-depth check on final serialized outbound body before offering preview
        if let Some(canary_str) = canary {
            let gen_check = GeminiGenerateInput {
                task_kind,
                model_id: model_id.clone(),
                mode: bundle.manifest.mode,
                context_note: Some(bundle.manifest.context_label.clone()),
                items: bundle.items.clone(),
                max_output_tokens: bundle.manifest.max_output_tokens,
                estimated_input_tokens: bundle.manifest.estimated_input_tokens,
                allowed_evidence_ids: bundle.allowed_evidence_ids.clone(),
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
            payload_digest: bundle.payload_digest.clone(),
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
        };

        let mut inner = self.inner.lock().unwrap();
        if inner.config_generation != config_gen {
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
                config_generation: config_gen,
                key_fingerprint,
                model_id,
                model_version,
                is_alias,
                catalog_epoch,
                bundle,
                created_at: Instant::now(),
            },
        );

        Ok(preview)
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
        if !consent_confirmed {
            return Err(AiError::new(
                AiErrorCode::ConsentRequired,
                "Explicit transmission consent is required before sending to Gemini.",
                false,
                "Review the prepared manifest and confirm transmission.",
            ));
        }

        // Validate owner, repo, generation, and digest BEFORE removing preparation_id
        // so an invalid caller cannot consume another client's valid preparation.
        let (prep, cache_enabled, cache_epoch_at_start, maybe_cached) = {
            let mut inner = self.inner.lock().unwrap();
            prune_expired(&mut inner);

            if !inner.prefs.enabled {
                return Err(AiError::new(
                    AiErrorCode::Disabled,
                    "AI is disabled.",
                    false,
                    "Enable AI in settings and prepare again.",
                ));
            }

            {
                let peek = inner.preparations.get(preparation_id).ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::InvalidPreparation,
                        "Prepared request not found, expired, or already consumed.",
                        false,
                        "Prepare a new preview.",
                    )
                })?;

                if peek.client_id != client_id || peek.repo_id != app_state.repo_id {
                    return Err(AiError::new(
                        AiErrorCode::InvalidPreparation,
                        "Prepared request does not belong to this client or repository.",
                        false,
                        "Prepare a new preview in this tab.",
                    ));
                }
                if peek.config_generation != inner.config_generation {
                    return Err(AiError::new(
                        AiErrorCode::ConfigurationChanged,
                        "AI credentials, model, or settings changed after preparation.",
                        false,
                        "Prepare a fresh preview under the current settings.",
                    ));
                }
                if peek.bundle.payload_digest != payload_digest {
                    return Err(AiError::new(
                        AiErrorCode::InvalidPreparation,
                        "Prepared payload digest mismatch.",
                        false,
                        "Prepare a fresh preview.",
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
                        "Open AI Settings, refresh models, and prepare a fresh preview.",
                    ));
                }
            }

            let prep = inner.preparations.remove(preparation_id).unwrap();

            let alias_catalog_epoch = if prep.is_alias || prep.model_version.is_none() {
                Some(prep.catalog_epoch)
            } else {
                None
            };
            let cache_key = AiCacheKey {
                repo_id: prep.repo_id.clone(),
                config_generation: prep.config_generation,
                key_fingerprint: prep.key_fingerprint,
                model_id: prep.model_id.clone(),
                model_version: prep.model_version.clone(),
                alias_catalog_epoch,
                task_kind: prep.task_kind,
                schema_version: prep.task_kind.schema_version(),
                prompt_version: prep.task_kind.prompt_version(),
                payload_digest: prep.bundle.payload_digest.clone(),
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

        let (api_key, key_gen) = self.resolve_active_key().await?;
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
            if inner.prefs.enabled
                && inner.prefs.cache_enabled
                && inner.config_generation == prep.config_generation
                && inner.cache_epoch == cache_epoch_at_start
            {
                inner.cache_hits += 1;
                cached_res.cached = true;
                cached_res.request_id = random_token_id("req");
                return Ok(cached_res);
            }
        }

        let request_id = random_token_id("req");
        let prep_cancel_id = preparation_id.to_string();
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

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.config_generation != prep.config_generation {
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
            inner.active_requests.insert(
                request_id.clone(),
                ActiveRequestEntry {
                    client_id: client_id.to_string(),
                    cancel_tx: cancel_tx.clone(),
                },
            );
            inner.active_requests.insert(
                prep_cancel_id.clone(),
                ActiveRequestEntry {
                    client_id: client_id.to_string(),
                    cancel_tx,
                },
            );
        }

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
        let _req_guard = ActiveReqGuard {
            service: self,
            request_id: request_id.clone(),
            prep_cancel_id,
        };

        let gen_input = GeminiGenerateInput {
            task_kind: prep.task_kind,
            model_id: prep.model_id.clone(),
            mode: prep.bundle.manifest.mode,
            context_note: Some(prep.bundle.manifest.context_label.clone()),
            items: prep.bundle.items.clone(),
            max_output_tokens: prep.bundle.manifest.max_output_tokens,
            estimated_input_tokens: prep.bundle.manifest.estimated_input_tokens,
            allowed_evidence_ids: prep.bundle.allowed_evidence_ids.clone(),
        };

        let output = tokio::select! {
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
        };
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
        let cited_items: Vec<_> = prep
            .bundle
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
                payload_digest: prep.bundle.payload_digest.clone(),
                captured_at_unix: now_unix(),
            },
            usage: output.usage,
            cited_items,
            manifest: prep.bundle.manifest,
        };

        let mut inner = self.inner.lock().unwrap();
        if inner.config_generation != prep.config_generation {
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
                key_fingerprint: prep.key_fingerprint,
                model_id: prep.model_id,
                model_version: prep.model_version,
                alias_catalog_epoch,
                task_kind: prep.task_kind,
                schema_version: prep.task_kind.schema_version(),
                prompt_version: prep.task_kind.prompt_version(),
                payload_digest: prep.bundle.payload_digest,
            };
            insert_cache(&mut inner.cache, cache_key, result.clone());
        }

        Ok(result)
    }

    pub fn cancel_request(&self, request_id: &str, client_id: &str) -> Result<bool, AiError> {
        let inner = self.inner.lock().unwrap();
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
            let inner = self.inner.lock().unwrap();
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
                inner.prefs.has_stored_credential_hint = false;
                let _ = self.prefs_store.save(&inner.prefs);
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
        AiSettingsResponse {
            enabled: inner.prefs.enabled,
            provider: inner.prefs.provider,
            selected_model: inner.prefs.selected_model.clone(),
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
            },
            models: inner.models.clone(),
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

fn insert_cache(cache: &mut Vec<CachedAiEntry>, key: AiCacheKey, result: AiRequestResult) {
    let approx_bytes = serde_json::to_vec(&result).map(|v| v.len()).unwrap_or(4096);
    if approx_bytes > MAX_AI_CACHE_BYTES {
        return;
    }
    cache.retain(|e| e.key != key);
    let now = Instant::now();
    cache.push(CachedAiEntry {
        key,
        result,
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
    }
    ids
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
