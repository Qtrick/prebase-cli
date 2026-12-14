import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../transport/api';
import { AiTaskOperation, aiLogicalTaskKey } from '../AiTaskSession';
import { AiApiError, AiRequestResult, PreparedRequestPreview } from '../../types/ai';
import { AiTaskPrepareArgs } from '../AiTaskPanel';

const args: AiTaskPrepareArgs = { task_kind: 'repository_overview', context: { kind: 'working_tree', published_revision: 6 } };
const preview: PreparedRequestPreview = {
  preparation_id: 'prep-1', payload_digest: 'digest-1', provider: 'gemini', destination: 'https://generativelanguage.googleapis.com/v1beta',
  model_id: 'gemini-test', task_kind: 'repository_overview', schema_version: '1', config_generation: 1,
  expires_in_secs: 120, privacy_notice: 'Synthetic test fixture', items: [], manifest: {
    context: args.context!, context_label: 'Working tree r6', mode: 'evidence', item_count: 0, source_file_count: 0,
    source_bytes: 0, estimated_input_tokens: 1, max_output_tokens: 128, omitted_count: 0, omissions: [], analysis_coverage_summary: 'fixture',
  },
};
const result: AiRequestResult = {
  request_id: 'req-1', cached: false, ai_generated: true, output: { task_kind: 'repository_overview', schema_version: '1',
    summary: 'Captured result remains visible.', capabilities: [], components: [], workflows: [], starting_points: [], limitations: [] },
  cited_items: [], manifest: preview.manifest, usage: { estimated_input_tokens: 1 }, provenance: {
    repo_id: 'repo-1', provider: 'gemini', model_id: 'gemini-test', context: args.context!, context_label: 'Working tree r6',
    mode: 'evidence', task_kind: 'repository_overview', schema_version: '1', payload_digest: 'digest-1', captured_at_unix: 1,
  },
};
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
afterEach(() => vi.restoreAllMocks());

describe('AI operation lifecycle', () => {
  it('retains the operation identity through publication r6 → r7 without erasing captured provenance', async () => {
    const r7: AiTaskPrepareArgs = { ...args, context: { kind: 'working_tree', published_revision: 7 } };
    expect(aiLogicalTaskKey('repo:repo-1:wt:6', args, 'repo-1')).toBe(aiLogicalTaskKey('repo:repo-1:wt:7', r7, 'repo-1'));
    expect(aiLogicalTaskKey('repo:repo-1:wt:6', args, 'repo-1')).not.toBe(aiLogicalTaskKey('repo:repo-2:wt:7', r7, 'repo-2'));
    const delayed = deferred<AiRequestResult>();
    vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    vi.spyOn(api, 'executeAiStream').mockReturnValue(delayed.promise);
    const operation = new AiTaskOperation();
    await operation.prepare(args, false);
    const execution = operation.execute(true);
    expect(operation.state.phase).toBe('executing');
    delayed.resolve(result); await execution;
    expect(operation.state.phase).toBe('succeeded');
    expect(operation.state.result?.provenance.context).toEqual({ kind: 'working_tree', published_revision: 6 });
    expect(operation.state.result?.output).toHaveProperty('summary', 'Captured result remains visible.');
  });
  it('retains force regeneration through review confirmation and deduplicates rapid prepare/execute', async () => {
    const prep = vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    const delayed = deferred<AiRequestResult>();
    const execute = vi.spyOn(api, 'executeAiStream').mockReturnValue(delayed.promise);
    const operation = new AiTaskOperation();
    await Promise.all([operation.prepare(args, true), operation.prepare(args, true)]);
    expect(prep).toHaveBeenCalledTimes(1);
    const executing = operation.execute(true);
    await operation.execute(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toMatchObject({ force_regenerate: true, consent_confirmed: true });
    delayed.resolve(result); await executing;
  });
  it('uses the latest policy when a delayed preparation finishes', async () => {
    const delayed = deferred<PreparedRequestPreview>();
    vi.spyOn(api, 'prepareAiTask').mockReturnValue(delayed.promise);
    const execute = vi.spyOn(api, 'executeAiStream');
    const operation = new AiTaskOperation();
    operation.setAutoSendAllowed(true);
    const preparing = operation.prepare(args, false);
    operation.setAutoSendAllowed(false);
    delayed.resolve(preview); await preparing;
    expect(operation.state.phase).toBe('review');
    expect(execute).not.toHaveBeenCalled();
  });
  it('makes a delayed terminal failure persistent and never silently returns to idle', async () => {
    vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    const delayed = deferred<AiRequestResult>();
    vi.spyOn(api, 'executeAiStream').mockReturnValue(delayed.promise);
    const operation = new AiTaskOperation();
    await operation.prepare(args, false);
    const executing = operation.execute(true);
    delayed.reject(new AiApiError({ code: 'quota', message: 'Quota exceeded.', action: 'Check provider quota.', retryable: false }));
    await executing;
    expect(operation.state.phase).toBe('failed');
    expect(operation.state.error?.message).toBe('Quota exceeded.');
  });
  it('revokes a review preparation and ignores a completed response after explicit cancellation', async () => {
    vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    const cancel = vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });
    const delayed = deferred<AiRequestResult>();
    vi.spyOn(api, 'executeAiStream').mockReturnValue(delayed.promise);
    const operation = new AiTaskOperation();
    await operation.prepare(args, false); operation.cancel();
    expect(cancel).toHaveBeenCalledWith('prep-1');
    expect(operation.state.phase).toBe('canceled');
    await operation.prepare(args, false);
    const executing = operation.execute(true); operation.cancel();
    delayed.resolve(result); await executing;
    expect(operation.state.phase).toBe('canceled');
    expect(operation.state.error?.message).toContain('billed');
    expect(operation.state.result).toBeNull();
  });
  it('revokes a preparation that finishes after cancellation before the preparation ID was known', async () => {
    const delayed = deferred<PreparedRequestPreview>();
    vi.spyOn(api, 'prepareAiTask').mockReturnValue(delayed.promise);
    const cancel = vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });
    const operation = new AiTaskOperation();
    const preparing = operation.prepare(args, false); operation.cancel();
    delayed.resolve(preview); await preparing;
    expect(operation.state.phase).toBe('canceled');
    expect(cancel).toHaveBeenCalledWith('prep-1');
  });
  it('rejects a response belonging to another prepared context', async () => {
    vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    vi.spyOn(api, 'executeAiStream').mockResolvedValue({ ...result, provenance: { ...result.provenance, payload_digest: 'other' } });
    const operation = new AiTaskOperation(); await operation.prepare(args, false); await operation.execute(true);
    expect(operation.state.phase).toBe('failed');
    expect(operation.state.result).toBeNull();
  });
  it('pins committed revisions and relationship direction/options as different logical tasks', () => {
    const file: AiTaskPrepareArgs = { task_kind: 'file_overview', context: { kind: 'committed', commit_id: 'a' }, target_file: 'a.ts' };
    expect(aiLogicalTaskKey('file:a', file)).not.toBe(aiLogicalTaskKey('file:a', { ...file, context: { kind: 'committed', commit_id: 'b' } }));
    const rel: AiTaskPrepareArgs = { task_kind: 'relationship_overview', source_file: 'a', target_file: 'b', include_type_only: false };
    expect(aiLogicalTaskKey('rel', rel)).not.toBe(aiLogicalTaskKey('rel', { ...rel, source_file: 'b', target_file: 'a' }));
    expect(aiLogicalTaskKey('rel', rel)).not.toBe(aiLogicalTaskKey('rel', { ...rel, include_type_only: true }));
  });
});

