export type AiProviderId = 'gemini';

export type CredentialPersistenceMode = 'native' | 'session';

export type CredentialSourceKind = 'none' | 'native_vault' | 'session_only';

export type CredentialState =
  | 'unconfigured'
  | 'session_only'
  | 'stored'
  | 'unavailable_or_locked';

export type ConnectionStatus =
  | 'untested'
  | 'metadata_verified'
  | 'inference_succeeded'
  | 'failed';

export type ReasoningEffort =
  | 'automatic'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh';

export type ThinkingWireMode = 'none' | 'level' | 'budget';

export interface ModelEffortProfile {
  wire_mode: ThinkingWireMode;
  supported_efforts: ReasoningEffort[];
  default_effort?: ReasoningEffort | null;
}

export interface ExecutionOptions {
  model_selection?: ModelSelection;
  reasoning_effort?: ReasoningEffort;
}

export interface ToggleModelAvailability {
  model_id: string;
  enabled: boolean;
}

export interface ModelMetadata {
  id: string;
  display_name: string;
  version?: string | null;
  description?: string | null;
  input_token_limit?: number | null;
  output_token_limit?: number | null;
  supported_generation_methods: string[];
  structured_output_supported: boolean;
  is_recommended: boolean;
  is_preview: boolean;
  is_alias?: boolean;
  protocol?: 'gemini_generate_content_json';
  capability_evidence?: string;
  effort_profile?: ModelEffortProfile;
  is_deprecated?: boolean;
  deprecated_successor?: string | null;
  disabled?: boolean;
}

export type AiContextSelector =
  | { kind: 'synthetic' }
  | { kind: 'working_tree'; published_revision: number }
  | { kind: 'committed'; commit_id: string }
  | {
      kind: 'branch_comparison';
      base_commit: string;
      target_commit: string;
      effective_base_commit: string;
      effective_target_commit: string;
      mode: 'tip' | 'base_divergence' | 'target_divergence';
      selected_merge_base?: string | null;
    }
  | {
      kind: 'commit_comparison';
      commit_hash: string;
      selected_parent_hash?: string | null;
      is_root_commit: boolean;
    }
  | {
      kind: 'multi_branch_comparison';
      reference_commit: string;
      candidate_commits: string[];
      semantics: string;
    }
  | {
      kind: 'commit_history_scope';
      scope_kind: CommitGroupingScopeKind;
      anchor_commit?: string | null;
      base_commit?: string | null;
      target_commit?: string | null;
      file_filter?: string | null;
      commit_ids: string[];
    };

export type CommitGroupingScopeKind = 'loaded_history' | 'comparison_unique';

export type AiTaskKind =
  | 'diagnostic'
  | 'repository_overview'
  | 'architectural_area_overview'
  | 'branch_comparison_summary'
  | 'commit_comparison_summary'
  | 'file_overview'
  | 'relationship_overview'
  | 'multi_branch_overview'
  | 'repository_chat'
  | 'commit_grouping'
  | 'analysis_issue_advice';

export interface AnalysisIssueSpec {
  file_path: string;
  issue_kind: string;
  line?: number | null;
  column?: number | null;
  message?: string | null;
}

export interface IssueFixSuggestion {
  title: string;
  rationale: string;
  suggested_change?: string | null;
  evidence_ids: string[];
}

export type AgentHandoffMode =
  | 'investigate_first'
  | 'fix_if_confirmed'
  | 'no_change_expected'
  | 'insufficient_evidence';

export interface AgentHandoffPlan {
  mode: AgentHandoffMode;
  objective: string;
  investigation_steps: string[];
  conditional_fix_steps: string[];
  verification_steps: string[];
  acceptance_criteria: string[];
  uncertainties: string[];
  evidence_ids: string[];
}

export interface AnalysisIssueAdviceResponse {
  schema_version: string;
  likely_cause: string;
  suggestions: IssueFixSuggestion[];
  how_to_verify: string[];
  limitations: string[];
  insufficient_evidence: boolean;
  agent_handoff?: AgentHandoffPlan | null;
  agent_handoff_warning?: string | null;
}

export interface AreaScopeInput {
  area_id: string;
  area_label: string;
  member_paths: string[];
}

