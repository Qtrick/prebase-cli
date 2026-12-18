import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AiTaskPanel } from '../AiTaskPanel';
import { AiTaskSessionProvider } from '../AiTaskSession';
import { formatCitationLabel } from '../../utils/aiCitations';
import { AiRequestResult } from '../../types/ai';

const makeFileOverviewResult = (
  overrides?: Partial<Extract<AiRequestResult['output'], { task_kind: 'file_overview' }>>
): AiRequestResult => ({
  request_id: 'req-file-1',
  cached: false,
  ai_generated: true,
  output: {
    task_kind: 'file_overview',
    schema_version: '1.0.0',
    purpose: {
      claim: 'Manages authenticated session tokens for API requests.',
      claim_type: 'observed_implementation',
      evidence_ids: ['e1'],
    },
    product_contribution: {
      claim: 'Enforces session validity before workspace routes execute.',
      claim_type: 'documented_intent',
      evidence_ids: ['e1'],
    },
    responsibilities: [
      {
        claim: 'Signs and verifies HMAC session cookies.',
        claim_type: 'observed_implementation',
        evidence_ids: ['e1'],
      },
    ],
    key_symbols: [
      {
        name: 'verifySessionToken',
        role: 'Validates signature and expiration timestamp.',
        claim_type: 'observed_implementation',
        evidence_ids: ['e1'],
      },
    ],
    relationship_notes: [
      {
        claim: 'Invoked by request authentication middleware.',
        claim_type: 'observed_implementation',
        evidence_ids: ['e1'],
      },
    ],
    potential_impact: [
      {
        change_scenario: 'Changing cookie signing format',
        consequence: 'Invalidates active browser sessions until re-login.',
        claim_type: 'inferred',
        affected_paths: ['src/middleware/auth.ts', 'src/routes/login.ts'],
        evidence_ids: ['e1'],
      },
    ],
    verify_next: ['Run session cookie rotation tests in auth.test.ts'],
    limitations: ['Runtime secret rotation is configured outside this file.'],
    ...overrides,
  },
  provenance: {
    repo_id: 'repo-test',
    provider: 'gemini',
    model_id: 'gemini-4-hydrogen-pro',
    model_version: '001',
    context: { kind: 'working_tree', published_revision: 1 },
    context_label: 'Working tree (rev 1)',
    mode: 'evidence',
    task_kind: 'file_overview',
    schema_version: '1.0.0',
    payload_digest: 'sha256:abc123',
    captured_at_unix: 1700000000,
  },
  usage: {
    prompt_token_count: 1200,
    candidates_token_count: 350,
    total_token_count: 1550,
    estimated_input_tokens: 1180,
  },
  cited_items: [
    {
      id: 'e1',
      kind: 'source_excerpt',
      path: 'src/auth/session.ts',
      start_line: 10,
      end_line: 32,
      text: 'export function verifySessionToken(token: string) { /* ... */ }',
      reason: 'Primary session verification function',
    },
  ],
  manifest: {
    context: { kind: 'working_tree', published_revision: 1 },
    context_label: 'Working tree (rev 1)',
    mode: 'evidence',
    target_file: 'src/auth/session.ts',
    item_count: 1,
    source_file_count: 1,
    source_bytes: 512,
    estimated_input_tokens: 1180,
    max_output_tokens: 4096,
    omitted_count: 0,
    omissions: [],
    analysis_coverage_summary: '1/1 file analyzed',
  },
});

