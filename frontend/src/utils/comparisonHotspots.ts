import { ComparisonFileEntry, ComparisonSummary } from '../types/temporal';

export interface HotspotBucket {
  id: string;
  label: string;
  files: ComparisonFileEntry[];
  added: number;
  removed: number;
  modified: number;
  renamed: number;
  other: number;
  binary: number;
  additions: number;
  deletions: number;
  churn: number;
  hasUnknownLineStats: boolean;
}

export interface ComparisonMetricsOverview {
  totalFiles: number;
  added: number;
  removed: number;
  modified: number;
  renamed: number;
  modeOrTypeChanged: number;
  binaryFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  totalChurn: number;
  excludedCount: number;
}

export function deriveComparisonMetrics(
  summary: ComparisonSummary
): ComparisonMetricsOverview {
  const modeOrTypeChanged = summary.mode_changed_files + summary.type_changed_files;
  const totalFiles =
    summary.added_files +
    summary.removed_files +
    summary.modified_files +
    summary.renamed_files +
    modeOrTypeChanged;
  return {
    totalFiles,
    added: summary.added_files,
    removed: summary.removed_files,
    modified: summary.modified_files,
    renamed: summary.renamed_files,
    modeOrTypeChanged,
    binaryFiles: summary.binary_files,
    totalAdditions: summary.total_additions,
    totalDeletions: summary.total_deletions,
    totalChurn: summary.total_additions + summary.total_deletions,
    excludedCount: summary.excluded_files_count,
  };
}

/**
 * Deterministic single-pass O(n) path-bucket grouping for changed files.
 * Groups by top-level directory (or 2-segment prefix for `crates/<crate>` / `src/<dir>`)
 * so large diffs are immediately navigable without inventing architectural matching.
 */
export function groupChangedFilesIntoHotspots(
  files: ComparisonFileEntry[],
  sortBy: 'count' | 'churn' = 'count'
): HotspotBucket[] {
  const buckets = new Map<string, HotspotBucket>();

  for (const entry of files) {
    const bucketId = deriveHotspotBucketId(entry.path);
    let bucket = buckets.get(bucketId);
    if (!bucket) {
      bucket = {
        id: bucketId,
        label: bucketId,
        files: [],
        added: 0,
        removed: 0,
        modified: 0,
        renamed: 0,
        other: 0,
        binary: 0,
        additions: 0,
        deletions: 0,
        churn: 0,
        hasUnknownLineStats: false,
      };
      buckets.set(bucketId, bucket);
    }

    bucket.files.push(entry);
    switch (entry.status) {
      case 'Added':
        bucket.added += 1;
        break;
      case 'Removed':
        bucket.removed += 1;
        break;
      case 'Modified':
        bucket.modified += 1;
        break;
      case 'Renamed':
        bucket.renamed += 1;
        break;
      default:
        bucket.other += 1;
        break;
    }
    if (entry.is_binary) {
      bucket.binary += 1;
    }
    if (entry.additions === null || entry.additions === undefined || entry.deletions === null || entry.deletions === undefined) {
      bucket.hasUnknownLineStats = true;
    } else {
      bucket.additions += entry.additions;
      bucket.deletions += entry.deletions;
      bucket.churn += entry.additions + entry.deletions;
    }
  }

  const list = Array.from(buckets.values());
  for (const b of list) {
    b.files.sort((a, c) => a.path.localeCompare(c.path));
  }

  list.sort((a, b) => {
    if (sortBy === 'churn') {
      return b.churn - a.churn || b.files.length - a.files.length || a.id.localeCompare(b.id);
    }
    return b.files.length - a.files.length || b.churn - a.churn || a.id.localeCompare(b.id);
  });

  return list;
}

export function deriveHotspotBucketId(relPath: string): string {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  if (
    (parts[0] === 'crates' || parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'src') &&
    parts.length >= 3
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts[0] === 'frontend' && parts[1] === 'src' && parts.length >= 4) {
    return `frontend/src/${parts[2]}`;
  }
  return parts[0];
}
