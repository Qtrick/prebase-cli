import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, FileWarning, Search } from 'lucide-react';
import { FileNode, GraphSnapshot } from '../types/graph';
interface Props {
  snapshot: GraphSnapshot | null;
  contextLabel: string;
  onClose: () => void;
  onInspect: (node: FileNode) => void;
  sides?: { base: GraphSnapshot | null; target: GraphSnapshot; baseLabel: string; targetLabel: string };
  onInspectSide?: (node: FileNode, side: 'base' | 'target') => void;
}
const humanize = (value: string) => value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
export function AnalysisPage({ snapshot, contextLabel, onClose, onInspect, sides, onInspectSide }: Props) {
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');
  const [side, setSide] = useState<'base' | 'target'>('target');
  const [limit, setLimit] = useState(100);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => { const close = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }; window.addEventListener('keydown', close); return () => window.removeEventListener('keydown', close); }, [onClose]);
  const current = sides ? sides[side] : snapshot;
  const issues = current?.issues ?? [];
  const categories = [...new Set(issues.map(issue => issue.issue_kind))].sort();
  const effectiveCategory = categories.includes(category) ? category : 'all';
  const filtered = useMemo(() => issues.filter(issue => (effectiveCategory === 'all' || issue.issue_kind === effectiveCategory) && `${issue.file_path} ${issue.message} ${issue.issue_kind}`.toLowerCase().includes(query.toLowerCase())).sort((a, b) => a.file_path.localeCompare(b.file_path) || (a.line ?? 0) - (b.line ?? 0)), [issues, effectiveCategory, query]);
  const summary = current?.insights?.diagnostics_summary;
  return <section className="workspace-page analysis-page" aria-label="Analysis">
    <header className="workspace-page-header"><div><h1 ref={heading} tabIndex={-1}><FileWarning size={20} /> Analysis</h1><p className="analysis-subheading">Coverage and issues in PreBase&apos;s static dependency analysis.</p><p>{sides ? sides[side === 'base' ? 'baseLabel' : 'targetLabel'] : contextLabel}</p></div><button type="button" className="workspace-button" onClick={onClose}><ArrowLeft size={14} /> Back to workspace</button></header>
    <div className="analysis-scroll">
      {sides && <div className="direction-toggle-group" aria-label="Analysis revision"><button type="button" aria-pressed={side === 'base'} onClick={() => setSide('base')}>Base</button><button type="button" aria-pressed={side === 'target'} onClick={() => setSide('target')}>Target</button></div>}
      {!current ? <p role="status">Analysis unavailable for this revision.</p> : <>
        {summary && <dl className="analysis-metrics">{[['Discovered', summary.total_discovered], ['Analyzed', summary.total_analyzed], ['Fully analyzed', summary.total_fully_analyzed ?? 'Unavailable'], ['Partial', summary.total_partially_analyzed], ['Unsupported', summary.total_unsupported], ['Failed', summary.total_failed], ['Unresolved imports', summary.total_unresolved_imports]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
        <p className="analysis-coverage">Partial files count toward analyzed. Unsupported files remain represented without dependency analysis. PreBase maps static internal imports; external packages, standard libraries and dynamic runtime reflection are outside this graph.</p>
        {issues.length > 0 && <div className="analysis-filters"><label><Search size={14} /><input type="search" placeholder="Filter paths or messages…" aria-label="Search analysis issues" value={query} onChange={e => { setQuery(e.target.value); setLimit(100); }} /></label><select aria-label="Issue category" value={categories.includes(category) ? category : 'all'} onChange={e => { setCategory(e.target.value); setLimit(100); }}><option value="all">All issues ({issues.length})</option>{categories.map(kind => <option key={kind} value={kind}>{humanize(kind)} ({issues.filter(issue => issue.issue_kind === kind).length})</option>)}</select></div>}
        <p className="analysis-count" role="status">{filtered.length} of {issues.length} issues</p>
        {filtered.length === 0 && <p className="workspace-empty">{issues.length === 0 ? 'No analysis issues in this revision.' : 'No matching issues.'}</p>}
        <ul className="analysis-issues">{filtered.slice(0, limit).map((issue, index) => { const node = current.nodes.find(n => n.relative_path === issue.file_path || n.id === issue.file_path); return <li key={`${issue.file_path}:${issue.issue_kind}:${issue.line}:${index}`}><div className="analysis-issue-title"><span>{humanize(issue.issue_kind)}</span>{node ? <button type="button" onClick={() => sides && onInspectSide ? onInspectSide(node, side) : onInspect(node)}>{issue.file_path}{issue.line ? `:${issue.line}${issue.column ? `:${issue.column}` : ''}` : ''}</button> : <code>{issue.file_path}</code>}</div><p>{issue.message}</p>{!node && <small>File unavailable in this analyzed revision.</small>}</li>; })}</ul>
        {filtered.length > limit && <button className="workspace-button" type="button" onClick={() => setLimit(limit + 100)}>Show next 100 issues</button>}
      </>}
    </div>
  </section>;
}
