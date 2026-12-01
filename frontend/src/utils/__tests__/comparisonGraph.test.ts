import { describe, it, expect } from 'vitest';
import {
  ActiveComparisonState,
  buildComparisonGraphModel,
} from '../comparisonGraph';
import { FileNode, GraphSnapshot } from '../../types/graph';

const makeNode = (path: string): FileNode => ({
  id: path,
  relative_path: path,
  filename: path.split('/').pop() || path,
  language: 'typescript',
  size_bytes: 100,
  file_kind: 'Source',
  analysis_status: 'Analyzed',
  direct_dependency_count: 0,
  direct_dependent_count: 0,
});

const makeSnap = (paths: string[]): GraphSnapshot => ({
  schema_version: '1',
  repository_id: 'repo-1',
  revision: 1,
  nodes: paths.map(makeNode),
  edges: [],
  coverage: {
    total_discovered: paths.length,
    total_analyzed: paths.length,
    total_excluded: 0,
    total_issues: 0,
    is_complete: true,
  },
  issues: [],
});

describe('buildComparisonGraphModel', () => {
  const baseComp: ActiveComparisonState = {
    baseRef: 'refs/heads/main',
    baseName: 'main',
    baseCommitId: 'a'.repeat(40),
    targetRef: 'refs/heads/feature',
    targetName: 'feature',
    targetCommitId: 'b'.repeat(40),
    mode: 'tip',
    selectedMergeBase: '0'.repeat(40),
    baseSnapshot: makeSnap(['src/common.ts', 'src/removed.ts']),
    targetSnapshot: makeSnap(['src/common.ts', 'src/added.ts', 'src/new_name.ts']),
    selectedCommit: null,
    selectedCommitSummary: null,
    result: {
      base_commit: 'a'.repeat(40),
      target_commit: 'b'.repeat(40),
      effective_base_commit: 'a'.repeat(40),
      effective_target_commit: 'b'.repeat(40),
      mode: 'tip',
      merge_bases: ['0'.repeat(40)],
      selected_merge_base: '0'.repeat(40),
      same_commit: false,
      same_tree: false,
      unique_to_base_count: 1,
      unique_to_target_count: 2,
      summary: {
        added_files: 1,
        removed_files: 1,
        modified_files: 1,
        renamed_files: 1,
        mode_changed_files: 0,
        type_changed_files: 0,
        binary_files: 0,
        total_additions: 10,
        total_deletions: 4,
        excluded_files_count: 0,
      },
      files: [
        {
          path: 'src/added.ts',
          status: 'Added',
          additions: 5,
          deletions: 0,
          is_binary: false,
          content_changed: true,
          mode_changed: false,
        },
        {
          path: 'src/removed.ts',
          status: 'Removed',
          additions: 0,
          deletions: 3,
          is_binary: false,
          content_changed: true,
          mode_changed: false,
        },
        {
          path: 'src/common.ts',
          status: 'Modified',
          additions: 5,
          deletions: 1,
          is_binary: false,
          content_changed: true,
          mode_changed: false,
        },
        {
          path: 'src/new_name.ts',
          old_path: 'src/old_name.ts',
          status: 'Renamed',
          similarity: 100,
          additions: 0,
          deletions: 0,
          is_binary: false,
          content_changed: false,
          mode_changed: false,
        },
      ],
    },
  };

  it('includes removed base nodes in the union snapshot and maps statuses accurately', () => {
    const model = buildComparisonGraphModel(baseComp, 'all');
    const paths = model.snapshot.nodes.map((n) => n.relative_path);
    expect(paths).toContain('src/removed.ts');
    expect(paths).toContain('src/added.ts');
    expect(paths).toContain('src/common.ts');
    expect(paths).toContain('src/new_name.ts');
    expect(model.nodeStatusMap.get('src/removed.ts')).toBe('Removed');
    expect(model.nodeStatusMap.get('src/added.ts')).toBe('Added');
    expect(model.nodeStatusMap.get('src/common.ts')).toBe('Modified');
    expect(model.nodeStatusMap.get('src/new_name.ts')).toBe('Renamed');
  });

  it('filters matchingIds accurately per status filter', () => {
    const all = buildComparisonGraphModel(baseComp, 'all');
    expect(all.matchingIds.has('src/removed.ts')).toBe(true);
    expect(all.matchingIds.has('src/common.ts')).toBe(true);
    const removedOnly = buildComparisonGraphModel(baseComp, 'Removed');
    expect(removedOnly.filterActive).toBe(true);
    expect(Array.from(removedOnly.matchingIds)).toEqual(['src/removed.ts']);

    const changedOnly = buildComparisonGraphModel(baseComp, 'changed');
    expect(changedOnly.matchingIds.size).toBe(4);
  });

  it('root comparison has an empty base and never borrows branch files', () => {
    const comp:ActiveComparisonState = {...baseComp, selectedCommit:{commit_hash:'c'.repeat(40),short_hash:'ccccccc',parents:[],is_root_commit:true,summary:baseComp.result.summary,files:[]},commitBaseSnapshot:null,commitTargetSnapshot:makeSnap(['initial.ts'])};
    const model=buildComparisonGraphModel(comp,'all');
    expect(model.effectiveBaseCommit).toBeNull();
    expect(model.snapshot.nodes.map(n=>n.relative_path)).toEqual(['initial.ts']);
    expect(model.snapshot.edges).toEqual([]);
  });

  it('missing selected commit graphs cannot silently reuse branch snapshots', () => {
    const comp:ActiveComparisonState = {...baseComp,selectedCommit:{commit_hash:'c'.repeat(40),short_hash:'ccccccc',parents:['a'.repeat(40)],selected_parent_hash:'a'.repeat(40),is_root_commit:false,summary:baseComp.result.summary,files:[]}};
    expect(()=>buildComparisonGraphModel(comp,'all')).toThrow('unavailable');
  });
});
