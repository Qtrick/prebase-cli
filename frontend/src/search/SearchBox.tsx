import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { FileNode } from '../types/graph';
import { RepositoryArea } from '../utils/repositoryAreas';
import { FolderNode } from '../utils/repositoryFolders';
import { getFileTypeColor } from '../graphs/network/fileTypeColors';
import { Search, X, LocateFixed, Folder, Layers } from 'lucide-react';
import {
  rankUnifiedSearch,
  SearchFilterKind,
  SearchResult,
} from './unifiedSearch';

interface SearchBoxProps {
  files: FileNode[];
  folders?: FolderNode[];
  areas?: RepositoryArea[];
  onSelectNode: (node: FileNode, options?: { reveal?: boolean }) => void;
  onSelectFolder?: (folderPath: string) => void;
  onSelectArea?: (areaId: string) => void;
}

/**
 * Checks whether the current element or event target is an active editable field
 * (input, textarea, select, or contenteditable) to avoid stealing user typing.
 */
export function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase() ?? '';
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    (el as HTMLElement).isContentEditable === true
  );
}

/**
 * Legacy file-only ranking helper preserved for existing callers/tests.
 */
export function rankSearchResults(
  files: readonly FileNode[],
  query: string,
  limit = 10
): FileNode[] {
  return rankUnifiedSearch(files, [], [], query, {
    filter: 'file',
    maxFiles: limit,
  }).groups.files.map((r) => r.node);
}

function toDomOptionId(key: string): string {
  let safe = 'search-opt-';
  for (let i = 0; i < key.length; i++) {
    const ch = key[i];
    if (/[a-zA-Z0-9_-]/.test(ch)) {
      safe += ch;
    } else {
      safe += `_${key.charCodeAt(i).toString(16)}_`;
    }
  }
  return safe;
}

const FILTER_OPTIONS: { id: SearchFilterKind; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'file', label: 'Files' },
  { id: 'folder', label: 'Folders' },
  { id: 'area', label: 'Groups' },
];

