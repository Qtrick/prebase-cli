import { AiApiError, AiRequestResult, AiTaskOutput } from '../types/ai';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
const CLAIM_TYPES = new Set(['documented_intent', 'observed_implementation', 'inferred', 'limitation']);
const CHAT_BLOCK_KINDS = new Set(['paragraph', 'bullets', 'steps', 'code_note']);

/** Validate the server/provider boundary before any structured renderer receives data. */
export function validateAiResult(value: unknown): AiRequestResult {
  const bad = () => { throw new AiApiError({ code: 'invalid_response', message: 'The AI response was incomplete or invalid.',
    action: 'Prepare a fresh request. No additional request was sent automatically.', retryable: false }); };
  if (!record(value) || !nonempty(value.request_id) || typeof value.cached !== 'boolean' || value.ai_generated !== true ||
      !record(value.output) || !record(value.provenance) || !record(value.manifest) || !record(value.usage) ||
      !Array.isArray(value.cited_items)) return bad();
  const output = value.output;
  const provenance = value.provenance;
  if (!nonempty(provenance.repo_id) || provenance.provider !== 'gemini' || !nonempty(provenance.model_id) ||
      !record(provenance.context) || !nonempty(provenance.context_label) || !nonempty(provenance.payload_digest) ||
      output.task_kind !== provenance.task_kind || !nonempty(output.schema_version) || !strings(output.limitations)) return bad();
  const evidenceIds = new Set<string>();
  for (const item of value.cited_items) {
    if (!record(item) || !nonempty(item.id) || typeof item.kind !== 'string' || typeof item.text !== 'string' ||
        typeof item.reason !== 'string' || evidenceIds.has(item.id as string)) return bad();
    evidenceIds.add(item.id as string);
  }
  const citations = (entry: unknown) => strings(entry) && entry.every((id) => evidenceIds.has(id));
  const claim = (entry: unknown): boolean => record(entry) && nonempty(entry.claim) &&
    CLAIM_TYPES.has(String(entry.claim_type)) && citations(entry.evidence_ids);
  const list = (field: unknown, valid: (entry: unknown) => boolean) => Array.isArray(field) && field.every(valid);
  const start = (entry: unknown) => record(entry) && nonempty(entry.target) && nonempty(entry.reason) && citations(entry.evidence_ids);

  const taskKind = output.task_kind as AiTaskOutput['task_kind'];
  let valid = false;
  switch (taskKind) {
    case 'diagnostic':
      valid = ['synthetic_ok', 'sufficient_evidence', 'insufficient_evidence'].includes(String(output.status)) &&
        nonempty(output.brief_observation) && citations(output.evidence_ids); break;
    case 'repository_overview':
      valid = nonempty(output.summary) && list(output.capabilities, claim) && list(output.starting_points, start) &&
        list(output.components, (item) => record(item) && nonempty(item.name) && nonempty(item.role) && citations(item.evidence_ids)) &&
        list(output.workflows, (item) => record(item) && nonempty(item.title) && strings(item.steps) && citations(item.evidence_ids)); break;
    case 'architectural_area_overview':
      valid = nonempty(output.summary) && nonempty(output.contribution) && list(output.responsibilities, claim) &&
        list(output.starting_points, start) && list(output.connections, (item) => record(item) && nonempty(item.target) &&
          nonempty(item.description) && ['incoming', 'outgoing'].includes(String(item.direction)) && citations(item.evidence_ids)); break;
    case 'branch_comparison_summary':
    case 'commit_comparison_summary':
      valid = nonempty(output.headline) && list(output.notable_changes, claim) && list(output.functional_significance, claim) && list(output.inspect_next, start); break;
    case 'file_overview':
      valid = claim(output.purpose) && claim(output.product_contribution) && list(output.responsibilities, claim) &&
        list(output.relationship_notes, claim) && strings(output.verify_next) && list(output.key_symbols, (item) => record(item) &&
          claim({ ...item, claim: item.role }) && nonempty(item.name)) && list(output.potential_impact, (item) => record(item) &&
          claim({ ...item, claim: item.consequence }) && nonempty(item.change_scenario) && strings(item.affected_paths)); break;
    case 'relationship_overview':
      valid = claim(output.summary) && claim(output.product_significance) && list(output.symbol_and_import_usage, claim) &&
        list(output.data_and_control_influence, claim) && strings(output.verify_next) &&
        (output.conceptual_or_uncertain_link == null || claim(output.conceptual_or_uncertain_link)); break;
    case 'multi_branch_overview':
      valid = claim(output.summary) &&
        list(output.branch_highlights, (item) => record(item) && nonempty(item.branch_id) && claim(item)) &&
        list(output.cross_branch_overlaps, claim) && list(output.inspect_next, start); break;
    case 'repository_chat':
      valid = nonempty(output.summary) &&
        Array.isArray(output.blocks) && output.blocks.length > 0 &&
        list(output.blocks, (item) =>
          record(item) &&
          CHAT_BLOCK_KINDS.has(String(item.kind)) &&
          CLAIM_TYPES.has(String(item.claim_type)) &&
          citations(item.evidence_ids) &&
          (item.heading == null || typeof item.heading === 'string') &&
          (item.text == null || typeof item.text === 'string') &&
          strings(item.items) &&
          (nonempty(item.text) || (item.items as string[]).length > 0)
        ) &&
        list(output.suggested_paths, start); break;
    case 'commit_grouping':
      valid = list(
        output.groups,
        (group) =>
          record(group) &&
          nonempty(group.id) &&
          nonempty(group.label) &&
          nonempty(group.summary) &&
          list(
            group.members,
            (member) =>
              record(member) &&
              nonempty(member.commit_id) &&
              citations(member.evidence_ids)
          ) &&
          citations(group.evidence_ids) &&
          strings(group.limitations)
      ) && strings(output.ungrouped); break;
    case 'analysis_issue_advice':
      valid = nonempty(output.likely_cause) &&
        typeof output.insufficient_evidence === 'boolean' &&
        strings(output.how_to_verify) &&
        list(
          output.suggestions,
          (s) =>
            record(s) &&
            nonempty(s.title) &&
            nonempty(s.rationale) &&
            (s.suggested_change == null || typeof s.suggested_change === 'string') &&
            citations(s.evidence_ids)
        ) &&
        (output.insufficient_evidence === true || (output.suggestions as unknown[]).length > 0);
      if (valid && output.agent_handoff != null) {
        const h = output.agent_handoff;
        const handoffOk =
          record(h) &&
          (h.mode === 'investigate_first' ||
            h.mode === 'fix_if_confirmed' ||
            h.mode === 'no_change_expected' ||
            h.mode === 'insufficient_evidence') &&
          nonempty(h.objective) &&
          strings(h.investigation_steps) &&
          strings(h.conditional_fix_steps) &&
          strings(h.verification_steps) &&
          strings(h.acceptance_criteria) &&
          strings(h.uncertainties) &&
          Array.isArray(h.evidence_ids) &&
          citations(h.evidence_ids);
        if (!handoffOk) {
          (output as Record<string, unknown>).agent_handoff = null;
          (output as Record<string, unknown>).agent_handoff_warning =
            'Agent handoff unavailable: handoff payload failed validation.';
        }
      }
      break;
    default: {
      const _exhaustive: never = taskKind;
      void _exhaustive;
      valid = false;
    }
  }
  if (!valid) return bad();
  return value as unknown as AiRequestResult;
}
