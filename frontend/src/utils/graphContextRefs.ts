import type { AreaScopeInput, GraphContextReference } from '../types/ai';

export const MAX_GRAPH_CONTEXT_REFS = 6;

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function basename(p: string): string {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function makeFileRef(path: string): GraphContextReference {
  return { kind: 'file', path: normalizePath(path) };
}

export function makeDependencyEdgeRef(
  sourcePath: string,
  targetPath: string,
  edgeId?: string | null
): GraphContextReference {
  return {
    kind: 'dependency_edge',
    source_path: normalizePath(sourcePath),
    target_path: normalizePath(targetPath),
    ...(edgeId ? { edge_id: edgeId } : {}),
  };
}

export function makeAreaRef(
  areaId: string,
  areaLabel?: string | null,
  memberPaths?: string[]
): GraphContextReference {
  return {
    kind: 'area',
    area_id: areaId.trim(),
    ...(areaLabel ? { area_label: areaLabel.trim() } : {}),
    ...(memberPaths && memberPaths.length > 0
      ? { member_paths: Array.from(new Set(memberPaths.map(normalizePath))).sort() }
      : {}),
  };
}

export function makeFolderRef(path: string): GraphContextReference {
  return { kind: 'folder', path: normalizePath(path) };
}

export function makeAreaConnectionRef(
  sourceAreaId: string,
  targetAreaId: string,
  sourceMemberPaths?: string[],
  targetMemberPaths?: string[]
): GraphContextReference {
  return {
    kind: 'area_connection',
    source_area_id: sourceAreaId.trim(),
    target_area_id: targetAreaId.trim(),
    ...(sourceMemberPaths && sourceMemberPaths.length > 0
      ? { source_member_paths: Array.from(new Set(sourceMemberPaths.map(normalizePath))).sort() }
      : {}),
    ...(targetMemberPaths && targetMemberPaths.length > 0
      ? { target_member_paths: Array.from(new Set(targetMemberPaths.map(normalizePath))).sort() }
      : {}),
  };
}

export function makeAreaSetRef(areaIds: string[], areas?: AreaScopeInput[]): GraphContextReference {
  const sortedIds = Array.from(new Set(areaIds.map((id) => id.trim()).filter(Boolean))).sort();
  return {
    kind: 'area_set',
    area_ids: sortedIds,
    ...(areas && areas.length > 0 ? { areas } : {}),
  };
}

export function makeFilePairRef(firstPath: string, secondPath: string): GraphContextReference {
  const a = normalizePath(firstPath);
  const b = normalizePath(secondPath);
  return a <= b
    ? { kind: 'file_pair', first_path: a, second_path: b }
    : { kind: 'file_pair', first_path: b, second_path: a };
}

/**
 * Canonical deduplication key matching backend `canonical_ref_identity`.
 */
export function graphRefKey(ref: GraphContextReference): string {
  switch (ref.kind) {
    case 'file':
      return `file:${normalizePath(ref.path)}`;
    case 'dependency_edge':
      return `edge:${normalizePath(ref.source_path)}->${normalizePath(ref.target_path)}`;
    case 'area':
      return `area:${ref.area_id.trim()}`;
    case 'folder':
      return `folder:${normalizePath(ref.path)}`;
    case 'area_connection':
      return `area_conn:${ref.source_area_id.trim()}->${ref.target_area_id.trim()}`;
    case 'area_set': {
      const ids = Array.from(new Set(ref.area_ids.map((id) => id.trim()).filter(Boolean))).sort();
      return `area_set:${ids.join(',')}`;
    }
    case 'file_pair': {
      const a = normalizePath(ref.first_path);
      const b = normalizePath(ref.second_path);
      return a <= b ? `file_pair:${a}<>${b}` : `file_pair:${b}<>${a}`;
    }
    case 'comparison_file':
      return `cmp_file:${ref.side ?? 'both'}:${ref.old_path ?? ''}:${ref.path}`;
    case 'commit':
      return `commit:${ref.commit_id.trim()}`;
    case 'commit_set': {
      const ids = Array.from(new Set(ref.commit_ids.map((id) => id.trim()).filter(Boolean))).sort();
      return `commit_set:${ref.label ?? ''}:${ids.join(',')}`;
    }
  }
}

export function formatGraphRefLabel(
  ref: GraphContextReference,
  allRefs?: GraphContextReference[]
): string {
  switch (ref.kind) {
    case 'file': {
      const base = basename(ref.path);
      const hasDupBasename =
        allRefs?.some(
          (other) =>
            other.kind === 'file' &&
            normalizePath(other.path) !== normalizePath(ref.path) &&
            basename(other.path) === base
        ) ?? false;
      return hasDupBasename ? normalizePath(ref.path) : base;
    }
    case 'dependency_edge':
      return `${basename(ref.source_path)} → ${basename(ref.target_path)}`;
    case 'area':
      return ref.area_label?.trim() || ref.area_id.trim();
    case 'folder':
      return `${normalizePath(ref.path)}/`;
    case 'area_connection':
      return `${ref.source_area_id.trim()} → ${ref.target_area_id.trim()}`;
    case 'area_set':
      return `${ref.area_ids.length} areas`;
    case 'file_pair':
      return `${basename(ref.first_path)} ↔ ${basename(ref.second_path)}`;
    case 'comparison_file':
      return ref.side ? `${basename(ref.path)} (${ref.side})` : basename(ref.path);
    case 'commit':
      return `Commit ${ref.commit_id.slice(0, 7)}`;
    case 'commit_set':
      return ref.label?.trim() || `${ref.commit_ids.length} commits`;
  }
}

export function formatGraphRefTitle(ref: GraphContextReference): string {
  switch (ref.kind) {
    case 'file':
      return `File: ${normalizePath(ref.path)}`;
    case 'dependency_edge':
      return `Connection: ${normalizePath(ref.source_path)} → ${normalizePath(ref.target_path)}`;
    case 'area':
      return `Area: ${ref.area_label?.trim() || ref.area_id.trim()}`;
    case 'folder':
      return `Folder: ${normalizePath(ref.path)}/`;
    case 'area_connection':
      return `Area connection: ${ref.source_area_id.trim()} → ${ref.target_area_id.trim()}`;
    case 'area_set':
      return `Areas (${ref.area_ids.join(', ')})`;
    case 'file_pair':
      return `File pair: ${normalizePath(ref.first_path)} ↔ ${normalizePath(ref.second_path)}`;
    case 'comparison_file':
      return `Comparison file: ${ref.path}${ref.old_path ? ` (from ${ref.old_path})` : ''}${ref.side ? ` [${ref.side}]` : ''}`;
    case 'commit':
      return `Commit: ${ref.commit_id}`;
    case 'commit_set':
      return `Commits (${ref.commit_ids.length}): ${ref.label ?? ''}`;
  }
}

export function buildDefaultQuestionForRef(ref: GraphContextReference): string {
  switch (ref.kind) {
    case 'file':
      return `Explain ${normalizePath(ref.path)} and its role in the architecture.`;
    case 'dependency_edge':
      return `Explain why ${normalizePath(ref.source_path)} depends on ${normalizePath(ref.target_path)} and what couples them.`;
    case 'area':
      return `Explain the ${ref.area_label?.trim() || ref.area_id.trim()} area, its responsibilities, and key boundaries.`;
    case 'folder':
      return `Explain what the ${normalizePath(ref.path)}/ folder does and how it connects to the rest of the repository.`;
    case 'area_connection':
      return `Explain how ${ref.source_area_id.trim()} depends on ${ref.target_area_id.trim()} and what crosses that boundary.`;
    case 'area_set':
      return `Explain how these ${ref.area_ids.length} selected areas relate and depend on each other.`;
    case 'file_pair':
      return `Explain how ${normalizePath(ref.first_path)} and ${normalizePath(ref.second_path)} are connected.`;
    case 'comparison_file':
      return `Explain what changed in ${ref.path} and how it affects behavior.`;
    case 'commit':
      return `Explain what commit ${ref.commit_id.slice(0, 7)} changes.`;
    case 'commit_set':
      return `Summarize what these ${ref.commit_ids.length} commits change.`;
  }
}

export function dedupAndCapGraphRefs(
  refs: GraphContextReference[],
  cap = MAX_GRAPH_CONTEXT_REFS
): { refs: GraphContextReference[]; capped: boolean } {
  const seen = new Set<string>();
  const out: GraphContextReference[] = [];
  let capped = false;
  for (const r of refs) {
    const key = graphRefKey(r);
    if (seen.has(key)) continue;
    if (out.length >= cap) {
      capped = true;
      break;
    }
    seen.add(key);
    out.push(r);
  }
  return { refs: out, capped };
}

export function deriveAttachedPathsFromRefs(refs: GraphContextReference[]): string[] {
  const out = new Set<string>();
  for (const r of refs) {
    if (r.kind === 'file') out.add(normalizePath(r.path));
  }
  return Array.from(out);
}
