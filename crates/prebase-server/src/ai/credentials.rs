use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::ai::types::{
    AiError, AiErrorCode, AiPreferences, AiProviderId, BudgetSelection, ModelSelection,
    TransmissionPolicy, HARD_MAX_INPUT_TOKENS, HARD_MAX_OUTPUT_TOKENS,
    HARD_MAX_REQUESTS_PER_SESSION,
};

const KEYRING_SERVICE: &str = "prebase-cli";
const KEYRING_ACCOUNT: &str = "gemini-developer-api-key";
const MAX_SETTINGS_FILE_BYTES: u64 = 64 * 1024;
const MAX_API_KEY_BYTES: usize = 512;

/// Zeroize-on-drop secret wrapper with redacted Debug/Display and no Serialize.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SecretString {
    inner: String,
}

impl SecretString {
    pub fn new(raw: String) -> Result<Self, AiError> {
        validate_api_key(&raw)?;
        Ok(Self { inner: raw })
    }

    pub fn expose(&self) -> &str {
        &self.inner
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretString([REDACTED])")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

pub fn validate_api_key(raw: &str) -> Result<(), AiError> {
    if raw.is_empty() {
        return Err(AiError::new(
            AiErrorCode::InvalidKey,
            "API key cannot be empty.",
            false,
            "Paste a valid Gemini Developer API key.",
        ));
    }
    if raw.len() > MAX_API_KEY_BYTES {
        return Err(AiError::new(
            AiErrorCode::InvalidKey,
            "API key exceeds maximum allowed length.",
            false,
            "Check that you pasted only the API key.",
        ));
    }
    if raw.trim() != raw {
        return Err(AiError::new(
            AiErrorCode::InvalidKey,
            "API key must not have leading or trailing whitespace.",
            false,
            "Trim whitespace and paste only the key.",
        ));
    }
    if raw
        .chars()
        .any(|c| c.is_control() || c == '\r' || c == '\n')
    {
        return Err(AiError::new(
            AiErrorCode::InvalidKey,
            "API key contains invalid control or newline characters.",
            false,
            "Paste a single-line API key without control characters.",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialStoreError {
    NotFound,
    UnavailableOrLocked(String),
    Io(String),
}

pub trait CredentialStore: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn get_key(&self) -> Result<SecretString, CredentialStoreError>;
    fn set_key(&self, key: &SecretString) -> Result<(), CredentialStoreError>;
    fn delete_key(&self) -> Result<(), CredentialStoreError>;
}

/// Native OS credential vault backed by `keyring` (macOS Keychain, Linux Secret Service, Windows Credential Manager).
pub struct KeyringCredentialStore {
    op_lock: Mutex<()>,
}

impl Default for KeyringCredentialStore {
    fn default() -> Self {
        Self {
            op_lock: Mutex::new(()),
        }
    }
}

impl KeyringCredentialStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn map_keyring_err(err: keyring::Error) -> CredentialStoreError {
        match err {
            keyring::Error::NoEntry => CredentialStoreError::NotFound,
            keyring::Error::NoStorageAccess(_) => CredentialStoreError::UnavailableOrLocked(
                "OS credential store is locked or access was denied.".to_string(),
            ),
            keyring::Error::PlatformFailure(_) => CredentialStoreError::UnavailableOrLocked(
                "OS credential store is unavailable in this environment.".to_string(),
            ),
            _ => CredentialStoreError::Io("OS credential store operation failed.".to_string()),
        }
    }
}

impl CredentialStore for KeyringCredentialStore {
    fn backend_name(&self) -> &'static str {
        #[cfg(target_os = "macos")]
        {
            "macOS Keychain"
        }
        #[cfg(target_os = "linux")]
        {
            "Linux Secret Service"
        }
        #[cfg(target_os = "windows")]
        {
            "Windows Credential Manager"
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
        {
            "Unsupported OS Vault"
        }
    }

    fn get_key(&self) -> Result<SecretString, CredentialStoreError> {
        let _guard = self
            .op_lock
            .lock()
            .map_err(|_| CredentialStoreError::Io("Credential store lock poisoned".to_string()))?;
        let entry =
            keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).map_err(Self::map_keyring_err)?;
        let raw = entry.get_password().map_err(Self::map_keyring_err)?;
        SecretString::new(raw).map_err(|_| {
            CredentialStoreError::Io("Stored credential failed format validation".to_string())
        })
    }

    fn set_key(&self, key: &SecretString) -> Result<(), CredentialStoreError> {
        let _guard = self
            .op_lock
            .lock()
            .map_err(|_| CredentialStoreError::Io("Credential store lock poisoned".to_string()))?;
        let entry =
            keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).map_err(Self::map_keyring_err)?;
        entry
            .set_password(key.expose())
            .map_err(Self::map_keyring_err)
    }

    fn delete_key(&self) -> Result<(), CredentialStoreError> {
        let _guard = self
            .op_lock
            .lock()
            .map_err(|_| CredentialStoreError::Io("Credential store lock poisoned".to_string()))?;
        let entry =
            keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).map_err(Self::map_keyring_err)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(Self::map_keyring_err(e)),
        }
    }
}

