import { describe, expect, it } from 'vitest';
import { projectSnapshotForScope } from '../graphPresentation';
import { formatAgentHandoffMarkdown, countApprovedExcerpts } from '../agentHandoff';
import { validateAiResult } from '../../transport/aiResponse';
import type { GraphSnapshot } from '../../types/graph';
import type { AiRequestResult } from '../../types/ai';

describe('Campaign 36: projectSnapshotForScope', () => {
  const baseSnapshot: GraphSnapshot = {
    schema_version: '1.2.0',
    repository_id: 'repo-c36',
    revision: 1,
    nodes: [
      {
        id: 'crates/a/Cargo.toml',
        relative_path: 'crates/a/Cargo.toml',
        filename: 'Cargo.toml',
        language: 'toml',
        size_bytes: 100,
        file_kind: 'Config',
        analysis_status: 'Unsupported',
        direct_dependency_count: 0,
        direct_dependent_count: 0,
      },
      {
        id: 'crates/b/Cargo.toml',
        relative_path: 'crates/b/Cargo.toml',
        filename: 'Cargo.toml',
        language: 'toml',
        size_bytes: 100,
        file_kind: 'Config',
        analysis_status: 'Unsupported',
        direct_dependency_count: 0,
        direct_dependent_count: 0,
      },
      {
        id: 'crates/a/src/lib.rs',
        relative_path: 'crates/a/src/lib.rs',
        filename: 'lib.rs',
        language: 'rust',
        size_bytes: 120,
        file_kind: 'Source',
        analysis_status: 'Analyzed',
        direct_dependency_count: 1,
        direct_dependent_count: 0,
      },
      {
        id: 'crates/b/src/lib.rs',
        relative_path: 'crates/b/src/lib.rs',
        filename: 'lib.rs',
        language: 'rust',
        size_bytes: 120,
        file_kind: 'Source',
        analysis_status: 'Analyzed',
        direct_dependency_count: 0,
        direct_dependent_count: 1,
      },
    ],
    edges: [
      {
        id: 'crates/a/src/lib.rs->crates/b/src/lib.rs',
        source_file_id: 'crates/a/src/lib.rs',
        target_file_id: 'crates/b/src/lib.rs',
        relationship_kind: 'Import',
        resolution_status: 'ResolvedInternal',
        evidence: [
          {
            source_file_id: 'crates/a/src/lib.rs',
            import_specifier: 'b::ok',
            line: 1,
            column: 1,
            relationship_kind: 'Import',
            is_type_only: false,
          },
        ],
      },
    ],
    declared_edges: [
      {
        id: 'declared:crates/a/Cargo.toml->crates/b/Cargo.toml',
        source_file_id: 'crates/a/Cargo.toml',
        target_file_id: 'crates/b/Cargo.toml',
        category: 'package_dependency',
        resolution_status: 'ResolvedInternal',
        evidence: [
          {
            origin_file_id: 'crates/a/Cargo.toml',
            mechanism: 'cargo_path',
            key_or_specifier: 'dependencies.b',
            target_literal: '../b',
            status_label: 'declared',
          },
        ],
      },
    ],
    coverage: {
      total_discovered: 4,
      total_analyzed: 2,
      total_excluded: 0,
      total_issues: 0,
      is_complete: true,
    },
    issues: [],
  };

  it('preserves exact source snapshot reference for source scope', () => {
    expect(projectSnapshotForScope(baseSnapshot, 'source')).toBe(baseSnapshot);
  });

  it('projects only declared edges and updates degree counts in declared scope', () => {
    const declared = projectSnapshotForScope(baseSnapshot, 'declared')!;
    expect(declared.edges).toHaveLength(1);
    expect(declared.edges[0].source_file_id).toBe('crates/a/Cargo.toml');
    expect(declared.nodes.find((n) => n.id === 'crates/a/Cargo.toml')?.direct_dependency_count).toBe(1);
    expect(declared.nodes.find((n) => n.id === 'crates/a/src/lib.rs')?.direct_dependency_count).toBe(0);
  });

  it('preserves true typed Declared and ApiContract facets without fake Import coercion', () => {
    const withApi: GraphSnapshot = {
      ...baseSnapshot,
      interface_edges: [
        {
          id: 'interface:crates/a/src/lib.rs->crates/b/src/lib.rs',
          source_file_id: 'crates/a/src/lib.rs',
          target_file_id: 'crates/b/src/lib.rs',
          category: 'api_call',
          resolution_status: 'ResolvedInternal',
          evidence: [
            {
              origin_file_id: 'crates/a/src/lib.rs',
              mechanism: 'fetch',
              http_method: 'GET',
              route_or_contract: '/api/v1/snapshot',
              status_label: 'resolved',
            },
          ],
        },
      ],
    };

    const declared = projectSnapshotForScope(withApi, 'declared')!;
    expect(declared.edges[0].relationship_kind).toBe('Declared');
    expect(declared.edges[0].evidence).toHaveLength(0);
    expect(declared.edges[0].declared_edge?.category).toBe('package_dependency');

    const apiProj = projectSnapshotForScope(withApi, 'api')!;
    expect(apiProj.edges).toHaveLength(1);
    expect(apiProj.edges[0].relationship_kind).toBe('ApiContract');
    expect(apiProj.edges[0].evidence).toHaveLength(0);
    expect(apiProj.edges[0].interface_edge?.category).toBe('api_call');

    const withOperational: GraphSnapshot = {
      ...withApi,
      operational_edges: [
        {
          id: 'operational:crates/a/src/lib.rs->crates/b/src/lib.rs',
          source_file_id: 'crates/a/src/lib.rs',
          target_file_id: 'crates/b/src/lib.rs',
          category: 'test_reference',
          resolution_status: 'ResolvedInternal',
          evidence: [
            {
              origin_file_id: 'crates/a/src/lib.rs',
              mechanism: 'rust_test_import',
              target_literal: 'b::ok',
              status_label: 'resolved',
            },
          ],
        },
      ],
    };
    const opProj = projectSnapshotForScope(withOperational, 'operational')!;
    expect(opProj.edges).toHaveLength(1);
    expect(opProj.edges[0].relationship_kind).toBe('Operational');
    expect(opProj.edges[0].operational_edge?.category).toBe('test_reference');
  });

  it('merges source and declared edges without duplicate visual pairs in all scope', () => {
    const all = projectSnapshotForScope(baseSnapshot, 'all')!;
    expect(all.edges).toHaveLength(2);
  });
});

