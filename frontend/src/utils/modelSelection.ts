import {
  AiSettingsResponse,
  ModelMetadata,
  ModelSelection,
  ReasoningEffort,
} from '../types/ai';

export function formatEffortLabel(effort: ReasoningEffort): string {
  switch (effort) {
    case 'automatic':
      return 'Automatic';
    case 'minimal':
      return 'Minimal';
    case 'low':
      return 'Low';
    case 'medium':
      return 'Medium';
    case 'high':
      return 'High';
    case 'xhigh':
      return 'Extra High';
  }
}

export function isModelDisabledInSettings(
  model: ModelMetadata,
  settings: AiSettingsResponse | null
): boolean {
  if (model.disabled) return true;
  if (!settings?.disabled_models?.length) return false;
  const canonical = `gemini:${model.id.toLowerCase()}`;
  return settings.disabled_models.includes(canonical);
}

export function getManageableModels(settings: AiSettingsResponse | null): ModelMetadata[] {
  if (!settings?.models) return [];
  return settings.models.filter((m) => m.structured_output_supported && !m.is_deprecated);
}

export function getEnabledChatModels(settings: AiSettingsResponse | null): ModelMetadata[] {
  return getManageableModels(settings).filter((m) => !isModelDisabledInSettings(m, settings));
}

export function getSupportedEffortsForModel(model: ModelMetadata | null): ReasoningEffort[] {
  if (!model?.effort_profile) return [];
  if (model.effort_profile.wire_mode === 'none') return [];
  const raw = model.effort_profile.supported_efforts ?? [];
  const seen = new Set<ReasoningEffort>();
  const out: ReasoningEffort[] = [];
  for (const eff of raw) {
    if (eff !== 'automatic' && !seen.has(eff)) {
      seen.add(eff);
      out.push(eff);
    }
  }
  return out;
}

export function getDefaultExplicitEffortForModel(model: ModelMetadata | null): ReasoningEffort {
  if (!model) return 'automatic';
  const supported = getSupportedEffortsForModel(model);
  if (supported.length === 0) return 'automatic';
  if (supported.includes('medium')) return 'medium';
  const declared = model.effort_profile?.default_effort;
  if (declared && declared !== 'automatic' && supported.includes(declared)) {
    return declared;
  }
  for (const fallback of ['low', 'minimal', 'high', 'xhigh'] as const) {
    if (supported.includes(fallback)) return fallback;
  }
  return supported[0];
}

export function resolveDraftEffortForModel(
  model: ModelMetadata | null,
  currentEffort: ReasoningEffort
): ReasoningEffort {
  if (!model) return 'automatic';
  const supported = getSupportedEffortsForModel(model);
  if (supported.length === 0) return 'automatic';
  if (currentEffort !== 'automatic' && supported.includes(currentEffort)) return currentEffort;
  return getDefaultExplicitEffortForModel(model);
}

export function reconcileDraftModelSelection(
  selection: ModelSelection,
  effort: ReasoningEffort,
  settings: AiSettingsResponse | null
): {
  modelSelection: ModelSelection;
  reasoningEffort: ReasoningEffort;
  notice: string | null;
} {
  if (selection.mode === 'automatic') {
    return {
      modelSelection: { mode: 'automatic' },
      reasoningEffort: 'automatic',
      notice: null,
    };
  }
  if (!settings || settings.models.length === 0) {
    return { modelSelection: selection, reasoningEffort: effort, notice: null };
  }
  const enabled = getEnabledChatModels(settings);
  const found = enabled.find((m) => m.id === selection.model_id);
  if (!found) {
    return {
      modelSelection: { mode: 'automatic' },
      reasoningEffort: 'automatic',
      notice: `Model "${selection.model_id}" is no longer available; switched this thread to Automatic.`,
    };
  }
  const nextEffort = resolveDraftEffortForModel(found, effort);
  return {
    modelSelection: selection,
    reasoningEffort: nextEffort,
    notice: null,
  };
}