/// Isolated in-memory credential store for unit/integration tests only.
#[derive(Default)]
pub struct InMemoryTestCredentialStore {
    entries: Arc<Mutex<HashMap<String, SecretString>>>,
    pub fail_set: Mutex<Option<CredentialStoreError>>,
    pub fail_get: Mutex<Option<CredentialStoreError>>,
    pub fail_delete: Mutex<Option<CredentialStoreError>>,
}

impl InMemoryTestCredentialStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl CredentialStore for InMemoryTestCredentialStore {
    fn backend_name(&self) -> &'static str {
        "In-Memory Test Vault"
    }

    fn get_key(&self) -> Result<SecretString, CredentialStoreError> {
        if let Some(err) = self.fail_get.lock().unwrap().clone() {
            return Err(err);
        }
        self.entries
            .lock()
            .unwrap()
            .get(KEYRING_ACCOUNT)
            .cloned()
            .ok_or(CredentialStoreError::NotFound)
    }

    fn set_key(&self, key: &SecretString) -> Result<(), CredentialStoreError> {
        if let Some(err) = self.fail_set.lock().unwrap().clone() {
            return Err(err);
        }
        self.entries
            .lock()
            .unwrap()
            .insert(KEYRING_ACCOUNT.to_string(), key.clone());
        Ok(())
    }

    fn delete_key(&self) -> Result<(), CredentialStoreError> {
        if let Some(err) = self.fail_delete.lock().unwrap().clone() {
            return Err(err);
        }
        self.entries.lock().unwrap().remove(KEYRING_ACCOUNT);
        Ok(())
    }
}

/// Non-secret user preferences stored outside any repository.
pub struct AiPreferencesStore {
    path: Option<PathBuf>,
}

impl Default for AiPreferencesStore {
    fn default() -> Self {
        Self {
            path: default_preferences_path(),
        }
    }
}

impl AiPreferencesStore {
    pub fn with_path(path: Option<PathBuf>) -> Self {
        Self { path }
    }

    pub fn is_file_backed(&self) -> bool {
        self.path.is_some()
    }

