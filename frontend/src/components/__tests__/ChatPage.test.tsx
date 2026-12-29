import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ChatPage,
  ChatThread,
  deriveThreadTitle,
  formatContextKey,
  importResultToChatThread,
} from '../ChatPage';
import { api } from '../../transport/api';
import { AiRequestResult } from '../../types/ai';

vi.mock('../../transport/api', () => ({
  api: {
    getAiSettings: vi.fn(),
    prepareAiTask: vi.fn(),
    executeAiStream: vi.fn(),
    cancelAiRequest: vi.fn(),
  },
}));

const sampleResult: AiRequestResult = {
  request_id: 'req-1',
  cached: false,
  ai_generated: true,
  output: {
    task_kind: 'repository_chat',
    schema_version: 'prebase.repo_chat.v1',
    summary: 'Requests enter routes.rs and call AppState.',
    blocks: [
      {
        kind: 'paragraph',
        heading: 'Request flow',
        text: 'Router dispatches to handle_ai_prepare.',
        items: [],
        claim_type: 'observed_implementation',
        evidence_ids: ['e2'],
      },
    ],
    suggested_paths: [
      { target: 'crates/prebase-server/src/routes.rs', reason: 'HTTP handlers', evidence_ids: ['e2'] },
    ],
    limitations: ['Static graph only.'],
  },
  provenance: {
    repo_id: 'repo-1',
    provider: 'gemini',
    model_id: 'gemini-2.5-flash',
    context: { kind: 'working_tree', published_revision: 1 },
    context_label: 'Working tree (r1)',
    mode: 'evidence',
    task_kind: 'repository_chat',
    schema_version: 'prebase.repo_chat.v1',
    payload_digest: 'dig-1',
    captured_at_unix: 1700000000,
  },
  usage: {
    estimated_input_tokens: 400,
    attempts_used: 1,
  },
  cited_items: [
    {
      id: 'e2',
      kind: 'source_excerpt',
      path: 'crates/prebase-server/src/routes.rs',
      start_line: 10,
      end_line: 30,
      text: 'pub async fn handle_ai_prepare() {}',
      reason: 'Matched routes.rs',
    },
  ],
  manifest: {
    context: { kind: 'working_tree', published_revision: 1 },
    context_label: 'Working tree (r1)',
    mode: 'evidence',
    item_count: 1,
    source_file_count: 1,
    source_bytes: 120,
    estimated_input_tokens: 400,
    max_output_tokens: 2048,
    omitted_count: 0,
    omissions: [],
    analysis_coverage_summary: '10 files analyzed',
  },
};

const baseChatProps = {
  composerText: '',
  draftAttachedPaths: [],
  aiSettings: null,
  onNewThread: vi.fn(),
  onComposerTextChange: vi.fn(),
  onRemoveDraftPath: vi.fn(),
  onRemoveThreadPath: vi.fn(),
  onSendQuestion: vi.fn(),
  onExecutePrepared: vi.fn(),
  onCancelPendingPreview: vi.fn(),
  onStopThread: vi.fn(),
};

