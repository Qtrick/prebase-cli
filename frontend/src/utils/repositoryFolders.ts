import { DependencyEdge, FileNode } from '../types/graph';

export interface FolderNode {
  path: string;
  name: string;
  parentPath: string | null;
  childFolderPaths: string[];
  directFileIds: string[];
  totalFiles: number;
  analyzedFiles: number;
  unsupportedFiles: number;
  failedFiles: number;
  languages: string[];
}

export interface RepositoryFolderIndex {
  folders: FolderNode[];
  folderMap: Map<string, FolderNode>;
  nodeById: Map<string, FileNode>;
  rootFolderPaths: string[];
  rootFileIds: string[];
}

export interface FolderStructuralMetrics {
  descendantCount: number;
  internalConnections: number;
  outgoingConnections: number;
  incomingConnections: number;
  associatedAreaIds: string[];
}

/**
 * Normalizes a repository-relative path for canonical folder lookup:
 * converts backslashes to forward slashes and strips leading/trailing slashes.
 */
export function normalizeRelativePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/**
 * Derives a compact hierarchical folder index from snapshot FileNodes.
 * Stores only direct file IDs and aggregate counts per folder to avoid duplicating
 * FileNode arrays across ancestor directories.
 */
export function deriveRepositoryFolders(nodes: readonly FileNode[]): RepositoryFolderIndex {
  const folderMap = new Map<string, FolderNode>();
  const nodeById = new Map<string, FileNode>();
  const langSets = new Map<string, Set<string>>();
  const childFolderSets = new Map<string, Set<string>>();
  const rootFolderSet = new Set<string>();
  const rootFileIds: string[] = [];

  const ensureFolder = (folderPath: string): FolderNode => {
    let existing = folderMap.get(folderPath);
    if (existing) return existing;

    const lastSlash = folderPath.lastIndexOf('/');
    const name = lastSlash >= 0 ? folderPath.slice(lastSlash + 1) : folderPath;
    const parentPath = lastSlash >= 0 ? folderPath.slice(0, lastSlash) : null;

    existing = {
      path: folderPath,
      name,
      parentPath,
      childFolderPaths: [],
      directFileIds: [],
      totalFiles: 0,
      analyzedFiles: 0,
      unsupportedFiles: 0,
      failedFiles: 0,
      languages: [],
    };
    folderMap.set(folderPath, existing);
    langSets.set(folderPath, new Set());
    childFolderSets.set(folderPath, new Set());

    if (parentPath) {
      ensureFolder(parentPath);
      childFolderSets.get(parentPath)!.add(folderPath);
    } else {
      rootFolderSet.add(folderPath);
    }
    return existing;
  };

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    nodeById.set(node.id, node);

    const normalized = normalizeRelativePath(node.relative_path);
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length <= 1) {
      rootFileIds.push(node.id);
      continue;
    }

    const isAnalyzed =
      node.analysis_status === 'Analyzed' || node.analysis_status === 'PartiallyAnalyzed';
    const isUnsupported = node.analysis_status === 'Unsupported';
    const isFailed = node.analysis_status === 'Failed';
    const lang = node.language && node.language !== 'Unknown' ? node.language : '';

    // Walk every ancestor folder from top-level down to immediate parent
    let currentPath = '';
    for (let p = 0; p < parts.length - 1; p++) {
      currentPath = currentPath ? `${currentPath}/${parts[p]}` : parts[p];
      const folder = ensureFolder(currentPath);
      folder.totalFiles += 1;
      if (isAnalyzed) folder.analyzedFiles += 1;
      if (isUnsupported) folder.unsupportedFiles += 1;
      if (isFailed) folder.failedFiles += 1;
      if (lang) langSets.get(currentPath)!.add(lang);

      if (p === parts.length - 2) {
        folder.directFileIds.push(node.id);
      }
    }
  }

  for (const [path, folder] of folderMap.entries()) {
    folder.childFolderPaths = Array.from(childFolderSets.get(path) ?? []).sort((a, b) =>
      a.localeCompare(b)
    );
    folder.directFileIds.sort((a, b) => {
      const na = nodeById.get(a)?.filename ?? a;
      const nb = nodeById.get(b)?.filename ?? b;
      return na.localeCompare(nb);
    });
    folder.languages = Array.from(langSets.get(path) ?? []).sort((a, b) => a.localeCompare(b));
  }

  const folders = Array.from(folderMap.values()).sort((a, b) => a.path.localeCompare(b.path));
  const rootFolderPaths = Array.from(rootFolderSet).sort((a, b) => a.localeCompare(b));
  rootFileIds.sort((a, b) => {
    const na = nodeById.get(a)?.filename ?? a;
    const nb = nodeById.get(b)?.filename ?? b;
    return na.localeCompare(nb);
  });

  return {
    folders,
    folderMap,
    nodeById,
    rootFolderPaths,
    rootFileIds,
  };
}

/**
 * Computes structural dependency metrics and associated architectural areas
 * lazily for a single selected folder. Uses strict path-boundary prefix matching
 * (`folderPath + '/'`) so `src/app` never matches `src/application`.
 */
export function computeFolderStructuralMetrics(
  folderPath: string,
  folderIndex: RepositoryFolderIndex,
  edges: readonly DependencyEdge[],
  fileToAreaId: ReadonlyMap<string, string>
): FolderStructuralMetrics {
  const prefix = `${normalizeRelativePath(folderPath)}/`;
  const memberIds = new Set<string>();
  const areaCounts = new Map<string, number>();

  for (const [id, node] of folderIndex.nodeById.entries()) {
    const rel = normalizeRelativePath(node.relative_path);
    if (rel.startsWith(prefix)) {
      memberIds.add(id);
      const areaId = fileToAreaId.get(id);
      if (areaId) {
        areaCounts.set(areaId, (areaCounts.get(areaId) ?? 0) + 1);
      }
    }
  }

  let internalConnections = 0;
  let outgoingConnections = 0;
  let incomingConnections = 0;

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const srcIn = memberIds.has(edge.source_file_id);
    const tgtIn = memberIds.has(edge.target_file_id);
    if (srcIn && tgtIn) {
      internalConnections += 1;
    } else if (srcIn) {
      outgoingConnections += 1;
    } else if (tgtIn) {
      incomingConnections += 1;
    }
  }

  const associatedAreaIds = Array.from(areaCounts.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })
    .map(([areaId]) => areaId);

  return {
    descendantCount: memberIds.size,
    internalConnections,
    outgoingConnections,
    incomingConnections,
    associatedAreaIds,
  };
}

/**
 * Reconciles a selected folder path against a new folderMap after snapshot updates.
 * Preserves the folder if still present; otherwise walks up to the nearest valid
 * ancestor folder, or returns null if none exist.
 */
export function reconcileFolderPath(
  folderPath: string | null,
  folderMap: ReadonlyMap<string, FolderNode>
): string | null {
  if (!folderPath) return null;
  if (folderMap.has(folderPath)) return folderPath;

  let current = folderPath;
  while (true) {
    const lastSlash = current.lastIndexOf('/');
    if (lastSlash <= 0) return null;
    current = current.slice(0, lastSlash);
    if (folderMap.has(current)) return current;
  }
}
