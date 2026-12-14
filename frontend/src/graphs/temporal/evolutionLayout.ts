import type { CommitMembershipStatus, CommitSummary } from '../../types/temporal';

export const MIN_EVOLUTION_SEGMENT_MEMBERS = 3;
export const MAX_EVOLUTION_SEGMENT_MEMBERS = 12;
export const MAX_ACTIVITY_STRIP_BINS = 60;

export type EvolutionProtectionReason =
  | 'merge'
  | 'fork'
  | 'root'
  | 'ref'
  | 'endpoint'
  | 'selected'
  | 'search'
  | 'comparison_boundary'
  | 'expanded'
  | 'gap'
  | 'single';

export interface EvolutionMembershipMix {
  baseOnly: number;
  targetOnly: number;
  shared: number;
  outsideOrUnknown: number;
}

export interface EvolutionCommitItem {
  kind: 'commit';
  key: string;
  commit: CommitSummary;
  rowIndex: number;
  reason: EvolutionProtectionReason;
  expandedFromSegmentId?: string;
}

export interface EvolutionSegmentItem {
  kind: 'segment';
  key: string;
  segmentId: string;
  /** Ordered newest-first matching loaded commit order. */
  members: CommitSummary[];
  newestCommit: CommitSummary;
  oldestCommit: CommitSummary;
  oldestParentHash: string | null;
  lane: number;
  rowIndex: number;
  earliestTimestamp: number;
  latestTimestamp: number;
  membershipMix: EvolutionMembershipMix;
}

export interface EvolutionBoundaryItem {
  kind: 'boundary';
  key: string;
  label: string;
  parentHash: string | null;
  commitHash: string;
  rowIndex: number;
}

export type EvolutionItem =
  | EvolutionCommitItem
  | EvolutionSegmentItem
  | EvolutionBoundaryItem;

export interface EvolutionContractionOptions {
  selectedCommitHash?: string | null;
  comparisonBaseHash?: string | null;
  comparisonTargetHash?: string | null;
  pendingBaseHash?: string | null;
  mergeBaseHashes?: ReadonlySet<string> | null;
  protectedHashes?: ReadonlySet<string> | null;
  searchRevealHashes?: ReadonlySet<string> | null;
  membershipByHash?: ReadonlyMap<string, CommitMembershipStatus> | null;
  expandedSegmentIds?: ReadonlySet<string> | null;
  hasMoreOlderCommits?: boolean;
  isFiltered?: boolean;
}

export interface EvolutionEdge {
  fromRow: number;
  toRow: number;
  fromLane: number;
  toLane: number;
  fromHash: string;
  toHash: string;
  isSegmentBridge: boolean;
}

export interface EvolutionLayoutResult {
  items: EvolutionItem[];
  edges: EvolutionEdge[];
  segmentById: ReadonlyMap<string, EvolutionSegmentItem>;
  commitRowByHash: ReadonlyMap<string, number>;
  /** Every segment ID that would exist if nothing were expanded. */
  collapsibleSegmentIds: ReadonlySet<string>;
}

export interface ActivityStripBin {
  binIndex: number;
  startIndex: number;
  endIndexExclusive: number;
  commitCount: number;
  mergeCount: number;
  themeMatchCount: number;
  searchMatchCount: number;
  comparisonMatchCount: number;
  selectedInside: boolean;
  leadCommitHash: string;
  earliestTimestamp: number;
  latestTimestamp: number;
}

function normHash(hash: string | null | undefined): string {
  return hash ? hash.toLowerCase() : '';
}

function getMembership(
  map: ReadonlyMap<string, CommitMembershipStatus> | null | undefined,
  hash: string,
): CommitMembershipStatus | null {
  if (!map) return null;
  return map.get(hash) ?? map.get(hash.toLowerCase()) ?? null;
}

/**
 * Computes canonical segment ID for a contiguous linear run [start..end) in loaded order.
 */
