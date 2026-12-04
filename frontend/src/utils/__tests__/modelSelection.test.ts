import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModelPicker } from '../../components/ModelPicker';
import { AiSettingsResponse, ModelMetadata } from '../../types/ai';
import {
  formatEffortLabel,
  getEnabledChatModels,
  getManageableModels,
  getSupportedEffortsForModel,
  reconcileDraftModelSelection,
  resolveDraftEffortForModel,
} from '../modelSelection';

function makeModel(overrides: Partial<ModelMetadata> = {}): ModelMetadata {
  return {
    id: 'gemini-3.8-flash',
    display_name: 'Gemini 3.8 Flash',
    supported_generation_methods: ['generateContent', 'streamGenerateContent'],
    structured_output_supported: true,
    is_recommended: false,
    is_preview: false,
    effort_profile: {
      wire_mode: 'level',
      supported_efforts: ['low', 'medium', 'high'],
      default_effort: 'medium',
    },
    is_deprecated: false,
    disabled: false,
    ...overrides,
  };
}

function makeSettings(models: ModelMetadata[], disabled_models: string[] = []): AiSettingsResponse {
  return {
    enabled: true,
    provider: 'gemini',
    selected_model: null,
    model_selection: { mode: 'automatic' },
    disabled_models,
    credential_state: 'session_only',
    credential_source: 'session_only',
    native_vault_backend: 'macOS Keychain',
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
    cache_stats: { entry_count: 0, approx_bytes: 0, max_entries: 24, max_bytes: 2097152 },
    session_usage: { outbound_attempts: 0, max_requests_per_session: 20, cache_hits: 0 },
    models,
    models_cached_at_unix: null,
    models_partial: false,
  };
}

describe('modelSelection & ModelPicker', () => {
  it('filters out deprecated, non-structured, and disabled models from chat picker while keeping manageable models in Settings', () => {
    const g4 = makeModel({
      id: 'gemini-4-hydrogen',
      display_name: 'Gemini 4 Hydrogen',
      effort_profile: {
        wire_mode: 'level',
        supported_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'medium',
      },
    });
    const g38 = makeModel({ id: 'gemini-3.8-flash', display_name: 'Gemini 3.8 Flash', disabled: true });
    const g25Deprecated = makeModel({
      id: 'gemini-2.5-flash',
      display_name: 'Gemini 2.5 Flash',
      is_deprecated: true,
    });
    const settings = makeSettings([g4, g38, g25Deprecated], ['gemini:gemini-3.8-flash']);

    expect(getManageableModels(settings).map((m) => m.id)).toEqual([
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
    ]);
    expect(getEnabledChatModels(settings).map((m) => m.id)).toEqual(['gemini-4-hydrogen']);
  });

  it('reconciles retired or disabled thread draft selections back to Automatic with a clear notice', () => {
    const g4 = makeModel({ id: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' });
    const settings = makeSettings([g4], ['gemini:gemini-3.8-flash']);

    const retired = reconcileDraftModelSelection(
      { mode: 'preferred', model_id: 'gemini-3.8-flash' },
      'high',
      settings
    );
    expect(retired.modelSelection).toEqual({ mode: 'automatic' });
    expect(retired.reasoningEffort).toBe('automatic');
    expect(retired.notice).toContain('no longer available');

    const unsupportedEffort = resolveDraftEffortForModel(
      makeModel({
        id: 'gemini-3.8-flash',
        effort_profile: {
          wire_mode: 'level',
          supported_efforts: ['low', 'medium', 'high'],
          default_effort: 'medium',
        },
      }),
      'xhigh'
    );
    expect(unsupportedEffort).toBe('medium');
    expect(getSupportedEffortsForModel(makeModel({ effort_profile: { wire_mode: 'none', supported_efforts: [] } }))).toEqual([]);
    expect(formatEffortLabel('xhigh')).toBe('Extra High');
  });

  it('renders compact ModelPicker trigger with active model and effort label', () => {
    const g4 = makeModel({
      id: 'gemini-4-hydrogen',
      display_name: 'Gemini 4 Hydrogen',
      effort_profile: {
        wire_mode: 'level',
        supported_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'medium',
      },
    });
    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        aiSettings: makeSettings([g4]),
        modelSelection: { mode: 'preferred', model_id: 'gemini-4-hydrogen' },
        reasoningEffort: 'xhigh',
        onSelect: () => {},
        onOpenModelSettings: () => {},
      })
    );
    expect(html).toContain('Gemini 4 Hydrogen · Extra High');
    expect(html).toContain('aria-haspopup="menu"');
  });
});
