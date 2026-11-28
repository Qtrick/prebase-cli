import { describe, it, expect } from 'vitest';
import { rankUnifiedSearch } from '../unifiedSearch';
import { FileNode } from '../../types/graph';
import { RepositoryArea } from '../../utils/repositoryAreas';
import { FolderNode } from '../../utils/repositoryFolders';

function makeFile(
  relative_path: string,
  overrides: Partial<FileNode> = {}
): FileNode {
  const normalized = relative_path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const parts = normalized.split('/');
  const filename = parts[parts.length - 1] || normalized;
  return {
    id: normalized,
    relative_path,
    filename,
    language: 'TypeScript',
    size_bytes: 120,
    file_kind: 'Source',
    analysis_status: 'Analyzed',
    direct_dependency_count: 0,
    direct_dependent_count: 0,
    ...overrides,
  };
}

function makeFolder(
  path: string,
  overrides: Partial<FolderNode> = {}
): FolderNode {
  const parts = path.split('/');
  return {
    path,
    name: parts[parts.length - 1],
    parentPath: parts.length > 1 ? parts.slice(0, -1).join('/') : null,
    childFolderPaths: [],
    directFileIds: [],
    totalFiles: 1,
    analyzedFiles: 1,
    unsupportedFiles: 0,
    failedFiles: 0,
    languages: ['TypeScript'],
    ...overrides,
  };
}

function makeArea(
  id: string,
  name: string,
  displayPath: string,
  overrides: Partial<RepositoryArea> = {}
): RepositoryArea {
  return {
    id,
    name,
    displayPath,
    fileCount: 1,
    nodeIds: [],
    nodes: [],
    languages: ['TypeScript'],
    totalDependencies: 0,
    totalDependents: 0,
    internalConnections: 0,
    outgoingAreaEdges: [],
    incomingAreaEdges: [],
    analyzedCount: 1,
    unsupportedCount: 0,
    ...overrides,
  };
}

