import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, Code2, FileWarning, Search } from 'lucide-react';
import { AnalysisIssue, FileNode, GraphSnapshot } from '../types/graph';
import { AiContextSelector } from '../types/ai';
import { AiTaskPanel } from './AiTaskPanel';
import { api } from '../transport/api';
import { computeDisambiguatedLabels } from '../utils/pathDisambiguation';

export interface AnalysisAiReady {
  enabled: boolean;
  configured: boolean;
  sendOnRequestedAction?: boolean;
  autoSummariesEnabled?: boolean;
  autoSummaryApprovedForRepo?: boolean;
  autoSummaryGeneration?: number;
  repoId?: string;
}

interface Props {
  snapshot: GraphSnapshot | null;
  contextLabel: string;
  aiContext?: AiContextSelector | null;
  onClose: () => void;
  onInspect: (node: FileNode) => void;
  sides?: {
    base: GraphSnapshot | null;
    target: GraphSnapshot;
    baseLabel: string;
    targetLabel: string;
    baseCommit?: string | null;
    targetCommit?: string;
  };
  onInspectSide?: (node: FileNode, side: 'base' | 'target') => void;
  aiReady?: AnalysisAiReady | null;
  onOpenAiSettings?: () => void;
}

const humanize = (value: string) =>
  value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');

function issueKindLabel(kind: string): string {
  const norm = kind.replace(/_/g, '').toLowerCase();
  if (norm === 'syntaxwarning') return 'Parser warning';
  if (norm === 'parsefailure') return 'Parse failure';
  if (norm === 'unresolvedimport') return 'Unresolved import';
  return humanize(kind);
}

function deterministicExplanation(issue: AnalysisIssue): {
  whatHappened: string;
  mapImpact: string;
  checks: string;
} {
  const norm = issue.issue_kind.replace(/_/g, '').toLowerCase();
  if (norm === 'syntaxwarning') {
    return {
      whatHappened: `Tree-sitter parser recovered over the reported span (${issue.message}). This can reflect valid language syntax beyond the parser grammar or an actual syntax error.`,
      mapImpact:
        'Extracted imports and symbols from this file may be incomplete; the file remains represented in the map.',
      checks:
        'Inspect the local source around the reported line and verify with your project typechecker/compiler.',
    };
  }
  if (norm === 'unresolvedimport') {
    return {
      whatHappened: `Static dependency resolution could not match an internal import target (${issue.message}).`,
      mapImpact:
        'An outgoing dependency edge from this file may be missing in the map.',
      checks:
        'Check relative path spelling, tsconfig/workspace aliases, or whether the target file is excluded.',
    };
  }
  if (norm === 'parsefailure') {
    return {
      whatHappened: `Parser could not build an AST for this file (${issue.message}).`,
      mapImpact:
        'No internal dependencies or symbols were extracted from this file.',
      checks:
        'Check file encoding, syntax validity, or whether the file extension matches its contents.',
    };
  }
  return {
    whatHappened: issue.message,
    mapImpact: 'Static dependency extraction for this file may be partial.',
    checks: 'Inspect the file at the reported location.',
  };
}

interface IndexedIssue {
  key: string;
  issue: AnalysisIssue;
  shortLabel: string;
}

