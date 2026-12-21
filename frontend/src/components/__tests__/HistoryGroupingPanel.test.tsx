import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryGroupingPanel } from '../HistoryGroupingPanel';
import { AiTaskSession, AiTaskSessionProvider, aiLogicalTaskKey } from '../AiTaskSession';
import { api } from '../../transport/api';
import { AiRequestResult, AiSettingsResponse, PreparedRequestPreview } from '../../types/ai';
import { CommitSummary } from '../../types/temporal';

const COMMITS: CommitSummary[] = [
  {
    hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    short_hash: 'aaaaaaa',
    parent_hashes: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    author_name: 'Tester',
    author_email: 'tester@prebase.dev',
    author_timestamp: 1730073600,
    summary: 'feat(api): add membership endpoint',
    lane: 0,
  },
  {
    hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    short_hash: 'bbbbbbb',
    parent_hashes: ['cccccccccccccccccccccccccccccccccccccccc'],
    author_name: 'Tester',
    author_email: 'tester@prebase.dev',
    author_timestamp: 1730000000,
    summary: 'fix(ui): polish branch dropdown',
    lane: 0,
  },
  {
    hash: 'cccccccccccccccccccccccccccccccccccccccc',
    short_hash: 'ccccccc',
    parent_hashes: [],
    author_name: 'Tester',
    author_email: 'tester@prebase.dev',
    author_timestamp: 1729900000,
    summary: 'chore(docs): update readme',
    lane: 0,
  },
];

function makeSettings(overrides: Partial<AiSettingsResponse> = {}): AiSettingsResponse {
  return {
    repo_id: 'repo-1',
    enabled: true,
    provider: 'gemini',
    selected_model: 'gemini-3.8-flash',
    credential_state: 'session_only',
    credential_source: 'session_only',
    native_vault_backend: 'keychain',
    connection_status: 'metadata_verified',
    last_connection_message: null,
    config_generation: 1,
    input_token_budget: 8000,
    output_token_budget: 4096,
    max_requests_per_session: 20,
    hard_max_input_tokens: 32000,
    hard_max_output_tokens: 16384,
    hard_max_requests_per_session: 50,
    cache_enabled: true,
    commit_grouping_enabled: true,
    cache_stats: { entry_count: 0, approx_bytes: 0, max_entries: 64, max_bytes: 1024 * 1024 },
    session_usage: { outbound_attempts: 0, max_requests_per_session: 20, cache_hits: 0 },
    models: [],
    models_cached_at_unix: null,
    models_partial: false,
    ...overrides,
  };
}