describe('ChatPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders docked empty state with example prompts and context label', () => {
    const html = renderToStaticMarkup(
      <ChatPage
        {...baseChatProps}
        currentContext={{ kind: 'working_tree', published_revision: 1 }}
        currentContextLabel="Working tree (r1)"
        threads={[]}
        activeThreadId={null}
        onSelectThread={vi.fn()}
        onInspectFile={vi.fn()}
      />
    );
    expect(html).toContain('What would you like to understand?');
    expect(html).toContain('Working tree (r1)');
    expect(html).toContain('Explore architecture');
    expect(html).toContain('Trace dependencies');
    expect(html).toContain('Ask about your codebase…');
    expect(api.prepareAiTask).not.toHaveBeenCalled();
  });

  it('hides starter suggestions when showSuggestions is false or when composerText is non-empty', () => {
    const htmlHidden = renderToStaticMarkup(
      <ChatPage
        {...baseChatProps}
        showSuggestions={false}
        currentContext={{ kind: 'working_tree', published_revision: 1 }}
        currentContextLabel="Working tree (r1)"
        threads={[]}
        activeThreadId={null}
        onSelectThread={vi.fn()}
        onInspectFile={vi.fn()}
      />
    );
    expect(htmlHidden).toContain('What would you like to understand?');
    expect(htmlHidden).not.toContain('Explore architecture');

    const htmlTyping = renderToStaticMarkup(
      <ChatPage
        {...baseChatProps}
        composerText="Explain auth"
        currentContext={{ kind: 'working_tree', published_revision: 1 }}
        currentContextLabel="Working tree (r1)"
        threads={[]}
        activeThreadId={null}
        onSelectThread={vi.fn()}
        onInspectFile={vi.fn()}
      />
    );
    expect(htmlTyping).not.toContain('Explore architecture');
  });

  it('imports existing AiRequestResult into a thread without API calls and renders mismatch banner, citations, and ai-target-link', () => {
    const committedCtx = { kind: 'committed' as const, commit_id: 'abc1234567890' };
    const thread: ChatThread = importResultToChatThread(
      sampleResult,
      committedCtx,
      'feature (abc1234)',
      ['crates/prebase-server/src/routes.rs']
    );

    expect(api.prepareAiTask).not.toHaveBeenCalled();
    expect(thread.turns).toHaveLength(1);
    expect(thread.title).toContain('Requests enter routes.rs');

    const html = renderToStaticMarkup(
      <ChatPage
        {...baseChatProps}
        currentContext={{ kind: 'working_tree', published_revision: 2 }}
        currentContextLabel="Working tree (r2)"
        threads={[thread]}
        activeThreadId={thread.id}
        onSelectThread={vi.fn()}
        onInspectFile={vi.fn()}
      />
    );
    expect(html).toContain('Pinned to');
    expect(html).toContain('New chat on current view');
    expect(html).toContain('routes.rs');
    expect(html).toContain('ai-target-link mono');
    expect(html).toContain('Request flow');
    expect(html).toContain('Static graph only.');
  });

  it('derives deterministic titles and separates canonical context keys', () => {
    expect(deriveThreadTitle('   How does   routing work?  ')).toBe('How does routing work?');
    expect(formatContextKey({ kind: 'working_tree', published_revision: 5 })).not.toBe(
      formatContextKey({ kind: 'working_tree', published_revision: 6 })
    );
    expect(formatContextKey({ kind: 'committed', commit_id: 'deadbeef' })).toContain('deadbeef');
    expect(
      formatContextKey({
        kind: 'branch_comparison',
        base_commit: 'aaaa',
        target_commit: 'bbbb',
        effective_base_commit: 'cccc',
        effective_target_commit: 'bbbb',
        mode: 'base_divergence',
        selected_merge_base: 'cccc',
      })
    ).not.toBe(
      formatContextKey({
        kind: 'branch_comparison',
        base_commit: 'aaaa',
        target_commit: 'bbbb',
        effective_base_commit: 'dddd',
        effective_target_commit: 'bbbb',
        mode: 'base_divergence',
        selected_merge_base: 'dddd',
      })
    );
    expect(
      formatContextKey({
        kind: 'commit_history_scope',
        scope_kind: 'loaded_history',
        anchor_commit: 'aaaa',
        commit_ids: ['1111', '2222'],
      })
    ).not.toBe('synthetic');
  });

  it('renders typed graph context chips in composer and immutable snapshot chips on sent user turns', () => {
    const threadWithTypedTurn: ChatThread = {
      id: 'thread-typed',
      title: 'Edge & folder inspection',
      context: { kind: 'working_tree', published_revision: 1 },
      contextLabel: 'Working tree (r1)',
      attachedPaths: ['src/main.rs'],
      contextReferences: [
        { kind: 'dependency_edge', source_path: 'src/a.ts', target_path: 'src/b.ts' },
        { kind: 'folder', path: 'src/utils' },
      ],
      createdAt: 1000,
      turns: [
        {
          id: 'u1',
          role: 'user',
          text: 'How do these connect?',
          contextReferences: [{ kind: 'area', area_id: 'area-core', area_label: 'Core' }],
          contextLabel: 'Working tree (r1)',
        },
      ],
    };

    const html = renderToStaticMarkup(
      <ChatPage
        {...baseChatProps}
        currentContext={{ kind: 'working_tree', published_revision: 1 }}
        currentContextLabel="Working tree (r1)"
        threads={[threadWithTypedTurn]}
        activeThreadId={threadWithTypedTurn.id}
        onSelectThread={vi.fn()}
        onInspectFile={vi.fn()}
      />
    );
    expect(html).toContain('data-context-kind="dependency_edge"');
    expect(html).toContain('a.ts → b.ts');
    expect(html).toContain('data-context-kind="folder"');
    expect(html).toContain('src/utils/');
    expect(html).toContain('chat-turn-context-chip');
    expect(html).toContain('Core');
  });
});
