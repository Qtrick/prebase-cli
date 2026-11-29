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
}

export type AiContextSelector =
  | { kind: 'synthetic' }
  | { kind: 'working_tree'; published_revision: number }
  | { kind: 'committed'; commit_id: string };

export type DiagnosticMode = 'synthetic' | 'evidence' | 'metadata_only';

export type EvidenceItemKind =
  | 'file_metadata'
  | 'source_excerpt'
  | 'dependency_record'
  | 'analysis_coverage';

export interface EvidenceItem {
  id: string;
  kind: EvidenceItemKind;
  path?: string | null;
  start_line?: number | null;
  end_line?: number | null;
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

export interface PreparedRequestPreview {
  preparation_id: string;
  payload_digest: string;
  provider: AiProviderId;
  destination: string;
  model_id: string;
  task_kind: 'diagnostic';
  schema_version: string;
  config_generation: number;
  expires_in_secs: number;
  manifest: EvidenceManifest;
  items: EvidenceItem[];
  privacy_notice: string;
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

export interface AiUsageMetadata {
  prompt_token_count?: number | null;
  candidates_token_count?: number | null;
  cached_content_token_count?: number | null;
  thoughts_token_count?: number | null;
  total_token_count?: number | null;
  estimated_input_tokens: number;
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
  task_kind: 'diagnostic';
  schema_version: string;
  payload_digest: string;
  captured_at_unix: number;
}

export interface AiRequestResult {
  request_id: string;
  cached: boolean;
  ai_generated: boolean;
  diagnostic: DiagnosticResponse;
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
}

export interface AiSettingsResponse {
  enabled: boolean;
  provider: AiProviderId;
  selected_model: string | null;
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
