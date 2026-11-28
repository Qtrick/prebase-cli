import { FileNode } from '../types/graph';
import { RepositoryArea } from '../utils/repositoryAreas';
import { FolderNode, normalizeRelativePath } from '../utils/repositoryFolders';

export type SearchEntityKind = 'file' | 'folder' | 'area';
export type SearchFilterKind = 'all' | SearchEntityKind;

export type SearchResult =
  | { kind: 'file'; key: string; node: FileNode }
  | { kind: 'folder'; key: string; folder: FolderNode }
  | { kind: 'area'; key: string; area: RepositoryArea };

export interface UnifiedSearchGroups {
  areas: Extract<SearchResult, { kind: 'area' }>[];
  folders: Extract<SearchResult, { kind: 'folder' }>[];
  files: Extract<SearchResult, { kind: 'file' }>[];
}

export interface UnifiedSearchOutput {
  groups: UnifiedSearchGroups;
  /** Ordered flat list matching visual group order (Groups -> Folders -> Files) for keyboard navigation. */
  flat: SearchResult[];
  totalMatches: number;
}

export interface UnifiedSearchOptions {
  filter?: SearchFilterKind;
  maxAreas?: number;
  maxFolders?: number;
  maxFiles?: number;
}

interface ScoredCandidate<T extends SearchResult> {
  item: T;
  score: number;
  pathLen: number;
  sortPath: string;
}

function normalizeQuery(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  return normalizeRelativePath(trimmed);
}

/**
 * Deterministic relevance scorer shared across files, folders, and architectural groups.
 * Does not use graph connectivity for non-empty queries so exact/prefix path matches
 * are never outranked by unrelated high-degree files.
 */
function scoreMatch(
  name: string,
  canonicalPath: string,
  q: string,
  altBaseName?: string
): number {
  const nameLower = name.toLowerCase();
  const pathLower = canonicalPath.toLowerCase();
  const baseLower = altBaseName ? altBaseName.toLowerCase() : nameLower;

  if (pathLower === q) return 110;
  if (nameLower === q || baseLower === q) return 100;
  if (nameLower.startsWith(q) || baseLower.startsWith(q)) return 75;
  if (
    pathLower.endsWith(`/${q}`) ||
    (q.includes('/') && pathLower.startsWith(q))
  ) {
    return 65;
  }
  if (nameLower.includes(q) || baseLower.includes(q)) return 50;
  if (pathLower.includes(q)) return 25;
  return 0;
}

function compareScored<T extends SearchResult>(
  a: ScoredCandidate<T>,
  b: ScoredCandidate<T>
): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.pathLen !== b.pathLen) return a.pathLen - b.pathLen;
  const pathCmp = a.sortPath.localeCompare(b.sortPath);
  if (pathCmp !== 0) return pathCmp;
  return a.item.key.localeCompare(b.item.key);
}

/**
 * Ranks files, filesystem folders, and architectural groups deterministically.
 * Per-category caps ensure an exact folder or group match is never crowded out
 * by numerous file matches.
 */
