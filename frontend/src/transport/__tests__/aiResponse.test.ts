import { describe, expect, it } from 'vitest';
import { validateAiResult } from '../aiResponse';
const claim = { claim: 'Observed fixture behavior.', claim_type: 'observed_implementation', evidence_ids: ['e1'] };
const envelope = (output: unknown) => ({ request_id: 'request', cached: false, ai_generated: true, output,
  provenance: { repo_id: 'fixture', provider: 'gemini', model_id: 'gemini-test', context: { kind: 'synthetic' },
    context_label: 'Synthetic fixture', payload_digest: 'digest', task_kind: (output as { task_kind?: string })?.task_kind },
  manifest: {}, usage: {}, cited_items: [{ id: 'e1', kind: 'source_excerpt', text: 'fixture', reason: 'fixture' }] });
const base = { schema_version: '1', limitations: [] };
const outputs = [
  { ...base, task_kind: 'diagnostic', status: 'synthetic_ok', brief_observation: 'Synthetic fixture.', evidence_ids: [] },
  { ...base, task_kind: 'repository_overview', summary: 'Repository fixture.', capabilities: [claim], components: [], workflows: [], starting_points: [] },
  { ...base, task_kind: 'architectural_area_overview', summary: 'Area fixture.', contribution: 'Area contribution.', responsibilities: [], connections: [], starting_points: [] },
  { ...base, task_kind: 'branch_comparison_summary', headline: 'Branch fixture.', notable_changes: [], functional_significance: [], inspect_next: [] },
  { ...base, task_kind: 'commit_comparison_summary', headline: 'Commit fixture.', notable_changes: [], functional_significance: [], inspect_next: [] },
  { ...base, task_kind: 'file_overview', purpose: claim, product_contribution: claim, responsibilities: [], key_symbols: [], relationship_notes: [], potential_impact: [], verify_next: [] },
  { ...base, task_kind: 'relationship_overview', summary: claim, product_significance: claim, symbol_and_import_usage: [], data_and_control_influence: [], verify_next: [] },
  {
    ...base,
    schema_version: 'prebase.commit_grouping.v1',
    task_kind: 'commit_grouping',
    groups: [
      {
        id: 'g1',
        label: 'Theme fixture',
        summary: 'Grouped changes.',
        members: [{ commit_id: 'a'.repeat(40), evidence_ids: ['e1'] }],
        evidence_ids: ['e1'],
        limitations: [],
      },
    ],
    ungrouped: [],
  },
  {
    ...base,
    schema_version: 'prebase.multi_branch_overview.v1',
    task_kind: 'multi_branch_overview',
    summary: claim,
    branch_highlights: [{ branch_id: 'feature/a', ...claim }],
    cross_branch_overlaps: [],
    inspect_next: [],
  },
  {
    ...base,
    schema_version: 'prebase.repository_chat.v1',
    task_kind: 'repository_chat',
    summary: 'Repository chat fixture.',
    blocks: [
      {
        kind: 'paragraph',
        heading: 'Summary',
        text: 'Grounded answer.',
        items: [],
        claim_type: 'observed_implementation',
        evidence_ids: ['e1'],
      },
    ],
    suggested_paths: [],
  },
  {
    ...base,
    schema_version: 'prebase.analysis_issue_advice.v1',
    task_kind: 'analysis_issue_advice',
    likely_cause: 'Crate root re-export was not tracked by module-path resolver.',
    suggestions: [
      {
        title: 'Inspect crate root pub use',
        rationale: 'Verify whether the symbol is re-exported from lib.rs.',
        suggested_change: null,
        evidence_ids: ['e1'],
      },
    ],
    how_to_verify: ['Run cargo check --workspace'],
    insufficient_evidence: false,
  },
];
describe('structured AI response boundary', () => {
  it.each(outputs)('accepts the supported $task_kind envelope before rendering', output => {
    expect(validateAiResult(envelope(output)).output.task_kind).toBe(output.task_kind);
  });
  it('rejects an empty/unknown successful response instead of showing an empty result', () => {
    expect(() => validateAiResult({})).toThrow('incomplete or invalid');
    expect(() => validateAiResult(envelope({ ...base, task_kind: 'unknown' }))).toThrow('incomplete or invalid');
  });
  it('rejects missing structured fields, unknown claims and mismatched provenance', () => {
    expect(() => validateAiResult(envelope({ ...outputs[1], capabilities: undefined }))).toThrow();
    expect(() => validateAiResult(envelope({ ...outputs[1], capabilities: [{ ...claim, claim_type: 'invented' }] }))).toThrow();
    const wrong = envelope(outputs[1]); wrong.provenance.task_kind = 'file_overview';
    expect(() => validateAiResult(wrong)).toThrow();
  });
  it('rejects citations absent from the returned evidence and duplicate evidence identities', () => {
    expect(() => validateAiResult(envelope({ ...outputs[1], capabilities: [{ ...claim, evidence_ids: ['missing'] }] }))).toThrow();
    const duplicate = envelope(outputs[1]); duplicate.cited_items.push(duplicate.cited_items[0]);
    expect(() => validateAiResult(duplicate)).toThrow();
    expect(() =>
      validateAiResult(
        envelope({
          ...outputs[7],
          groups: [
            {
              id: 'g1',
              label: '   ',
              summary: 'Summary',
              members: [{ commit_id: 'a'.repeat(40), evidence_ids: ['e1'] }],
              evidence_ids: ['e1'],
              limitations: [],
            },
          ],
        })
      )
    ).toThrow();
    // Valid insufficient_evidence analysis_issue_advice with empty suggestions passes
    expect(
      validateAiResult(
        envelope({
          ...outputs[10],
          suggestions: [],
          insufficient_evidence: true,
          limitations: ['Source excerpt withheld.'],
        })
      ).output.task_kind
    ).toBe('analysis_issue_advice');
    // Invalid: insufficient_evidence=false with empty suggestions is rejected
    expect(() =>
      validateAiResult(envelope({ ...outputs[10], suggestions: [], insufficient_evidence: false }))
    ).toThrow();
    // Invalid: repository_chat block with unknown kind or missing cited id is rejected
    expect(() =>
      validateAiResult(
        envelope({
          ...outputs[9],
          blocks: [{ kind: 'invalid_kind', text: 'x', items: [], claim_type: 'inferred', evidence_ids: [] }],
        })
      )
    ).toThrow();
    expect(() =>
      validateAiResult(
        envelope({
          ...outputs[9],
          blocks: [{ kind: 'paragraph', text: 'x', items: [], claim_type: 'inferred', evidence_ids: ['missing'] }],
        })
      )
    ).toThrow();
  });
});