export type GraphContextReference =
  | { kind: 'file'; path: string }
  | {
      kind: 'dependency_edge';
      source_path: string;
      target_path: string;
      edge_id?: string | null;
    }
  | {
      kind: 'area';
      area_id: string;
      area_label?: string | null;
      member_paths?: string[];
    }
  | { kind: 'folder'; path: string }
  | {
      kind: 'area_connection';
      source_area_id: string;
      target_area_id: string;
      source_member_paths?: string[];
      target_member_paths?: string[];
    }
  | {
      kind: 'area_set';
      area_ids: string[];
      areas?: AreaScopeInput[];
    }
  | {
      kind: 'file_pair';
      first_path: string;
      second_path: string;
    }
  | {
      kind: 'comparison_file';
      path: string;
      old_path?: string | null;
      side?: string | null;
      status?: string | null;
    }
  | {
      kind: 'commit';
      commit_id: string;
    }
  | {
      kind: 'commit_set';
      commit_ids: string[];
      label?: string | null;
    };

export type DiagnosticMode = 'synthetic' | 'evidence' | 'metadata_only';

export type EvidenceItemKind =
  | 'file_metadata'
  | 'source_excerpt'
  | 'dependency_record'
  | 'analysis_coverage'
  | 'manifest_or_doc'
  | 'diff_hunk'
  | 'commit_metadata'
  | 'comparison_aggregate'
  | 'symbol_definition'
  | 'impact_witness';

export interface EvidenceItem {
  id: string;
  kind: EvidenceItemKind;
  path?: string | null;
  start_line?: number | null;
  end_line?: number | null;
  side?: string | null;
  commit_id?: string | null;
  content_digest?: string | null;
  text: string;
  reason: string;
}

export interface EvidenceOmission {
  label?: string | null;
  reason: string;
}

export interface EvidenceManifest {
  context: AiContextSelector;
  context_label: string;
  mode: DiagnosticMode;
  target_file?: string | null;
  tree_id?: string | null;
  item_count: number;
  source_file_count: number;
  source_bytes: number;
  estimated_input_tokens: number;
  max_output_tokens: number;
  omitted_count: number;
  omissions: EvidenceOmission[];
  analysis_coverage_summary: string;
  context_stale_warning?: string | null;
}

export type ModelSelection =
  | { mode: 'automatic' }
  | { mode: 'preferred'; model_id: string };

export type BudgetSelection =
  | { mode: 'automatic' }
  | {
      mode: 'manual';
      input_token_budget: number;
      output_token_budget: number;
    };

export type TransmissionPolicy =
  | { mode: 'review_each_request' }
  | { mode: 'send_on_requested_action'; repo_id: string };

export interface AiExecutionPlanSummary {
  selection_mode: string;
  selection_reason: string;
  budget_mode: string;
  planned_output_tokens: number;
  thinking_config?: string | null;
  attempts_used: number;
  requested_effort?: ReasoningEffort | null;
  resolved_effort?: ReasoningEffort | null;
}

export type AiTriggerMode = 'manual' | 'automatic_summary';

export interface RepoAutoSummaryApproval {
  repo_id: string;
  approved: boolean;
}

export interface AiReadinessState {
  enabled: boolean;
  configured: boolean;
  sendOnRequestedAction?: boolean;
  autoSummariesEnabled?: boolean;
  autoSummaryApprovedForRepo?: boolean;
  autoSummaryGeneration?: number;
  repoId?: string;
}

export interface PreparedRequestPreview {
  preparation_id: string;
  payload_digest: string;
  provider: AiProviderId;
  destination: string;
  model_id: string;
  task_kind: AiTaskKind;
  trigger_mode?: AiTriggerMode;
  schema_version: string;
  config_generation: number;
  expires_in_secs: number;
  manifest: EvidenceManifest;
  items: EvidenceItem[];
  privacy_notice: string;
  execution_plan?: AiExecutionPlanSummary | null;
}

export type DiagnosticStatus =
  | 'synthetic_ok'
  | 'sufficient_evidence'
  | 'insufficient_evidence';

export interface DiagnosticResponse {
  schema_version: string;
  status: DiagnosticStatus;
  brief_observation: string;
  evidence_ids: string[];
  limitations: string[];
}

export type ClaimType =
  | 'documented_intent'
  | 'observed_implementation'
  | 'inferred'
  | 'limitation';

export interface GroundedClaim {
  claim: string;
  claim_type: ClaimType;
  evidence_ids: string[];
}