export function rankUnifiedSearch(
  files: readonly FileNode[],
  folders: readonly FolderNode[],
  areas: readonly RepositoryArea[],
  query: string,
  options: UnifiedSearchOptions = {}
): UnifiedSearchOutput {
  const filter = options.filter ?? 'all';
  const maxAreas = options.maxAreas ?? (filter === 'area' ? 12 : 4);
  const maxFolders = options.maxFolders ?? (filter === 'folder' ? 12 : 4);
  const maxFiles = options.maxFiles ?? (filter === 'file' ? 14 : 8);

  const q = normalizeQuery(query);

  if (!q) {
    const topAreas: Extract<SearchResult, { kind: 'area' }>[] =
      filter === 'all' || filter === 'area'
        ? [...areas]
            .sort((a, b) => {
              if (b.fileCount !== a.fileCount) return b.fileCount - a.fileCount;
              return a.name.localeCompare(b.name);
            })
            .slice(0, filter === 'area' ? maxAreas : 3)
            .map((area) => ({ kind: 'area', key: `area:${area.id}`, area }))
        : [];

    const topFolders: Extract<SearchResult, { kind: 'folder' }>[] =
      filter === 'folder'
        ? [...folders]
            .sort((a, b) => {
              if (b.totalFiles !== a.totalFiles) return b.totalFiles - a.totalFiles;
              return a.path.localeCompare(b.path);
            })
            .slice(0, maxFolders)
            .map((folder) => ({ kind: 'folder', key: `folder:${folder.path}`, folder }))
        : [];

    const topFiles: Extract<SearchResult, { kind: 'file' }>[] =
      filter === 'all' || filter === 'file'
        ? [...files]
            .sort((a, b) => {
              const degDiff =
                b.direct_dependency_count +
                b.direct_dependent_count -
                (a.direct_dependency_count + a.direct_dependent_count);
              if (degDiff !== 0) return degDiff;
              return a.relative_path.localeCompare(b.relative_path);
            })
            .slice(0, filter === 'file' ? maxFiles : 6)
            .map((node) => ({ kind: 'file', key: `file:${node.id}`, node }))
        : [];

    return {
      groups: { areas: topAreas, folders: topFolders, files: topFiles },
      flat: [...topAreas, ...topFolders, ...topFiles],
      totalMatches: topAreas.length + topFolders.length + topFiles.length,
    };
  }

  const scoredAreas: ScoredCandidate<Extract<SearchResult, { kind: 'area' }>>[] = [];
  if (filter === 'all' || filter === 'area') {
    for (let i = 0; i < areas.length; i++) {
      const area = areas[i];
      const nameScore = scoreMatch(area.name, area.displayPath || area.id, q, area.id);
      const idScore = area.id.toLowerCase() === q ? 110 : 0;
      const score = Math.max(nameScore, idScore);
      if (score > 0) {
        const sortPath = area.displayPath || area.id;
        scoredAreas.push({
          item: { kind: 'area', key: `area:${area.id}`, area },
          score,
          pathLen: sortPath.length,
          sortPath,
        });
      }
    }
    scoredAreas.sort(compareScored);
  }

  const scoredFolders: ScoredCandidate<Extract<SearchResult, { kind: 'folder' }>>[] = [];
  if (filter === 'all' || filter === 'folder') {
    for (let i = 0; i < folders.length; i++) {
      const folder = folders[i];
      const score = scoreMatch(folder.name, folder.path, q);
      if (score > 0) {
        scoredFolders.push({
          item: { kind: 'folder', key: `folder:${folder.path}`, folder },
          score,
          pathLen: folder.path.length,
          sortPath: folder.path,
        });
      }
    }
    scoredFolders.sort(compareScored);
  }

  const scoredFiles: ScoredCandidate<Extract<SearchResult, { kind: 'file' }>>[] = [];
  if (filter === 'all' || filter === 'file') {
    for (let i = 0; i < files.length; i++) {
      const node = files[i];
      const dotIdx = node.filename.lastIndexOf('.');
      const baseName = dotIdx > 0 ? node.filename.slice(0, dotIdx) : node.filename;
      const rel = normalizeRelativePath(node.relative_path);
      const score = scoreMatch(node.filename, rel, q, baseName);
      if (score > 0) {
        scoredFiles.push({
          item: { kind: 'file', key: `file:${node.id}`, node },
          score,
          pathLen: rel.length,
          sortPath: rel,
        });
      }
    }
    scoredFiles.sort(compareScored);
  }

  const outAreas = scoredAreas.slice(0, maxAreas).map((s) => s.item);
  const outFolders = scoredFolders.slice(0, maxFolders).map((s) => s.item);
  const outFiles = scoredFiles.slice(0, maxFiles).map((s) => s.item);

  return {
    groups: { areas: outAreas, folders: outFolders, files: outFiles },
    flat: [...outAreas, ...outFolders, ...outFiles],
    totalMatches: scoredAreas.length + scoredFolders.length + scoredFiles.length,
  };
}
