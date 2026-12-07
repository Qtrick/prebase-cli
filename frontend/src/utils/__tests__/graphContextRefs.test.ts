import { describe, expect, it } from 'vitest';
import {
  buildDefaultQuestionForRef,
  dedupAndCapGraphRefs,
  deriveAttachedPathsFromRefs,
  formatGraphRefLabel,
  graphRefKey,
  makeAreaConnectionRef,
  makeAreaRef,
  makeAreaSetRef,
  makeDependencyEdgeRef,
  makeFilePairRef,
  makeFileRef,
  makeFolderRef,
  MAX_GRAPH_CONTEXT_REFS,
} from '../graphContextRefs';

describe('graphContextRefs', () => {
  it('normalizes paths and computes canonical keys across all 7 variants', () => {
    expect(graphRefKey(makeFileRef('/src/app/App.tsx'))).toBe('file:src/app/App.tsx');
    expect(
      graphRefKey(makeDependencyEdgeRef('src\\a.ts', 'src/b.ts', 'e1'))
    ).toBe('edge:src/a.ts->src/b.ts');
    // Directed edge keys must preserve direction
    expect(graphRefKey(makeDependencyEdgeRef('src/a.ts', 'src/b.ts'))).not.toBe(
      graphRefKey(makeDependencyEdgeRef('src/b.ts', 'src/a.ts'))
    );
    expect(graphRefKey(makeAreaRef('area-ui', 'UI'))).toBe('area:area-ui');
    expect(graphRefKey(makeFolderRef('/crates/prebase-server/'))).toBe(
      'folder:crates/prebase-server'
    );
    expect(
      graphRefKey(makeAreaConnectionRef('area-ui', 'area-api'))
    ).toBe('area_conn:area-ui->area-api');
    // AreaSet sorts area_ids deterministically
    expect(graphRefKey(makeAreaSetRef(['b', 'a']))).toBe(
      graphRefKey(makeAreaSetRef(['a', 'b']))
    );
    // FilePair normalizes order deterministically
    expect(graphRefKey(makeFilePairRef('z.ts', 'a.ts'))).toBe(
      graphRefKey(makeFilePairRef('a.ts', 'z.ts'))
    );
  });

  it('disambiguates duplicate file basenames and formats non-file labels', () => {
    const f1 = makeFileRef('crates/a/src/lib.rs');
    const f2 = makeFileRef('crates/b/src/lib.rs');
    const f3 = makeFileRef('src/main.rs');
    const all = [f1, f2, f3];
    expect(formatGraphRefLabel(f1, all)).toBe('crates/a/src/lib.rs');
    expect(formatGraphRefLabel(f2, all)).toBe('crates/b/src/lib.rs');
    expect(formatGraphRefLabel(f3, all)).toBe('main.rs');
    expect(formatGraphRefLabel(makeDependencyEdgeRef('src/a.ts', 'src/b.ts'))).toBe('a.ts → b.ts');
    expect(formatGraphRefLabel(makeFolderRef('src/utils'))).toBe('src/utils/');
    expect(formatGraphRefLabel(makeAreaRef('a1', 'Network Engine'))).toBe('Network Engine');
    expect(formatGraphRefLabel(makeAreaConnectionRef('ui', 'api'))).toBe('ui → api');
    expect(formatGraphRefLabel(makeAreaSetRef(['ui', 'api', 'core']))).toBe('3 areas');
    expect(formatGraphRefLabel(makeFilePairRef('src/a.ts', 'src/b.ts'))).toBe('a.ts ↔ b.ts');
  });

  it('deduplicates and enforces the 6-reference cap', () => {
    const refs = [
      makeFileRef('src/1.ts'),
      makeFileRef('src/1.ts'),
      makeFileRef('src/2.ts'),
      makeFolderRef('src/api'),
      makeAreaRef('a1', 'A1'),
      makeDependencyEdgeRef('src/1.ts', 'src/2.ts'),
      makeAreaConnectionRef('a1', 'a2'),
      makeFileRef('src/7.ts'),
    ];
    const result = dedupAndCapGraphRefs(refs);
    expect(result.capped).toBe(true);
    expect(result.refs).toHaveLength(MAX_GRAPH_CONTEXT_REFS);
    expect(deriveAttachedPathsFromRefs(result.refs)).toEqual(['src/1.ts', 'src/2.ts']);
  });

  it('builds non-empty default questions for every reference kind', () => {
    const samples = [
      makeFileRef('src/main.rs'),
      makeDependencyEdgeRef('src/a.ts', 'src/b.ts'),
      makeAreaRef('area-core', 'Core'),
      makeFolderRef('src/utils'),
      makeAreaConnectionRef('area-ui', 'area-core'),
      makeAreaSetRef(['area-ui', 'area-core']),
      makeFilePairRef('src/a.ts', 'src/b.ts'),
    ];
    for (const ref of samples) {
      expect(buildDefaultQuestionForRef(ref).trim().length).toBeGreaterThan(10);
    }
  });
});