describe('AiTaskPanel FileOverview rendering', () => {
  it('renders all FileOverview sections, clickable affected_paths, limitations, and [e1] citation chips', () => {
    const html = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="file:src/auth/session.ts"
        buttonLabel="Explain File"
        prepareArgs={{ task_kind: 'file_overview', target_file: 'src/auth/session.ts' }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        onInspectPath={() => {}}
        initialResult={makeFileOverviewResult()}
      />
    );

    expect(html).toContain('Purpose');
    expect(html).toContain('Manages authenticated session tokens for API requests.');
    expect(html).toContain('Product Contribution');
    expect(html).toContain('Enforces session validity before workspace routes execute.');
    expect(html).toContain('Responsibilities');
    expect(html).toContain('Signs and verifies HMAC session cookies.');
    expect(html).toContain('Important Definitions');
    expect(html).toContain('verifySessionToken');
    expect(html).toContain('Validates signature and expiration timestamp.');
    expect(html).toContain('What Changes Could Affect (Conditional)');
    expect(html).toContain('Changing cookie signing format:');
    expect(html).toContain('Invalidates active browser sessions until re-login.');

    // Clickable affected_paths buttons
    expect(html).toContain('<button type="button" class="ai-target-link mono">src/middleware/auth.ts</button>');
    expect(html).toContain('<button type="button" class="ai-target-link mono">src/routes/login.ts</button>');

    expect(html).toContain('Verify Next (Suggested Checks)');
    expect(html).toContain('Run session cookie rotation tests in auth.test.ts');

    // Limitations list
    expect(html).toContain('ai-result-limits');
    expect(html).toContain('Runtime secret rotation is configured outside this file.');

    // [e1] citation chips
    expect(html).toMatch(/class="ai-cite-chip mono\s*"/);
    expect(html).toContain('>session.ts · 10–32</button>');
  });

  it('omits clickable affected_paths buttons when onInspectPath is not provided and omits empty optional sections', () => {
    const html = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="file:src/auth/session.ts"
        buttonLabel="Explain File"
        prepareArgs={{ task_kind: 'file_overview', target_file: 'src/auth/session.ts' }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        initialResult={makeFileOverviewResult({
          responsibilities: [],
          key_symbols: [],
          relationship_notes: [],
          verify_next: [],
          limitations: [],
        })}
      />
    );

    expect(html).toContain('What Changes Could Affect (Conditional)');
    expect(html).not.toContain('ai-target-link');
    expect(html).not.toContain('Responsibilities');
    expect(html).not.toContain('Important Definitions');
    expect(html).not.toContain('Verify Next (Suggested Checks)');
    expect(html).not.toContain('ai-result-limits');
  });
});

const makeRelationshipOverviewResult = (
  overrides?: Partial<Extract<AiRequestResult['output'], { task_kind: 'relationship_overview' }>>
): AiRequestResult => ({
  request_id: 'req-rel-1',
  cached: false,
  ai_generated: true,
  output: {
    task_kind: 'relationship_overview',
    schema_version: '1.0.0',
    summary: {
      claim: 'authMiddleware delegates token parsing and expiry checks to session.ts.',
      claim_type: 'observed_implementation',
      evidence_ids: ['e1'],
    },
    symbol_and_import_usage: [
      {
        claim: 'Imports verifySessionToken from ../auth/session and calls it per request.',
        claim_type: 'observed_implementation',
        evidence_ids: ['e1'],
      },
    ],
    data_and_control_influence: [
      {
        claim: 'Throws UnauthorizedError to abort downstream route handlers when verification fails.',
        claim_type: 'observed_implementation',
        evidence_ids: ['e2'],
      },
    ],
    product_significance: {
      claim: 'Prevents unauthenticated requests from reaching workspace mutation endpoints.',
      claim_type: 'documented_intent',
      evidence_ids: ['e1'],
    },
    conceptual_or_uncertain_link: {
      claim: 'May share implicit cookie naming conventions with the client login flow.',
      claim_type: 'inferred',
      evidence_ids: ['e2'],
    },
    verify_next: ['Confirm middleware error handler maps UnauthorizedError to HTTP 401.'],
    limitations: ['Dynamic re-exports in barrel modules were not expanded.'],
    ...overrides,
  },
  provenance: {
    repo_id: 'repo-test',
    provider: 'gemini',
    model_id: 'gemini-4-hydrogen-pro',
    model_version: '001',
    context: { kind: 'working_tree', published_revision: 1 },
    context_label: 'Working tree (rev 1)',
    mode: 'evidence',
    task_kind: 'relationship_overview',
    schema_version: '1.0.0',
    payload_digest: 'sha256:rel123',
    captured_at_unix: 1700000000,
  },
  usage: {
    prompt_token_count: 950,
    candidates_token_count: 280,
    total_token_count: 1230,
    estimated_input_tokens: 920,
  },
  cited_items: [
    {
      id: 'e1',
      kind: 'source_excerpt',
      path: 'src/middleware/auth.ts',
      start_line: 1,
      end_line: 20,
      text: "import { verifySessionToken } from '../auth/session';",
      reason: 'Direct import site',
    },
    {
      id: 'e2',
      kind: 'source_excerpt',
      path: 'src/auth/session.ts',
      start_line: 12,
      end_line: 28,
      text: 'export function verifySessionToken(token: string) { throw new UnauthorizedError(); }',
      reason: 'Target symbol definition',
    },
  ],
  manifest: {
    context: { kind: 'working_tree', published_revision: 1 },
    context_label: 'Working tree (rev 1)',
    mode: 'evidence',
    target_file: 'src/middleware/auth.ts',
    item_count: 2,
    source_file_count: 2,
    source_bytes: 640,
    estimated_input_tokens: 920,
    max_output_tokens: 4096,
    omitted_count: 0,
    omissions: [],
    analysis_coverage_summary: '2/2 files analyzed',
  },
});