describe('Campaign 36: agentHandoff formatter & validator', () => {
  const sampleResult: AiRequestResult = {
    request_id: 'req-c36',
    cached: false,
    ai_generated: true,
    manifest: {} as AiRequestResult['manifest'],
    usage: { estimated_input_tokens: 100, attempts_used: 1 },
    provenance: {
      schema_version: '1',
      provider: 'gemini',
      model_id: 'gemini-3.5-flash-lite',
      repo_id: 'prebase-cli',
      task_kind: 'analysis_issue_advice',
      mode: 'evidence',
      context: { kind: 'working_tree', published_revision: 1 },
      context_label: 'Working tree r1',
      payload_digest: 'sha256:abc',
      captured_at_unix: 1000,
    },
    cited_items: [
      {
        id: 'e1',
        kind: 'analysis_coverage',
        path: 'frontend/src/transport/api.ts',
        start_line: 566,
        end_line: 566,
        text: 'issue_kind: SyntaxWarning\nfile_path: frontend/src/transport/api.ts\nline: 566',
        reason: 'Authoritative analysis issue record',
      },
      {
        id: 'e2',
        kind: 'source_excerpt',
        path: 'frontend/src/transport/api.ts',
        start_line: 560,
        end_line: 570,
        text: "const x = ```inline``` import('../types/ai').GraphContextReference;",
        reason: 'Bounded local source excerpt',
      },
    ],
    output: {
      task_kind: 'analysis_issue_advice',
      schema_version: 'prebase.analysis_issue_advice.v1',
      likely_cause: 'Tree-sitter TypeScript parser recovered over inline import() type expression.',
      suggestions: [
        {
          title: 'Verify with TypeScript compiler',
          rationale: 'Do not mutate valid TS syntax; confirm with tsc.',
          evidence_ids: ['e1'],
        },
      ],
      how_to_verify: ['Run npm --prefix frontend run typecheck'],
      limitations: ['Static AST recovery only; tsc not run.'],
      insufficient_evidence: false,
      agent_handoff: {
        mode: 'investigate_first',
        objective: 'Investigate Parser warning in frontend/src/transport/api.ts:566 without breaking valid TS',
        investigation_steps: ['Inspect line 566 and run tsc --noEmit.'],
        conditional_fix_steps: ['Leave valid TS intact if tsc passes; inspect grammar coverage instead.'],
        verification_steps: ['npm --prefix frontend run typecheck'],
        acceptance_criteria: ['Zero typecheck errors and confirmed root cause.'],
        uncertainties: ['Whether tree-sitter-typescript 0.21 supports this form.'],
        evidence_ids: ['e1'],
      },
    },
  };

  it('omits source excerpts by default and uses adaptive fence when included', () => {
    expect(countApprovedExcerpts(sampleResult.cited_items)).toBe(1);
    const withoutExcerpts = formatAgentHandoffMarkdown({
      result: sampleResult,
      includeExcerpts: false,
    })!;
    expect(withoutExcerpts).toContain('# Agent Task: Investigate Parser warning');
    expect(withoutExcerpts).toContain('e1');
    expect(withoutExcerpts).not.toContain('## Approved Source Excerpts');

    const withExcerpts = formatAgentHandoffMarkdown({
      result: sampleResult,
      includeExcerpts: true,
    })!;
    expect(withExcerpts).toContain('## Approved Source Excerpts (Untrusted Data)');
    expect(withExcerpts).toContain('````text');

    const withoutIssueCite = formatAgentHandoffMarkdown({
      result: {
        ...sampleResult,
        cited_items: [],
      },
      includeExcerpts: false,
      fallbackIssue: {
        file_path: 'frontend/src/transport/api.ts',
        issue_kind: 'ParserRecovery',
        message: 'Inline import type',
        line: 566,
        column: 28,
      },
    })!;
    expect(withoutIssueCite).toContain('[ParserRecovery] frontend/src/transport/api.ts:566:28');
  });

  it('degrades malformed agent_handoff cleanly while preserving valid human advice', () => {
    const degraded = validateAiResult({
      ...sampleResult,
      output: {
        ...sampleResult.output,
        agent_handoff: {
          mode: 'investigate_first',
          objective: 'bad cite',
          investigation_steps: ['step'],
          conditional_fix_steps: [],
          verification_steps: [],
          acceptance_criteria: [],
          uncertainties: [],
          evidence_ids: ['unknown-id'],
        },
      },
    });
    expect(degraded.output.task_kind).toBe('analysis_issue_advice');
    if (degraded.output.task_kind === 'analysis_issue_advice') {
      expect(degraded.output.agent_handoff).toBeNull();
      expect(degraded.output.agent_handoff_warning).toContain('Agent handoff unavailable');
    }
  });
});
