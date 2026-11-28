import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FolderInspector } from '../FolderInspector';
import { deriveRepositoryFolders } from '../../utils/repositoryFolders';
import { deriveRepositoryStructure } from '../../utils/repositoryAreas';
import { DependencyEdge, FileNode } from '../../types/graph';

const makeNode = (
  path: string,
  overrides?: Partial<FileNode>
): FileNode => {
  const parts = path.split('/');
  return {
    id: path,
    relative_path: path,
    filename: parts[parts.length - 1],
    language: 'typescript',
    size_bytes: 512,
    file_kind: 'Source',
    analysis_status: 'Analyzed',
    direct_dependency_count: 0,
    direct_dependent_count: 0,
    ...overrides,
  };
};

describe('FolderInspector', () => {
  it('renders direct child folders, direct files, metrics, and associated areas', () => {
    const nodes: FileNode[] = [
      makeNode('frontend/src/search/SearchBox.tsx', { direct_dependency_count: 1 }),
      makeNode('frontend/src/search/unifiedSearch.ts'),
      makeNode('frontend/src/app/App.tsx', { direct_dependency_count: 1 }),
      makeNode('frontend/src/README.md', {
        language: 'markdown',
        file_kind: 'Doc',
        analysis_status: 'Unsupported',
      }),
    ];
    const edges: DependencyEdge[] = [
      {
        id: 'e1',
        source_file_id: 'frontend/src/search/SearchBox.tsx',
        target_file_id: 'frontend/src/search/unifiedSearch.ts',
        relationship_kind: 'Import',
        resolution_status: 'ResolvedInternal',
        evidence: [],
      },
      {
        id: 'e2',
        source_file_id: 'frontend/src/app/App.tsx',
        target_file_id: 'frontend/src/search/SearchBox.tsx',
        relationship_kind: 'Import',
        resolution_status: 'ResolvedInternal',
        evidence: [],
      },
    ];

    const folderIndex = deriveRepositoryFolders(nodes);
    const structure = deriveRepositoryStructure(nodes, edges);

    const html = renderToStaticMarkup(
      <FolderInspector
        folderPath="frontend/src"
        folderIndex={folderIndex}
        edges={edges}
        fileToAreaId={structure.fileToAreaId}
        areaMap={structure.areaMap}
        onClose={vi.fn()}
        onSelectFolder={vi.fn()}
        onSelectNode={vi.fn()}
        onSelectArea={vi.fn()}
      />
    );

    expect(html).toContain('frontend/src');
    expect(html).toContain('Up to frontend');
    expect(html).toContain('search');
    expect(html).toContain('app');
    expect(html).toContain('README.md');
    expect(html).toContain('Unsupported');
    expect(html).toContain('Architectural groups');
  });

  it('explains 2D mode file focus when networkViewMode is 2d', () => {
    const nodes = [makeNode('src/app/main.ts')];
    const folderIndex = deriveRepositoryFolders(nodes);
    const structure = deriveRepositoryStructure(nodes, []);

    const html = renderToStaticMarkup(
      <FolderInspector
        folderPath="src/app"
        folderIndex={folderIndex}
        edges={[]}
        fileToAreaId={structure.fileToAreaId}
        areaMap={structure.areaMap}
        onClose={vi.fn()}
        onSelectFolder={vi.fn()}
        onSelectNode={vi.fn()}
        networkViewMode="2d"
        onSwitchTo3D={vi.fn()}
      />
    );

    expect(html).toContain('2D Relationship Explorer remains file-focused');
    expect(html).toContain('View in 3D');
  });
});
