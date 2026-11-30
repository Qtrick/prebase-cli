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

function extractModelSelectMarkup(html: string): string {
  const match = html.match(/<select[^>]*aria-label="Selected Gemini model"[^>]*>([\s\S]*?)<\/select>/);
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

    const selectHtml = extractModelSelectMarkup(html);

    // Zero disabled option rows, zero [No JSON Schema] text, zero orphan saved-preference <option>
    expect(selectHtml).not.toMatch(/<option[^>]*\sdisabled(?:[\s=>])/);
    expect(selectHtml).not.toContain('[No JSON Schema]');
    expect(selectHtml).not.toContain('lyria-realtime-exp');
    expect(selectHtml).not.toContain('Lyria');
    expect(selectHtml).not.toContain('Nano Banana');
    expect(selectHtml).not.toContain('TTS');
    expect(selectHtml).not.toContain('Gemma');

    // Eligible Gemini 4 Hydrogen/Carbon and Flash rows render cleanly
    expect(selectHtml).toContain('value="gemini-4-hydrogen-pro"');
    expect(selectHtml).toContain('Gemini 4 Hydrogen (gemini-4-hydrogen-pro) ★ Recommended');
    expect(selectHtml).toContain('value="gemini-4-carbon-flash"');
    expect(selectHtml).toContain('Gemini 4 Carbon (gemini-4-carbon-flash) [Preview]');
    expect(selectHtml).toContain('value="gemini-2.5-flash"');
    expect(selectHtml).toContain('Gemini 2.5 Flash (gemini-2.5-flash)');

    // Orphan saved preference surfaces an inline status notice outside <select> instead of an orphan <option>
    expect(html).toContain('Saved model <code>lyria-realtime-exp</code> requires catalog verification or is not in the eligible list.');
  });

  it('disables model select and shows discovery prompt when all catalog models lack structured output support', () => {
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

    const selectHtml = extractModelSelectMarkup(html);
    expect(selectHtml).toContain('disabled=""');
    expect(selectHtml).toContain('Run connection test to discover compatible models...');
    expect(selectHtml).not.toContain('gemma-3-27b-it');
    expect(selectHtml).not.toContain('gemini-4-hydrogen-pro');
  });
});
