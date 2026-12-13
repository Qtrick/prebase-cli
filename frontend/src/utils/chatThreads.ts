import {
  AiContextSelector,
  AiOperationEvent,
  AiRequestResult,
  GraphContextReference,
  ModelSelection,
  PreparedRequestPreview,
  ReasoningEffort,
} from '../types/ai';

export const MAX_CHAT_THREADS = 12;
export const MAX_TURNS_PER_THREAD = 24;

export interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  contextReferences?: GraphContextReference[];
  contextLabel?: string;
  result?: AiRequestResult | null;
  error?: { message: string; action?: string } | null;
  pendingPreview?: PreparedRequestPreview | null;
  events?: AiOperationEvent[];
  stageLabel?: string | null;
  isStreaming?: boolean;
}

export interface ChatThread {
  id: string;
  title: string;
  context: AiContextSelector;
  contextLabel: string;
  attachedPaths: string[];
  contextReferences?: GraphContextReference[];
  turns: ChatTurn[];
  createdAt: number;
  modelSelection?: ModelSelection;
  reasoningEffort?: ReasoningEffort;
}

export function formatContextKey(ctx: AiContextSelector): string {
  if (ctx.kind === 'working_tree') return JSON.stringify(['working_tree', ctx.published_revision]);
  if (ctx.kind === 'committed') return JSON.stringify(['committed', ctx.commit_id]);
  if (ctx.kind === 'branch_comparison') {
    return JSON.stringify([
      'branch_comparison',
      ctx.base_commit,
      ctx.target_commit,
      ctx.effective_base_commit,
      ctx.effective_target_commit,
      ctx.mode,
      ctx.selected_merge_base ?? null,
    ]);
  }
  if (ctx.kind === 'commit_comparison') {
    return JSON.stringify([
      'commit_comparison',
      ctx.commit_hash,
      ctx.selected_parent_hash ?? null,
      ctx.is_root_commit,
    ]);
  }
  if (ctx.kind === 'multi_branch_comparison') {
    return JSON.stringify([
      'multi_branch_comparison',
      ctx.reference_commit,
      ctx.candidate_commits,
      ctx.semantics,
    ]);
  }
  if (ctx.kind === 'commit_history_scope') {
    return JSON.stringify([
      'commit_history_scope',
      ctx.scope_kind,
      ctx.anchor_commit ?? null,
      ctx.base_commit ?? null,
      ctx.target_commit ?? null,
      ctx.file_filter ?? null,
      ctx.commit_ids,
    ]);
  }
  return JSON.stringify(['synthetic']);
}

export function deriveThreadTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New conversation';
  return cleaned.length > 52 ? `${cleaned.slice(0, 49)}...` : cleaned;
}

export function importResultToChatThread(
  result: AiRequestResult,
  context: AiContextSelector,
  contextLabel: string,
  attachedPaths: string[] = []
): ChatThread {
  const id = `thread-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const out = result.output;
  let summaryText = result.diagnostic?.brief_observation ?? 'Imported AI analysis.';
  if (out.task_kind === 'repository_overview' || out.task_kind === 'architectural_area_overview') {
    summaryText = out.summary;
  } else if (out.task_kind === 'file_overview') {
    summaryText = out.purpose.claim;
  } else if (
    out.task_kind === 'branch_comparison_summary' ||
    out.task_kind === 'commit_comparison_summary'
  ) {
    summaryText = out.headline;
  } else if (
    out.task_kind === 'relationship_overview' ||
    out.task_kind === 'multi_branch_overview'
  ) {
    summaryText = out.summary.claim;
  } else if (out.task_kind === 'repository_chat') {
    summaryText = out.summary;
  }

  return {
    id,
    title: deriveThreadTitle(summaryText),
    context,
    contextLabel,
    attachedPaths,
    contextReferences: attachedPaths.map((path) => ({ kind: 'file', path })),
    createdAt: Date.now(),
    turns: [
      {
        id: `turn-${Date.now()}-import`,
        role: 'assistant',
        text: summaryText,
        result,
      },
    ],
  };
}
