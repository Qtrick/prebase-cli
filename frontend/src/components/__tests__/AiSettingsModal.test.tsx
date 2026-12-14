import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AiSettingsModal } from '../AiSettingsModal';
import { AiSettingsResponse, ModelMetadata } from '../../types/ai';

const makeModel = (overrides: Partial<ModelMetadata> & Pick<ModelMetadata, 'id' | 'display_name'>): ModelMetadata => ({
  supported_generation_methods: ['generateContent'],
  structured_output_supported: true,
  is_recommended: false,
  is_preview: false,
  ...overrides,
});

const makeSettings = (overrides?: Partial<AiSettingsResponse>): AiSettingsResponse => ({
  enabled: true,
  provider: 'gemini',
  selected_model: null,
  credential_state: 'stored',
  credential_source: 'native_vault',
  native_vault_backend: 'macOS Keychain',
  connection_status: 'metadata_verified',
  last_connection_message: 'Verified 3 compatible models.',
  config_generation: 1,
  input_token_budget: 100000,
  output_token_budget: 4096,
  max_requests_per_session: 20,
  hard_max_input_tokens: 200000,
  hard_max_output_tokens: 8192,
  hard_max_requests_per_session: 50,
  cache_enabled: true,
  cache_stats: {
    entry_count: 0,
    approx_bytes: 0,
    max_entries: 64,
    max_bytes: 1048576,
  },
  session_usage: {
    outbound_attempts: 0,
    max_requests_per_session: 20,
    cache_hits: 0,
  },
  models: [],
  models_cached_at_unix: 1700000000,
  models_partial: false,
  ...overrides,
});

function extractModelAvailabilityMarkup(html: string): string {
  const match = html.match(/<section[^>]*aria-label="Available Models"[^>]*>([\s\S]*?)<\/section>/);
  expect(match).not.toBeNull();
  return match![0];
}

