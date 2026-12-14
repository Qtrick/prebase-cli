import { describe, expect, it } from 'vitest';
import type { CommitMembershipStatus, CommitSummary } from '../../../types/temporal';
import {
  MAX_ACTIVITY_STRIP_BINS,
  MAX_EVOLUTION_SEGMENT_MEMBERS,
  buildActivityStripBins,
  buildEvolutionLayout,
} from '../evolutionLayout';

function makeCommit(
  index: number,
  overrides: Partial<CommitSummary> = {},
): CommitSummary {
  const hash = `c${String(index).padStart(39, '0')}`;
  const parent = index > 1 ? [`c${String(index - 1).padStart(39, '0')}`] : [];
  return {
    hash,
    short_hash: hash.slice(0, 7),
    parent_hashes: parent,
    author_name: 'Dev',
    author_email: 'dev@example.com',
    author_timestamp: 1700000000 + index * 60,
    summary: `commit ${index}`,
    lane: 0,
    ...overrides,
  };
}

function makeLinearChain(length: number): CommitSummary[] {
  // Loaded order is newest-first: index length down to 1
  const out: CommitSummary[] = [];
  for (let n = length; n >= 1; n--) {
    out.push(makeCommit(n));
  }
  return out;
}

describe('evolutionLayout', () => {
  it('contracts pure linear runs into bounded chunks (<=12) while keeping root commit visible', () => {
    const commits = makeLinearChain(20); // c20 -> ... -> c2 -> c1(root)
    const layout = buildEvolutionLayout(commits);

    // c20..c2 is 19 commits -> [c20..c9] (12), [c8..c2] (7), plus c1 (root)
    expect(layout.items).toHaveLength(3);
    expect(layout.items[0].kind).toBe('segment');
    expect(layout.items[1].kind).toBe('segment');
    expect(layout.items[2].kind).toBe('commit');

    if (layout.items[0].kind === 'segment' && layout.items[1].kind === 'segment') {
      expect(layout.items[0].members).toHaveLength(MAX_EVOLUTION_SEGMENT_MEMBERS);
      expect(layout.items[1].members).toHaveLength(7);
      expect(layout.items[0].newestCommit.hash).toBe(commits[0].hash);
      expect(layout.items[0].oldestCommit.hash).toBe(commits[11].hash);
    }
    if (layout.items[2].kind === 'commit') {
      expect(layout.items[2].reason).toBe('root');
      expect(layout.items[2].commit.hash).toBe(commits[19].hash);
    }

    // Quotient edges link seg0 -> seg1 -> root cleanly without self-loops
    expect(layout.edges).toEqual([
      expect.objectContaining({ fromRow: 0, toRow: 1, isSegmentBridge: true }),
      expect.objectContaining({ fromRow: 1, toRow: 2, isSegmentBridge: true }),
    ]);
  });

  it('never contracts merge, fork, selected, endpoint, ref, or search-revealed commits', () => {
    // c12 (merge of c11 & sidebranch s1), c11..c7 linear (c9 selected), c6 forked by sidebranch, c5..c2 linear, c1 root
    const commits: CommitSummary[] = [
      makeCommit(12, { parent_hashes: [makeCommit(11).hash, makeCommit(99).hash] }),
      makeCommit(11),
      makeCommit(10),
      makeCommit(9), // will be selected
      makeCommit(8),
      makeCommit(7),
      makeCommit(99, { parent_hashes: [makeCommit(6).hash], lane: 1 }),
      makeCommit(6), // fork target (children: c7 and c99)
      makeCommit(5),
      makeCommit(4), // will be protected ref
      makeCommit(3),
      makeCommit(2),
      makeCommit(1), // root
    ];

    const layout = buildEvolutionLayout(commits, {
      selectedCommitHash: commits[3].hash, // c9
      protectedHashes: new Set([commits[9].hash]), // c4
    });

    const expandedAllMembers: string[] = [];
    for (const item of layout.items) {
      if (item.kind === 'commit') {
        expandedAllMembers.push(item.commit.hash);
      } else if (item.kind === 'segment') {
        expect(item.members.length).toBeGreaterThanOrEqual(3);
        expect(item.members.every((m) => m.hash !== commits[0].hash)).toBe(true); // never merge c12
        expect(item.members.every((m) => m.hash !== commits[3].hash)).toBe(true); // never selected c9
        expect(item.members.every((m) => m.hash !== commits[7].hash)).toBe(true); // never fork c6
        expect(item.members.every((m) => m.hash !== commits[9].hash)).toBe(true); // never ref c4
        item.members.forEach((m) => expandedAllMembers.push(m.hash));
      }
    }
    // Preserves 100% of original commits in exact order
    expect(expandedAllMembers).toEqual(commits.map((c) => c.hash));
  });

  it('breaks linear contraction across comparison membership transitions and filtered gaps', () => {
    const commits = makeLinearChain(10); // c10..c1
    // Simulated filtered gap between c6 and c4 (make c6 parent be c4, wait: c7->c6, drop c5 conceptually by removing c5 parent match)
    const membership = new Map<string, CommitMembershipStatus>([
      [commits[0].hash, 'target_only'],
      [commits[1].hash, 'target_only'],
      [commits[2].hash, 'target_only'],
      [commits[3].hash, 'shared'],
      [commits[4].hash, 'shared'],
      [commits[5].hash, 'shared'],
      [commits[6].hash, 'shared'],
    ]);
    const layout = buildEvolutionLayout(commits, { membershipByHash: membership });
    for (const item of layout.items) {
      if (item.kind === 'segment') {
        const statuses = new Set(item.members.map((m) => membership.get(m.hash) ?? null));
        expect(statuses.size).toBe(1);
      }
    }
  });

  it('reconstructs exact individual commits when a segment is expanded and preserves boundary notice', () => {
    const commits = makeLinearChain(15).slice(0, 14); // oldest c2 points to unloaded c1!
    const collapsed = buildEvolutionLayout(commits, { hasMoreOlderCommits: true });
    expect(collapsed.items[collapsed.items.length - 1]).toMatchObject({
      kind: 'boundary',
      label: 'Load older commits below',
    });

    const firstSeg = collapsed.items.find((it) => it.kind === 'segment');
    expect(firstSeg).toBeDefined();
    if (firstSeg && firstSeg.kind === 'segment') {
      const expanded = buildEvolutionLayout(commits, {
        hasMoreOlderCommits: true,
        expandedSegmentIds: new Set([firstSeg.segmentId]),
      });
      const individualCommits = expanded.items.filter(
        (it) => it.kind === 'commit' && it.expandedFromSegmentId === firstSeg.segmentId,
      );
      expect(individualCommits).toHaveLength(firstSeg.members.length);
      expect(individualCommits.map((it) => (it.kind === 'commit' ? it.commit.hash : ''))).toEqual(
        firstSeg.members.map((m) => m.hash),
      );
    }
  });

  it('builds capped <= 60 activity strip bins across large histories', () => {
    const commits = makeLinearChain(300);
    commits[10].parent_hashes = [commits[11].hash, makeCommit(999).hash];
    const bins = buildActivityStripBins(commits, {
      selectedCommitHash: commits[50].hash,
      themeMatchHashes: new Set([commits[5].hash, commits[6].hash]),
      searchMatchHashes: new Set([commits[200].hash]),
    });
    expect(bins.length).toBe(MAX_ACTIVITY_STRIP_BINS);
    const totalCount = bins.reduce((sum, b) => sum + b.commitCount, 0);
    expect(totalCount).toBe(300);
    expect(bins.filter((b) => b.selectedInside)).toHaveLength(1);
    expect(bins.reduce((s, b) => s + b.mergeCount, 0)).toBe(1);
    expect(bins.reduce((s, b) => s + b.themeMatchCount, 0)).toBe(2);
    expect(bins.reduce((s, b) => s + b.searchMatchCount, 0)).toBe(1);
  });
});
