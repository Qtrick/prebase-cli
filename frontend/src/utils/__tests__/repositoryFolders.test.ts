import { describe, it, expect } from 'vitest';
import {
  computeFolderStructuralMetrics,
  deriveRepositoryFolders,
  normalizeRelativePath,
  reconcileFolderPath,
} from '../repositoryFolders';
import { DependencyEdge, FileNode, NodeAnalysisStatus } from '../../types/graph';

function makeNode(
  relative_path: string,
  overrides: Partial<FileNode> = {}
): FileNode {
  const normalized = normalizeRelativePath(relative_path);
  const parts = normalized.split('/');
  const filename = parts[parts.length - 1] || normalized;
  return {
    id: normalized,
    relative_path,
    filename,
    language: 'TypeScript',
    size_bytes: 100,
    file_kind: 'Source',
    analysis_status: 'Analyzed',
    direct_dependency_count: 0,
    direct_dependent_count: 0,
    ...overrides,
  };
}

function makeEdge(
  id: string,
  source_file_id: string,
  target_file_id: string
): DependencyEdge {
  return {
    id,
    source_file_id,
    target_file_id,
    relationship_kind: 'Import',
    resolution_status: 'ResolvedInternal',
    evidence: [],
  };
}

describe('deriveRepositoryFolders', () => {
  it('returns an empty index for an empty snapshot', () => {
    const index = deriveRepositoryFolders([]);
    expect(index.folders).toEqual([]);
    expect(index.folderMap.size).toBe(0);
    expect(index.nodeById.size).toBe(0);
    expect(index.rootFolderPaths).toEqual([]);
    expect(index.rootFileIds).toEqual([]);
  });

  it('separates root files from nested folders and computes direct vs recursive counts', () => {
    const nodes: FileNode[] = [
      makeNode('README.md', { language: 'Markdown', file_kind: 'Doc' }),
      makeNode('/package.json', { language: 'JSON', file_kind: 'Config' }),
      makeNode('src/lib.ts', { language: 'TypeScript', analysis_status: 'Analyzed' }),
      makeNode('src/app/main.ts', {
        language: 'TypeScript',
        analysis_status: 'PartiallyAnalyzed',
      }),
      makeNode('src/app/utils/helper.rs', {
        language: 'Rust',
        analysis_status: 'Unsupported',
      }),
      makeNode('src/app/utils/broken.py', {
        language: 'Python',
        analysis_status: 'Failed',
      }),
      makeNode('src/app/utils/unknown.bin', {
        language: 'Unknown',
        analysis_status: 'Pending' as NodeAnalysisStatus,
      }),
    ];

    const index = deriveRepositoryFolders(nodes);

    expect(index.rootFileIds).toEqual(['package.json', 'README.md']);
    expect(index.rootFolderPaths).toEqual(['src']);
    expect(index.folders.map((f) => f.path)).toEqual([
      'src',
      'src/app',
      'src/app/utils',
    ]);

    const src = index.folderMap.get('src')!;
    expect(src.name).toBe('src');
    expect(src.parentPath).toBeNull();
    expect(src.childFolderPaths).toEqual(['src/app']);
    expect(src.directFileIds).toEqual(['src/lib.ts']);
    expect(src.totalFiles).toBe(5);
    expect(src.analyzedFiles).toBe(2); // Analyzed + PartiallyAnalyzed
    expect(src.unsupportedFiles).toBe(1);
    expect(src.failedFiles).toBe(1);
    expect(src.languages).toEqual(['Python', 'Rust', 'TypeScript']); // Unknown excluded, sorted

    const srcApp = index.folderMap.get('src/app')!;
    expect(srcApp.parentPath).toBe('src');
    expect(srcApp.childFolderPaths).toEqual(['src/app/utils']);
    expect(srcApp.directFileIds).toEqual(['src/app/main.ts']);
    expect(srcApp.totalFiles).toBe(4);
    expect(srcApp.analyzedFiles).toBe(1);
    expect(srcApp.unsupportedFiles).toBe(1);
    expect(srcApp.failedFiles).toBe(1);

    const utils = index.folderMap.get('src/app/utils')!;
    expect(utils.parentPath).toBe('src/app');
    expect(utils.childFolderPaths).toEqual([]);
    expect(utils.directFileIds).toEqual([
      'src/app/utils/broken.py',
      'src/app/utils/helper.rs',
      'src/app/utils/unknown.bin',
    ]);
    expect(utils.totalFiles).toBe(3);
    expect(utils.analyzedFiles).toBe(0);
    expect(utils.unsupportedFiles).toBe(1);
    expect(utils.failedFiles).toBe(1);
    expect(utils.languages).toEqual(['Python', 'Rust']);
  });

  it('normalizes Windows backslashes when deriving folder hierarchy', () => {
    const nodes = [
      makeNode('src\\win\\nested\\mod.ts', { id: 'win-mod' }),
      makeNode('src\\win\\entry.ts', { id: 'win-entry' }),
    ];

    const index = deriveRepositoryFolders(nodes);
    expect(index.folders.map((f) => f.path)).toEqual([
      'src',
      'src/win',
      'src/win/nested',
    ]);
    expect(index.folderMap.get('src/win')?.directFileIds).toEqual(['win-entry']);
    expect(index.folderMap.get('src/win/nested')?.directFileIds).toEqual(['win-mod']);
  });
});