describe('AiSettingsModal', () => {
  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={false}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
      />
    );
    expect(html).toBe('');
  });

  it('renders accessible dialog, BYOK privacy lead, and diagnostic controls when open', () => {
    const html = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
      />
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('AI Settings');
    expect(html).toContain('Use your own Gemini Developer API key (BYOK)');
  });

  it('filters out structured_output_supported: false models and orphan saved preferences while rendering eligible Gemini 4/Flash models cleanly', () => {
    const html = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        initialSettings={makeSettings({
          selected_model: 'lyria-realtime-exp',
          models: [
            makeModel({
              id: 'lyria-realtime-exp',
              display_name: 'Lyria Realtime',
              structured_output_supported: false,
            }),
            makeModel({
              id: 'gemini-2.5-flash-image',
              display_name: 'Nano Banana',
              structured_output_supported: false,
            }),
            makeModel({
              id: 'gemini-2.5-flash-preview-tts',
              display_name: 'Gemini 2.5 Flash TTS',
              structured_output_supported: false,
            }),
            makeModel({
              id: 'gemma-3-27b-it',
              display_name: 'Gemma 3 27B',
              structured_output_supported: false,
            }),
            makeModel({
              id: 'gemini-4-hydrogen-pro',
              display_name: 'Gemini 4 Hydrogen',
              structured_output_supported: true,
              is_recommended: true,
            }),
            makeModel({
              id: 'gemini-4-carbon-flash',
              display_name: 'Gemini 4 Carbon',
              structured_output_supported: true,
              is_preview: true,
            }),
            makeModel({
              id: 'gemini-2.5-flash',
              display_name: 'Gemini 2.5 Flash',
              structured_output_supported: true,
            }),
          ],
        })}
      />
    );

    const modelsHtml = extractModelAvailabilityMarkup(html);

    // Incompatible & orphan models never render in Settings > Models
    expect(modelsHtml).not.toContain('[No JSON Schema]');
    expect(modelsHtml).not.toContain('lyria-realtime-exp');
    expect(modelsHtml).not.toContain('Lyria');
    expect(modelsHtml).not.toContain('Nano Banana');
    expect(modelsHtml).not.toContain('TTS');
    expect(modelsHtml).not.toContain('Gemma');
    expect(modelsHtml).not.toContain('Selected Gemini model');

    // Eligible Gemini 4 Hydrogen/Carbon rows render as labeled availability toggles
    expect(modelsHtml).toContain('aria-label="Enable Gemini 4 Hydrogen"');
    expect(modelsHtml).toContain('aria-label="Enable Gemini 4 Carbon"');
    expect(modelsHtml).toContain('Preview');
    expect(modelsHtml).toContain('aria-label="Enable Gemini 2.5 Flash"');

    // No stale 'Saved model ... requires catalog verification' warning in Settings
    expect(html).not.toContain('requires catalog verification');
  });

  it('shows setup guidance and filters out incompatible models when catalog has no structured output models', () => {
    const html = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        initialSettings={makeSettings({
          selected_model: 'gemini-4-hydrogen-pro',
          models: [
            makeModel({
              id: 'gemma-3-27b-it',
              display_name: 'Gemma 3 27B',
              structured_output_supported: false,
            }),
          ],
        })}
      />
    );

    const modelsHtml = extractModelAvailabilityMarkup(html);
    expect(modelsHtml).toContain('No verified compatible models loaded yet');
    expect(modelsHtml).not.toContain('gemma-3-27b-it');
    expect(modelsHtml).not.toContain('gemini-4-hydrogen-pro');
    expect(html).toContain('Review data before sending (recommended)');
    expect(html).toContain('class="ai-help-text"');
  });

  it('renders model availability toggle state, disabled-all warning, and Review data before sending toggle states', () => {
    const reviewHtml = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        initialSettings={makeSettings({
          model_selection: { mode: 'automatic' },
          selected_model: null,
          disabled_models: ['gemini:gemini-4-carbon-flash'],
          transmission_policy: { mode: 'review_each_request' },
          models: [
            makeModel({
              id: 'gemini-4-carbon-flash',
              display_name: 'Gemini 4 Carbon',
              structured_output_supported: true,
              disabled: true,
            }),
          ],
        })}
      />
    );

    const modelsHtml = extractModelAvailabilityMarkup(reviewHtml);
    expect(modelsHtml).toContain('aria-label="Enable Gemini 4 Carbon"');
    expect(modelsHtml).toContain('No models enabled. Enable at least one model');
    expect(reviewHtml).toContain('Review data before sending (recommended)');
    expect(reviewHtml).toContain('Every AI action shows a local payload preview before anything leaves your machine.');

    const directSendHtml = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        initialSettings={makeSettings({
          model_selection: { mode: 'automatic' },
          transmission_policy: { mode: 'send_on_requested_action', repo_id: 'repo-test' },
        })}
      />
    );

    expect(directSendHtml).toContain('Review data before sending (recommended)');
    expect(directSendHtml).toContain(
      'Scoped to this repository: clicking an AI action sends the bounded payload directly to Google Gemini without a second confirmation step.'
    );
  });

  it('renders Automatic adaptive token & thinking budget toggle in Advanced disclosure', () => {
    const autoBudgetHtml = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        initialShowAdvanced={true}
        initialSettings={makeSettings({
          budget_selection: { mode: 'automatic' },
        })}
      />
    );

    expect(autoBudgetHtml).toContain('Automatic adaptive token &amp; thinking budget (recommended)');
    expect(autoBudgetHtml).toMatch(
      /<div class="ai-budget-mode-row">[\s\S]*checked=""[\s\S]*Automatic adaptive token &amp; thinking budget \(recommended\)/
    );
    expect(autoBudgetHtml).toMatch(/Input Token Cap \(max 200000\)<input[^>]*disabled=""/);
    expect(autoBudgetHtml).toMatch(/Output Token Cap \(max 8192\)<input[^>]*disabled=""/);

    const manualBudgetHtml = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        initialShowAdvanced={true}
        initialSettings={makeSettings({
          input_token_budget: 64000,
          output_token_budget: 2048,
          budget_selection: {
            mode: 'manual',
            input_token_budget: 64000,
            output_token_budget: 2048,
          },
        })}
      />
    );

    expect(manualBudgetHtml).toContain('Automatic adaptive token &amp; thinking budget (recommended)');
    expect(manualBudgetHtml).not.toMatch(
      /<div class="ai-budget-mode-row">[\s\S]*checked=""[\s\S]*Automatic adaptive token &amp; thinking budget \(recommended\)/
    );
    expect(manualBudgetHtml).toMatch(/Input Token Cap \(max 200000\)<input[^>]*value="64000"/);
    expect(manualBudgetHtml).not.toMatch(/Input Token Cap \(max 200000\)<input[^>]*disabled=""/);
  });

  it('renders independent default-off Automatically generate summaries and per-repo summary approval controls', () => {
    const defaultOffHtml = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        repoId="repo-1"
        initialSettings={makeSettings({
          enabled: true,
          auto_summaries_enabled: false,
          approved_auto_send_repos: ['repo-1'],
          approved_auto_summary_repos: [],
          transmission_policy: { mode: 'send_on_requested_action', repo_id: 'repo-1' },
        })}
      />
    );

    expect(defaultOffHtml).toContain('Automatically generate summaries');
    expect(defaultOffHtml).toContain('Allow automatic summaries for this repository');
    // Unchecked despite manual auto-send being approved
    expect(defaultOffHtml).not.toMatch(
      /type="checkbox"[^>]*checked=""[^>]*\/><span>Automatically generate summaries<\/span>/
    );
    expect(defaultOffHtml).not.toMatch(
      /type="checkbox"[^>]*checked=""[^>]*\/><span>Allow automatic summaries for this repository<\/span>/
    );

    const disabledMasterHtml = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
        repoId="repo-1"
        initialSettings={makeSettings({
          enabled: false,
          auto_summaries_enabled: true,
          approved_auto_summary_repos: ['repo-1'],
        })}
      />
    );

    expect(disabledMasterHtml).toMatch(
      /<input[^>]*disabled=""[^>]*\/><span>Automatically generate summaries<\/span>/
    );
    expect(disabledMasterHtml).toMatch(
      /<input[^>]*disabled=""[^>]*\/><span>Allow automatic summaries for this repository<\/span>/
    );
  });
});