    pub fn load(&self) -> (AiPreferences, Option<String>) {
        let Some(ref path) = self.path else {
            return (AiPreferences::default(), None);
        };
        if let Some(parent) = path.parent() {
            if is_symlink(parent) {
                return (
                    AiPreferences::default(),
                    Some("Ignored unsafe symlinked AI preferences directory.".to_string()),
                );
            }
        }
        match fs::symlink_metadata(path) {
            Ok(meta) => {
                if is_link_or_reparse(&meta) || !meta.is_file() {
                    return (
                        AiPreferences::default(),
                        Some("Ignored unsafe non-regular AI preferences file.".to_string()),
                    );
                }
                if meta.len() > MAX_SETTINGS_FILE_BYTES {
                    return (
                        AiPreferences::default(),
                        Some(
                            "AI preferences file exceeded size limit; using defaults.".to_string(),
                        ),
                    );
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return (AiPreferences::default(), None);
            }
            Err(_) => {
                return (
                    AiPreferences::default(),
                    Some("Unable to inspect AI preferences file; using defaults.".to_string()),
                );
            }
        }

        let Ok(mut file) = fs::File::open(path) else {
            return (
                AiPreferences::default(),
                Some("Unable to read AI preferences file; using defaults.".to_string()),
            );
        };
        let mut buf = Vec::new();
        if file
            .by_ref()
            .take(MAX_SETTINGS_FILE_BYTES + 1)
            .read_to_end(&mut buf)
            .is_err()
            || buf.len() as u64 > MAX_SETTINGS_FILE_BYTES
        {
            return (
                AiPreferences::default(),
                Some("AI preferences file unreadable or oversized; using defaults.".to_string()),
            );
        }

        match serde_json::from_slice::<AiPreferences>(&buf) {
            Ok(mut prefs) => {
                if !matches!(prefs.schema_version, 1..=6) {
                    return (
                        AiPreferences::default(),
                        Some("Unsupported AI preferences version; using defaults.".to_string()),
                    );
                }
                sanitize_preferences(&mut prefs);
                (prefs, None)
            }
            Err(_) => (
                AiPreferences::default(),
                Some("Corrupt AI preferences file; using disabled defaults.".to_string()),
            ),
        }
    }

    pub fn save(&self, prefs: &AiPreferences) -> Result<(), AiError> {
        self.save_unlocked(prefs)
    }

    /// Cross-process locked read-modify-write for non-secret AI preferences.
    pub fn update<F>(
        &self,
        fallback_in_memory: &mut AiPreferences,
        f: F,
    ) -> Result<AiPreferences, AiError>
    where
        F: FnOnce(&mut AiPreferences) -> Result<(), AiError>,
    {
        let Some(ref path) = self.path else {
            f(fallback_in_memory)?;
            sanitize_preferences(fallback_in_memory);
            return Ok(fallback_in_memory.clone());
        };
        let parent = path.parent().ok_or_else(|| {
            AiError::new(
                AiErrorCode::InternalError,
                "Invalid AI preferences path.",
                false,
                "Check configuration directory permissions.",
            )
        })?;
        if is_symlink(parent) {
            return Err(AiError::new(
                AiErrorCode::InternalError,
                "Refusing to lock AI preferences in a symlinked directory.",
                false,
                "Inspect your user configuration directory.",
            ));
        }
        fs::create_dir_all(parent).map_err(|_| {
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to create AI preferences directory.",
                false,
                "Check filesystem permissions.",
            )
        })?;
        let lock_path = parent.join(".ai_settings.lock");
        if let Ok(meta) = fs::symlink_metadata(&lock_path) {
            if is_link_or_reparse(&meta) || !meta.is_file() {
                return Err(AiError::new(
                    AiErrorCode::InternalError,
                    "Refusing to use unsafe AI preferences lockfile.",
                    false,
                    "Remove the unexpected lockfile and retry.",
                ));
            }
        }
        let mut lock_opts = fs::OpenOptions::new();
        lock_opts.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            lock_opts.mode(0o600);
        }
        let lock_file = lock_opts.open(&lock_path).map_err(|_| {
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to open AI preferences lockfile.",
                false,
                "Check configuration directory permissions.",
            )
        })?;
        lock_file.lock().map_err(|_| {
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to lock AI preferences.",
                true,
                "Retry updating settings.",
            )
        })?;

        let (mut current, _) = self.load();
        f(&mut current)?;
        sanitize_preferences(&mut current);
        self.save_unlocked(&current)?;
        *fallback_in_memory = current.clone();
        Ok(current)
    }

    fn save_unlocked(&self, prefs: &AiPreferences) -> Result<(), AiError> {
        let Some(ref path) = self.path else {
            return Ok(());
        };
        let parent = path.parent().ok_or_else(|| {
            AiError::new(
                AiErrorCode::InternalError,
                "Invalid AI preferences path.",
                false,
                "Check configuration directory permissions.",
            )
        })?;
        if is_symlink(parent) {
            return Err(AiError::new(
                AiErrorCode::InternalError,
                "Refusing to write AI preferences into a symlinked directory.",
                false,
                "Inspect your user configuration directory.",
            ));
        }
        fs::create_dir_all(parent).map_err(|_| {
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to create AI preferences directory.",
                false,
                "Check filesystem permissions.",
            )
        })?;
        if let Ok(meta) = fs::symlink_metadata(path) {
            if is_link_or_reparse(&meta) {
                return Err(AiError::new(
                    AiErrorCode::InternalError,
                    "Refusing to overwrite symlinked AI preferences file.",
                    false,
                    "Remove the symlink and retry.",
                ));
            }
        }

        let mut clean = prefs.clone();
        sanitize_preferences(&mut clean);
        let serialized = serde_json::to_vec_pretty(&clean).map_err(|_| {
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to serialize AI preferences.",
                false,
                "Retry saving settings.",
            )
        })?;

        let tmp_name = format!(
            ".ai_settings.tmp.{}.{}",
            std::process::id(),
            rand::random::<u32>()
        );
        let tmp_path = parent.join(tmp_name);
        fs::write(&tmp_path, serialized).map_err(|_| {
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to write temporary AI preferences file.",
                false,
                "Check disk space and permissions.",
            )
        })?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }

        fs::rename(&tmp_path, path).map_err(|_| {
            let _ = fs::remove_file(&tmp_path);
            AiError::new(
                AiErrorCode::InternalError,
                "Failed to atomically replace AI preferences file.",
                false,
                "Check configuration directory permissions.",
            )
        })?;

        Ok(())
    }
}