describe('AI workspace ownership', () => {
  it('does not mistake a literal wt:123 in a target path for publication ordering', () => {
    const first: AiTaskPrepareArgs = { ...args, task_kind: 'file_overview', target_file: 'src/wt:123.ts' };
    const second = { ...first, target_file: 'src/wt:456.ts' };
    expect(aiLogicalTaskKey('file:src/wt:123.ts:wt:6', first)).not.toBe(aiLogicalTaskKey('file:src/wt:456.ts:wt:7', second));
  });
  it('preserves the same operation and pending request through StrictMode effect replay', async () => {
    const { AiTaskSession, createAiSessionLifetime } = await import('../AiTaskSession');
    const session = new AiTaskSession();
    const lifetime = createAiSessionLifetime(() => session.dispose());
    const operation = session.operation('repo', null);
    const delayed = deferred<PreparedRequestPreview>();
    vi.spyOn(api, 'prepareAiTask').mockReturnValue(delayed.promise);
    const preparing = operation.prepare(args, false);
    const firstCleanup = lifetime(); firstCleanup();
    const finalCleanup = lifetime();
    await Promise.resolve();
    expect(session.operation('repo', null)).toBe(operation);
    expect(operation.state.phase).toBe('preparing');
    delayed.resolve(preview); await preparing;
    expect(operation.state.phase).toBe('review');
    vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });
    finalCleanup(); await Promise.resolve();
    expect(operation.state.phase).toBe('canceled');
  });
  it('invalidates captured results and pending authorizations on configuration changes', async () => {
    const { AiTaskSession } = await import('../AiTaskSession');
    const session = new AiTaskSession();
    const completed = session.operation('completed', result);
    const pending = session.operation('pending', null);
    vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    const cancel = vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });
    await pending.prepare(args, false); session.invalidate();
    expect(completed.state.result).toBeNull();
    expect(pending.state.phase).toBe('canceled');
    expect(cancel).toHaveBeenCalledWith('prep-1');
  });
  it('limits retained active operations without throwing during rendering', async () => {
    const { AiTaskSession } = await import('../AiTaskSession');
    const session = new AiTaskSession();
    const delays = Array.from({ length: 8 }, () => deferred<PreparedRequestPreview>());
    const prep = vi.spyOn(api, 'prepareAiTask');
    delays.forEach((delay) => prep.mockReturnValueOnce(delay.promise));
    const promises = delays.map((_, index) => session.operation(String(index), null).prepare(args, false));
    expect(session.activeCount).toBe(8);
    const overflow = session.operation('overflow', null);
    expect(overflow.state.phase).toBe('failed');
    expect(overflow.state.error?.message).toContain('Too many');
    expect(session.activeCount).toBe(8);
    vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });
    session.cancelActive(); delays.forEach((delay) => delay.resolve(preview)); await Promise.all(promises);
    expect(session.activeCount).toBe(0);
  });
});

