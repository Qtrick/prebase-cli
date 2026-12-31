import type { GraphSnapshot } from '../types/graph';

export interface RevisionResolveResult {
  commit_id: string;
  short_commit_id: string;
}

export interface CommittedRevisionControllerDeps {
  contextAbortRef: { current: AbortController | null };
  contextRequestGenRef: { current: number };
  pendingInitialRevRef: { current: string | null };
  resolveGitRevision: (rev: string, signal: AbortSignal) => Promise<RevisionResolveResult>;
  getNetwork: (signal: AbortSignal, commitId: string) => Promise<GraphSnapshot>;
  onStartSwitch: (displayLabel: string) => void;
  onClearPendingInitialRev: () => void;
  onApplyCommittedSnapshot: (params: {
    resolved: RevisionResolveResult;
    snapshot: GraphSnapshot;
    resolvedDisplayRef: string;
    fullRef: string;
  }) => void;
  onError: (message: string) => void;
}

export async function runCommittedRevisionSwitch(
  deps: CommittedRevisionControllerDeps,
  revOrCommit: string,
  displayLabel: string,
  fullRef?: string
): Promise<void> {
  deps.contextAbortRef.current?.abort();
  const controller = new AbortController();
  deps.contextAbortRef.current = controller;
  const reqGen = ++deps.contextRequestGenRef.current;

  deps.onStartSwitch(displayLabel);

  try {
    const resolved = await deps.resolveGitRevision(revOrCommit, controller.signal);
    if (reqGen !== deps.contextRequestGenRef.current) return;

    const nextSnap = await deps.getNetwork(controller.signal, resolved.commit_id);
    if (reqGen !== deps.contextRequestGenRef.current) return;

    const resolvedDisplayRef =
      /^[0-9a-f]{12,64}$/i.test(displayLabel.trim()) &&
      resolved.commit_id.toLowerCase().startsWith(displayLabel.trim().toLowerCase())
        ? resolved.short_commit_id
        : displayLabel;

    if (deps.pendingInitialRevRef.current) {
      deps.pendingInitialRevRef.current = null;
      deps.onClearPendingInitialRev();
    }

    deps.onApplyCommittedSnapshot({
      resolved,
      snapshot: nextSnap,
      resolvedDisplayRef,
      fullRef: fullRef || revOrCommit,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') return;
    if (reqGen !== deps.contextRequestGenRef.current) return;
    if (deps.pendingInitialRevRef.current) {
      deps.pendingInitialRevRef.current = null;
      deps.onClearPendingInitialRev();
    }
    const rawMsg = err instanceof Error ? err.message : 'Failed to load revision';
    const cleanReason = rawMsg.replace(/^API error \d+ on [^:]+:\s*/, '');
    deps.onError(`Could not load revision '${displayLabel}': ${cleanReason}`);
  }
}
