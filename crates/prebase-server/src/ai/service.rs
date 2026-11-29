use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::{distributions::Alphanumeric, Rng};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

use crate::ai::context::{
    prepare_diagnostic_bundle, verify_working_tree_freshness, BuiltEvidenceBundle,
};
use crate::ai::credentials::{
    sanitize_preferences, AiPreferencesStore, CredentialStore, CredentialStoreError,
    KeyringCredentialStore, SecretString,
};
use crate::ai::gemini::{
    validate_model_id, GeminiGenerateInput, GeminiTransport, ReqwestGeminiTransport,
};
use crate::ai::types::{
    AiCacheStats, AiContextSelector, AiError, AiErrorCode, AiPreferences, AiProvenance,
    AiProviderId, AiRequestResult, AiSessionUsageSummary, AiSettingsResponse, AiTaskKind,
    ConnectionStatus, CredentialPersistenceMode, CredentialSourceKind, CredentialState,
    DiagnosticMode, ModelMetadata, PreparedRequestPreview, AI_PROMPT_VERSION,
    AI_TASK_SCHEMA_VERSION,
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

struct StoredPreparation {
    client_id: String,
    repo_id: String,
    config_generation: u64,
    model_id: String,
    model_version: Option<String>,
    bundle: BuiltEvidenceBundle,
    created_at: Instant,
}

#[derive(Clone, PartialEq, Eq)]
struct AiCacheKey {
    repo_id: String,
    config_generation: u64,
    model_id: String,
    model_version: Option<String>,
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

        Self {
            credential_store,
            transport,
            prefs_store,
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
                inner.models = catalog.models;
                inner.models_cached_at_unix = Some(now_unix());
                inner.models_partial = catalog.partial;
                inner.connection_status = ConnectionStatus::MetadataVerified;
                inner.last_connection_message = Some(format!(
                    "Metadata verified ({} compatible models discovered; generation quota is verified only when running a diagnostic).",
                    inner.models.len()
                ));
                if inner.prefs.selected_model.is_none() {
                    if let Some(rec) = inner
                        .models
                        .iter()
                        .find(|m| m.is_recommended)
                        .or_else(|| inner.models.iter().find(|m| m.structured_output_supported))
                    {
                        inner.prefs.selected_model = Some(rec.id.clone());
                        let _ = self.prefs_store.save(&inner.prefs);
                    }
                }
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
        let (enabled, model_id, model_version, input_budget, output_budget, config_gen, canary) = {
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
                    "No Gemini model is selected.",
                    false,
                    "Test connection and select a compatible model.",
                )
            })?;
            let model_meta = inner.models.iter().find(|m| m.id == model_id);
            if let Some(meta) = model_meta {
                if !meta.structured_output_supported {
                    return Err(AiError::new(
                        AiErrorCode::ModelIncompatible,
                        format!(
                            "Selected model `{model_id}` does not support structured JSON output."
                        ),
                        false,
                        "Select a compatible Gemini model.",
                    ));
                }
            }
            let model_version = model_meta.and_then(|m| m.version.clone());
            let canary = inner.session_key.as_ref().map(|k| k.expose().to_string());
            (
                inner.prefs.enabled,
                model_id,
                model_version,
                inner.prefs.input_token_budget,
                inner.prefs.output_token_budget,
                inner.config_generation,
                canary,
            )
        };
        let _ = enabled;

        let bundle = prepare_diagnostic_bundle(
            app_state,
            &context,
            target_file.as_deref(),
            mode,
            input_budget,
            output_budget,
            canary.as_deref(),
        )
        .await?;

        let prep_id = random_token_id("prep");
        let preview = PreparedRequestPreview {
            preparation_id: prep_id.clone(),
            payload_digest: bundle.payload_digest.clone(),
            provider: AiProviderId::Gemini,
            destination: "https://generativelanguage.googleapis.com/v1beta".to_string(),
            model_id: model_id.clone(),
            task_kind: AiTaskKind::Diagnostic,
            schema_version: AI_TASK_SCHEMA_VERSION.to_string(),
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
            // Evict oldest preparation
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
                config_generation: config_gen,
                model_id,
                model_version,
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

            let prep = inner.preparations.remove(preparation_id).ok_or_else(|| {
                AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Prepared request not found, expired, or already consumed.",
                    false,
                    "Prepare a new diagnostic preview.",
                )
            })?;

            if prep.client_id != client_id || prep.repo_id != app_state.repo_id {
                return Err(AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Prepared request does not belong to this client or repository.",
                    false,
                    "Prepare a new diagnostic preview in this tab.",
                ));
            }
            if prep.config_generation != inner.config_generation {
                return Err(AiError::new(
                    AiErrorCode::ConfigurationChanged,
                    "AI credentials, model, or settings changed after preparation.",
                    false,
                    "Prepare a fresh preview under the current settings.",
                ));
            }
            if prep.bundle.payload_digest != payload_digest {
                return Err(AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Prepared payload digest mismatch.",
                    false,
                    "Prepare a fresh preview.",
                ));
            }

            let cache_key = AiCacheKey {
                repo_id: prep.repo_id.clone(),
                config_generation: prep.config_generation,
                model_id: prep.model_id.clone(),
                model_version: prep.model_version.clone(),
                task_kind: AiTaskKind::Diagnostic,
                schema_version: AI_TASK_SCHEMA_VERSION,
                prompt_version: AI_PROMPT_VERSION,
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

        if let Some(mut cached_res) = maybe_cached {
            let mut inner = self.inner.lock().unwrap();
            inner.cache_hits += 1;
            cached_res.cached = true;
            cached_res.request_id = random_token_id("req");
            return Ok(cached_res);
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

        let request_id = random_token_id("req");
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
        // Reserve session request budget only after key/config/concurrency checks pass,
        // right before dispatching the external call.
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
                    cancel_tx,
                },
            );
        }

        struct ActiveReqGuard<'a> {
            service: &'a AiService,
            request_id: String,
        }
        impl Drop for ActiveReqGuard<'_> {
            fn drop(&mut self) {
                if let Ok(mut inner) = self.service.inner.lock() {
                    inner.active_requests.remove(&self.request_id);
                }
            }
        }
        let _req_guard = ActiveReqGuard {
            service: self,
            request_id: request_id.clone(),
        };

        let gen_input = GeminiGenerateInput {
            model_id: prep.model_id.clone(),
            mode: prep.bundle.manifest.mode,
            items: prep.bundle.items.clone(),
            max_output_tokens: prep.bundle.manifest.max_output_tokens,
            estimated_input_tokens: prep.bundle.manifest.estimated_input_tokens,
            allowed_evidence_ids: prep.bundle.allowed_evidence_ids.clone(),
        };

        let output = tokio::select! {
            res = self.transport.generate_diagnostic(&api_key, &gen_input) => res?,
            _ = cancel_rx.changed() => {
                return Err(AiError::new(
                    AiErrorCode::Canceled,
                    "Request canceled locally. Note: if already sent, Google may still have processed or billed it.",
                    false,
                    "Prepare a new diagnostic when ready.",
                ));
            }
        };

        let cited_items: Vec<_> = prep
            .bundle
            .items
            .iter()
            .filter(|item| output.diagnostic.evidence_ids.contains(&item.id))
            .cloned()
            .collect();

        let result = AiRequestResult {
            request_id,
            cached: false,
            ai_generated: true,
            diagnostic: output.diagnostic,
            provenance: AiProvenance {
                repo_id: prep.repo_id.clone(),
                provider: AiProviderId::Gemini,
                model_id: prep.model_id.clone(),
                model_version: output.model_version.clone(),
                context: prep.bundle.context.clone(),
                context_label: prep.bundle.manifest.context_label.clone(),
                tree_id: prep.bundle.tree_id.clone(),
                mode: prep.bundle.manifest.mode,
                task_kind: AiTaskKind::Diagnostic,
                schema_version: AI_TASK_SCHEMA_VERSION.to_string(),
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
                "Prepare a new diagnostic under current settings.",
            ));
        }
        inner.connection_status = ConnectionStatus::InferenceSucceeded;
        inner.last_connection_message = Some("Structured diagnostic succeeded.".to_string());

        if cache_enabled && inner.prefs.cache_enabled && inner.cache_epoch == cache_epoch_at_start {
            let cache_key = AiCacheKey {
                repo_id: prep.repo_id,
                config_generation: prep.config_generation,
                model_id: prep.model_id,
                model_version: prep.model_version,
                task_kind: AiTaskKind::Diagnostic,
                schema_version: AI_TASK_SCHEMA_VERSION,
                prompt_version: AI_PROMPT_VERSION,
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