describe('area capture and retained previews', () => {
  it('keeps an area operation when live area membership changes, while preserving the prepared members separately', () => {
    const area: AiTaskPrepareArgs = { ...args, task_kind: 'architectural_area_overview', area: { area_id: 'src', area_label: 'Source', member_paths: ['src/a.ts'] } };
    const changed: AiTaskPrepareArgs = { ...area, context: { kind: 'working_tree', published_revision: 7 }, area: { area_id: 'src', area_label: 'Renamed display', member_paths: ['src/a.ts', 'src/b.ts'] } };
    expect(aiLogicalTaskKey('area:src:wt:6', area)).toBe(aiLogicalTaskKey('area:src:wt:7', changed));
    expect(area.area?.member_paths).toEqual(['src/a.ts']);
  });
  it('revokes an awaiting-review preview before evicting its retained operation', async () => {
    const { AiTaskSession } = await import('../AiTaskSession');
    const session = new AiTaskSession();
    vi.spyOn(api, 'prepareAiTask').mockResolvedValue(preview);
    const cancel = vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });
    await session.operation('first', null).prepare(args, false);
    for (let index = 0; index < 8; ++index) session.operation(String(index), null);
    expect(cancel).toHaveBeenCalledWith('prep-1');
  });
});

describe('Campaign 22 automatic summary policy and precedence', () => {
  it('enforces independent repo consent for automatic_summary vs manual auto-send and sends trigger_mode', async () => {
    const prep = vi.spyOn(api, 'prepareAiTask').mockResolvedValue({ ...preview, trigger_mode: 'automatic_summary' });
    const exec = vi.spyOn(api, 'executeAiStream').mockResolvedValue(result);
    const operation = new AiTaskOperation();
    // Manual auto-send enabled does NOT auto-dispatch an automatic_summary preview!
    operation.setAutoSendAllowed(true);
    operation.setAutoSummarySendAllowed(false);

    await operation.prepare(args, false, 'repo-1', 'automatic_summary');
    expect(prep).toHaveBeenCalledTimes(1);
    expect(prep.mock.calls[0][0]).toMatchObject({ trigger_mode: 'automatic_summary' });
    expect(operation.state.phase).toBe('review');
    expect(exec).not.toHaveBeenCalled();

    // Explicit opt-in for automatic summaries allows dispatch without second confirmation step
    operation.setAutoSummarySendAllowed(true);
    await operation.execute(false, false);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(operation.state.phase).toBe('succeeded');
  });

  it('cancels only automatic summary operations on cancelAutoSummaries while preserving manual tasks', async () => {
    const { AiTaskSession } = await import('../AiTaskSession');
    const session = new AiTaskSession();
    const autoOp = session.operation('auto-repo', null);
    const manualOp = session.operation('manual-file', result);
    vi.spyOn(api, 'prepareAiTask').mockResolvedValue({ ...preview, preparation_id: 'prep-auto', trigger_mode: 'automatic_summary' });
    const cancelSpy = vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });

    await autoOp.prepare(args, false, 'repo-1', 'automatic_summary');
    expect(autoOp.state.phase).toBe('review');

    session.cancelAutoSummaries('Automatic summaries turned off');
    expect(autoOp.state.phase).toBe('canceled');
    expect(cancelSpy).toHaveBeenCalledWith('prep-auto');
    expect(manualOp.state.phase).toBe('succeeded');
    expect(manualOp.state.result).toBe(result);
  });

  it('allows explicit manual trigger to preempt an in-flight automatic preparation', async () => {
    const first = deferred<PreparedRequestPreview>();
    const second = deferred<PreparedRequestPreview>();
    const prep = vi.spyOn(api, 'prepareAiTask')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const cancelSpy = vi.spyOn(api, 'cancelAiRequest').mockResolvedValue({ canceled: true });
    const operation = new AiTaskOperation();

    const autoPrep = operation.prepare(args, false, 'repo-1', 'automatic_summary');
    expect(operation.state.phase).toBe('preparing');
    expect(operation.state.triggerMode).toBe('automatic_summary');

    // Explicit manual click preempts automatic preparation cleanly
    const manualPrep = operation.prepare(args, true, 'repo-1', 'manual');
    expect(prep).toHaveBeenCalledTimes(2);
    expect(operation.state.triggerMode).toBe('manual');

    first.resolve({ ...preview, preparation_id: 'prep-stale-auto', trigger_mode: 'automatic_summary' });
    await autoPrep;
    expect(cancelSpy).toHaveBeenCalledWith('prep-stale-auto');

    second.resolve({ ...preview, preparation_id: 'prep-manual', trigger_mode: 'manual' });
    await manualPrep;
    expect(operation.state.phase).toBe('review');
    expect(operation.state.preview?.preparation_id).toBe('prep-manual');
  });
});