export interface ComponentContribution {
  name: string;
  role: string;
  evidence_ids: string[];
}

export interface WorkflowSummary {
  title: string;
  steps: string[];
  evidence_ids: string[];
}

export interface StartingPointSuggestion {
  target: string;
  reason: string;
  evidence_ids: string[];
}

export interface AreaConnectionClaim {
  target: string;
  direction: 'outgoing' | 'incoming';
  description: string;
  evidence_ids: string[];
}

export interface RepositoryOverviewResponse {
  schema_version: string;
  summary: string;
  capabilities: GroundedClaim[];
  components: ComponentContribution[];
  workflows: WorkflowSummary[];
  starting_points: StartingPointSuggestion[];
  limitations: string[];
}

export interface AreaOverviewResponse {
  schema_version: string;
  summary: string;
  responsibilities: GroundedClaim[];
  contribution: string;
  connections: AreaConnectionClaim[];
  starting_points: StartingPointSuggestion[];
  limitations: string[];
}

export interface ChangeSummaryResponse {
  schema_version: string;
  headline: string;
  notable_changes: GroundedClaim[];
  functional_significance: GroundedClaim[];
  inspect_next: StartingPointSuggestion[];
  limitations: string[];
}

export interface FileSymbolNote {
  name: string;
  role: string;
  claim_type: ClaimType;
  evidence_ids: string[];
}

export interface FileImpactScenario {
  change_scenario: string;
  consequence: string;
  claim_type: ClaimType;
  affected_paths: string[];
  evidence_ids: string[];
}

export interface FileOverviewResponse {
  schema_version: string;
  purpose: GroundedClaim;
  product_contribution: GroundedClaim;
  responsibilities: GroundedClaim[];
  key_symbols: FileSymbolNote[];
  relationship_notes: GroundedClaim[];
  potential_impact: FileImpactScenario[];
  verify_next: string[];
  limitations: string[];
}

export interface RelationshipOverviewResponse {
  schema_version: string;
  summary: GroundedClaim;
  symbol_and_import_usage: GroundedClaim[];
  data_and_control_influence: GroundedClaim[];
  product_significance: GroundedClaim;
  conceptual_or_uncertain_link?: GroundedClaim | null;
  verify_next: string[];
  limitations: string[];
}

export interface MultiBranchHighlight {
  branch_id: string;
  claim: string;
  claim_type: ClaimType;
  evidence_ids: string[];
}

export interface MultiBranchOverviewResponse {
  schema_version: string;
  summary: GroundedClaim;
  branch_highlights: MultiBranchHighlight[];
  cross_branch_overlaps: GroundedClaim[];
  inspect_next: StartingPointSuggestion[];
  limitations: string[];
}

export interface ChatHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export type ChatBlockKind = 'paragraph' | 'bullets' | 'steps' | 'code_note';

export interface ChatAnswerBlock {
  kind: ChatBlockKind;
  heading?: string | null;
  text?: string | null;
  items: string[];
  claim_type: ClaimType;
  evidence_ids: string[];
}

export interface RepositoryChatResponse {
  schema_version: string;
  summary: string;
  blocks: ChatAnswerBlock[];
  suggested_paths: StartingPointSuggestion[];
  limitations: string[];
}

export interface CommitGroupMember {
  commit_id: string;
  evidence_ids: string[];
}

export interface CommitThemeGroup {
  id: string;
  label: string;
  summary: string;
  members: CommitGroupMember[];
  evidence_ids: string[];
  limitations: string[];
}

export interface CommitGroupingResponse {
  schema_version: string;
  groups: CommitThemeGroup[];
  ungrouped: string[];
  limitations: string[];
}

export type AiTaskOutput =
  | ({ task_kind: 'diagnostic' } & DiagnosticResponse)
  | ({ task_kind: 'repository_overview' } & RepositoryOverviewResponse)
  | ({ task_kind: 'architectural_area_overview' } & AreaOverviewResponse)
  | ({ task_kind: 'branch_comparison_summary' } & ChangeSummaryResponse)
  | ({ task_kind: 'commit_comparison_summary' } & ChangeSummaryResponse)
  | ({ task_kind: 'file_overview' } & FileOverviewResponse)
  | ({ task_kind: 'relationship_overview' } & RelationshipOverviewResponse)
  | ({ task_kind: 'multi_branch_overview' } & MultiBranchOverviewResponse)
  | ({ task_kind: 'repository_chat' } & RepositoryChatResponse)
  | ({ task_kind: 'commit_grouping' } & CommitGroupingResponse)
  | ({ task_kind: 'analysis_issue_advice' } & AnalysisIssueAdviceResponse);