describe('rankUnifiedSearch', () => {
  it('ranks exact path > exact name/baseName > prefix > path-segment > name substring > path substring', () => {
    const files: FileNode[] = [
      // path substring only (25)
      makeFile('packages/core/token_helper/unrelated.ts'),
      // name substring (50)
      makeFile('packages/core/my_token_util.ts'),
      // path-segment match via startsWith when query has '/' or endsWith '/q' (65)
      makeFile('packages/token/index.ts'),
      // prefix match on name/baseName (75)
      makeFile('packages/core/tokenParser.ts'),
      // exact baseName match (100)
      makeFile('packages/core/token.ts'),
      // exact path match when querying full path
      makeFile('token'),
    ];

    const res = rankUnifiedSearch(files, [], [], 'token');
    expect(res.groups.files.map((r) => r.node.relative_path)).toEqual([
      'token', // exact path (110)
      'packages/core/token.ts', // exact baseName (100)
      'packages/core/tokenParser.ts', // prefix (75)
      'packages/core/my_token_util.ts', // name substring (50)
      'packages/token/index.ts', // path substring (25)
      'packages/core/token_helper/unrelated.ts', // path substring (25), longer path
    ]);
  });

  it('scores slash-containing path-segment prefixes above general path substrings', () => {
    const files: FileNode[] = [
      makeFile('legacy/src/api/client.ts'), // pathLower.includes('src/api') -> 25
      makeFile('src/api/client.ts'), // pathLower.startsWith('src/api') -> 65
    ];
    const res = rankUnifiedSearch(files, [], [], 'src/api');
    expect(res.groups.files.map((r) => r.node.relative_path)).toEqual([
      'src/api/client.ts',
      'legacy/src/api/client.ts',
    ]);
  });

  it('normalizes backslashes in queries and file paths', () => {
    const files = [
      makeFile('src/app/index.ts'),
      makeFile('src/other/index.ts'),
    ];
    const res = rankUnifiedSearch(files, [], [], 'src\\app\\index.ts');
    expect(res.groups.files).toHaveLength(1);
    expect(res.groups.files[0].node.relative_path).toBe('src/app/index.ts');
  });

  it('matches case-insensitively while preserving original case in returned identities', () => {
    const files = [makeFile('src/components/Button.tsx')];
    const folders = [makeFolder('src/Components')];
    const areas = [makeArea('UI-Core', 'UI Core', 'src/UI')];

    const fileRes = rankUnifiedSearch(files, folders, areas, 'BUTTON');
    expect(fileRes.groups.files).toHaveLength(1);
    expect(fileRes.groups.files[0].node.filename).toBe('Button.tsx');
    expect(fileRes.groups.files[0].node.relative_path).toBe('src/components/Button.tsx');

    const folderRes = rankUnifiedSearch(files, folders, areas, 'components');
    expect(folderRes.groups.folders[0].folder.path).toBe('src/Components');

    const areaRes = rankUnifiedSearch(files, folders, areas, 'ui-core');
    expect(areaRes.groups.areas[0].area.id).toBe('UI-Core');
    expect(areaRes.groups.areas[0].area.name).toBe('UI Core');
  });

  it('keeps identical folder and area paths distinct via discriminated keys', () => {
    const folder = makeFolder('frontend/src/search');
    const area = makeArea('frontend/src/search', 'search', 'frontend/src/search');

    const res = rankUnifiedSearch([], [folder], [area], 'frontend/src/search');
    expect(res.groups.areas).toHaveLength(1);
    expect(res.groups.folders).toHaveLength(1);
    expect(res.flat.map((r) => `${r.kind}:${r.key}`)).toEqual([
      'area:area:frontend/src/search',
      'folder:folder:frontend/src/search',
    ]);
  });

  it('orders duplicate filenames deterministically by path length then lexicographically', () => {
    const files = [
      makeFile('src/beta/index.ts'),
      makeFile('src/alfa/index.ts'),
      makeFile('src/deep/nested/index.ts'),
      makeFile('a/index.ts'),
    ];

    const res = rankUnifiedSearch(files, [], [], 'index');
    expect(res.groups.files.map((r) => r.node.relative_path)).toEqual([
      'a/index.ts',
      'src/alfa/index.ts',
      'src/beta/index.ts',
      'src/deep/nested/index.ts',
    ]);
  });

  it('handles empty, whitespace-only, and no-result queries cleanly', () => {
    const files = [
      makeFile('a.ts', { direct_dependency_count: 1, direct_dependent_count: 0 }),
      makeFile('b.ts', { direct_dependency_count: 3, direct_dependent_count: 2 }),
    ];
    const folders = [makeFolder('src')];
    const areas = [makeArea('core', 'Core', 'src/core', { fileCount: 10 })];

    const emptyRes = rankUnifiedSearch(files, folders, areas, '');
    const wsRes = rankUnifiedSearch(files, folders, areas, '   \t\n  ');

    expect(emptyRes).toEqual(wsRes);
    expect(emptyRes.groups.areas).toHaveLength(1);
    expect(emptyRes.groups.folders).toEqual([]);
    expect(emptyRes.groups.files.map((f) => f.node.relative_path)).toEqual([
      'b.ts',
      'a.ts',
    ]);

    const noMatch = rankUnifiedSearch(files, folders, areas, 'nonexistent_xyz_999');
    expect(noMatch.groups).toEqual({ areas: [], folders: [], files: [] });
    expect(noMatch.flat).toEqual([]);
    expect(noMatch.totalMatches).toBe(0);
  });

  it('enforces per-category caps so many matching files never starve exact folder or area matches', () => {
    const files: FileNode[] = Array.from({ length: 50 }, (_, i) =>
      makeFile(`src/mod${String(i).padStart(2, '0')}/search.ts`)
    );
    const folders = [makeFolder('src/search')];
    const areas = [makeArea('search', 'search', 'src/search')];

    const res = rankUnifiedSearch(files, folders, areas, 'search');
    expect(res.groups.areas).toHaveLength(1);
    expect(res.groups.folders).toHaveLength(1);
    expect(res.groups.files).toHaveLength(8); // default maxFiles for 'all'
    expect(res.totalMatches).toBe(52);
    expect(res.flat.slice(0, 2).map((r) => r.kind)).toEqual(['area', 'folder']);
  });

  it('ranks 100,000 synthetic files deterministically within reasonable latency', () => {
    const files: FileNode[] = new Array(100_000);
    for (let i = 0; i < 100_000; i++) {
      const dir = `pkg${i % 100}/mod${Math.floor(i / 100) % 50}`;
      const name = i === 77777 ? 'targetEngine.ts' : `file_${i}.ts`;
      files[i] = makeFile(`${dir}/${name}`, { id: `id-${i}` });
    }
    const folders = [makeFolder('pkg77/mod55')];
    const areas = [makeArea('pkg77', 'pkg77', 'pkg77')];

    const t0 = performance.now();
    const run1 = rankUnifiedSearch(files, folders, areas, 'targetEngine');
    const elapsedMs = performance.now() - t0;
    const run2 = rankUnifiedSearch(files, folders, areas, 'targetEngine');

    expect(run1.groups.files).toHaveLength(1);
    expect(run1.groups.files[0].node.id).toBe('id-77777');
    expect(run1.flat.map((r) => r.key)).toEqual(run2.flat.map((r) => r.key));
    expect(elapsedMs).toBeLessThan(2000);
  });
});
