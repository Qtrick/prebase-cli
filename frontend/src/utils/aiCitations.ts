import { EvidenceItem } from '../types/ai';

export interface FormattedCitation {
  label: string;
  title: string;
}

const KIND_LABELS: Record<EvidenceItem['kind'], string> = {
  file_metadata: 'File metadata',
  source_excerpt: 'Source',
  dependency_record: 'Dependency',
  analysis_coverage: 'Coverage',
  manifest_or_doc: 'Doc',
  diff_hunk: 'Diff',
  commit_metadata: 'Commit',
  comparison_aggregate: 'Comparison',
  symbol_definition: 'Symbol',
  impact_witness: 'Impact',
};

function basename(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] || path;
}

function disambiguatedPath(path: string, allItems: readonly EvidenceItem[]): string {
  const base = basename(path);
  const collisions = allItems.filter(
    (other) => other.path && other.path !== path && basename(other.path) === base
  );
  if (collisions.length === 0) return base;
  const parts = path.split('/');
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${base}`;
  }
  return path;
}

export function formatCitationLabel(
  id: string,
  item: EvidenceItem | undefined,
  allItems: readonly EvidenceItem[]
): FormattedCitation {
  if (!item) {
    return { label: `Source ${id}`, title: id };
  }
  const sidePrefix = item.side ? `[${item.side}] ` : '';
  const lineSuffix =
    item.start_line != null
      ? ` · ${item.start_line}${item.end_line != null && item.end_line !== item.start_line ? `–${item.end_line}` : ''}`
      : '';

  if (item.path) {
    const shortPath = disambiguatedPath(item.path, allItems);
    const shortCommit = item.commit_id ? ` @ ${item.commit_id.slice(0, 7)}` : '';
    return {
      label: `${sidePrefix}${shortPath}${lineSuffix}`,
      title: `${sidePrefix}${item.path}${lineSuffix}${shortCommit} — ${item.reason}`,
    };
  }

  const kindLabel = KIND_LABELS[item.kind] ?? item.kind.replace(/_/g, ' ');
  return {
    label: `${sidePrefix}${kindLabel}`,
    title: `${sidePrefix}${kindLabel}: ${item.reason}`,
  };
}