export function buildEvolutionSegmentId(members: readonly CommitSummary[]): string {
  const newest = members[0];
  const oldest = members[members.length - 1];
  return `seg:${newest.hash.slice(0, 10)}:${oldest.hash.slice(0, 10)}:${members.length}`;
}

/**
 * Performs topology-preserving safe linear-chain contraction on loaded commits.
 * Never alters commit ordering, never merges across forks/merges/refs/endpoints/selection/gaps,
 * and reconstructs exact individual commit rows when a segment is expanded.
 */
export function buildEvolutionLayout(
  commits: readonly CommitSummary[],
  options: EvolutionContractionOptions = {},
): EvolutionLayoutResult {
  if (commits.length === 0) {
    return {
      items: [],
      edges: [],
      segmentById: new Map(),
      commitRowByHash: new Map(),
      collapsibleSegmentIds: new Set(),
    };
  }

  const indexByHash = new Map<string, number>();
  const childCountByHash = new Map<string, number>();
  commits.forEach((c, idx) => {
    indexByHash.set(normHash(c.hash), idx);
  });

  for (const c of commits) {
    for (const parent of c.parent_hashes) {
      const pKey = normHash(parent);
      if (indexByHash.has(pKey)) {
        childCountByHash.set(pKey, (childCountByHash.get(pKey) ?? 0) + 1);
      }
    }
  }

  const selectedNorm = normHash(options.selectedCommitHash);
  const baseNorm = normHash(options.comparisonBaseHash);
  const targetNorm = normHash(options.comparisonTargetHash);
  const pendingNorm = normHash(options.pendingBaseHash);

  const normalizeSet = (s: ReadonlySet<string> | null | undefined): Set<string> => {
    const out = new Set<string>();
    if (s) {
      s.forEach((h) => out.add(normHash(h)));
    }
    return out;
  };
  const mergeBaseNorms = normalizeSet(options.mergeBaseHashes);
  const protectedNorms = normalizeSet(options.protectedHashes);
  const searchNorms = normalizeSet(options.searchRevealHashes);

  const protectionReason = (c: CommitSummary): EvolutionProtectionReason | null => {
    const h = normHash(c.hash);
    if (c.parent_hashes.length > 1) return 'merge';
    if (c.parent_hashes.length === 0) return 'root';
    if ((childCountByHash.get(h) ?? 0) > 1) return 'fork';
    if (h === baseNorm || h === targetNorm || h === pendingNorm || mergeBaseNorms.has(h)) {
      return 'endpoint';
    }
    if (protectedNorms.has(h)) return 'ref';
    if (searchNorms.has(h)) return 'search';
    return null;
  };

  // Pre-compute adjacent comparison status transitions so segments never mix A-only / B-only / Shared runs
  const hasGapAfter = (idx: number): boolean => {
    if (idx >= commits.length - 1) return false;
    const curr = commits[idx];
    const next = commits[idx + 1];
    if (curr.parent_hashes.length !== 1) return true;
    if (normHash(curr.parent_hashes[0]) !== normHash(next.hash)) return true;
    if (getMembership(options.membershipByHash, curr.hash) !== getMembership(options.membershipByHash, next.hash)) {
      return true;
    }
    return false;
  };

  // Identify maximal contiguous unprotected linear runs, bounded by MAX_EVOLUTION_SEGMENT_MEMBERS
  interface RawRun {
    start: number;
    end: number; // exclusive
    segmentId: string;
  }
  const rawSegments = new Map<number, RawRun>();
  let i = 0;
  while (i < commits.length) {
    const reason = protectionReason(commits[i]);
    if (reason !== null) {
      i += 1;
      continue;
    }
    // Check run forward
    let j = i;
    while (
      j + 1 < commits.length &&
      j + 1 - i < MAX_EVOLUTION_SEGMENT_MEMBERS &&
      !hasGapAfter(j) &&
      protectionReason(commits[j + 1]) === null
    ) {
      j += 1;
    }
    const len = j - i + 1;
    if (len >= MIN_EVOLUTION_SEGMENT_MEMBERS) {
      const members = commits.slice(i, j + 1);
      const segmentId = buildEvolutionSegmentId(members);
      rawSegments.set(i, { start: i, end: j + 1, segmentId });
      i = j + 1;
    } else {
      i += 1;
    }
  }

  const expandedSet = options.expandedSegmentIds ?? null;
  const items: EvolutionItem[] = [];
  const segmentById = new Map<string, EvolutionSegmentItem>();
  const collapsibleSegmentIds = new Set<string>();
  const commitRowByHash = new Map<string, number>();

  let cursor = 0;
  while (cursor < commits.length) {
    const segRun = rawSegments.get(cursor);
    if (segRun) {
      const members = commits.slice(segRun.start, segRun.end);
      const segId = segRun.segmentId;
      collapsibleSegmentIds.add(segId);

      const mix: EvolutionMembershipMix = { baseOnly: 0, targetOnly: 0, shared: 0, outsideOrUnknown: 0 };
      let earliest = members[0].author_timestamp;
      let latest = members[0].author_timestamp;
      for (const m of members) {
        if (m.author_timestamp < earliest) earliest = m.author_timestamp;
        if (m.author_timestamp > latest) latest = m.author_timestamp;
        const st = getMembership(options.membershipByHash, m.hash);
        if (st === 'base_only') mix.baseOnly += 1;
        else if (st === 'target_only') mix.targetOnly += 1;
        else if (st === 'shared') mix.shared += 1;
        else mix.outsideOrUnknown += 1;
      }
      const newestCommit = members[0];
      const oldestCommit = members[members.length - 1];
      const segmentModel: EvolutionSegmentItem = {
        kind: 'segment',
        key: segId,
        segmentId: segId,
        members,
        newestCommit,
        oldestCommit,
        oldestParentHash: oldestCommit.parent_hashes[0] ?? null,
        lane: newestCommit.lane,
        rowIndex: items.length,
        earliestTimestamp: earliest,
        latestTimestamp: latest,
        membershipMix: mix,
      };
      segmentById.set(segId, segmentModel);

      const containsSelected = Boolean(selectedNorm && members.some((m) => normHash(m.hash) === selectedNorm));
      if (expandedSet?.has(segId) || containsSelected) {
        for (const m of members) {
          const rowIndex = items.length;
          items.push({
            kind: 'commit',
            key: `c:${m.hash}`,
            commit: m,
            rowIndex,
            reason: normHash(m.hash) === selectedNorm ? 'selected' : 'expanded',
            expandedFromSegmentId: segId,
          });
          commitRowByHash.set(normHash(m.hash), rowIndex);
        }
      } else {
        items.push(segmentModel);
        for (const m of members) {
          commitRowByHash.set(normHash(m.hash), segmentModel.rowIndex);
        }
      }
      cursor = segRun.end;
    } else {
      const c = commits[cursor];
      const reason = protectionReason(c) ?? 'single';
      const rowIndex = items.length;
      items.push({
        kind: 'commit',
        key: `c:${c.hash}`,
        commit: c,
        rowIndex,
        reason,
      });
      commitRowByHash.set(normHash(c.hash), rowIndex);
      cursor += 1;
    }
  }

  // Append explicit loaded/pagination/shallow boundary indicator if oldest loaded commit has parents not in loaded slice
  const oldestLoaded = commits[commits.length - 1];
  const hasUnloadedParent = oldestLoaded.parent_hashes.some((p) => !indexByHash.has(normHash(p)));
  if (hasUnloadedParent || options.hasMoreOlderCommits) {
    items.push({
      kind: 'boundary',
      key: `boundary:${oldestLoaded.hash}`,
      label: options.hasMoreOlderCommits
        ? 'Load older commits below'
        : options.isFiltered
          ? 'File history slice boundary (older commits excluded or shallow)'
          : 'History boundary (shallow or truncated parent outside loaded graph)',
      parentHash: oldestLoaded.parent_hashes[0] ?? null,
      commitHash: oldestLoaded.hash,
      rowIndex: items.length,
    });
  }

  // Build quotient DAG edges between displayed items
  const edges: EvolutionEdge[] = [];
  const edgeDedup = new Set<string>();
  for (const item of items) {
    if (item.kind === 'boundary') continue;
    const fromHash = item.kind === 'commit' ? item.commit.hash : item.oldestCommit.hash;
    const parentHashes =
      item.kind === 'commit' ? item.commit.parent_hashes : item.oldestCommit.parent_hashes;
    const fromLane = item.kind === 'commit' ? item.commit.lane : item.lane;

    for (const parent of parentHashes) {
      const toRow = commitRowByHash.get(normHash(parent));
      if (toRow === undefined || toRow === item.rowIndex) continue;
      const toItem = items[toRow];
      if (!toItem || toItem.kind === 'boundary') continue;
      const toLane = toItem.kind === 'commit' ? toItem.commit.lane : toItem.lane;
      const dedupKey = `${item.rowIndex}->${toRow}`;
      if (edgeDedup.has(dedupKey)) continue;
      edgeDedup.add(dedupKey);
      edges.push({
        fromRow: item.rowIndex,
        toRow,
        fromLane,
        toLane,
        fromHash,
        toHash: parent,
        isSegmentBridge: item.kind === 'segment' || toItem.kind === 'segment',
      });
    }
  }

  return {
    items,
    edges,
    segmentById,
    commitRowByHash,
    collapsibleSegmentIds,
  };
}