pub fn deprecation_successor_for_model(model_id: &str) -> Option<&'static str> {
    let lower = model_id
        .trim()
        .strip_prefix("models/")
        .unwrap_or(model_id.trim())
        .to_ascii_lowercase();
    match lower.as_str() {
        "gemini-2.5-flash" => Some("gemini-3.5-flash-lite"),
        "gemini-2.5-pro" => Some("gemini-3.8-flash"),
        "gemini-4-argon" => Some("gemini-4-carbon"),
        "gemini-2.0-flash" | "gemini-2.0-flash-001" => Some("gemini-3.8-flash"),
        _ => None,
    }
}

pub fn normalize_bare_model_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("models/")
        .or_else(|| trimmed.strip_prefix("MODELS/"))
        .unwrap_or(trimmed)
        .trim();
    if stripped.is_empty()
        || stripped.len() > 128
        || stripped.contains("..")
        || stripped.contains('/')
        || stripped.contains('\\')
        || stripped.contains(':')
        || !stripped
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    Some(stripped.to_ascii_lowercase())
}

pub fn canonical_model_policy_key(provider: AiProviderId, raw: &str) -> Option<String> {
    let provider_prefix = match provider {
        AiProviderId::Gemini => "gemini",
    };
    let trimmed = raw.trim();
    let rest = if let Some((pfx, model_part)) = trimmed.split_once(':') {
        if !pfx.eq_ignore_ascii_case(provider_prefix) {
            return None;
        }
        model_part
    } else {
        trimmed
    };
    normalize_bare_model_id(rest).map(|id| format!("{provider_prefix}:{id}"))
}

pub fn is_model_disabled(
    provider: AiProviderId,
    model_id: &str,
    disabled_models: &[String],
) -> bool {
    let Some(key) = canonical_model_policy_key(provider, model_id) else {
        return false;
    };
    disabled_models.iter().any(|entry| entry == &key)
}