export const SearchBox: React.FC<SearchBoxProps> = ({
  files,
  folders = [],
  areas = [],
  onSelectNode,
  onSelectFolder,
  onSelectArea,
}) => {
  const [query, setQuery] = useState('');
  const [filterKind, setFilterKind] = useState<SearchFilterKind>('all');
  const [isOpen, setIsOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Keyboard shortcut: '/' or 'Cmd/Ctrl+K' to focus search
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (inputRef.current?.closest('[inert]')) return;
      if (e.key === '/') {
        if (!isEditableElement(document.activeElement)) {
          e.preventDefault();
          inputRef.current?.focus();
          setIsOpen(true);
        }
      } else if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        inputRef.current?.focus();
        setIsOpen(true);
      } else if (e.key === 'Escape' && isOpen) {
        e.stopPropagation();
        setIsOpen(false);
        inputRef.current?.blur();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isOpen]);

  const searchOutput = useMemo(
    () => rankUnifiedSearch(files, folders, areas, query, { filter: filterKind }),
    [files, folders, areas, query, filterKind]
  );

  const flatResults = searchOutput.flat;

  // Reconcile activeKey against live results so snapshot updates never select a stale/wrong item
  useEffect(() => {
    if (flatResults.length === 0) {
      setActiveKey(null);
      return;
    }
    setActiveKey((prev) => {
      if (prev && flatResults.some((r) => r.key === prev)) {
        return prev;
      }
      return flatResults[0].key;
    });
  }, [flatResults]);

  // Scroll active option into view for keyboard navigation
  useEffect(() => {
    if (!isOpen || !activeKey) return;
    const el = optionRefs.current.get(activeKey);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [isOpen, activeKey]);

  // Click outside to dismiss
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const activateResult = useCallback(
    (result: SearchResult, options?: { reveal?: boolean }) => {
      if (result.kind === 'file') {
        onSelectNode(result.node, options);
      } else if (result.kind === 'folder') {
        onSelectFolder?.(result.folder.path);
      } else {
        onSelectArea?.(result.area.id);
      }
      setIsOpen(false);
      setQuery('');
    },
    [onSelectNode, onSelectFolder, onSelectArea]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
        inputRef.current?.blur();
      }
      return;
    }

    if (!isOpen || flatResults.length === 0) return;

    const currentIdx = activeKey
      ? flatResults.findIndex((r) => r.key === activeKey)
      : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % flatResults.length;
      setActiveKey(flatResults[nextIdx].key);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIdx =
        currentIdx <= 0 ? flatResults.length - 1 : currentIdx - 1;
      setActiveKey(flatResults[prevIdx].key);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target =
        currentIdx >= 0 ? flatResults[currentIdx] : flatResults[0];
      if (target) {
        activateResult(target, {
          reveal: target.kind === 'file' ? e.shiftKey : false,
        });
      }
    }
  };

  const activeDomId =
    isOpen && activeKey && flatResults.some((r) => r.key === activeKey)
      ? toDomOptionId(activeKey)
      : undefined;

  const hasAnyEntities =
    files.length > 0 || folders.length > 0 || areas.length > 0;

  const renderResultRow = (result: SearchResult) => {
    const isActive = result.key === activeKey;
    const domId = toDomOptionId(result.key);

    if (result.kind === 'area') {
      const { area } = result;
      return (
        <li key={result.key} role="none" className="search-row-wrap">
          <div
            ref={(el) => {
              if (el) optionRefs.current.set(result.key, el);
              else optionRefs.current.delete(result.key);
            }}
            id={domId}
            role="option"
            aria-selected={isActive}
            className={`search-item ${isActive ? 'active' : ''}`}
            onMouseEnter={() => setActiveKey(result.key)}
            onClick={() => activateResult(result)}
          >
            <Layers size={14} className="search-entity-icon area-icon" aria-hidden="true" />
            <div className="search-item-info">
              <span className="search-item-name">{area.name}</span>
              <span className="search-item-path mono">{area.displayPath || area.id}</span>
            </div>
            <span className="search-item-degree">
              {area.fileCount} {area.fileCount === 1 ? 'file' : 'files'}
            </span>
          </div>
        </li>
      );
    }

    if (result.kind === 'folder') {
      const { folder } = result;
      return (
        <li key={result.key} role="none" className="search-row-wrap">
          <div
            ref={(el) => {
              if (el) optionRefs.current.set(result.key, el);
              else optionRefs.current.delete(result.key);
            }}
            id={domId}
            role="option"
            aria-selected={isActive}
            className={`search-item ${isActive ? 'active' : ''}`}
            onMouseEnter={() => setActiveKey(result.key)}
            onClick={() => activateResult(result)}
          >
            <Folder size={14} className="search-entity-icon folder-icon" aria-hidden="true" />
            <div className="search-item-info">
              <span className="search-item-name">{folder.name}</span>
              <span className="search-item-path mono">{folder.path}</span>
            </div>
            <span className="search-item-degree">
              {folder.totalFiles} {folder.totalFiles === 1 ? 'file' : 'files'}
            </span>
          </div>
        </li>
      );
    }

    const { node } = result;
    const linkCount =
      (node.direct_dependency_count || 0) + (node.direct_dependent_count || 0);
    return (
      <li key={result.key} role="none" className={`search-row-wrap ${isActive ? 'active' : ''}`}>
        <div
          ref={(el) => {
            if (el) optionRefs.current.set(result.key, el);
            else optionRefs.current.delete(result.key);
          }}
          id={domId}
          role="option"
          aria-selected={isActive}
          className={`search-item search-item-with-action ${isActive ? 'active' : ''}`}
          onMouseEnter={() => setActiveKey(result.key)}
          onClick={() => activateResult(result, { reveal: false })}
        >
          <div
            className="search-color-dot"
            style={{ backgroundColor: getFileTypeColor(node.relative_path) }}
            aria-hidden="true"
          />
          <div className="search-item-info">
            <span className="search-item-name">{node.filename}</span>
            <span className="search-item-path mono">{node.relative_path}</span>
          </div>
          <span className="search-item-degree">
            {linkCount} {linkCount === 1 ? 'link' : 'links'}
          </span>
        </div>
        <button
          type="button"
          className="search-reveal-action"
          title={`Focus ${node.filename} in 3D (Shift+Enter)`}
          aria-label={`Focus ${node.filename} in 3D`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            activateResult(result, { reveal: true });
          }}
        >
          <LocateFixed size={13} aria-hidden="true" />
        </button>
      </li>
    );
  };

  const { groups } = searchOutput;

  return (
    <div ref={containerRef} className="search-box-container">
      <div className="search-input-wrap">
        <Search size={15} className="search-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="search-input"
          placeholder="Search files, folders, groups..."
          value={query}
          role="combobox"
          aria-expanded={isOpen}
          aria-autocomplete="list"
          aria-controls="search-dropdown-list"
          aria-activedescendant={activeDomId}
          aria-label="Search files, folders, and architectural groups"
          onChange={(e) => {
            setQuery(e.target.value);
            setIsOpen(true);
          }}
          onFocus={() => setIsOpen(true)}
          onKeyDown={handleKeyDown}
        />
        {!query && <span className="search-kbd-hint">/</span>}
        {query && (
          <button
            type="button"
            className="clear-search-btn"
            aria-label="Clear search"
            onClick={() => {
              setQuery('');
              inputRef.current?.focus();
            }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      {isOpen && (
        <div className="search-dropdown-panel">
          {(folders.length > 0 || areas.length > 0) && (
            <div className="search-filter-bar" role="group" aria-label="Filter search results">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`search-filter-pill ${filterKind === opt.id ? 'active' : ''}`}
                  aria-pressed={filterKind === opt.id}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setFilterKind(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <ul
            id="search-dropdown-list"
            className="search-dropdown"
            role="listbox"
            aria-label="Search results"
          >
            {!hasAnyEntities ? (
              <li className="search-empty-state" role="status">
                No searchable files, folders, or groups in this repository yet.
              </li>
            ) : flatResults.length === 0 ? (
              <li className="search-empty-state" role="status">
                <span>
                  {query.trim().length > 0
                    ? `No files, folders, or groups matching "${query.trim()}".`
                    : `No ${filterKind === 'area' ? 'groups' : `${filterKind}s`} available.`}
                </span>
                {query.trim().length > 0 && (
                  <button
                    type="button"
                    className="search-empty-clear-btn"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setQuery('');
                      setFilterKind('all');
                      inputRef.current?.focus();
                    }}
                  >
                    Clear search
                  </button>
                )}
              </li>
            ) : (
              <>
                {groups.areas.length > 0 && (
                  <li role="group" aria-labelledby="search-group-areas" className="search-section">
                    <div id="search-group-areas" className="search-section-label">
                      Architectural groups
                    </div>
                    <ul role="none" className="search-section-list">
                      {groups.areas.map(renderResultRow)}
                    </ul>
                  </li>
                )}
                {groups.folders.length > 0 && (
                  <li role="group" aria-labelledby="search-group-folders" className="search-section">
                    <div id="search-group-folders" className="search-section-label">
                      Folders
                    </div>
                    <ul role="none" className="search-section-list">
                      {groups.folders.map(renderResultRow)}
                    </ul>
                  </li>
                )}
                {groups.files.length > 0 && (
                  <li role="group" aria-labelledby="search-group-files" className="search-section">
                    <div id="search-group-files" className="search-section-label">
                      {query.trim() ? 'Files' : 'Suggested files'}
                    </div>
                    <ul role="none" className="search-section-list">
                      {groups.files.map(renderResultRow)}
                    </ul>
                  </li>
                )}
              </>
            )}
          </ul>
        </div>
      )}
    </div>
  );
};