/**
 * Summarizes loaded commits into <= 60 ordered activity strip bins for fast jumping.
 */
export function buildActivityStripBins(
  commits: readonly CommitSummary[],
  opts: {
    selectedCommitHash?: string | null;
    themeMatchHashes?: ReadonlySet<string> | null;
    searchMatchHashes?: ReadonlySet<string> | null;
    membershipByHash?: ReadonlyMap<string, CommitMembershipStatus> | null;
    maxBins?: number;
  } = {},
): ActivityStripBin[] {
  if (commits.length === 0) return [];
  const cap = Math.max(1, Math.min(MAX_ACTIVITY_STRIP_BINS, opts.maxBins ?? MAX_ACTIVITY_STRIP_BINS));
  const binCount = Math.min(cap, commits.length);
  const selectedNorm = normHash(opts.selectedCommitHash);
  const bins: ActivityStripBin[] = [];

  for (let b = 0; b < binCount; b++) {
    const startIndex = Math.floor((b * commits.length) / binCount);
    const endIndexExclusive = Math.floor(((b + 1) * commits.length) / binCount);
    let mergeCount = 0;
    let themeMatchCount = 0;
    let searchMatchCount = 0;
    let comparisonMatchCount = 0;
    let selectedInside = false;
    let earliest = commits[startIndex].author_timestamp;
    let latest = commits[startIndex].author_timestamp;

    for (let k = startIndex; k < endIndexExclusive; k++) {
      const c = commits[k];
      if (c.parent_hashes.length > 1) mergeCount += 1;
      if (normHash(c.hash) === selectedNorm) selectedInside = true;
      if (opts.themeMatchHashes?.has(c.hash) || opts.themeMatchHashes?.has(normHash(c.hash))) {
        themeMatchCount += 1;
      }
      if (opts.searchMatchHashes?.has(c.hash) || opts.searchMatchHashes?.has(normHash(c.hash))) {
        searchMatchCount += 1;
      }
      const st = getMembership(opts.membershipByHash, c.hash);
      if (st === 'base_only' || st === 'target_only' || st === 'shared') {
        comparisonMatchCount += 1;
      }
      if (c.author_timestamp < earliest) earliest = c.author_timestamp;
      if (c.author_timestamp > latest) latest = c.author_timestamp;
    }

    bins.push({
      binIndex: b,
      startIndex,
      endIndexExclusive,
      commitCount: endIndexExclusive - startIndex,
      mergeCount,
      themeMatchCount,
      searchMatchCount,
      comparisonMatchCount,
      selectedInside,
      leadCommitHash: commits[startIndex].hash,
      earliestTimestamp: earliest,
      latestTimestamp: latest,
    });
  }

  return bins;
}