pub fn sanitize_preferences(prefs: &mut AiPreferences) {
    if prefs.schema_version <= 1 {
        // Explicit v1 -> v2 migration:
        // - Preserve explicit selected_model as Preferred, else Automatic.
        // - Migrate cramped v1 default budgets (512 / 1024) to Automatic; preserve custom limits.
        // - Always default transmission_policy to ReviewEachRequest on migration.
        prefs.model_selection = match prefs.selected_model.as_deref().map(str::trim) {
            Some(m) if !m.is_empty() && m.len() <= 128 => ModelSelection::Preferred {
                model_id: m.to_string(),
            },
            _ => ModelSelection::Automatic,
        };
        let was_old_default = prefs.input_token_budget == 8_000
            && (prefs.output_token_budget == 512 || prefs.output_token_budget == 1_024);
        prefs.budget_selection = if was_old_default {
            BudgetSelection::Automatic
        } else {
            BudgetSelection::Manual {
                input_token_budget: prefs.input_token_budget.clamp(512, HARD_MAX_INPUT_TOKENS),
                output_token_budget: prefs.output_token_budget.clamp(128, HARD_MAX_OUTPUT_TOKENS),
            }
        };
        prefs.transmission_policy = TransmissionPolicy::ReviewEachRequest;
        prefs.approved_auto_send_repos.clear();
    }

    if prefs.schema_version < 6 {
        // Explicit v1-v5 -> v6 migration: automatic summaries default off and existing manual
        // transmission approvals never silently expand to automatic background summaries.
        prefs.auto_summaries_enabled = false;
        prefs.approved_auto_summary_repos.clear();
    }

    prefs.schema_version = 6;
    prefs.input_token_budget = prefs.input_token_budget.clamp(512, HARD_MAX_INPUT_TOKENS);
    prefs.output_token_budget = prefs.output_token_budget.clamp(128, HARD_MAX_OUTPUT_TOKENS);
    prefs.max_requests_per_session = prefs
        .max_requests_per_session
        .clamp(1, HARD_MAX_REQUESTS_PER_SESSION);

    let mut clean_disabled = Vec::new();
    for entry in prefs.disabled_models.drain(..) {
        if let Some(canonical) = canonical_model_policy_key(prefs.provider, &entry) {
            if !clean_disabled.contains(&canonical) {
                clean_disabled.push(canonical);
                if clean_disabled.len() >= 200 {
                    break;
                }
            }
        }
    }
    prefs.disabled_models = clean_disabled;

    match &mut prefs.model_selection {
        ModelSelection::Automatic => {}
        ModelSelection::Preferred { model_id } => {
            if let Some(normalized) = normalize_bare_model_id(model_id) {
                let effective = if let Some(successor) =
                    deprecation_successor_for_model(&normalized)
                {
                    if is_model_disabled(prefs.provider, successor, &prefs.disabled_models) {
                        None
                    } else {
                        Some(successor.to_string())
                    }
                } else if is_model_disabled(prefs.provider, &normalized, &prefs.disabled_models) {
                    None
                } else {
                    Some(normalized)
                };
                if let Some(id) = effective {
                    *model_id = id.clone();
                    prefs.selected_model = Some(id);
                } else {
                    prefs.model_selection = ModelSelection::Automatic;
                    prefs.selected_model = None;
                }
            } else {
                prefs.model_selection = ModelSelection::Automatic;
                prefs.selected_model = None;
            }
        }
    }

    match &mut prefs.budget_selection {
        BudgetSelection::Automatic => {}
        BudgetSelection::Manual {
            input_token_budget,
            output_token_budget,
        } => {
            *input_token_budget = (*input_token_budget).clamp(512, HARD_MAX_INPUT_TOKENS);
            *output_token_budget = (*output_token_budget).clamp(128, HARD_MAX_OUTPUT_TOKENS);
            prefs.input_token_budget = *input_token_budget;
            prefs.output_token_budget = *output_token_budget;
        }
    }

    if let TransmissionPolicy::SendOnRequestedAction { ref mut repo_id } = prefs.transmission_policy
    {
        let trimmed = repo_id.trim().to_string();
        if trimmed.is_empty() || trimmed.len() > 256 {
            prefs.transmission_policy = TransmissionPolicy::ReviewEachRequest;
        } else {
            *repo_id = trimmed;
        }
    }

    let mut clean_repos = Vec::new();
    for repo in prefs.approved_auto_send_repos.drain(..) {
        let trimmed = repo.trim().to_string();
        if !trimmed.is_empty() && trimmed.len() <= 256 && !clean_repos.contains(&trimmed) {
            clean_repos.push(trimmed);
            if clean_repos.len() >= 64 {
                break;
            }
        }
    }
    if let TransmissionPolicy::SendOnRequestedAction { ref repo_id } = prefs.transmission_policy {
        if !clean_repos.contains(repo_id) && clean_repos.len() < 64 {
            clean_repos.push(repo_id.clone());
        }
    }
    prefs.approved_auto_send_repos = clean_repos;

    let mut clean_summary_repos = Vec::new();
    for repo in prefs.approved_auto_summary_repos.drain(..) {
        let trimmed = repo.trim().to_string();
        if !trimmed.is_empty() && trimmed.len() <= 256 && !clean_summary_repos.contains(&trimmed) {
            clean_summary_repos.push(trimmed);
            if clean_summary_repos.len() >= 64 {
                break;
            }
        }
    }
    prefs.approved_auto_summary_repos = clean_summary_repos;

    if let Some(ref model) = prefs.selected_model {
        let trimmed = model.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            prefs.selected_model = None;
        } else {
            prefs.selected_model = Some(trimmed.to_string());
        }
    }
}

pub fn key_ephemeral_fingerprint(process_nonce: &[u8; 16], key: &SecretString) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(process_nonce);
    hasher.update(b":");
    hasher.update(key.expose().as_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn is_link_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| is_link_or_reparse(&m))
        .unwrap_or(false)
}

fn default_preferences_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|h| {
            PathBuf::from(h)
                .join("Library")
                .join("Application Support")
                .join("prebase")
                .join("ai_settings.json")
        })
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var_os("APPDATA").filter(|v| !v.is_empty()))
            .map(|a| PathBuf::from(a).join("prebase").join("ai_settings.json"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
            Some(PathBuf::from(xdg).join("prebase").join("ai_settings.json"))
        } else {
            std::env::var_os("HOME").map(|h| {
                PathBuf::from(h)
                    .join(".config")
                    .join("prebase")
                    .join("ai_settings.json")
            })
        }
    }
}