export interface AiUsageMetadata {
  prompt_token_count?: number | null;
  candidates_token_count?: number | null;
  cached_content_token_count?: number | null;
  thoughts_token_count?: number | null;
  total_token_count?: number | null;
  estimated_input_tokens: number;
  attempts_used?: number;
}

export interface AiProvenance {
  repo_id: string;
  provider: AiProviderId;
  model_id: string;
  model_version?: string | null;
  context: AiContextSelector;
  context_label: string;
  tree_id?: string | null;
  mode: DiagnosticMode;
  task_kind: AiTaskKind;
  trigger_mode?: AiTriggerMode;
  schema_version: string;
  payload_digest: string;
  captured_at_unix: number;
}

export interface AiOperationEvent {
  operation_id: string;
  seq: number;
  kind:
    | 'operation_started'
    | 'stage_started'
    | 'stage_completed'
    | 'stage_failed'
    | 'tool_requested'
    | 'tool_started'
    | 'tool_completed'
    | 'tool_failed'
    | 'review_required'
    | 'provider_dispatched'
    | 'provider_first_content'
    | 'provider_stream_progress'
    | 'validating'
    | 'retry_scheduled'
    | 'answer_ready'
    | 'canceled'
    | 'failed'
    | 'succeeded';
  stage?: string | null;
  message: string;
  attempt?: number | null;
  elapsed_ms?: number | null;
  bytes_received?: number | null;
  result?: AiRequestResult | null;
  error?: AiErrorEnvelope | null;
}

export interface AiRequestResult {
  request_id: string;
  cached: boolean;
  ai_generated: boolean;
  diagnostic?: DiagnosticResponse | null;
  output: AiTaskOutput;
  provenance: AiProvenance;
  usage: AiUsageMetadata;
  cited_items: EvidenceItem[];
  manifest: EvidenceManifest;
}

export interface AiCacheStats {
  entry_count: number;
  approx_bytes: number;
  max_entries: number;
  max_bytes: number;
}

export interface AiSessionUsageSummary {
  outbound_attempts: number;
  max_requests_per_session: number;
  cache_hits: number;
  metadata_refreshes?: number;
}

export interface AiSettingsResponse {
  repo_id?: string;
  enabled: boolean;
  provider: AiProviderId;
  selected_model: string | null;
  model_selection?: ModelSelection;
  budget_selection?: BudgetSelection;
  transmission_policy?: TransmissionPolicy;
  approved_auto_send_repos?: string[];
  disabled_models?: string[];
  commit_grouping_enabled?: boolean;
  auto_summaries_enabled?: boolean;
  approved_auto_summary_repos?: string[];
  auto_summary_generation?: number;
  policy_generation?: number;
  effective_model_id?: string | null;
  effective_model_reason?: string | null;
  credential_state: CredentialState;
  credential_source: CredentialSourceKind;
  native_vault_backend: string;
  connection_status: ConnectionStatus;
  last_connection_message: string | null;
  config_generation: number;
  input_token_budget: number;
  output_token_budget: number;
  max_requests_per_session: number;
  hard_max_input_tokens: number;
  hard_max_output_tokens: number;
  hard_max_requests_per_session: number;
  cache_enabled: boolean;
  cache_stats: AiCacheStats;
  session_usage: AiSessionUsageSummary;
  models: ModelMetadata[];
  models_cached_at_unix: number | null;
  models_partial: boolean;
}

export interface AiErrorEnvelope {
  code: string;
  message: string;
  retryable: boolean;
  action: string;
  retry_after_secs?: number | null;
}

export class AiApiError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly action: string;
  readonly retryAfterSecs?: number | null;

  constructor(envelope: AiErrorEnvelope) {
    super(envelope.message);
    this.name = 'AiApiError';
    this.code = envelope.code;
    this.retryable = envelope.retryable;
    this.action = envelope.action;
    this.retryAfterSecs = envelope.retry_after_secs;
  }
}
