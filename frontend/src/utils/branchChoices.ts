import { BranchInfo, BranchKind } from '../types/temporal';

export type BranchChoiceRelation =
  | 'tracked_in_sync'
  | 'same_revision'
  | 'diverged'
  | 'local_only'
  | 'remote_only';

export interface ComparisonBranchChoice {
  /** Case-sensitive canonical Git ref (`refs/heads/...` or `refs/remotes/...`). */
  id: string;
  fullRef: string;
  label: string;
  kind: BranchKind;
  commitId: string;
  shortCommitId: string;
  isCurrent: boolean;
  remoteName: string | null;
  upstreamRef: string | null;
  relation: BranchChoiceRelation;
  /** Exact remote-tracking refs grouped under this primary choice (preserving full_ref & commit_id). */
  aliases: BranchInfo[];
  commitSummary: string | null;
  commitTimestamp: number | null;
}

export interface DerivedBranchChoices {
  /** Primary default choices (in-sync / unambiguous same-revision remotes grouped under local). */
  primaryChoices: ComparisonBranchChoice[];
  /** Explicit grouped remote-tracking refs accessible via secondary disclosure. */
  groupedRemoteChoices: ComparisonBranchChoice[];
  /** All primary + grouped choices indexed by exact case-sensitive full_ref. */
  byFullRef: Map<string, ComparisonBranchChoice>;
  /** True when at least two primary choices point to distinct commit IDs. */
  hasDistinctRevisionChoice: boolean;
}

function remoteBranchSuffix(remote: BranchInfo): string | null {
  if (remote.kind !== 'RemoteTracking') return null;
  if (remote.remote_name) {
    const prefix = `${remote.remote_name}/`;
    if (remote.name.startsWith(prefix)) {
      return remote.name.slice(prefix.length);
    }
  }
  const slashIdx = remote.name.indexOf('/');
  if (slashIdx > 0 && slashIdx + 1 < remote.name.length) {
    return remote.name.slice(slashIdx + 1);
  }
  return null;
}

function toChoice(
  branch: BranchInfo,
  relation: BranchChoiceRelation,
  aliases: BranchInfo[] = []
): ComparisonBranchChoice {
  return {
    id: branch.full_ref,
    fullRef: branch.full_ref,
    label: branch.name,
    kind: branch.kind,
    commitId: branch.commit_id,
    shortCommitId: branch.short_commit_id,
    isCurrent: branch.is_current,
    remoteName: branch.remote_name ?? null,
    upstreamRef: branch.upstream ?? null,
    relation,
    aliases,
    commitSummary: branch.commit_summary ?? null,
    commitTimestamp: branch.commit_timestamp ?? null,
  };
}

/**
 * Projects raw Git `BranchInfo[]` into logical comparison choices without mutating
 * or discarding exact `full_ref` / `commit_id` identities.
 *
 * Rules:
 * - Local branch with configured `upstream` at identical full SHA groups that exact upstream ref (`tracked_in_sync`).
 * - Local branch with configured `upstream` at a different full SHA keeps both distinct (`diverged`).
 * - Local branch without configured `upstream` groups a conventional `<remote>/<local.name>` match ONLY when
 *   there is strictly one such remote-tracking candidate across all remotes at the exact same full SHA (`same_revision`).
 * - Unrelated named local branches at the same SHA remain distinct primary choices.
 */
