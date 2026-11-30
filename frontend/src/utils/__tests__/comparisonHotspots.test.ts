import { describe, it, expect } from 'vitest';
import {
  deriveComparisonMetrics,
  deriveHotspotBucketId,
  groupChangedFilesIntoHotspots,
} from '../comparisonHotspots';
import { ComparisonFileEntry, ComparisonSummary } from '../../types/temporal';

const makeFile = (
  path: string,
  overrides?: Partial<ComparisonFileEntry>
): ComparisonFileEntry => ({
  path,
  status: 'Modified',
  additions: 1,
  deletions: 1,
  is_binary: false,
  content_changed: true,
  mode_changed: false,
  ...overrides,
});

describe('comparisonHotspots', () => {
  describe('deriveComparisonMetrics', () => {
    it('computes all counters, combined mode/type changes, total files, and churn', () => {
      const summary: ComparisonSummary = {
        added_files: 3,
        removed_files: 2,
        modified_files: 5,
        renamed_files: 1,
        mode_changed_files: 2,
        type_changed_files: 1,
        binary_files: 2,
        total_additions: 120,
        total_deletions: 45,
        excluded_files_count: 4,
      };

      expect(deriveComparisonMetrics(summary)).toEqual({
        totalFiles: 14,
        added: 3,
        removed: 2,
        modified: 5,
        renamed: 1,
        modeOrTypeChanged: 3,
        binaryFiles: 2,
        totalAdditions: 120,
        totalDeletions: 45,
        totalChurn: 165,
        excludedCount: 4,
      });
    });

    it('returns all zeros for an empty summary', () => {
      const empty: ComparisonSummary = {
        added_files: 0,
        removed_files: 0,
        modified_files: 0,
        renamed_files: 0,
        mode_changed_files: 0,
        type_changed_files: 0,
        binary_files: 0,
        total_additions: 0,
        total_deletions: 0,
        excluded_files_count: 0,
      };

      expect(deriveComparisonMetrics(empty)).toEqual({
        totalFiles: 0,
        added: 0,
        removed: 0,
        modified: 0,
        renamed: 0,
        modeOrTypeChanged: 0,
        binaryFiles: 0,
        totalAdditions: 0,
        totalDeletions: 0,
        totalChurn: 0,
        excludedCount: 0,
      });
    });
  });

  describe('deriveHotspotBucketId', () => {
    it('maps root-level files and empty paths to (root)', () => {
      expect(deriveHotspotBucketId('README.md')).toBe('(root)');
      expect(deriveHotspotBucketId('/Cargo.toml')).toBe('(root)');
      expect(deriveHotspotBucketId('')).toBe('(root)');
    });

    it('groups nested crates, packages, apps, and src paths by 2 segments', () => {
      expect(deriveHotspotBucketId('crates/prebase-git/src/lib.rs')).toBe('crates/prebase-git');
      expect(deriveHotspotBucketId('packages/core/index.ts')).toBe('packages/core');
      expect(deriveHotspotBucketId('apps/web/main.tsx')).toBe('apps/web');
      expect(deriveHotspotBucketId('src/utils/helper.ts')).toBe('src/utils');
    });

    it('groups nested frontend/src paths by 3 segments', () => {
      expect(deriveHotspotBucketId('frontend/src/inspector/ComparisonInspector.tsx')).toBe(
        'frontend/src/inspector'
      );
      expect(deriveHotspotBucketId('frontend/src/utils/comparisonHotspots.ts')).toBe(
        'frontend/src/utils'
      );
    });

    it('falls back to top-level directory for shallow or non-monorepo paths', () => {
      expect(deriveHotspotBucketId('src/main.ts')).toBe('src');
      expect(deriveHotspotBucketId('crates/Cargo.toml')).toBe('crates');
      expect(deriveHotspotBucketId('frontend/src/App.tsx')).toBe('frontend');
      expect(deriveHotspotBucketId('docs/architecture/overview.md')).toBe('docs');
      expect(deriveHotspotBucketId('scripts/build.sh')).toBe('scripts');
    });
  });

  describe('groupChangedFilesIntoHotspots', () => {
    it('returns an empty array when given no files', () => {
      expect(groupChangedFilesIntoHotspots([])).toEqual([]);
    });

    it('groups files in a single pass with accurate status, binary, and churn counts', () => {
      const files: ComparisonFileEntry[] = [
        makeFile('src/utils/b.ts', { status: 'Added', additions: 10, deletions: 0 }),
        makeFile('src/utils/a.ts', { status: 'Removed', additions: 0, deletions: 8 }),
        makeFile('src/utils/c.ts', { status: 'Modified', additions: 4, deletions: 2 }),
        makeFile('src/utils/d.ts', {
          status: 'Renamed',
          old_path: 'src/utils/old.ts',
          additions: 1,
          deletions: 1,
        }),
        makeFile('src/utils/e.sh', {
          status: 'ModeChanged',
          additions: 0,
          deletions: 0,
          content_changed: false,
          mode_changed: true,
        }),
        makeFile('src/utils/f.bin', {
          status: 'TypeChanged',
          additions: null,
          deletions: null,
          is_binary: true,
        }),
      ];

      const buckets = groupChangedFilesIntoHotspots(files);
      expect(buckets).toHaveLength(1);
      const bucket = buckets[0];
      expect(bucket.id).toBe('src/utils');
      expect(bucket.label).toBe('src/utils');
      expect(bucket.added).toBe(1);
      expect(bucket.removed).toBe(1);
      expect(bucket.modified).toBe(1);
      expect(bucket.renamed).toBe(1);
      expect(bucket.other).toBe(2);
      expect(bucket.binary).toBe(1);
      expect(bucket.additions).toBe(15);
      expect(bucket.deletions).toBe(11);
      expect(bucket.churn).toBe(26);
      expect(bucket.hasUnknownLineStats).toBe(true);
      expect(bucket.files.map((f) => f.path)).toEqual([
        'src/utils/a.ts',
        'src/utils/b.ts',
        'src/utils/c.ts',
        'src/utils/d.ts',
        'src/utils/e.sh',
        'src/utils/f.bin',
      ]);
    });

    it('sorts hotspots by file count (default) vs churn with deterministic tie-breakers', () => {
      const files: ComparisonFileEntry[] = [
        // docs: 3 files, total churn = 6
        makeFile('docs/a.md', { additions: 1, deletions: 1 }),
        makeFile('docs/b.md', { additions: 1, deletions: 1 }),
        makeFile('docs/c.md', { additions: 1, deletions: 1 }),
        // crates/alpha: 2 files, total churn = 100
        makeFile('crates/alpha/src/lib.rs', { additions: 40, deletions: 10 }),
        makeFile('crates/alpha/src/main.rs', { additions: 30, deletions: 20 }),
        // apps/web: 2 files, total churn = 100 (tie on count and churn with crates/alpha -> 'apps/web' < 'crates/alpha')
        makeFile('apps/web/index.ts', { additions: 50, deletions: 50 }),
        makeFile('apps/web/app.ts', { additions: 0, deletions: 0 }),
      ];

      const byCount = groupChangedFilesIntoHotspots(files, 'count');
      expect(byCount.map((b) => b.id)).toEqual(['docs', 'apps/web', 'crates/alpha']);

      const byChurn = groupChangedFilesIntoHotspots(files, 'churn');
      expect(byChurn.map((b) => b.id)).toEqual(['apps/web', 'crates/alpha', 'docs']);
    });
  });
});