describe('AiTaskPanel RelationshipOverview rendering', () => {
  it('renders summary, observed symbol/import usage, data/control influence, product significance, conceptual/uncertain link, verify_next, limitations, and citation chips', () => {
    const html = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="rel:wt:1:src/middleware/auth.ts->src/auth/session.ts"
        buttonLabel="Explain relationship"
        prepareArgs={{
          task_kind: 'relationship_overview',
          source_file: 'src/middleware/auth.ts',
          target_file: 'src/auth/session.ts',
        }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        onInspectPath={() => {}}
        initialResult={makeRelationshipOverviewResult()}
      />
    );

    expect(html).toContain('Relationship Summary');
    expect(html).toContain('authMiddleware delegates token parsing and expiry checks to session.ts.');
    expect(html).toContain('Observed Symbol &amp; Import Usage');
    expect(html).toContain('Imports verifySessionToken from ../auth/session and calls it per request.');
    expect(html).toContain('Data &amp; Control Influence');
    expect(html).toContain('Throws UnauthorizedError to abort downstream route handlers when verification fails.');
    expect(html).toContain('Product Significance');
    expect(html).toContain('Prevents unauthenticated requests from reaching workspace mutation endpoints.');
    expect(html).toContain('Conceptual / Uncertain Link');
    expect(html).toContain('May share implicit cookie naming conventions with the client login flow.');
    expect(html).toContain('Verify Next');
    expect(html).toContain('Confirm middleware error handler maps UnauthorizedError to HTTP 401.');
    expect(html).toContain('ai-result-limits');
    expect(html).toContain('Dynamic re-exports in barrel modules were not expanded.');

    expect(html).toMatch(/class="ai-cite-chip mono\s*"/);
    expect(html).toContain('session.ts');
    expect(html).toContain('auth.ts');
  });

  it('omits optional relationship_overview sections when empty or null', () => {
    const html = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="rel:wt:1:src/middleware/auth.ts->src/auth/session.ts"
        buttonLabel="Explain relationship"
        prepareArgs={{
          task_kind: 'relationship_overview',
          source_file: 'src/middleware/auth.ts',
          target_file: 'src/auth/session.ts',
        }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        initialResult={makeRelationshipOverviewResult({
          symbol_and_import_usage: [],
          data_and_control_influence: [],
          conceptual_or_uncertain_link: null,
          verify_next: [],
          limitations: [],
        })}
      />
    );

    expect(html).toContain('Relationship Summary');
    expect(html).toContain('Product Significance');
    expect(html).not.toContain('Observed Symbol &amp; Import Usage');
    expect(html).not.toContain('Data &amp; Control Influence');
    expect(html).not.toContain('Conceptual / Uncertain Link');
    expect(html).not.toContain('Verify Next');
    expect(html).not.toContain('ai-result-limits');
  });

  it('defaults structured details open, deduplicates identical model_version, and renders multi_branch_overview', () => {
    const base = makeFileOverviewResult();
    const dedupResult: AiRequestResult = {
      ...base,
      provenance: {
        ...base.provenance,
        model_id: 'gemini-4-hydrogen-pro',
        model_version: 'gemini-4-hydrogen-pro',
      },
    };
    const fileHtml = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="file:wt:1:src/auth/session.ts"
        buttonLabel="Explain this file"
        prepareArgs={{ task_kind: 'file_overview', target_file: 'src/auth/session.ts' }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        initialResult={dedupResult}
      />
    );
    expect(fileHtml).toContain('aria-expanded="true"');
    expect(fileHtml).toContain('gemini-4-hydrogen-pro');
    expect(fileHtml).not.toContain('gemini-4-hydrogen-pro (gemini-4-hydrogen-pro)');

    const mbResult: AiRequestResult = {
      ...base,
      output: {
        task_kind: 'multi_branch_overview',
        schema_version: 'prebase.multi_branch_overview.v1',
        summary: {
          claim: 'Both candidate branches touch the auth module.',
          claim_type: 'observed_implementation',
          evidence_ids: ['e1'],
        },
        branch_highlights: [
          {
            branch_id: 'feat-a',
            claim: 'Adds token refresh helper.',
            claim_type: 'observed_implementation',
            evidence_ids: ['e1'],
          },
        ],
        cross_branch_overlaps: [
          {
            claim: 'src/auth/session.ts changed in feat-a and feat-b.',
            claim_type: 'observed_implementation',
            evidence_ids: ['e1'],
          },
        ],
        inspect_next: [
          {
            target: 'src/auth/session.ts',
            reason: 'Shared file modified by both branches.',
            evidence_ids: ['e1'],
          },
        ],
        limitations: [],
      },
      provenance: {
        ...base.provenance,
        task_kind: 'multi_branch_overview',
        schema_version: 'prebase.multi_branch_overview.v1',
      },
    };
    const mbHtml = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="multi_branch:abc:feat-a,feat-b"
        buttonLabel="Summarize multi-branch"
        prepareArgs={{ task_kind: 'multi_branch_overview' }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        initialResult={mbResult}
      />
    );
    expect(mbHtml).toContain('Branch Highlights');
    expect(mbHtml).toContain('feat-a');
    expect(mbHtml).toContain('Cross-Branch Overlaps');
    expect(mbHtml).toContain('Inspect Next');
  });

  it('formats human-readable citations with basename disambiguation and base-side labels', () => {
    const items = [
      {
        id: 'e1',
        kind: 'source_excerpt' as const,
        path: 'src/a/index.ts',
        start_line: 1,
        end_line: 12,
        side: 'base',
        text: 'export const a = 1;',
        reason: 'Base index',
      },
      {
        id: 'e2',
        kind: 'source_excerpt' as const,
        path: 'src/b/index.ts',
        start_line: 5,
        end_line: 9,
        text: 'export const b = 2;',
        reason: 'Target index',
      },
      {
        id: 'e3',
        kind: 'analysis_coverage' as const,
        text: 'Coverage',
        reason: 'Working tree coverage',
      },
    ];
    expect(formatCitationLabel('e1', items[0], items).label).toBe('[base] a/index.ts · 1–12');
    expect(formatCitationLabel('e2', items[1], items).label).toBe('b/index.ts · 5–9');
    expect(formatCitationLabel('e3', items[2], items).label).toBe('Coverage');
  });

  it('hides Ask about this on repository_overview and shows it when selectionReference is provided', () => {
    const overviewHtml = renderToStaticMarkup(
      <AiTaskSessionProvider onAskAbout={() => {}}>
        <AiTaskPanel
          taskKey="repo:r1"
          buttonLabel="Understand repository"
          prepareArgs={{ task_kind: 'repository_overview' }}
          aiReady={{ enabled: true, configured: true }}
          onOpenAiSettings={() => {}}
        />
      </AiTaskSessionProvider>
    );
    expect(overviewHtml).toContain('Understand repository');
    expect(overviewHtml).not.toContain('Ask about this');

    const fileHtml = renderToStaticMarkup(
      <AiTaskSessionProvider onAskAbout={() => {}}>
        <AiTaskPanel
          taskKey="file:src/main.rs:r1"
          buttonLabel="Explain file"
          selectionReference={{ kind: 'file', path: 'src/main.rs' }}
          prepareArgs={{ task_kind: 'file_overview', target_file: 'src/main.rs' }}
          aiReady={{ enabled: true, configured: true }}
          onOpenAiSettings={() => {}}
        />
      </AiTaskSessionProvider>
    );
    expect(fileHtml).toContain('Explain file');
    expect(fileHtml).toContain('Ask about this');
  });

  it('omits redundant AI-Generated pill and renders structured architectural_area_overview hierarchy', () => {
    const base = makeFileOverviewResult();
    const areaResult: AiRequestResult = {
      ...base,
      request_id: 'req-area-15',
      provenance: {
        ...base.provenance,
        model_id: 'gemini-3.5-flash-lite',
        model_version: undefined,
        context: { kind: 'working_tree', published_revision: 1 },
        context_label: 'Working tree (r1) · Area `architecture`',
        payload_digest: 'sha256:area15',
        task_kind: 'architectural_area_overview',
      },
      manifest: {
        ...base.manifest,
        context: { kind: 'working_tree', published_revision: 1 },
        context_label: 'Working tree (r1) · Area `architecture`',
      },
      cited_items: [
        {
          id: 'ev-cov-1',
          kind: 'source_excerpt',
          text: 'Area `architecture` (`docs/architecture`): 6 validated files (0 supported).',
          reason: 'Coverage summary',
          path: 'docs/architecture',
        },
      ],
      output: {
        task_kind: 'architectural_area_overview',
        schema_version: 'v1',
        limitations: ['Contains 0 supported files out of 6 validated files.'],
        summary: 'Area `architecture` covers docs/architecture containing 6 validated files.',
        responsibilities: [
          {
            claim: 'Contains validated architectural documentation files within docs/architecture.',
            claim_type: 'observed_implementation',
            evidence_ids: ['ev-cov-1'],
          },
        ],
        contribution: 'Serves as the path-based structural cluster for architectural documentation.',
        starting_points: [
          {
            target: 'docs/architecture',
            reason: 'Primary path-based cluster for the architecture area.',
            evidence_ids: ['ev-cov-1'],
          },
        ],
        connections: [],
      },
    };

    const html = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="area:docs/architecture:wt:1"
        buttonLabel="Explain area"
        prepareArgs={{
          task_kind: 'architectural_area_overview',
          context: { kind: 'working_tree', published_revision: 1 },
          area: { area_id: 'docs/architecture', area_label: 'architecture', member_paths: ['docs/architecture/01-design.md'] },
        }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        onOpenInChat={() => {}}
        initialResult={areaResult}
      />
    );

    expect(html).not.toContain('AI-Generated');
    expect(html).toContain('<h4 class="ai-result-title">Area summary</h4>');
    expect(html).toContain('Fresh');
    expect(html).toContain('gemini-3.5-flash-lite');
    expect(html).toContain('Responsibilities');
    expect(html).toContain('Contribution');
    expect(html).toContain('Inspect Next');
    expect(html).toContain('Contains 0 supported files out of 6 validated files.');
    expect(html).toContain('aria-label="Open in chat"');
    expect(html).toContain('aria-label="Regenerate AI summary"');
    expect(html).toContain('aria-label="Toggle AI summary details"');
    expect(html).toContain('aria-label="Dismiss AI summary"');
  });

  it('renders branch_comparison_summary in compact progressive disclosure by default', () => {
    const compResult: AiRequestResult = {
      request_id: 'req-comp-compact',
      cached: true,
      ai_generated: true,
      output: {
        task_kind: 'branch_comparison_summary',
        schema_version: '1.0.0',
        headline: 'Introduces area-hub 2D topology and compact summary formatting.',
        notable_changes: [
          { claim: 'Change 1: Area hubs.', claim_type: 'observed_implementation', evidence_ids: ['e1', 'e1'] },
          { claim: 'Change 2: Wheel zoom.', claim_type: 'observed_implementation', evidence_ids: ['e1'] },
          { claim: 'Change 3: Compact AI.', claim_type: 'observed_implementation', evidence_ids: ['e1'] },
          { claim: 'Change 4: Hidden initially.', claim_type: 'observed_implementation', evidence_ids: ['e1'] },
          { claim: 'Change 5: Hidden initially.', claim_type: 'inferred', evidence_ids: ['e1'] },
        ],
        functional_significance: [
          { claim: 'Impact 1: Improves overview fit.', claim_type: 'inferred', evidence_ids: ['e1'] },
          { claim: 'Impact 2: Reduces summary scroll.', claim_type: 'inferred', evidence_ids: ['e1'] },
          { claim: 'Impact 3: Hidden initially.', claim_type: 'inferred', evidence_ids: ['e1'] },
        ],
        inspect_next: [
          { target: 'src/utils/viewport2DMath.ts', reason: 'Verify wheel normalization.', evidence_ids: ['e1'] },
          { target: 'src/components/AiTaskPanel.tsx', reason: 'Verify compact layout.', evidence_ids: ['e1'] },
        ],
        limitations: ['Runtime tests not executed by model.', 'Second limitation hidden initially.'],
      },
      provenance: {
        repo_id: 'repo-test',
        provider: 'gemini',
        model_id: 'gemini-3.5-flash-lite',
        context: { kind: 'branch_comparison', base_commit: 'abc123', target_commit: 'def456', effective_base_commit: 'abc123', effective_target_commit: 'def456', mode: 'tip' },
        context_label: 'Branch tips: abc123 -> def456',
        mode: 'evidence',
        task_kind: 'branch_comparison_summary',
        schema_version: '1.0.0',
        payload_digest: 'sha256:comp1',
        captured_at_unix: 1700000000,
      },
      usage: { prompt_token_count: 400, candidates_token_count: 150, total_token_count: 550, estimated_input_tokens: 390 },
      cited_items: [
        { id: 'e1', kind: 'source_excerpt', path: 'src/utils/viewport2DMath.ts', side: 'target', start_line: 1, end_line: 10, text: 'export function fitBoundsToViewport() {}', reason: 'Fit math' },
      ],
      manifest: {
        context: { kind: 'branch_comparison', base_commit: 'abc123', target_commit: 'def456', effective_base_commit: 'abc123', effective_target_commit: 'def456', mode: 'tip' },
        context_label: 'Branch tips: abc123 -> def456',
        mode: 'evidence',
        item_count: 1,
        source_file_count: 1,
        source_bytes: 256,
        estimated_input_tokens: 390,
        max_output_tokens: 2048,
        omitted_count: 0,
        omissions: [],
        analysis_coverage_summary: '2/2 files analyzed',
      },
    };

    const html = renderToStaticMarkup(
      <AiTaskPanel
        taskKey="comp:abc123:def456"
        buttonLabel="Summarize changes"
        prepareArgs={{ task_kind: 'branch_comparison_summary', base_commit: 'abc123', target_commit: 'def456' }}
        aiReady={{ enabled: true, configured: true }}
        onOpenAiSettings={() => {}}
        initialResult={compResult}
      />
    );

    expect(html).toContain('What changed');
    expect(html).toContain('Change 1: Area hubs.');
    expect(html).toContain('Change 3: Compact AI.');
    expect(html).not.toContain('Change 4: Hidden initially.');
    expect(html).toContain('+ 2 more');
    expect(html).toContain('Potential impact');
    expect(html).toContain('+ 1 more');
    expect(html).toContain('Inspect next (2)');
    expect(html).toContain('Limitations (2)');
    expect(html).not.toContain('Second limitation hidden initially.');
    expect(html).toContain('Sources, context &amp; model details');
    // Observed claims do not render noisy Code pill badge, while inferred claims still show Inferred
    expect(html).not.toContain('ai-claim-badge code');
    expect(html).toContain('ai-claim-badge inferred');
  });
});
