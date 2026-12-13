import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Calendar, ChevronDown, ChevronUp, Loader2, Search, X } from 'lucide-react';
import { api } from '../transport/api';
import {
  HistorySearchDateField,
  HistorySearchItem,
  HistorySearchResult,
  HistorySearchSort,
} from '../types/temporal';

type DatePreset = 'any' | '7d' | '30d' | 'custom';

interface HistorySearchBarProps {
  anchorCommit: string | null;
  fileFilter: string | null;
  disabled?: boolean;
  hasCommits: boolean;
  onSelectAndRevealCommit: (item: HistorySearchItem) => void;
  onSetComparisonBase: (hash: string) => void;
  onSetComparisonTarget: (hash: string) => void;
}

function formatDateLabel(unixSec: number): string {
  if (!unixSec) return '';
  const d = new Date(unixSec * 1000);
  return d.toISOString().slice(0, 10);
}

function parseDateInputStartUtc(dateStr: string): number | null {
  if (!dateStr) return null;
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function parseDateInputEndExclusiveUtc(dateStr: string): number | null {
  if (!dateStr) return null;
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000) + 86400;
}

export const HistorySearchBar: React.FC<HistorySearchBarProps> = ({
  anchorCommit,
  fileFilter,
  disabled = false,
  hasCommits,
  onSelectAndRevealCommit,
  onSetComparisonBase,
  onSetComparisonTarget,
}) => {
  const [query, setQuery] = useState('');
  const [datePreset, setDatePreset] = useState<DatePreset>('any');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [dateField, setDateField] = useState<HistorySearchDateField>('committer');
  const [sort, setSort] = useState<HistorySearchSort>('newest');
  const [maxScan, setMaxScan] = useState(5000);

  const [resultsOpen, setResultsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HistorySearchResult | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const genRef = useRef(0);

  const hasActiveCriteria = useMemo(() => {
    return (
      query.trim().length > 0 ||
      datePreset !== 'any' ||
      sort !== 'newest'
    );
  }, [query, datePreset, sort]);

  const dateBounds = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    if (datePreset === '7d') {
      return { from: nowSec - 7 * 86400, to: null };
    }
    if (datePreset === '30d') {
      return { from: nowSec - 30 * 86400, to: null };
    }
    if (datePreset === 'custom') {
      return {
        from: parseDateInputStartUtc(customFrom),
        to: parseDateInputEndExclusiveUtc(customTo),
      };
    }
    return { from: null, to: null };
  }, [datePreset, customFrom, customTo]);

  const executeSearch = useCallback(
    async (cursor?: string | null, append = false, scanBudget = maxScan) => {
      if (!hasCommits || disabled) return;
      if (datePreset === 'custom' && dateBounds.from !== null && dateBounds.to !== null && dateBounds.from >= dateBounds.to) {
        setError('Invalid date range: start date must be on or before end date.');
        setResult(null);
        setResultsOpen(true);
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const gen = ++genRef.current;

      setLoading(true);
      setError(null);
      setResultsOpen(true);

      try {
        const res = await api.searchHistory(
          {
            rev: anchorCommit,
            file: fileFilter,
            q: query,
            date_field: dateField,
            from: dateBounds.from,
            to: dateBounds.to,
            sort,
            limit: 50,
            max_scan: scanBudget,
            cursor: cursor ?? undefined,
          },
          controller.signal
        );
        if (gen !== genRef.current) return;
        setResult((prev) =>
          append && prev
            ? {
                ...res,
                items: [...prev.items, ...res.items],
              }
            : res
        );
        if (!append) {
          setActiveIndex(0);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || gen !== genRef.current) return;
        setError(err?.message || 'History search failed');
      } finally {
        if (gen === genRef.current) {
          setLoading(false);
        }
      }
    },
    [
      hasCommits,
      disabled,
      datePreset,
      dateBounds.from,
      dateBounds.to,
      anchorCommit,
      fileFilter,
      query,
      dateField,
      sort,
      maxScan,
    ]
  );

  // Debounced search when criteria change
  useEffect(() => {
    if (!hasActiveCriteria) {
      abortRef.current?.abort();
      setResult(null);
      setError(null);
      setLoading(false);
      setResultsOpen(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void executeSearch(null, false, maxScan);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [hasActiveCriteria, executeSearch, maxScan]);

  // Scoped keyboard shortcut: '/' or Cmd/Ctrl+F when History is mounted and focus is not in an input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isInput) return;

      if (e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f')) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleClear = () => {
    setQuery('');
    setDatePreset('any');
    setCustomFrom('');
    setCustomTo('');
    setSort('newest');
    setResultsOpen(false);
    setResult(null);
    setError(null);
    inputRef.current?.focus();
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (resultsOpen) {
        setResultsOpen(false);
      } else if (hasActiveCriteria) {
        handleClear();
      } else {
        inputRef.current?.blur();
      }
      return;
    }
    if (!result || result.items.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setResultsOpen(true);
      setActiveIndex((idx) => Math.min(result.items.length - 1, idx + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((idx) => Math.max(0, idx - 1));
    } else if (e.key === 'Enter' && resultsOpen) {
      e.preventDefault();
      const item = result.items[activeIndex];
      if (item) {
        onSelectAndRevealCommit(item);
      }
    }
  };

  const matchCountLabel = useMemo(() => {
    if (!result) return '';
    if (result.total_matches !== null) {
      return `${result.total_matches} match${result.total_matches === 1 ? '' : 'es'} · scanned ${result.scanned_count}`;
    }
    return `${result.items.length}+ matches · scanned ${result.scanned_count} (partial)`;
  }, [result]);

  return (
    <div className="history-search-shell" role="search" aria-label="Search commit history">
      <div className="history-search-row">
        <div className="history-search-input-wrap">
          <Search size={14} className="history-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            className="history-search-input"
            aria-label="Search commit history by message, body, or commit ID"
            placeholder="Search commit message, body, or SHA… (/)"
            value={query}
            disabled={!hasCommits || disabled}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            onFocus={() => {
              if (hasActiveCriteria && result) setResultsOpen(true);
            }}
          />
          {loading && <Loader2 size={13} className="spinner history-search-spinner" aria-hidden="true" />}
          {hasActiveCriteria && (
            <button
              type="button"
              className="history-search-clear-btn"
              onClick={handleClear}
              aria-label="Clear history search"
              title="Clear history search"
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="history-search-filters">
          <label className="history-search-select-wrap">
            <Calendar size={12} aria-hidden="true" />
            <span className="sr-only">Date range</span>
            <select
              className="history-search-select"
              aria-label="Date range"
              value={datePreset}
              disabled={!hasCommits || disabled}
              onChange={(e) => setDatePreset(e.target.value as DatePreset)}
            >
              <option value="any">Any date</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
              <option value="custom">Custom dates</option>
            </select>
          </label>

          <select
            className="history-search-select"
            aria-label="Date field"
            value={dateField}
            disabled={!hasCommits || disabled}
            onChange={(e) => setDateField(e.target.value as HistorySearchDateField)}
          >
            <option value="committer">Committer date</option>
            <option value="author">Author date</option>
          </select>

          <select
            className="history-search-select"
            aria-label="Sort commits by date"
            value={sort}
            disabled={!hasCommits || disabled}
            onChange={(e) => setSort(e.target.value as HistorySearchSort)}
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </select>

          {result && (
            <button
              type="button"
              className="history-search-toggle-btn"
              onClick={() => setResultsOpen((v) => !v)}
              aria-expanded={resultsOpen}
              aria-label={resultsOpen ? 'Hide search results' : 'Show search results'}
            >
              <span>{matchCountLabel}</span>
              {resultsOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
        </div>
      </div>

      {datePreset === 'custom' && (
        <div className="history-search-custom-dates">
          <label>
            <span>From (UTC)</span>
            <input
              type="date"
              aria-label="From date (UTC)"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
            />
          </label>
          <label>
            <span>To (UTC)</span>
            <input
              type="date"
              aria-label="To date (UTC)"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
            />
          </label>
        </div>
      )}

      {resultsOpen && (
        <div className="history-search-results-panel" role="region" aria-label="History search results">
          <div className="history-search-results-header">
            <span className="history-search-scope-note" role="status" aria-live="polite">
              {loading
                ? 'Searching commit history…'
                : error
                  ? error
                  : result
                    ? result.truncated_by_scan_limit
                      ? `Search scanned ${result.scanned_count} commits; more history may contain matches.`
                      : `${result.total_matches ?? result.items.length} match${(result.total_matches ?? result.items.length) === 1 ? '' : 'es'} across ${result.scanned_count} scoped commits`
                    : ''}
              {result?.ambiguous_sha_prefix ? ' · Multiple commits match SHA prefix' : ''}
            </span>
            <div className="history-search-results-actions">
              {result?.truncated_by_scan_limit && maxScan < 10000 && (
                <button
                  type="button"
                  className="history-search-mini-btn"
                  onClick={() => {
                    const next = Math.min(10000, maxScan + 5000);
                    setMaxScan(next);
                    void executeSearch(null, false, next);
                  }}
                >
                  Deepen scan
                </button>
              )}
              <button
                type="button"
                className="history-search-mini-btn"
                onClick={() => setResultsOpen(false)}
              >
                Return to timeline
              </button>
            </div>
          </div>

          {!error && result && result.items.length === 0 && !loading && (
            <div className="history-search-empty">
              No commits matched in the scanned history.
            </div>
          )}

          {!error && result && result.items.length > 0 && (
            <ul className="history-search-results-list" role="listbox" aria-label="Matching commits">
              {result.items.map((item, idx) => {
                const ts =
                  dateField === 'author' ? item.author_timestamp : item.committer_timestamp;
                const isActive = idx === activeIndex;
                return (
                  <li
                    key={item.hash}
                    role="option"
                    aria-selected={isActive}
                    className={`history-search-result-row ${isActive ? 'active' : ''}`}
                  >
                    <button
                      type="button"
                      className="history-search-result-main"
                      onClick={() => {
                        setActiveIndex(idx);
                        onSelectAndRevealCommit(item);
                      }}
                    >
                      <span className="history-search-sha mono">{item.short_hash}</span>
                      <span className="history-search-subject">{item.subject}</span>
                      <span className="history-search-meta">
                        <span>{formatDateLabel(ts)}</span>
                        <span className="history-search-kind">{item.match_kind}</span>
                      </span>
                      {item.match_snippet && (
                        <span className="history-search-snippet">{item.match_snippet}</span>
                      )}
                    </button>
                    <div className="history-search-row-actions">
                      <button
                        type="button"
                        className="history-search-pair-btn"
                        title={`Set ${item.short_hash} as Base A`}
                        onClick={() => onSetComparisonBase(item.hash)}
                      >
                        Base A
                      </button>
                      <button
                        type="button"
                        className="history-search-pair-btn"
                        title={`Set ${item.short_hash} as Target B`}
                        onClick={() => onSetComparisonTarget(item.hash)}
                      >
                        Target B
                      </button>
                    </div>
                  </li>
                );
              })}
              {result.has_more && result.next_cursor && (
                <li className="history-search-load-more-row">
                  <button
                    type="button"
                    className="history-search-mini-btn"
                    disabled={loading}
                    onClick={() => void executeSearch(result.next_cursor, true, maxScan)}
                  >
                    Load more matches
                  </button>
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
