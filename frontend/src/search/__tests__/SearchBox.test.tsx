import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SearchBox, isEditableElement } from '../SearchBox';
import { rankUnifiedSearch } from '../unifiedSearch';
import { FileNode } from '../../types/graph';

const makeFile = (path: string, deg = 0): FileNode => {
  const parts = path.split('/');
  return {
    id: path,
    relative_path: path,
    filename: parts[parts.length - 1],
    language: 'typescript',
    size_bytes: 256,
    file_kind: 'Source',
    analysis_status: 'Analyzed',
    direct_dependency_count: deg,
    direct_dependent_count: 0,
  };
};

describe('SearchBox', () => {
  it('renders combobox ARIA attributes and updated placeholder', () => {
    const html = renderToStaticMarkup(
      <SearchBox
        files={[makeFile('src/app.ts', 2)]}
        onSelectNode={vi.fn()}
      />
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-autocomplete="list"');
    expect(html).toContain('aria-controls="search-dropdown-list"');
    expect(html).toContain('Search files, folders, groups...');
  });

  it('ranks file results via production rankUnifiedSearch', () => {
    const files = [
      makeFile('src/utils/helper.ts', 5),
      makeFile('src/SearchBox.tsx', 1),
    ];
    const ranked = rankUnifiedSearch(files, [], [], 'SearchBox', {
      filter: 'file',
      maxFiles: 10,
    }).groups.files.map((r) => r.node);
    expect(ranked[0].id).toBe('src/SearchBox.tsx');
  });

  it('detects editable elements accurately', () => {
    expect(isEditableElement(null)).toBe(false);
    expect(isEditableElement({ tagName: 'INPUT' } as Element)).toBe(true);
    expect(isEditableElement({ tagName: 'TEXTAREA' } as Element)).toBe(true);
    expect(isEditableElement({ tagName: 'SELECT' } as Element)).toBe(true);
    expect(
      isEditableElement({ tagName: 'DIV', isContentEditable: true } as unknown as Element)
    ).toBe(true);
    expect(isEditableElement({ tagName: 'DIV' } as Element)).toBe(false);
  });
});