export function AnalysisPage({
  snapshot,
  contextLabel,
  aiContext = null,
  onClose,
  onInspect,
  sides,
  onInspectSide,
  aiReady = null,
  onOpenAiSettings,
}: Props) {
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');
  const [side, setSide] = useState<'base' | 'target'>('target');
  const [limit, setLimit] = useState(100);
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const [excerptsByKey, setExcerptsByKey] = useState<
    Record<string, { loading?: boolean; error?: string; lines?: Array<{ no: number; text: string }> }>
  >({});
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const current = sides ? sides[side] : snapshot;
  const activeCommit = sides
    ? side === 'base'
      ? sides.baseCommit ?? null
      : sides.targetCommit ?? null
    : aiContext?.kind === 'committed'
      ? aiContext.commit_id
      : null;

  const effectiveAiContext: AiContextSelector | null = useMemo(() => {
    if (sides) {
      if (side === 'base') {
        return sides.baseCommit ? { kind: 'committed', commit_id: sides.baseCommit } : null;
      }
      return sides.targetCommit ? { kind: 'committed', commit_id: sides.targetCommit } : null;
    }
    if (aiContext) return aiContext;
    if (current) {
      return { kind: 'working_tree', published_revision: current.revision };
    }
    return null;
  }, [sides, side, aiContext, current]);

  const contextScopeKey = useMemo(() => {
    if (effectiveAiContext?.kind === 'committed') {
      return `commit:${effectiveAiContext.commit_id}`;
    }
    if (effectiveAiContext?.kind === 'working_tree') {
      return `wt:${effectiveAiContext.published_revision}`;
    }
    return `snap:${current?.revision ?? 0}:${side}`;
  }, [effectiveAiContext, current?.revision, side]);

  // Reset per-context UI expansions and excerpts when switching revision or side
  useEffect(() => {
    setExpandedKeys({});
    setExcerptsByKey({});
  }, [contextScopeKey]);

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT')
      ) {
        return;
      }
      if (document.querySelector('.ai-preview-box')) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [onClose]);

  const nodeByPath = useMemo(() => {
    const map = new Map<string, FileNode>();
    if (!current) return map;
    for (const n of current.nodes) {
      map.set(n.relative_path, n);
      map.set(n.id, n);
    }
    return map;
  }, [current]);

  const issues = current?.issues ?? [];

  const indexedIssues: IndexedIssue[] = useMemo(() => {
    const pseudoNodes = issues.map((iss, idx) => ({
      id: `${idx}:${iss.file_path}`,
      relative_path: iss.file_path,
      filename: iss.file_path.split('/').pop() ?? iss.file_path,
    }));
    const shortLabels = computeDisambiguatedLabels(pseudoNodes);
    const occCounts = new Map<string, number>();

    return issues.map((issue, idx) => {
      const baseKey = `${contextScopeKey}::${issue.file_path}::${issue.issue_kind}::${issue.line ?? 0}::${issue.column ?? 0}`;
      const occ = occCounts.get(baseKey) ?? 0;
      occCounts.set(baseKey, occ + 1);
      return {
        key: `${baseKey}::${occ}`,
        issue,
        shortLabel: shortLabels.get(`${idx}:${issue.file_path}`) ?? issue.file_path,
      };
    });
  }, [issues, contextScopeKey]);

  const categories = useMemo(
    () => [...new Set(issues.map((issue) => issue.issue_kind))].sort(),
    [issues]
  );
  const effectiveCategory = categories.includes(category) ? category : 'all';

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return indexedIssues
      .filter(
        ({ issue }) =>
          (effectiveCategory === 'all' || issue.issue_kind === effectiveCategory) &&
          (!q ||
            `${issue.file_path} ${issue.message} ${issue.issue_kind}`
              .toLowerCase()
              .includes(q))
      )
      .sort(
        (a, b) =>
          a.issue.file_path.localeCompare(b.issue.file_path) ||
          (a.issue.line ?? 0) - (b.issue.line ?? 0) ||
          a.key.localeCompare(b.key)
      );
  }, [indexedIssues, effectiveCategory, query]);

  const summary = current?.insights?.diagnostics_summary;

  const loadLocalExcerpt = async (entry: IndexedIssue) => {
    const { key, issue } = entry;
    setExcerptsByKey((prev) => ({ ...prev, [key]: { loading: true } }));
    try {
      const resp = await api.getSource(issue.file_path, undefined, activeCommit);
      const allLines = resp.content.split(/\r?\n/);
      const targetLine = Math.max(1, issue.line ?? 1);
      const startIdx = Math.max(0, targetLine - 7);
      const endIdx = Math.min(allLines.length, targetLine + 6);
      const lines = allLines.slice(startIdx, endIdx).map((text, i) => ({
        no: startIdx + i + 1,
        text,
      }));
      setExcerptsByKey((prev) => ({ ...prev, [key]: { lines } }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load source excerpt.';
      setExcerptsByKey((prev) => ({ ...prev, [key]: { error: msg } }));
    }
  };

  const discovered = summary?.total_discovered ?? 0;
  const fullCount = summary?.total_fully_analyzed ?? 0;
  const partialCount = summary?.total_partially_analyzed ?? 0;
  const unsupportedCount = summary?.total_unsupported ?? 0;
  const failedCount = summary?.total_failed ?? 0;

  return (
    <section className="workspace-page analysis-page" aria-label="Analysis">
      <header className="workspace-page-header">
        <div>
          <h1 ref={heading} tabIndex={-1}>
            <FileWarning size={20} /> Analysis
          </h1>
          <p className="analysis-subheading">
            Map coverage and diagnostic investigation for{' '}
            {sides ? sides[side === 'base' ? 'baseLabel' : 'targetLabel'] : contextLabel}.
          </p>
        </div>
        <button type="button" className="workspace-button" onClick={onClose}>
          <ArrowLeft size={14} /> Back to workspace
        </button>
      </header>

      <div className="analysis-scroll">
        {sides && (
          <div className="direction-toggle-group" aria-label="Analysis revision">
            <button
              type="button"
              aria-pressed={side === 'base'}
              onClick={() => setSide('base')}
            >
              Base
            </button>
            <button
              type="button"
              aria-pressed={side === 'target'}
              onClick={() => setSide('target')}
            >
              Target
            </button>
          </div>
        )}

        {!current ? (
          <p role="status">Analysis unavailable for this revision.</p>
        ) : (
          <>
            {summary && (
              <div className="analysis-coverage-compact">
                <div className="analysis-coverage-row">
                  <span className="analysis-cov-stat">
                    <strong>{fullCount}</strong> full
                  </span>
                  <span className="analysis-cov-stat">
                    <strong>{partialCount}</strong> partial
                  </span>
                  <span className="analysis-cov-stat">
                    <strong>{unsupportedCount}</strong> unsupported
                  </span>
                  <span className="analysis-cov-stat">
                    <strong>{failedCount}</strong> failed
                  </span>
                  {summary.total_unresolved_imports > 0 && (
                    <span className="analysis-cov-stat">
                      <strong>{summary.total_unresolved_imports}</strong> unresolved
                    </span>
                  )}
                  <span className="analysis-cov-total mono">
                    {discovered} discovered
                  </span>
                </div>
                {discovered > 0 && (
                  <div className="analysis-cov-bar" aria-hidden="true">
                    <span
                      className="analysis-cov-seg full"
                      style={{ width: `${(fullCount / discovered) * 100}%` }}
                    />
                    <span
                      className="analysis-cov-seg partial"
                      style={{ width: `${(partialCount / discovered) * 100}%` }}
                    />
                    <span
                      className="analysis-cov-seg unsupported"
                      style={{ width: `${(unsupportedCount / discovered) * 100}%` }}
                    />
                    <span
                      className="analysis-cov-seg failed"
                      style={{ width: `${(failedCount / discovered) * 100}%` }}
                    />
                  </div>
                )}
                <details className="analysis-what-analyzed">
                  <summary>What is analyzed?</summary>
                  <p className="analysis-coverage">
                    Partial files count toward analyzed ({summary.total_analyzed}). Unsupported
                    files remain represented without dependency analysis. PreBase maps static
                    internal imports; external packages, standard libraries, and dynamic runtime
                    reflection are outside this graph.
                  </p>
                </details>
              </div>
            )}

            {issues.length > 0 && (
              <div className="analysis-filters">
                <label>
                  <Search size={14} />
                  <input
                    type="search"
                    placeholder="Filter paths or messages…"
                    aria-label="Search analysis issues"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setLimit(100);
                    }}
                  />
                </label>
                <select
                  aria-label="Issue category"
                  value={categories.includes(category) ? category : 'all'}
                  onChange={(e) => {
                    setCategory(e.target.value);
                    setLimit(100);
                  }}
                >
                  <option value="all">All issues ({issues.length})</option>
                  {categories.map((kind) => (
                    <option key={kind} value={kind}>
                      {issueKindLabel(kind)} (
                      {issues.filter((issue) => issue.issue_kind === kind).length})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <p className="analysis-count" role="status">
              {filtered.length} of {issues.length} issues
            </p>

            {filtered.length === 0 && (
              <p className="workspace-empty">
                {issues.length === 0
                  ? 'No analysis issues in this revision.'
                  : 'No matching issues.'}
              </p>
            )}

            <ul className="analysis-issues">
              {filtered.slice(0, limit).map((entry) => {
                const { key, issue, shortLabel } = entry;
                const node = nodeByPath.get(issue.file_path);
                const isExpanded = Boolean(expandedKeys[key]);
                const det = deterministicExplanation(issue);
                const excerpt = excerptsByKey[key];
                const locSuffix = issue.line
                  ? `:${issue.line}${issue.column ? `:${issue.column}` : ''}`
                  : '';

                return (
                  <li key={key} className={`analysis-issue-row ${isExpanded ? 'expanded' : ''}`}>
                    <div className="analysis-issue-header-row">
                      <button
                        type="button"
                        className="analysis-issue-toggle"
                        aria-expanded={isExpanded}
                        aria-controls={`issue-detail-${key}`}
                        onClick={() =>
                          setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }))
                        }
                      >
                        {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span className="analysis-issue-kind">{issueKindLabel(issue.issue_kind)}</span>
                        <span className="analysis-issue-loc mono">
                          {shortLabel}
                          {locSuffix}
                        </span>
                      </button>
                      {node && (
                        <button
                          type="button"
                          className="analysis-inspect-btn"
                          onClick={() =>
                            sides && onInspectSide ? onInspectSide(node, side) : onInspect(node)
                          }
                        >
                          Inspect file
                        </button>
                      )}
                    </div>

                    {isExpanded && (
                      <div id={`issue-detail-${key}`} className="analysis-issue-detail">
                        <div className="analysis-detail-grid">
                          <div>
                            <strong>What happened:</strong> {det.whatHappened}
                          </div>
                          <div>
                            <strong>Map impact:</strong> {det.mapImpact}
                          </div>
                          <div>
                            <strong>Location:</strong>{' '}
                            <code className="mono">
                              {issue.file_path}
                              {locSuffix}
                            </code>
                          </div>
                          <div>
                            <strong>Suggested check:</strong> {det.checks}
                          </div>
                        </div>

                        {!node && (
                          <small className="analysis-unavailable-note">
                            File unavailable in this analyzed revision.
                          </small>
                        )}

                        {node && (
                          <div className="analysis-detail-actions">
                            {!excerpt?.lines && (
                              <button
                                type="button"
                                className="workspace-button"
                                disabled={Boolean(excerpt?.loading)}
                                onClick={() => void loadLocalExcerpt(entry)}
                              >
                                <Code2 size={13} />{' '}
                                {excerpt?.loading
                                  ? 'Loading source…'
                                  : 'Show local source excerpt'}
                              </button>
                            )}
                          </div>
                        )}

                        {excerpt?.error && (
                          <p className="ai-warn-note" role="status">
                            {excerpt.error}
                          </p>
                        )}

                        {excerpt?.lines && (
                          <pre className="analysis-source-excerpt mono">
                            {excerpt.lines.map((ln) => (
                              <div
                                key={ln.no}
                                className={`analysis-excerpt-line ${
                                  issue.line === ln.no ? 'target' : ''
                                }`}
                              >
                                <span className="analysis-excerpt-ln">{ln.no}</span>
                                <span>{ln.text}</span>
                              </div>
                            ))}
                          </pre>
                        )}

                        {effectiveAiContext && aiReady && onOpenAiSettings && (
                          <div className="analysis-ai-advice-wrap">
                            <AiTaskPanel
                              taskKey={`analysis-issue:${key}`}
                              buttonLabel="Suggest fixes with AI"
                              prepareArgs={{
                                task_kind: 'analysis_issue_advice',
                                context: effectiveAiContext,
                                issue: {
                                  file_path: issue.file_path,
                                  issue_kind: issue.issue_kind,
                                  line: issue.line ?? null,
                                  column: issue.column ?? null,
                                  message: issue.message,
                                },
                              }}
                              aiReady={aiReady}
                              onOpenAiSettings={onOpenAiSettings}
                              autoEligible={false}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>

            {filtered.length > limit && (
              <button
                className="workspace-button"
                type="button"
                onClick={() => setLimit(limit + 100)}
              >
                Show next 100 issues
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