export function deriveComparisonBranchChoices(
  branches: BranchInfo[],
  currentRef?: string | null
): DerivedBranchChoices {
  const locals = branches.filter((b) => b.kind === 'Local');
  const remotes = branches.filter((b) => b.kind === 'RemoteTracking');

  const remoteByFullRef = new Map<string, BranchInfo>();
  const remotesBySuffix = new Map<string, BranchInfo[]>();
  for (const r of remotes) {
    remoteByFullRef.set(r.full_ref, r);
    const suffix = remoteBranchSuffix(r);
    if (suffix) {
      const list = remotesBySuffix.get(suffix);
      if (list) list.push(r);
      else remotesBySuffix.set(suffix, [r]);
    }
  }

  const localsByName = new Map<string, number>();
  for (const l of locals) {
    localsByName.set(l.name, (localsByName.get(l.name) ?? 0) + 1);
  }

  const consumedRemoteRefs = new Set<string>();
  const divergedRemoteRefs = new Set<string>();
  const localChoices: ComparisonBranchChoice[] = [];

  for (const local of locals) {
    const aliases: BranchInfo[] = [];
    let relation: BranchChoiceRelation = 'local_only';

    if (local.upstream) {
      const tracked = remoteByFullRef.get(local.upstream);
      if (tracked) {
        if (tracked.commit_id === local.commit_id) {
          aliases.push(tracked);
          consumedRemoteRefs.add(tracked.full_ref);
          relation = 'tracked_in_sync';
        } else {
          relation = 'diverged';
          divergedRemoteRefs.add(tracked.full_ref);
        }
      }
    } else if ((localsByName.get(local.name) ?? 0) === 1) {
      const candidates = remotesBySuffix.get(local.name) ?? [];
      if (
        candidates.length === 1 &&
        !consumedRemoteRefs.has(candidates[0].full_ref) &&
        candidates[0].commit_id === local.commit_id
      ) {
        // Ensure no conflicting local branch claims this remote as upstream at a different revision
        const remoteRef = candidates[0].full_ref;
        const claimedByOther = locals.some(
          (other) => other.full_ref !== local.full_ref && other.upstream === remoteRef
        );
        if (!claimedByOther) {
          aliases.push(candidates[0]);
          consumedRemoteRefs.add(remoteRef);
          relation = 'same_revision';
        }
      }
    }

    localChoices.push(toChoice(local, relation, aliases));
  }

  // Sort local choices: current/active ref first, preserve original recency otherwise with deterministic tie-break
  const localOrderIndex = new Map<string, number>();
  locals.forEach((b, idx) => localOrderIndex.set(b.full_ref, idx));
  localChoices.sort((a, b) => {
    const aCur = a.isCurrent || (currentRef != null && a.fullRef === currentRef) ? 0 : 1;
    const bCur = b.isCurrent || (currentRef != null && b.fullRef === currentRef) ? 0 : 1;
    if (aCur !== bCur) return aCur - bCur;
    return (localOrderIndex.get(a.fullRef) ?? 0) - (localOrderIndex.get(b.fullRef) ?? 0);
  });

  const ungroupedRemoteChoices: ComparisonBranchChoice[] = [];
  const groupedRemoteChoices: ComparisonBranchChoice[] = [];

  for (const r of remotes) {
    if (consumedRemoteRefs.has(r.full_ref)) {
      groupedRemoteChoices.push(toChoice(r, 'tracked_in_sync'));
    } else {
      ungroupedRemoteChoices.push(
        toChoice(r, divergedRemoteRefs.has(r.full_ref) ? 'diverged' : 'remote_only')
      );
    }
  }

  const primaryChoices = [...localChoices, ...ungroupedRemoteChoices];
  const byFullRef = new Map<string, ComparisonBranchChoice>();
  for (const c of primaryChoices) {
    byFullRef.set(c.fullRef, c);
  }
  for (const gc of groupedRemoteChoices) {
    byFullRef.set(gc.fullRef, gc);
  }

  const distinctCommits = new Set(primaryChoices.map((c) => c.commitId));
  return {
    primaryChoices,
    groupedRemoteChoices,
    byFullRef,
    hasDistinctRevisionChoice: distinctCommits.size >= 2,
  };
}

/**
 * Selects sensible default Base and Target refs from logical comparison choices.
 * Avoids defaulting Target to an in-sync remote alias of Base when a distinct revision exists.
 */
export function pickDefaultComparisonPair(
  derived: DerivedBranchChoices,
  preferredBaseRef?: string | null
): { baseRef: string; targetRef: string; hasDistinctAlternative: boolean } {
  const primaries = derived.primaryChoices;
  if (primaries.length === 0) {
    return { baseRef: '', targetRef: '', hasDistinctAlternative: false };
  }

  const baseChoice =
    (preferredBaseRef ? derived.byFullRef.get(preferredBaseRef) : undefined) ?? primaries[0];

  const distinctTarget = primaries.find(
    (c) => c.fullRef !== baseChoice.fullRef && c.commitId !== baseChoice.commitId
  );
  if (distinctTarget) {
    return {
      baseRef: baseChoice.fullRef,
      targetRef: distinctTarget.fullRef,
      hasDistinctAlternative: true,
    };
  }

  const differentRef = primaries.find((c) => c.fullRef !== baseChoice.fullRef);
  if (differentRef) {
    return {
      baseRef: baseChoice.fullRef,
      targetRef: differentRef.fullRef,
      hasDistinctAlternative: false,
    };
  }

  return {
    baseRef: baseChoice.fullRef,
    targetRef: baseChoice.fullRef,
    hasDistinctAlternative: false,
  };
}

export function matchesChoiceQuery(choice: ComparisonBranchChoice, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (
    choice.label.toLowerCase().includes(q) ||
    choice.fullRef.toLowerCase().includes(q) ||
    choice.commitId.toLowerCase().includes(q) ||
    choice.shortCommitId.toLowerCase().includes(q) ||
    (choice.remoteName && choice.remoteName.toLowerCase().includes(q)) ||
    (choice.commitSummary && choice.commitSummary.toLowerCase().includes(q))
  ) {
    return true;
  }
  return choice.aliases.some(
    (a) =>
      a.name.toLowerCase().includes(q) ||
      a.full_ref.toLowerCase().includes(q) ||
      a.commit_id.toLowerCase().includes(q) ||
      a.short_commit_id.toLowerCase().includes(q)
  );
}

export function formatAliasBadge(choice: ComparisonBranchChoice): string | null {
  if (choice.aliases.length > 0) {
    const first = choice.aliases[0];
    if (choice.relation === 'tracked_in_sync') {
      return choice.aliases.length === 1 ? `= ${first.name}` : `= ${choice.aliases.length} remotes`;
    }
    if (choice.relation === 'same_revision') {
      return `${first.name} · same rev`;
    }
  }
  if (choice.relation === 'diverged') {
    return choice.kind === 'Local' ? 'differs from upstream' : 'upstream diverged';
  }
  if (choice.kind === 'RemoteTracking') {
    return 'remote';
  }
  return null;
}