describe('HistoryGroupingPanel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hides completely and never invokes prepareAiTask when commit_grouping_enabled is false or global AI is off', () => {
    const prepareSpy = vi.spyOn(api, 'prepareAiTask');
    const htmlOff = renderToStaticMarkup(
      <AiTaskSessionProvider>
        <HistoryGroupingPanel
          commits={COMMITS}
          totalCommits={3}
          anchorCommit={COMMITS[0].hash}
          temporalFilterPath={null}
          historyComparison={null}
          membershipByHash={null}
          selectedCommitHash={COMMITS[0].hash}
          activeThemeGroupId={null}
          onSelectThemeGroup={vi.fn()}
          onSelectCommitHash={vi.fn()}
          onSetComparisonBase={vi.fn()}
          onSetComparisonTarget={vi.fn()}
          onOpenAiSettings={vi.fn()}
          aiReady={{ enabled: true, configured: true, sendOnRequestedAction: false, repoId: 'repo-1' }}
          aiSettings={makeSettings({ commit_grouping_enabled: false })}
        />
      </AiTaskSessionProvider>
    );
    expect(htmlOff).toBe('');

    const htmlGlobalOff = renderToStaticMarkup(
      <AiTaskSessionProvider>
        <HistoryGroupingPanel
          commits={COMMITS}
          totalCommits={3}
          anchorCommit={COMMITS[0].hash}
          temporalFilterPath={null}
          historyComparison={null}
          membershipByHash={null}
          selectedCommitHash={COMMITS[0].hash}
          activeThemeGroupId={null}
          onSelectThemeGroup={vi.fn()}
          onSelectCommitHash={vi.fn()}
          onSetComparisonBase={vi.fn()}
          onSetComparisonTarget={vi.fn()}
          onOpenAiSettings={vi.fn()}
          aiReady={{ enabled: false, configured: true, sendOnRequestedAction: false, repoId: 'repo-1' }}
          aiSettings={makeSettings({ enabled: false, commit_grouping_enabled: true })}
        />
      </AiTaskSessionProvider>
    );
    expect(htmlGlobalOff).toBe('');
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it('renders opt-in button and scope selector cleanly when opted in, without firing AI automatically', () => {
    const prepareSpy = vi.spyOn(api, 'prepareAiTask');
    const html = renderToStaticMarkup(
      <AiTaskSessionProvider>
        <HistoryGroupingPanel
          commits={COMMITS}
          totalCommits={3}
          anchorCommit={COMMITS[0].hash}
          temporalFilterPath={null}
          historyComparison={{
            scopeKind: 'commit_pair',
            baseCommitId: COMMITS[1].hash,
            targetCommitId: COMMITS[0].hash,
          }}
          membershipByHash={
            new Map([
              [COMMITS[0].hash, 'target_only'],
              [COMMITS[1].hash, 'base_only'],
              [COMMITS[2].hash, 'shared'],
            ])
          }
          selectedCommitHash={COMMITS[0].hash}
          activeThemeGroupId={null}
          onSelectThemeGroup={vi.fn()}
          onSelectCommitHash={vi.fn()}
          onSetComparisonBase={vi.fn()}
          onSetComparisonTarget={vi.fn()}
          onOpenAiSettings={vi.fn()}
          aiReady={{ enabled: true, configured: true, sendOnRequestedAction: false, repoId: 'repo-1' }}
          aiSettings={makeSettings()}
        />
      </AiTaskSessionProvider>
    );
    expect(html).toContain('Commit themes (AI)');
    expect(html).toContain('Analyze commit themes');
    expect(html).toContain('Loaded history (3)');
    // Closed product pickers render only the selected option; popup choices are
    // exercised by the browser grouping scope interaction.
    expect(html).toContain('aria-label="Commit grouping scope"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it('runs explicit consent-gated commit grouping session and cancels cleanly when disabled', async () => {
    const preview: PreparedRequestPreview = {
      preparation_id: 'prep-cg-1',
      payload_digest: 'digest-cg-1',
      provider: 'gemini',
      destination: 'https://generativelanguage.googleapis.com/v1beta',
      model_id: 'gemini-3.8-flash',
      task_kind: 'commit_grouping',
      schema_version: 'prebase.commit_grouping.v1',
      config_generation: 1,
      expires_in_secs: 180,
      manifest: {
        context: {
          kind: 'commit_history_scope',
          scope_kind: 'loaded_history',
          anchor_commit: COMMITS[0].hash,
          base_commit: null,
          target_commit: null,
          file_filter: null,
          commit_ids: COMMITS.map((c) => c.hash),
        },
        context_label: 'History themes',
        mode: 'metadata_only',
        item_count: 3,
        source_file_count: 3,
        source_bytes: 240,
        estimated_input_tokens: 180,
        max_output_tokens: 4096,
        omitted_count: 0,
        omissions: [],
        analysis_coverage_summary: 'Prepared 3 of 3 commits',
        context_stale_warning: null,
      },
      items: [
        { id: 'e1', kind: 'commit_metadata', commit_id: COMMITS[0].hash, text: 'commit 1', reason: 'metadata' },
        { id: 'e2', kind: 'commit_metadata', commit_id: COMMITS[1].hash, text: 'commit 2', reason: 'metadata' },
        { id: 'e3', kind: 'commit_metadata', commit_id: COMMITS[2].hash, text: 'commit 3', reason: 'metadata' },
      ],
      privacy_notice: 'Local preview only.',
    };

    const result: AiRequestResult = {
      request_id: 'req-cg-1',
      cached: false,
      ai_generated: true,
      output: {
        task_kind: 'commit_grouping',
        schema_version: 'prebase.commit_grouping.v1',
        groups: [
          {
            id: 'g1',
            label: 'API & UI Comparison',
            summary: 'Endpoint and selector changes.',
            members: [
              { commit_id: COMMITS[0].hash, evidence_ids: ['e1'] },
              { commit_id: COMMITS[1].hash, evidence_ids: ['e2'] },
            ],
            evidence_ids: ['e1', 'e2'],
            limitations: [],
          },
        ],
        ungrouped: [COMMITS[2].hash],
        limitations: [],
      },
      provenance: {
        repo_id: 'repo-1',
        provider: 'gemini',
        model_id: 'gemini-3.8-flash',
        context: preview.manifest.context,
        context_label: 'History themes',
        mode: 'metadata_only',
        task_kind: 'commit_grouping',
        schema_version: 'prebase.commit_grouping.v1',
        captured_at_unix: 1730074000,
        payload_digest: 'digest-cg-1',
      },
      usage: { estimated_input_tokens: 180 },
      cited_items: preview.items,
      manifest: preview.manifest,
    };

    const prepareSpy = vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    const executeSpy = vi.spyOn(api, 'executeAiStream').mockResolvedValue(result);
    const cancelSpy = vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });

    const session = new AiTaskSession();
    const key = aiLogicalTaskKey(
      'history-commit-grouping',
      { task_kind: 'commit_grouping', anchor_commit: COMMITS[0].hash },
      'repo-1'
    );
    const op = session.operation(key, null);

    await op.prepare(
      {
        task_kind: 'commit_grouping',
        grouping_scope_kind: 'loaded_history',
        anchor_commit: COMMITS[0].hash,
        commit_ids: COMMITS.map((c) => c.hash),
      },
      false,
      'repo-1'
    );
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(op.state.phase).toBe('review');

    await op.execute(true, false);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(op.state.phase).toBe('succeeded');
    expect(op.state.result?.output.task_kind).toBe('commit_grouping');

    op.invalidate();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(op.state.result).toBeNull();
  });
});
