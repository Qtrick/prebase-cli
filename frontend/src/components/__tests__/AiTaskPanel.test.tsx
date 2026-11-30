import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AiTaskPanel } from '../AiTaskPanel';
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
    expect(html).toContain('>[e1]</button>');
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