describe('computeFolderStructuralMetrics', () => {
  it('enforces strict path boundaries so src/app does not include src/application', () => {
    const appA = makeNode('src/app/a.ts');
    const appSubB = makeNode('src/app/sub/b.ts');
    const applicationC = makeNode('src/application/c.ts');
    const otherD = makeNode('src/other/d.ts');

    const index = deriveRepositoryFolders([appA, appSubB, applicationC, otherD]);

    const edges: DependencyEdge[] = [
      // Internal to src/app
      makeEdge('e1', appA.id, appSubB.id),
      // Outgoing from src/app to src/application (must NOT be internal)
      makeEdge('e2', appA.id, applicationC.id),
      // Incoming from src/application to src/app/sub (must NOT be internal)
      makeEdge('e3', applicationC.id, appSubB.id),
      // Incoming from src/other to src/app
      makeEdge('e4', otherD.id, appA.id),
      // Unrelated edge outside src/app
      makeEdge('e5', otherD.id, applicationC.id),
    ];

    const fileToAreaId = new Map<string, string>([
      [appA.id, 'area-alpha'],
      [appSubB.id, 'area-beta'],
      [applicationC.id, 'area-gamma'],
    ]);

    const metrics = computeFolderStructuralMetrics(
      'src/app',
      index,
      edges,
      fileToAreaId
    );

    expect(metrics.descendantCount).toBe(2);
    expect(metrics.internalConnections).toBe(1);
    expect(metrics.outgoingConnections).toBe(1);
    expect(metrics.incomingConnections).toBe(2);
    expect(metrics.associatedAreaIds).toEqual(['area-alpha', 'area-beta']);
    expect(metrics.associatedAreaIds).not.toContain('area-gamma');
  });

  it('orders associatedAreaIds by descending file count then alphabetically', () => {
    const f1 = makeNode('pkg/a.ts');
    const f2 = makeNode('pkg/b.ts');
    const f3 = makeNode('pkg/c.ts');
    const f4 = makeNode('pkg/d.ts');
    const f5 = makeNode('pkg/e.ts');

    const index = deriveRepositoryFolders([f1, f2, f3, f4, f5]);
    const fileToAreaId = new Map<string, string>([
      [f1.id, 'zeta'],
      [f2.id, 'alpha'],
      [f3.id, 'alpha'],
      [f4.id, 'beta'],
      // f5 intentionally has no area mapping
    ]);

    const metrics = computeFolderStructuralMetrics('pkg', index, [], fileToAreaId);
    // alpha has 2, beta has 1, zeta has 1 (tie-break alphabetical: beta < zeta)
    expect(metrics.associatedAreaIds).toEqual(['alpha', 'beta', 'zeta']);
  });
});

describe('reconcileFolderPath', () => {
  it('preserves valid folders, walks up to nearest valid ancestor, and returns null when none exist', () => {
    const index = deriveRepositoryFolders([
      makeNode('src/app/core/init.ts'),
      makeNode('src/other.ts'),
    ]);

    expect(reconcileFolderPath(null, index.folderMap)).toBeNull();
    expect(reconcileFolderPath('', index.folderMap)).toBeNull();

    // Still present
    expect(reconcileFolderPath('src/app/core', index.folderMap)).toBe('src/app/core');

    // Deleted leaf folder walks up to nearest surviving ancestor
    expect(reconcileFolderPath('src/app/core/deleted/sub', index.folderMap)).toBe(
      'src/app/core'
    );

    // Top-level folder deleted returns null
    expect(reconcileFolderPath('removed/nested/dir', index.folderMap)).toBeNull();
    expect(reconcileFolderPath('removed', index.folderMap)).toBeNull();
  });
});
