use serde::{Deserialize, Serialize};

pub const HARD_MAX_INPUT_TOKENS: u32 = 32_000;
pub const HARD_MAX_OUTPUT_TOKENS: u32 = 16_384;
pub const HARD_MAX_REQUESTS_PER_SESSION: u32 = 50;
pub const DEFAULT_INPUT_TOKENS: u32 = 8_000;
pub const DEFAULT_OUTPUT_TOKENS: u32 = 4_096;
pub const DEFAULT_MAX_REQUESTS_PER_SESSION: u32 = 20;

pub const AI_TASK_SCHEMA_VERSION: &str = "prebase.diagnostic.v1";
pub const AI_PROMPT_VERSION: &str = "diagnostic.v1";
pub const AI_REPO_OVERVIEW_SCHEMA_VERSION: &str = "prebase.repo_overview.v1";
pub const AI_REPO_OVERVIEW_PROMPT_VERSION: &str = "repo_overview.v1";
pub const AI_AREA_OVERVIEW_SCHEMA_VERSION: &str = "prebase.area_overview.v1";
pub const AI_AREA_OVERVIEW_PROMPT_VERSION: &str = "area_overview.v1";
pub const AI_CHANGE_SUMMARY_SCHEMA_VERSION: &str = "prebase.change_summary.v1";
pub const AI_CHANGE_SUMMARY_PROMPT_VERSION: &str = "change_summary.v1";
pub const AI_FILE_OVERVIEW_SCHEMA_VERSION: &str = "prebase.file_overview.v1";
pub const AI_FILE_OVERVIEW_PROMPT_VERSION: &str = "file_overview.v1";
pub const AI_RELATIONSHIP_OVERVIEW_SCHEMA_VERSION: &str = "prebase.relationship_overview.v1";
pub const AI_RELATIONSHIP_OVERVIEW_PROMPT_VERSION: &str = "relationship_overview.v1";
pub const AI_MULTI_BRANCH_OVERVIEW_SCHEMA_VERSION: &str = "prebase.multi_branch_overview.v1";
pub const AI_MULTI_BRANCH_OVERVIEW_PROMPT_VERSION: &str = "multi_branch_overview.v1";
pub const AI_REPO_CHAT_SCHEMA_VERSION: &str = "prebase.repo_chat.v1";
pub const AI_REPO_CHAT_PROMPT_VERSION: &str = "repo_chat.v2";
pub const AI_COMMIT_GROUPING_SCHEMA_VERSION: &str = "prebase.commit_grouping.v1";
pub const AI_COMMIT_GROUPING_PROMPT_VERSION: &str = "commit_grouping.v1";
pub const AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION: &str = "prebase.analysis_issue_advice.v1";
pub const AI_ANALYSIS_ISSUE_ADVICE_PROMPT_VERSION: &str = "analysis_issue_advice.v1";
pub const MAX_GROUPING_COMMITS: usize = 60;
pub const MAX_GROUPING_GROUPS: usize = 8;
pub const MAX_GROUPING_FILES_PER_COMMIT: usize = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AiProviderId {
    #[default]
    Gemini,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CredentialPersistenceMode {
    #[default]
    Native,
    Session,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CredentialSourceKind {
    #[default]
    None,
    NativeVault,
    SessionOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CredentialState {
    #[default]
    Unconfigured,
    SessionOnly,
    Stored,
    UnavailableOrLocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionStatus {
    #[default]
    Untested,
    MetadataVerified,
    InferenceSucceeded,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ModelProtocolProfile {
    #[default]
    GeminiGenerateContentJson,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningEffort {
    #[default]
    Automatic,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
}

impl ReasoningEffort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Automatic => "automatic",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
        }
    }

    pub fn display_label(self) -> &'static str {
        match self {
            Self::Automatic => "Automatic",
            Self::Minimal => "Minimal",
            Self::Low => "Low",
            Self::Medium => "Medium",
            Self::High => "High",
            Self::Xhigh => "Extra High",
        }
    }

    pub fn gemini_level_wire(self) -> Option<&'static str> {
        match self {
            Self::Automatic => None,
            Self::Minimal => Some("MINIMAL"),
            Self::Low => Some("LOW"),
            Self::Medium => Some("MEDIUM"),
            Self::High => Some("HIGH"),
            Self::Xhigh => Some("XHIGH"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ThinkingWireMode {
    #[default]
    None,
    Level,
    Budget,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ModelEffortProfile {
    #[serde(default)]
    pub wire_mode: ThinkingWireMode,
    #[serde(default)]
    pub supported_efforts: Vec<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(deny_unknown_fields)]
pub struct ExecutionOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffort>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AiTriggerMode {
    #[default]
    Manual,
    AutomaticSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RepoAutoSummaryApproval {
    pub repo_id: String,
    pub approved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ToggleModelAvailability {
    pub model_id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelMetadata {
    pub id: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_token_limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_token_limit: Option<u32>,
    pub supported_generation_methods: Vec<String>,
    pub structured_output_supported: bool,
    pub is_recommended: bool,
    pub is_preview: bool,
    #[serde(default)]
    pub is_alias: bool,
    #[serde(default)]
    pub protocol: ModelProtocolProfile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability_evidence: Option<String>,
    #[serde(default)]
    pub effort_profile: ModelEffortProfile,
    #[serde(default)]
    pub is_deprecated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deprecated_successor: Option<String>,
    #[serde(default)]
    pub disabled: bool,
}

impl ModelMetadata {
    /// Positive capability check for `:streamGenerateContent?alt=sse`.
    pub fn supports_streaming(&self) -> bool {
        self.structured_output_supported
            && self
                .supported_generation_methods
                .iter()
                .any(|m| m == "streamGenerateContent" || m == "generateContent")
    }

    /// Positive capability check for Gemini `functionDeclarations` + `thoughtSignature` loop.
    pub fn supports_function_calling(&self) -> bool {
        let lower = self.id.to_ascii_lowercase();
        self.structured_output_supported
            && self
                .supported_generation_methods
                .iter()
                .any(|m| m == "generateContent")
            && (lower.starts_with("gemini-2.5")
                || lower.starts_with("gemini-3")
                || lower.starts_with("gemini-4"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ModelSelection {
    #[default]
    Automatic,
    Preferred {
        model_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum BudgetSelection {
    #[default]
    Automatic,
    Manual {
        input_token_budget: u32,
        output_token_budget: u32,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum TransmissionPolicy {
    #[default]
    ReviewEachRequest,
    SendOnRequestedAction {
        repo_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiPreferences {
    pub schema_version: u32,
    pub enabled: bool,
    #[serde(default)]
    pub provider: AiProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_model: Option<String>,
    #[serde(default)]
    pub model_selection: ModelSelection,
    #[serde(default = "default_input_tokens")]
    pub input_token_budget: u32,
    #[serde(default = "default_output_tokens")]
    pub output_token_budget: u32,
    #[serde(default)]
    pub budget_selection: BudgetSelection,
    #[serde(default)]
    pub transmission_policy: TransmissionPolicy,
    #[serde(default)]
    pub approved_auto_send_repos: Vec<String>,
    #[serde(default = "default_max_requests")]
    pub max_requests_per_session: u32,
    #[serde(default = "default_true")]
    pub cache_enabled: bool,
    #[serde(default)]
    pub has_stored_credential_hint: bool,
    #[serde(default)]
    pub disabled_models: Vec<String>,
    #[serde(default)]
    pub commit_grouping_enabled: bool,
    #[serde(default)]
    pub auto_summaries_enabled: bool,
    #[serde(default)]
    pub approved_auto_summary_repos: Vec<String>,
}

fn default_input_tokens() -> u32 {
    DEFAULT_INPUT_TOKENS
}

fn default_output_tokens() -> u32 {
    DEFAULT_OUTPUT_TOKENS
}

fn default_max_requests() -> u32 {
    DEFAULT_MAX_REQUESTS_PER_SESSION
}

fn default_true() -> bool {
    true
}

impl Default for AiPreferences {
    fn default() -> Self {
        Self {
            schema_version: 6,
            enabled: false,
            provider: AiProviderId::Gemini,
            selected_model: None,
            model_selection: ModelSelection::Automatic,
            input_token_budget: DEFAULT_INPUT_TOKENS,
            output_token_budget: DEFAULT_OUTPUT_TOKENS,
            budget_selection: BudgetSelection::Automatic,
            transmission_policy: TransmissionPolicy::ReviewEachRequest,
            approved_auto_send_repos: Vec::new(),
            max_requests_per_session: DEFAULT_MAX_REQUESTS_PER_SESSION,
            cache_enabled: true,
            has_stored_credential_hint: false,
            disabled_models: Vec::new(),
            commit_grouping_enabled: false,
            auto_summaries_enabled: false,
            approved_auto_summary_repos: Vec::new(),
        }
    }
}

impl AiPreferences {
    pub fn allows_auto_send_for(&self, repo_id: &str) -> bool {
        self.approved_auto_send_repos.iter().any(|r| r == repo_id)
            || matches!(
                &self.transmission_policy,
                TransmissionPolicy::SendOnRequestedAction { repo_id: r } if r == repo_id
            )
    }

    pub fn allows_auto_summary_for(&self, repo_id: &str) -> bool {
        self.enabled
            && self.auto_summaries_enabled
            && self
                .approved_auto_summary_repos
                .iter()
                .any(|r| r == repo_id)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AiContextSelector {
    Synthetic,
    WorkingTree {
        published_revision: u64,
    },
    Committed {
        commit_id: String,
    },
    BranchComparison {
        base_commit: String,
        target_commit: String,
        effective_base_commit: String,
        effective_target_commit: String,
        mode: prebase_git::ComparisonMode,
        #[serde(default)]
        selected_merge_base: Option<String>,
    },
    CommitComparison {
        commit_hash: String,
        #[serde(default)]
        selected_parent_hash: Option<String>,
        is_root_commit: bool,
    },
    MultiBranchComparison {
        reference_commit: String,
        candidate_commits: Vec<String>,
        semantics: String,
    },
    CommitHistoryScope {
        scope_kind: CommitGroupingScopeKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor_commit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_commit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_commit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_filter: Option<String>,
        commit_ids: Vec<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommitGroupingScopeKind {
    LoadedHistory,
    ComparisonUnique,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AiTaskKind {
    #[default]
    Diagnostic,
    RepositoryOverview,
    ArchitecturalAreaOverview,
    BranchComparisonSummary,
    CommitComparisonSummary,
    FileOverview,
    RelationshipOverview,
    MultiBranchOverview,
    RepositoryChat,
    CommitGrouping,
    AnalysisIssueAdvice,
}

impl AiTaskKind {
    pub fn is_summary_task(self) -> bool {
        matches!(
            self,
            AiTaskKind::RepositoryOverview
                | AiTaskKind::ArchitecturalAreaOverview
                | AiTaskKind::BranchComparisonSummary
                | AiTaskKind::CommitComparisonSummary
                | AiTaskKind::FileOverview
                | AiTaskKind::RelationshipOverview
                | AiTaskKind::MultiBranchOverview
        )
    }

    pub fn schema_version(self) -> &'static str {
        match self {
            AiTaskKind::Diagnostic => AI_TASK_SCHEMA_VERSION,
            AiTaskKind::RepositoryOverview => AI_REPO_OVERVIEW_SCHEMA_VERSION,
            AiTaskKind::ArchitecturalAreaOverview => AI_AREA_OVERVIEW_SCHEMA_VERSION,
            AiTaskKind::BranchComparisonSummary | AiTaskKind::CommitComparisonSummary => {
                AI_CHANGE_SUMMARY_SCHEMA_VERSION
            }
            AiTaskKind::FileOverview => AI_FILE_OVERVIEW_SCHEMA_VERSION,
            AiTaskKind::RelationshipOverview => AI_RELATIONSHIP_OVERVIEW_SCHEMA_VERSION,
            AiTaskKind::MultiBranchOverview => AI_MULTI_BRANCH_OVERVIEW_SCHEMA_VERSION,
            AiTaskKind::RepositoryChat => AI_REPO_CHAT_SCHEMA_VERSION,
            AiTaskKind::CommitGrouping => AI_COMMIT_GROUPING_SCHEMA_VERSION,
            AiTaskKind::AnalysisIssueAdvice => AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION,
        }
    }

    pub fn prompt_version(self) -> &'static str {
        match self {
            AiTaskKind::Diagnostic => AI_PROMPT_VERSION,
            AiTaskKind::RepositoryOverview => AI_REPO_OVERVIEW_PROMPT_VERSION,
            AiTaskKind::ArchitecturalAreaOverview => AI_AREA_OVERVIEW_PROMPT_VERSION,
            AiTaskKind::BranchComparisonSummary | AiTaskKind::CommitComparisonSummary => {
                AI_CHANGE_SUMMARY_PROMPT_VERSION
            }
            AiTaskKind::FileOverview => AI_FILE_OVERVIEW_PROMPT_VERSION,
            AiTaskKind::RelationshipOverview => AI_RELATIONSHIP_OVERVIEW_PROMPT_VERSION,
            AiTaskKind::MultiBranchOverview => AI_MULTI_BRANCH_OVERVIEW_PROMPT_VERSION,
            AiTaskKind::RepositoryChat => AI_REPO_CHAT_PROMPT_VERSION,
            AiTaskKind::CommitGrouping => AI_COMMIT_GROUPING_PROMPT_VERSION,
            AiTaskKind::AnalysisIssueAdvice => AI_ANALYSIS_ISSUE_ADVICE_PROMPT_VERSION,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AreaScopeInput {
    pub area_id: String,
    pub area_label: String,
    pub member_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum GraphContextReference {
    File {
        path: String,
    },
    DependencyEdge {
        source_path: String,
        target_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        edge_id: Option<String>,
    },
    Area {
        area_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        area_label: Option<String>,
        #[serde(default)]
        member_paths: Vec<String>,
    },
    Folder {
        path: String,
    },
    AreaConnection {
        source_area_id: String,
        target_area_id: String,
        #[serde(default)]
        source_member_paths: Vec<String>,
        #[serde(default)]
        target_member_paths: Vec<String>,
    },
    AreaSet {
        area_ids: Vec<String>,
        #[serde(default)]
        areas: Vec<AreaScopeInput>,
    },
    FilePair {
        first_path: String,
        second_path: String,
    },
    ComparisonFile {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        side: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
    },
    Commit {
        commit_id: String,
    },
    CommitSet {
        commit_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticMode {
    #[default]
    Synthetic,
    Evidence,
    MetadataOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceItemKind {
    FileMetadata,
    SourceExcerpt,
    DependencyRecord,
    AnalysisCoverage,
    ManifestOrDoc,
    DiffHunk,
    CommitMetadata,
    ComparisonAggregate,
    SymbolDefinition,
    ImpactWitness,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvidenceItem {
    pub id: String,
    pub kind: EvidenceItemKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub side: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_digest: Option<String>,
    pub text: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvidenceOmission {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvidenceManifest {
    pub context: AiContextSelector,
    pub context_label: String,
    pub mode: DiagnosticMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_id: Option<String>,
    pub item_count: usize,
    pub source_file_count: usize,
    pub source_bytes: usize,
    pub estimated_input_tokens: u32,
    pub max_output_tokens: u32,
    pub omitted_count: usize,
    pub omissions: Vec<EvidenceOmission>,
    pub analysis_coverage_summary: String,
    pub context_stale_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiExecutionPlanSummary {
    pub selection_mode: String,
    pub selection_reason: String,
    pub budget_mode: String,
    pub planned_output_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_config: Option<String>,
    pub attempts_used: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_effort: Option<ReasoningEffort>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedRequestPreview {
    pub preparation_id: String,
    pub payload_digest: String,
    pub provider: AiProviderId,
    pub destination: String,
    pub model_id: String,
    pub task_kind: AiTaskKind,
    pub schema_version: String,
    pub config_generation: u64,
    pub expires_in_secs: u64,
    pub manifest: EvidenceManifest,
    pub items: Vec<EvidenceItem>,
    pub privacy_notice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_plan: Option<AiExecutionPlanSummary>,
    #[serde(default)]
    pub trigger_mode: AiTriggerMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticStatus {
    SyntheticOk,
    SufficientEvidence,
    InsufficientEvidence,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DiagnosticResponse {
    pub schema_version: String,
    pub status: DiagnosticStatus,
    pub brief_observation: String,
    pub evidence_ids: Vec<String>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaimType {
    DocumentedIntent,
    ObservedImplementation,
    Inferred,
    Limitation,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct GroundedClaim {
    pub claim: String,
    pub claim_type: ClaimType,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ComponentContribution {
    pub name: String,
    pub role: String,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WorkflowSummary {
    pub title: String,
    pub steps: Vec<String>,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StartingPointSuggestion {
    pub target: String,
    pub reason: String,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AreaConnectionClaim {
    pub target: String,
    pub direction: String,
    pub description: String,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RepositoryOverviewResponse {
    pub schema_version: String,
    pub summary: String,
    pub capabilities: Vec<GroundedClaim>,
    pub components: Vec<ComponentContribution>,
    pub workflows: Vec<WorkflowSummary>,
    pub starting_points: Vec<StartingPointSuggestion>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AreaOverviewResponse {
    pub schema_version: String,
    pub summary: String,
    pub responsibilities: Vec<GroundedClaim>,
    pub contribution: String,
    pub connections: Vec<AreaConnectionClaim>,
    pub starting_points: Vec<StartingPointSuggestion>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ChangeSummaryResponse {
    pub schema_version: String,
    pub headline: String,
    pub notable_changes: Vec<GroundedClaim>,
    pub functional_significance: Vec<GroundedClaim>,
    pub inspect_next: Vec<StartingPointSuggestion>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FileSymbolNote {
    pub name: String,
    pub role: String,
    pub claim_type: ClaimType,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FileImpactScenario {
    pub change_scenario: String,
    pub consequence: String,
    pub claim_type: ClaimType,
    #[serde(default)]
    pub affected_paths: Vec<String>,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FileOverviewResponse {
    pub schema_version: String,
    pub purpose: GroundedClaim,
    pub product_contribution: GroundedClaim,
    pub responsibilities: Vec<GroundedClaim>,
    pub key_symbols: Vec<FileSymbolNote>,
    pub relationship_notes: Vec<GroundedClaim>,
    pub potential_impact: Vec<FileImpactScenario>,
    pub verify_next: Vec<String>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RelationshipOverviewResponse {
    pub schema_version: String,
    pub summary: GroundedClaim,
    pub symbol_and_import_usage: Vec<GroundedClaim>,
    pub data_and_control_influence: Vec<GroundedClaim>,
    pub product_significance: GroundedClaim,
    pub conceptual_or_uncertain_link: Option<GroundedClaim>,
    pub verify_next: Vec<String>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct MultiBranchHighlight {
    pub branch_id: String,
    pub claim: String,
    pub claim_type: ClaimType,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct MultiBranchOverviewResponse {
    pub schema_version: String,
    pub summary: GroundedClaim,
    pub branch_highlights: Vec<MultiBranchHighlight>,
    pub cross_branch_overlaps: Vec<GroundedClaim>,
    pub inspect_next: Vec<StartingPointSuggestion>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ChatHistoryTurn {
    pub role: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatBlockKind {
    Paragraph,
    Bullets,
    Steps,
    CodeNote,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ChatAnswerBlock {
    pub kind: ChatBlockKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default)]
    pub items: Vec<String>,
    pub claim_type: ClaimType,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RepositoryChatResponse {
    pub schema_version: String,
    pub summary: String,
    pub blocks: Vec<ChatAnswerBlock>,
    #[serde(default)]
    pub suggested_paths: Vec<StartingPointSuggestion>,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommitGroupMember {
    pub commit_id: String,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommitThemeGroup {
    pub id: String,
    pub label: String,
    pub summary: String,
    #[serde(default)]
    pub members: Vec<CommitGroupMember>,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default)]
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommitGroupingResponse {
    pub schema_version: String,
    #[serde(default)]
    pub groups: Vec<CommitThemeGroup>,
    #[serde(default)]
    pub ungrouped: Vec<String>,
    #[serde(default)]
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AnalysisIssueSpec {
    pub file_path: String,
    pub issue_kind: String,
    #[serde(default)]
    pub line: Option<usize>,
    #[serde(default)]
    pub column: Option<usize>,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct IssueFixSuggestion {
    pub title: String,
    pub rationale: String,
    #[serde(default)]
    pub suggested_change: Option<String>,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentHandoffMode {
    InvestigateFirst,
    FixIfConfirmed,
    NoChangeExpected,
    InsufficientEvidence,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AgentHandoffPlan {
    pub mode: AgentHandoffMode,
    pub objective: String,
    #[serde(default)]
    pub investigation_steps: Vec<String>,
    #[serde(default)]
    pub conditional_fix_steps: Vec<String>,
    #[serde(default)]
    pub verification_steps: Vec<String>,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub uncertainties: Vec<String>,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AnalysisIssueAdviceResponse {
    pub schema_version: String,
    pub likely_cause: String,
    #[serde(default)]
    pub suggestions: Vec<IssueFixSuggestion>,
    #[serde(default)]
    pub how_to_verify: Vec<String>,
    #[serde(default)]
    pub limitations: Vec<String>,
    #[serde(default)]
    pub insufficient_evidence: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_handoff: Option<AgentHandoffPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_handoff_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "task_kind", rename_all = "snake_case")]
pub enum AiTaskOutput {
    Diagnostic(DiagnosticResponse),
    RepositoryOverview(RepositoryOverviewResponse),
    ArchitecturalAreaOverview(AreaOverviewResponse),
    BranchComparisonSummary(ChangeSummaryResponse),
    CommitComparisonSummary(ChangeSummaryResponse),
    FileOverview(FileOverviewResponse),
    RelationshipOverview(RelationshipOverviewResponse),
    MultiBranchOverview(MultiBranchOverviewResponse),
    RepositoryChat(RepositoryChatResponse),
    CommitGrouping(CommitGroupingResponse),
    AnalysisIssueAdvice(AnalysisIssueAdviceResponse),
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiUsageMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_token_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidates_token_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_content_token_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thoughts_token_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_token_count: Option<u32>,
    pub estimated_input_tokens: u32,
    #[serde(default = "default_one")]
    pub attempts_used: u32,
}

fn default_one() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiProvenance {
    pub repo_id: String,
    pub provider: AiProviderId,
    pub model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_version: Option<String>,
    pub context: AiContextSelector,
    pub context_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_id: Option<String>,
    pub mode: DiagnosticMode,
    pub task_kind: AiTaskKind,
    pub schema_version: String,
    pub payload_digest: String,
    pub captured_at_unix: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_plan: Option<AiExecutionPlanSummary>,
    #[serde(default)]
    pub trigger_mode: AiTriggerMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiRequestResult {
    pub request_id: String,
    pub cached: bool,
    pub ai_generated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<DiagnosticResponse>,
    pub output: AiTaskOutput,
    pub provenance: AiProvenance,
    pub usage: AiUsageMetadata,
    pub cited_items: Vec<EvidenceItem>,
    pub manifest: EvidenceManifest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiOperationEventKind {
    OperationStarted,
    StageStarted,
    StageCompleted,
    StageFailed,
    ToolRequested,
    ToolStarted,
    ToolCompleted,
    ToolFailed,
    ReviewRequired,
    ProviderDispatched,
    ProviderFirstContent,
    ProviderStreamProgress,
    Validating,
    RetryScheduled,
    AnswerReady,
    Canceled,
    Failed,
    Succeeded,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiOperationEvent {
    pub operation_id: String,
    pub seq: u64,
    pub kind: AiOperationEventKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_received: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<AiRequestResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<AiError>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiCacheStats {
    pub entry_count: usize,
    pub approx_bytes: usize,
    pub max_entries: usize,
    pub max_bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiSessionUsageSummary {
    pub outbound_attempts: u32,
    pub max_requests_per_session: u32,
    pub cache_hits: u32,
    pub metadata_refreshes: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiSettingsResponse {
    #[serde(default)]
    pub repo_id: String,
    pub enabled: bool,
    #[serde(default)]
    pub provider: AiProviderId,
    pub selected_model: Option<String>,
    pub model_selection: ModelSelection,
    pub budget_selection: BudgetSelection,
    pub transmission_policy: TransmissionPolicy,
    #[serde(default)]
    pub approved_auto_send_repos: Vec<String>,
    #[serde(default)]
    pub disabled_models: Vec<String>,
    #[serde(default)]
    pub commit_grouping_enabled: bool,
    #[serde(default)]
    pub auto_summaries_enabled: bool,
    #[serde(default)]
    pub approved_auto_summary_repos: Vec<String>,
    #[serde(default)]
    pub auto_summary_generation: u64,
    #[serde(default)]
    pub policy_generation: u64,
    pub effective_model_id: Option<String>,
    pub effective_model_reason: Option<String>,
    pub credential_state: CredentialState,
    pub credential_source: CredentialSourceKind,
    pub native_vault_backend: String,
    pub connection_status: ConnectionStatus,
    pub last_connection_message: Option<String>,
    pub config_generation: u64,
    pub input_token_budget: u32,
    pub output_token_budget: u32,
    pub max_requests_per_session: u32,
    pub hard_max_input_tokens: u32,
    pub hard_max_output_tokens: u32,
    pub hard_max_requests_per_session: u32,
    pub cache_enabled: bool,
    pub cache_stats: AiCacheStats,
    pub session_usage: AiSessionUsageSummary,
    pub models: Vec<ModelMetadata>,
    pub models_cached_at_unix: Option<u64>,
    pub models_partial: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiErrorCode {
    Disabled,
    Unconfigured,
    CredentialStoreUnavailable,
    InvalidKey,
    PermissionDenied,
    ModelIncompatible,
    ConfigurationChanged,
    InvalidPreparation,
    ConsentRequired,
    ContextUnavailable,
    ContextStale,
    NoEligibleEvidence,
    BudgetExceeded,
    Busy,
    RateLimited,
    RequestTooLarge,
    NetworkError,
    Timeout,
    UpstreamUnavailable,
    UpstreamMalformed,
    BlockedSafety,
    Truncated,
    InvalidStructuredResponse,
    InvalidEvidenceCitation,
    Canceled,
    InternalError,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiError {
    pub code: AiErrorCode,
    pub message: String,
    pub retryable: bool,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
}

impl AiError {
    pub fn new(
        code: AiErrorCode,
        message: impl Into<String>,
        retryable: bool,
        action: impl Into<String>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
            action: action.into(),
            retry_after_secs: None,
        }
    }

    pub fn with_retry_after(mut self, secs: Option<u64>) -> Self {
        self.retry_after_secs = secs;
        self
    }

    pub fn http_status(&self) -> axum::http::StatusCode {
        use axum::http::StatusCode;
        match self.code {
            AiErrorCode::Disabled
            | AiErrorCode::Unconfigured
            | AiErrorCode::InvalidPreparation
            | AiErrorCode::ConsentRequired
            | AiErrorCode::ModelIncompatible
            | AiErrorCode::NoEligibleEvidence => StatusCode::BAD_REQUEST,
            AiErrorCode::InvalidKey | AiErrorCode::PermissionDenied => StatusCode::UNAUTHORIZED,
            AiErrorCode::ContextUnavailable => StatusCode::NOT_FOUND,
            AiErrorCode::ConfigurationChanged | AiErrorCode::ContextStale => StatusCode::CONFLICT,
            AiErrorCode::RequestTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            AiErrorCode::BudgetExceeded | AiErrorCode::RateLimited | AiErrorCode::Busy => {
                StatusCode::TOO_MANY_REQUESTS
            }
            AiErrorCode::Timeout => StatusCode::GATEWAY_TIMEOUT,
            AiErrorCode::BlockedSafety | AiErrorCode::Truncated => StatusCode::UNPROCESSABLE_ENTITY,
            AiErrorCode::Canceled => StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
            AiErrorCode::CredentialStoreUnavailable
            | AiErrorCode::NetworkError
            | AiErrorCode::UpstreamUnavailable
            | AiErrorCode::UpstreamMalformed
            | AiErrorCode::InvalidStructuredResponse
            | AiErrorCode::InvalidEvidenceCitation => StatusCode::BAD_GATEWAY,
            AiErrorCode::InternalError => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}
