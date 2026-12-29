import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AnalysisPage } from '../AnalysisPage';
import { readWorkspacePreferences, writeWorkspacePreferences } from '../SettingsPage';
import type { AnalysisIssue, FileNode, GraphSnapshot } from '../../types/graph';
import type { ProductSelectProps } from '../ProductSelect';

const pickerProps = vi.hoisted(() => ({ current: null as ProductSelectProps | null }));
vi.mock('../ProductSelect', async (importOriginal) => {
  const original = await importOriginal<typeof import('../ProductSelect')>();
  return { ...original, ProductSelect: (props: ProductSelectProps) => {
    pickerProps.current = props;
    return <original.ProductSelect {...props} />;
  } };
});

const node: FileNode = {
  id: 'src/problem.tsx', relative_path: 'src/problem.tsx', filename: 'problem.tsx',
  language: 'tsx', size_bytes: 30, file_kind: 'Source', analysis_status: 'PartiallyAnalyzed',
  direct_dependency_count: 0, direct_dependent_count: 0,
};
function snapshot(issues: AnalysisIssue[] = []): GraphSnapshot {
  return {
    schema_version: '1.0.0', repository_id: 'workspace-destinations', revision: 7,
    nodes: [node], edges: [], issues,
    coverage: { total_discovered: 3, total_analyzed: 2, total_excluded: 0, total_issues: issues.length, is_complete: false },
    insights: { cycle_groups: [], total_cycle_files: 0, highly_depended_files: [], area_couplings: [],
      diagnostics_summary: { total_discovered: 3, total_analyzed: 2, total_fully_analyzed: 1,
        total_partially_analyzed: 1, total_unsupported: 1, total_failed: 0,
        total_unresolved_imports: 0, total_issues: issues.length } },
  };
}
const render = (value: GraphSnapshot | null) => renderToStaticMarkup(<AnalysisPage snapshot={value} contextLabel="Working tree r7" onClose={() => {}} onInspect={() => {}} />);

describe('Analysis destination coverage and revision authority', () => {
  it('derives categories including parse and unknown kinds from actual issues, preserving locations and safe text', () => {
    const html = render(snapshot([
      { file_path: node.relative_path, issue_kind: 'ParseError', message: 'Grammar recovery <script>unsafe()</script>', line: 5, column: 8 },
      { file_path: 'missing/generated.ts', issue_kind: 'FutureDiagnosticKind', message: 'Unavailable generated source' },
      { file_path: node.relative_path, issue_kind: 'ParseError', message: 'Second recovery', line: 12 },
    ]));
    expect(pickerProps.current?.options).toEqual([
      { value: 'all', label: 'All issues (3)' },
      { value: 'FutureDiagnosticKind', label: 'Future Diagnostic Kind (1)' },
      { value: 'ParseError', label: 'Parse Error (2)' },
    ]);
    expect(html).toContain('aria-label="Issue category"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('3 of 3 issues');
    expect(html).toContain('problem.tsx:5:8');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('<script>unsafe()');
    expect(html).toContain('Inspect file');
    expect(html).not.toContain('<button type="button">missing/generated.ts');
  });

  it('explains overlapping partial/analyzed counts and keeps unsupported representation truthful even with zero issues', () => {
    const html = render(snapshot());
    expect(html).toContain('<strong>1</strong> full');
    expect(html).toContain('<strong>1</strong> partial');
    expect(html).toContain('<strong>1</strong> unsupported');
    expect(html).toContain('3 discovered');
    expect(html).toContain('Partial files count toward analyzed');
    expect(html).toContain('Unsupported files remain represented without dependency analysis');
    expect(html).toContain('No analysis issues in this revision.');
    expect(html).not.toContain('fully analyzed repository');
  });

  it('distinguishes missing revision analysis from an empty issue list', () => {
    const html = render(null);
    expect(html).toContain('Analysis unavailable for this revision.');
    expect(html).not.toContain('No analysis issues');
    expect(html).not.toContain('0 of 0 issues');
  });

  it('uses the explicit target side instead of a provided union or live snapshot', () => {
    const live = snapshot([{ file_path: node.relative_path, issue_kind: 'LiveOnly', message: 'Never show this as branch target' }]);
    const target = snapshot([{ file_path: node.relative_path, issue_kind: 'ParseError', message: 'Pinned target issue' }]);
    const html = renderToStaticMarkup(<AnalysisPage snapshot={live} contextLabel="Live" onClose={() => {}} onInspect={() => {}}
      sides={{ base: null, target, baseLabel: 'Base empty tree', targetLabel: 'Target immutable abc123' }} />);
    expect(html).toContain('Target immutable abc123');
    expect(html).toContain('Parse Error');
    expect(html).not.toContain('Never show this as branch target');
    expect(html).not.toContain('Live Only');
  });

  it('bounds initial issue rendering while retaining the true total and pagination action', () => {
    const issues = Array.from({ length: 123 }, (_, index) => ({ file_path: node.relative_path, issue_kind: 'ParseError', message: `Recovery ${index}`, line: index + 1 }));
    const html = render(snapshot(issues));
    expect(html).toContain('123 of 123 issues');
    expect(html).toContain('Show next 100 issues');
    expect((html.match(/class="analysis-issue-row/g) ?? []).length).toBe(100);
    expect(html).not.toContain('Recovery 122');
  });
});

describe('Workspace preference migration and storage failure', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('preserves explicit false preferences and ignores malformed fields and unrelated security-looking keys', () => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ showAnalysisIndicators: false, showGraphTips: 'false', showLiveNotices: false, showChatSuggestions: false, aiEnabled: true, consent: true }) });
    expect(readWorkspacePreferences()).toEqual({ showAnalysisIndicators: false, showGraphTips: true, showLiveNotices: false, disableTransitionalAnimations: false, showChatSuggestions: false });
  });

  it('survives unavailable or corrupt storage without blocking the workspace', () => {
    vi.stubGlobal('localStorage', { getItem: () => '{corrupt', setItem: () => { throw new Error('Storage unavailable'); } });
    expect(readWorkspacePreferences()).toEqual({ showAnalysisIndicators: true, showGraphTips: true, showLiveNotices: true, disableTransitionalAnimations: false, showChatSuggestions: true });
    expect(() => writeWorkspacePreferences({ showAnalysisIndicators: false, showGraphTips: false, showLiveNotices: false, disableTransitionalAnimations: false, showChatSuggestions: false })).not.toThrow();
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('Denied'); } });
    expect(readWorkspacePreferences().showGraphTips).toBe(true);
  });
});
