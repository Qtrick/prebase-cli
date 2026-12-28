import {
  ArchitecturalInsights,
  DependencyPathResult,
  FileImpactAnalysis,
  FileInspection,
  FileNode,
  GraphSnapshot,
  HistoricalAssociationResponse,
  PathDirection,
  RelatedChecksResponse,
  RelationshipScope,
  RepositoryInfo,
  DependencyEdge,
  WatcherHealth,
} from '../types/graph';
import {
  BranchCatalog,
  BranchComparisonResult,
  CommitComparisonResult,
  CommitDetails,
  CompareHistoryGraphResult,
  ComparePatchMatchesResult,
  ComparisonMembershipResult,
  ComparisonMode,
  FileDiffPatch,
  FileHistoryResult,
  GitStatus,
  HistoryPage,
  ResolvedRevision,
  ServerEvent,
} from '../types/temporal';
import {
  AiApiError,
  AiContextSelector,
  AiErrorEnvelope,
  AiRequestResult,
  AiSettingsResponse,
  AiTaskKind,
  AreaScopeInput,
  CredentialPersistenceMode,
  DiagnosticMode,
  PreparedRequestPreview,
} from '../types/ai';
import { validateAiResult } from './aiResponse';
import { createNetworkSnapshotCoordinator } from './networkSnapshotCoordinator';
import {
  dispatchWorkspaceNavigate,
  getWorkspaceClientId,
} from './workspaceNavigation';

export interface SessionInitResult {
  success: boolean;
  hadBootstrapToken: boolean;
  error?: string;
  isAuthError?: boolean;
}

let inFlightSessionInit: Promise<SessionInitResult> | null = null;

function scrubAuthParamFromUrl(paramName: string) {
  if (typeof window === 'undefined') return;
  const currentParams = new URLSearchParams(window.location.search);
  if (currentParams.has(paramName)) {
    currentParams.delete(paramName);
    const newSearch = currentParams.toString();
    const cleanUrl =
      window.location.pathname + (newSearch ? `?${newSearch}` : '') + window.location.hash;
    window.history.replaceState(window.history.state, '', cleanUrl);
  }
}

export async function initSession(): Promise<SessionInitResult> {
  if (inFlightSessionInit) {
    return inFlightSessionInit;
  }

  const promise = (async () => {
    const urlParams = new URLSearchParams(window.location.search);
    const bootstrapToken = urlParams.get('bootstrap');
    const tokenFromUrl = urlParams.get('token');

    // Purge legacy query token from URL without storing in browser storage
    if (tokenFromUrl) {
      scrubAuthParamFromUrl('token');
    }

    if (!bootstrapToken) {
      // Direct visit without bootstrap token in URL:
      // Truthfully verify if the browser possesses a valid ambient session cookie
      try {
        const response = await fetch('/api/v1/auth/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({}),
        });

        if (response.ok) {
          const data = await response.json();
          if (data.authenticated) {
            return { success: true, hadBootstrapToken: false };
          }
        }

        const isAuth = response.status === 401 || response.status === 403;
        return {
          success: false,
          hadBootstrapToken: false,
          isAuthError: isAuth,
          error: isAuth
            ? 'Authentication required: please launch PreBase from your terminal and open the authenticated link.'
            : `Local server error (${response.status}): PreBase encountered a server error.`,
        };
      } catch (networkErr: unknown) {
        const msg = networkErr instanceof Error ? networkErr.message : String(networkErr);
        return {
          success: false,
          hadBootstrapToken: false,
          isAuthError: false,
          error: `Network failure connecting to local server: ${msg}`,
        };
      }
    }

    try {
      const response = await fetch('/api/v1/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ bootstrap_token: bootstrapToken }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        const isAuthError = response.status === 401 || response.status === 400 || response.status === 403;

        // Single-use token was consumed or is invalid: clean from URL to avoid repeated failed exchanges.
        // On 500/503 (transient server errors), DO NOT purge token from URL so user or reload can retry!
        if (isAuthError) {
          scrubAuthParamFromUrl('bootstrap');
        }

        return {
          success: false,
          hadBootstrapToken: true,
          isAuthError,
          error: isAuthError
            ? `Authentication failed (${response.status}): ${errorText || 'Invalid or expired bootstrap token.'}`
            : `Local server error (${response.status}): ${errorText || 'Server error encountered during authentication.'}`,
        };
      }

      // Success: Token consumed, session cookie established
      scrubAuthParamFromUrl('bootstrap');

      return { success: true, hadBootstrapToken: true };
    } catch (networkErr: unknown) {
      // Transient network failure (e.g. server still starting or disconnected).
      // DO NOT strip bootstrap token from URL! Preserve the credential so reload can retry.
      const msg = networkErr instanceof Error ? networkErr.message : String(networkErr);
      return {
        success: false,
        hadBootstrapToken: true,
        isAuthError: false,
        error: `Network failure connecting to local server: ${msg}`,
      };
    }
  })();

  inFlightSessionInit = promise;
  promise.finally(() => {
    if (inFlightSessionInit === promise) {
      inFlightSessionInit = null;
    }
  });

  return promise;
}

async function request<T>(path: string, signal?: AbortSignal): Promise<T> {
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
  };

  const response = await fetch(path, {
    headers,
    credentials: 'same-origin',
    signal,
  });
  if (!response.ok) {
    const errorText = await response.text();
    if (response.status === 401) {
      throw new Error(`Authentication required (401): Please launch PreBase from your terminal and open the authenticated link.`);
    }
    throw new Error(`API error ${response.status} on ${path}: ${errorText}`);
  }

  return response.json();
}

export const defaultNetworkCoordinator = createNetworkSnapshotCoordinator((signal) =>
  request<GraphSnapshot>('/api/v1/network', signal)
);

export const api = {
  getHealth: (signal?: AbortSignal) =>
    request<{ status: string; version: string }>('/api/v1/health', signal),
  getStatus: (signal?: AbortSignal) =>
    request<{ indexing_status: string; revision: number; watcher_health: WatcherHealth }>('/api/v1/status', signal),
  getRepository: (signal?: AbortSignal) =>
    request<RepositoryInfo>('/api/v1/repository', signal),
  getNetwork: (signal?: AbortSignal, rev?: string | null): Promise<GraphSnapshot> => {
    if (rev) {
      return request<GraphSnapshot>(`/api/v1/network?rev=${encodeURIComponent(rev)}`, signal);
    }
    return defaultNetworkCoordinator.fetchSnapshot(signal);
  },
  getInsights: (signal?: AbortSignal, rev?: string | null) =>
    request<ArchitecturalInsights>(
      rev ? `/api/v1/insights?rev=${encodeURIComponent(rev)}` : '/api/v1/insights',
      signal
    ),
  getImpact: (fileId: string, depth = 5, signal?: AbortSignal, rev?: string | null) => {
    const encoded = fileId.split('/').map(encodeURIComponent).join('/');
    const revPart = rev ? `&rev=${encodeURIComponent(rev)}` : '';
    return request<FileImpactAnalysis>(`/api/v1/impact/${encoded}?depth=${depth}${revPart}`, signal);
  },
  getDependencyPath: (
    source: string,
    target: string,
    direction: PathDirection = 'outgoing',
    includeTypes = true,
    signal?: AbortSignal,
    rev?: string | null,
    scope: RelationshipScope = 'source'
  ) => {
    const params = new URLSearchParams({
      source,
      target,
      direction,
      include_types: String(includeTypes),
    });
    if (rev) params.set('rev', rev);
    if (scope !== 'source') params.set('scope', scope);
    return request<DependencyPathResult>(`/api/v1/dependency-path?${params.toString()}`, signal);
  },
  searchFiles: (query: string, limit = 50, signal?: AbortSignal, rev?: string | null) => {
    const revPart = rev ? `&rev=${encodeURIComponent(rev)}` : '';
    return request<FileNode[]>(
      `/api/v1/files?q=${encodeURIComponent(query)}&limit=${limit}${revPart}`,
      signal
    );
  },
  inspectFile: (fileId: string, signal?: AbortSignal, rev?: string | null) => {
    const revPart = rev ? `?rev=${encodeURIComponent(rev)}` : '';
    return request<FileInspection>(`/api/v1/files/${encodeURIComponent(fileId)}${revPart}`, signal);
  },
  getRelatedChecks: (
    fileId: string,
    depth = 2,
    limit = 25,
    signal?: AbortSignal,
    rev?: string | null
  ) => {
    const encoded = fileId.split('/').map(encodeURIComponent).join('/');
    const revPart = rev ? `&rev=${encodeURIComponent(rev)}` : '';
    return request<RelatedChecksResponse>(
      `/api/v1/checks/${encoded}?depth=${depth}&limit=${limit}${revPart}`,
      signal
    );
  },
  getCochange: (
    params: {
      kind: 'file' | 'area';
      entity?: string | null;
      rev?: string | null;
      commits?: number;
      minSupport?: number;
      limit?: number;
    },
    signal?: AbortSignal
  ) => {
    const q = new URLSearchParams({ kind: params.kind });
    if (params.entity) q.set('entity', params.entity);
    if (params.rev) q.set('rev', params.rev);
    if (params.commits !== undefined) q.set('commits', String(params.commits));
    if (params.minSupport !== undefined) q.set('min_support', String(params.minSupport));
    if (params.limit !== undefined) q.set('limit', String(params.limit));
    return request<HistoricalAssociationResponse>(`/api/v1/cochange?${q.toString()}`, signal);
  },
  inspectEdge: (edgeId: string, signal?: AbortSignal, rev?: string | null) => {
    const revPart = rev ? `?rev=${encodeURIComponent(rev)}` : '';
    return request<DependencyEdge>(`/api/v1/edges/${encodeURIComponent(edgeId)}${revPart}`, signal);
  },
  getSource: (filePath: string, signal?: AbortSignal, rev?: string | null) => {
    const encoded = filePath.split('/').map(encodeURIComponent).join('/');
    const revPart = rev ? `?rev=${encodeURIComponent(rev)}` : '';
    return request<{ path: string; content: string }>(`/api/v1/source/${encoded}${revPart}`, signal);
  },

  // Temporal & Git
  getHistory: (limit = 50, cursor?: string | null, signal?: AbortSignal, rev?: string | null) => {
    let url = `/api/v1/history?limit=${limit}`;
    if (cursor) {
      url += `&cursor=${encodeURIComponent(cursor)}`;
    }
    if (rev) {
      url += `&rev=${encodeURIComponent(rev)}`;
    }
    return request<HistoryPage>(url, signal);
  },
  searchHistory: (
    params: {
      rev?: string | null;
      file?: string | null;
      q?: string;
      date_field?: 'committer' | 'author';
      from?: number | null;
      to?: number | null;
      sort?: 'newest' | 'oldest';
      limit?: number;
      max_scan?: number;
      cursor?: string | null;
    },
    signal?: AbortSignal
  ) => {
    const search = new URLSearchParams();
    if (params.rev) search.set('rev', params.rev);
    if (params.file) search.set('file', params.file);
    if (params.q) search.set('q', params.q);
    if (params.date_field) search.set('date_field', params.date_field);
    if (params.from !== undefined && params.from !== null) search.set('from', String(params.from));
    if (params.to !== undefined && params.to !== null) search.set('to', String(params.to));
    if (params.sort) search.set('sort', params.sort);
    if (params.limit) search.set('limit', String(params.limit));
    if (params.max_scan) search.set('max_scan', String(params.max_scan));
    if (params.cursor) search.set('cursor', params.cursor);
    return request<import('../types/temporal').HistorySearchResult>(
      `/api/v1/history/search?${search.toString()}`,
      signal
    );
  },
  getCommitDetails: (hash: string, signal?: AbortSignal) =>
    request<CommitDetails>(`/api/v1/commits/${encodeURIComponent(hash)}`, signal),
  getFileHistory: (
    path: string,
    limit = 50,
    cursor?: string | null,
    signal?: AbortSignal,
    rev?: string | null
  ) => {
    let url = `/api/v1/file-history?path=${encodeURIComponent(path)}&limit=${limit}`;
    if (cursor) {
      url += `&cursor=${encodeURIComponent(cursor)}`;
    }
    if (rev) {
      url += `&rev=${encodeURIComponent(rev)}`;
    }
    return request<FileHistoryResult>(url, signal);
  },
  getGitStatus: (signal?: AbortSignal) =>
    request<GitStatus>('/api/v1/git/status', signal),
  getGitBranches: (signal?: AbortSignal) =>
    request<BranchCatalog>('/api/v1/git/branches', signal),
  resolveGitRevision: (rev: string, signal?: AbortSignal) =>
    request<ResolvedRevision>(`/api/v1/git/resolve?rev=${encodeURIComponent(rev)}`, signal),
  compareGitBranches: (
    base: string,
    target: string,
    mode: ComparisonMode = 'tip',
    mergeBase?: string | null,
    signal?: AbortSignal
  ) => {
    const params = new URLSearchParams({ base, target, mode });
    if (mergeBase) params.set('merge_base', mergeBase);
    return request<BranchComparisonResult>(`/api/v1/git/compare?${params.toString()}`, signal);
  },
  getGitCompareCommits: (
    base: string,
    target: string,
    side: 'base' | 'target',
    limit = 50,
    offset = 0,
    signal?: AbortSignal
  ) => {
    const params = new URLSearchParams({
      base,
      target,
      side,
      limit: String(limit),
      offset: String(offset),
    });
    return request<HistoryPage>(`/api/v1/git/compare/commits?${params.toString()}`, signal);
  },
  getGitCommitComparison: (commit: string, parent?: number | null, signal?: AbortSignal) => {
    const params = new URLSearchParams({ commit });
    if (parent !== undefined && parent !== null) {
      params.set('parent', String(parent));
    }
    return request<CommitComparisonResult>(`/api/v1/git/compare/commit?${params.toString()}`, signal);
  },
  getGitCompareMembership: (
    base: string,
    target: string,
    commits: string[],
    signal?: AbortSignal
  ): Promise<ComparisonMembershipResult> =>
    aiRequest<ComparisonMembershipResult>('/api/v1/git/compare/membership', {
      method: 'POST',
      body: { base, target, commits },
      signal,
    }),
  getGitCompareDiff: (
    base: string | null,
    target: string,
    path: string,
    oldPath?: string | null,
    signal?: AbortSignal
  ) => {
    const params = new URLSearchParams({ target, path });
    if (base) params.set('base', base);
    if (oldPath) params.set('old_path', oldPath);
    return request<FileDiffPatch>(`/api/v1/git/compare/diff?${params.toString()}`, signal);
  },

  // Server-Sent Events (SSE)
  ackWorkspaceNavigation: async (requestId: string, clientId = getWorkspaceClientId()): Promise<boolean> => {
    const response = await fetch('/api/v1/workspace/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ request_id: requestId, client_id: clientId }),
    });
    if (!response.ok) {
      return false;
    }
    const payload = (await response.json()) as { accepted?: boolean };
    return payload?.accepted === true;
  },

  subscribeToEvents: (
    onEvent: (event: ServerEvent) => void,
    onStatusChange?: (status: 'connected' | 'reconnecting' | 'error') => void
  ): (() => void) => {
    // Authenticate cleanly via HttpOnly session cookie without token exposure in URL
    const clientId = getWorkspaceClientId();
    const eventSource = new EventSource(
      `/api/v1/events?client_id=${encodeURIComponent(clientId)}`,
      { withCredentials: true }
    );
    let isExplicitlyClosed = false;

    eventSource.onopen = () => {
      if (onStatusChange) onStatusChange('connected');
    };

    eventSource.onmessage = (e) => {
      try {
        if (!e.data || e.data === 'heartbeat') return;
        const parsed = JSON.parse(e.data) as ServerEvent;
        if (parsed.type === 'workspace.navigate') {
          void dispatchWorkspaceNavigate(parsed.data).catch(() => {
            // Handler failures intentionally skip workspace ACK so CLI can fall back cleanly
          });
        }
        onEvent(parsed);
      } catch (err) {
        // ignore parse error on heartbeat
      }
    };

    eventSource.onerror = () => {
      if (isExplicitlyClosed) return;
      if (eventSource.readyState === EventSource.CLOSED) {
        // Subscription terminally closed (e.g. server process terminated or rejected auth)
        if (onStatusChange) onStatusChange('error');
      } else {
        // EventSource.CONNECTING: browser native reconnection is attempting recovery
        if (onStatusChange) onStatusChange('reconnecting');
      }
    };

    const handlePageHide = () => {
      if (isExplicitlyClosed) return;
      try {
        void fetch('/api/v1/workspace/disconnect', {
          method: 'POST',
          credentials: 'same-origin',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: clientId }),
        });
      } catch {
        // Ignore best-effort unload disconnect
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }

    return () => {
      isExplicitlyClosed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageHide);
      }
      eventSource.close();
    };
  },

  getAiSettings(signal?: AbortSignal): Promise<AiSettingsResponse> {
    return aiRequest<AiSettingsResponse>('/api/v1/ai/settings', { method: 'GET', signal });
  },

  updateAiSettings(
    payload: {
      enabled?: boolean;
      selected_model?: string | null;
      model_selection?: import('../types/ai').ModelSelection;
      budget_selection?: import('../types/ai').BudgetSelection;
      transmission_policy?: import('../types/ai').TransmissionPolicy;
      input_token_budget?: number;
      output_token_budget?: number;
      max_requests_per_session?: number;
      cache_enabled?: boolean;
      disabled_models?: string[];
      toggle_model_availability?: import('../types/ai').ToggleModelAvailability;
      commit_grouping_enabled?: boolean;
      auto_summaries_enabled?: boolean;
      auto_summary_repo_approval?: import('../types/ai').RepoAutoSummaryApproval;
    },
    signal?: AbortSignal
  ): Promise<AiSettingsResponse> {
    return aiRequest<AiSettingsResponse>('/api/v1/ai/settings', {
      method: 'POST',
      body: payload,
      signal,
    });
  },

  setAiCredentials(
    apiKey: string,
    persistence: CredentialPersistenceMode,
    signal?: AbortSignal
  ): Promise<AiSettingsResponse> {
    return aiRequest<AiSettingsResponse>('/api/v1/ai/credentials', {
      method: 'POST',
      body: { api_key: apiKey, persistence },
      signal,
    });
  },

  deleteAiCredentials(signal?: AbortSignal): Promise<AiSettingsResponse> {
    return aiRequest<AiSettingsResponse>('/api/v1/ai/credentials', {
      method: 'DELETE',
      signal,
    });
  },

  testAiModels(signal?: AbortSignal): Promise<AiSettingsResponse> {
    return aiRequest<AiSettingsResponse>('/api/v1/ai/models', {
      method: 'POST',
      body: {},
      signal,
    });
  },

  prepareAiDiagnostic(
    payload: {
      context: AiContextSelector;
      target_file?: string | null;
      mode: DiagnosticMode;
    },
    signal?: AbortSignal
  ): Promise<PreparedRequestPreview> {
    return aiRequest<PreparedRequestPreview>('/api/v1/ai/prepare', {
      method: 'POST',
      body: {
        client_id: getWorkspaceClientId(),
        task_kind: 'diagnostic',
        ...payload,
      },
      signal,
    });
  },

  prepareAiTask(
    payload: {
      task_kind: AiTaskKind;
      context?: AiContextSelector;
      target_file?: string | null;
      source_file?: string | null;
      include_type_only?: boolean;
      mode?: DiagnosticMode;
      area?: AreaScopeInput;
      base_commit?: string;
      target_commit?: string;
      comparison_mode?: ComparisonMode;
      selected_merge_base?: string | null;
      commit_hash?: string;
      parent_index?: number | null;
      question?: string;
      attached_paths?: string[];
      context_references?: import('../types/ai').GraphContextReference[];
      history?: import('../types/ai').ChatHistoryTurn[];
      grouping_scope_kind?: import('../types/ai').CommitGroupingScopeKind;
      anchor_commit?: string;
      file_filter?: string | null;
      commit_ids?: string[];
      execution_options?: import('../types/ai').ExecutionOptions;
      issue?: import('../types/ai').AnalysisIssueSpec;
      trigger_mode?: import('../types/ai').AiTriggerMode;
    },
    signal?: AbortSignal
  ): Promise<PreparedRequestPreview> {
    return aiRequest<PreparedRequestPreview>('/api/v1/ai/prepare', {
      method: 'POST',
      body: {
        client_id: getWorkspaceClientId(),
        ...payload,
      },
      signal,
    });
  },

  executeAiDiagnostic(
    payload: {
      preparation_id: string;
      payload_digest: string;
      consent_confirmed: boolean;
      force_regenerate?: boolean;
      remember_for_repo?: boolean;
    },
    signal?: AbortSignal
  ): Promise<AiRequestResult> {
    return aiRequest<unknown>('/api/v1/ai/execute', {
      method: 'POST',
      body: {
        client_id: getWorkspaceClientId(),
        ...payload,
      },
      signal,
    }).then(validateAiResult).catch((error: unknown) => {
      if (error instanceof SyntaxError) throw new AiApiError({ code: 'invalid_response',
        message: 'The AI server returned invalid JSON.', retryable: false, action: 'Prepare a fresh request.' });
      throw error;
    });
  },

  async executeAiStream(
    payload: {
      preparation_id: string;
      payload_digest: string;
      consent_confirmed: boolean;
      force_regenerate?: boolean;
      remember_for_repo?: boolean;
    },
    onEvent: (event: import('../types/ai').AiOperationEvent) => void,
    signal?: AbortSignal
  ): Promise<AiRequestResult> {
    const response = await fetch('/api/v1/ai/execute/stream', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Prebase-Client-Id': getWorkspaceClientId(),
      },
      credentials: 'same-origin',
      body: JSON.stringify({
        client_id: getWorkspaceClientId(),
        ...payload,
      }),
      signal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      try {
        const parsed = JSON.parse(errText) as Partial<import('../types/ai').AiErrorEnvelope>;
        if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
          throw new AiApiError({
            code: parsed.code,
            message: parsed.message,
            retryable: Boolean(parsed.retryable),
            action: typeof parsed.action === 'string' ? parsed.action : 'Retry or check AI settings.',
            retry_after_secs: parsed.retry_after_secs ?? null,
          });
        }
      } catch (e) {
        if (e instanceof AiApiError) throw e;
      }
      throw new AiApiError({
        code: 'internal_error',
        message: `AI stream failed with HTTP ${response.status}.`,
        retryable: false,
        action: 'Check AI Settings and retry.',
      });
    }
    if (!response.body) {
      throw new AiApiError({
        code: 'invalid_response',
        message: 'Streaming response body unavailable.',
        retryable: false,
        action: 'Prepare a fresh request.',
      });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let finalResult: AiRequestResult | null = null;
    let lastSeq = 0;

    const processFrame = (frame: string) => {
      const dataLines: string[] = [];
      for (const rawLine of frame.split(/\r?\n/)) {
        if (rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).replace(/^ /, ''));
        }
      }
      if (dataLines.length === 0) return;
      const rawJson = dataLines.join('\n').trim();
      if (!rawJson) return;
      const ev = JSON.parse(rawJson) as import('../types/ai').AiOperationEvent;
      if (typeof ev.seq === 'number' && ev.seq <= lastSeq) return;
      if (typeof ev.seq === 'number') lastSeq = ev.seq;
      if (ev.kind === 'answer_ready' && ev.result) {
        finalResult = validateAiResult(ev.result);
        ev.result = finalResult;
      }
      onEvent(ev);
      if (ev.kind === 'failed' || ev.kind === 'canceled') {
        throw new AiApiError({
          code: ev.error?.code ?? (ev.kind === 'canceled' ? 'canceled' : 'internal_error'),
          message: ev.error?.message ?? ev.message,
          retryable: Boolean(ev.error?.retryable),
          action: ev.error?.action ?? 'Prepare a fresh request.',
          retry_after_secs: ev.error?.retry_after_secs ?? null,
        });
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          processFrame(frame);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        processFrame(buffer);
      }
    } finally {
      reader.releaseLock();
    }
    if (!finalResult) {
      throw new AiApiError({
        code: 'invalid_response',
        message: 'AI stream ended before delivering a validated answer.',
        retryable: false,
        action: 'Prepare a fresh request.',
      });
    }
    return finalResult;
  },

  cancelAiRequest(requestId: string): Promise<{ canceled: boolean }> {
    return aiRequest<{ canceled: boolean }>('/api/v1/ai/cancel', {
      method: 'POST',
      body: {
        client_id: getWorkspaceClientId(),
        request_id: requestId,
      },
    });
  },

  clearAiCache(signal?: AbortSignal): Promise<AiSettingsResponse> {
    return aiRequest<AiSettingsResponse>('/api/v1/ai/cache', {
      method: 'DELETE',
      signal,
    });
  },

  compareMultiBranch(
    payload: {
      reference_commit: string;
      reference_label?: string;
      candidates: Array<{ branch_id: string; label: string; commit: string }>;
      mode?: 'tip' | 'base_divergence' | 'target_divergence';
    },
    signal?: AbortSignal
  ): Promise<MultiBranchComparisonResponse> {
    return aiRequest<MultiBranchComparisonResponse>('/api/v1/git/compare/multi-branch', {
      method: 'POST',
      body: payload,
      signal,
    });
  },

  compareBranchSimilarity(
    payload: {
      branches: Array<{ branch_id: string; label: string; commit: string }>;
      metrics?: Array<'history' | 'tree' | 'architecture'>;
    },
    signal?: AbortSignal
  ): Promise<BranchSimilarityResponse> {
    return aiRequest<BranchSimilarityResponse>('/api/v1/git/compare/similarity', {
      method: 'POST',
      body: payload,
      signal,
    });
  },

  getCompareHistoryGraph(
    payload: {
      base: string | null;
      target: string;
      limit_per_side?: number;
      shared_limit?: number;
    },
    signal?: AbortSignal
  ): Promise<CompareHistoryGraphResult> {
    return aiRequest<CompareHistoryGraphResult>('/api/v1/git/compare/history-graph', {
      method: 'POST',
      body: payload,
      signal,
    });
  },

  getComparePatchMatches(
    payload: {
      base: string;
      target: string;
      base_commits?: string[];
      target_commits?: string[];
    },
    signal?: AbortSignal
  ): Promise<ComparePatchMatchesResult> {
    return aiRequest<ComparePatchMatchesResult>('/api/v1/git/compare/patch-matches', {
      method: 'POST',
      body: payload,
      signal,
    });
  },
};

export interface MultiBranchOverlap {
  key: string;
  branch_ids: string[];
}

export interface BranchSimilarityNode {
  node_id: string;
  commit: string;
  labels: string[];
  branch_ids: string[];
  analyzed_files: number;
  discovered_files: number;
  edge_count: number;
}

export interface BranchSimilarityPair {
  a_index: number;
  b_index: number;
  ancestry_jaccard: number;
  tree_identity_jaccard: number;
  architecture_edge_jaccard: number;
}

export interface BranchSimilarityResponse {
  metric_version: string;
  repository_id: string;
  nodes: BranchSimilarityNode[];
  pairs: BranchSimilarityPair[];
  caveats: string[];
  computation_ms: number;
  computed_metrics?: Array<'history' | 'tree' | 'architecture'>;
}

export interface MultiBranchCandidateResult {
  branch_id: string;
  label: string;
  commit: string;
  effective_base_commit: string;
  effective_target_commit: string;
  changed_file_count: number;
  added_files: number;
  removed_files: number;
  modified_files: number;
  renamed_files: number;
  total_additions: number;
  total_deletions: number;
  relationship_counts: {
    added: number;
    removed: number;
    changed: number;
    unchanged: number;
    uncertain: number;
  };
  changed_area_ids: string[];
  cycle_change_count: number;
}

export interface MultiBranchComparisonResponse {
  repository_id: string;
  reference_commit: string;
  reference_label?: string | null;
  semantics: string;
  candidates: MultiBranchCandidateResult[];
  shared_paths: MultiBranchOverlap[];
  shared_areas: MultiBranchOverlap[];
  shared_edges: MultiBranchOverlap[];
  computation_ms: number;
}

async function aiRequest<T>(
  path: string,
  options: { method: 'GET' | 'POST' | 'DELETE'; body?: unknown; signal?: AbortSignal }
): Promise<T> {
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    'X-Prebase-Client-Id': getWorkspaceClientId(),
  };

  const response = await fetch(path, {
    method: options.method,
    headers,
    credentials: 'same-origin',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });

  if (!response.ok) {
    if (response.status === 401) {
      let maybeEnvelope: AiErrorEnvelope | null = null;
      try {
        maybeEnvelope = (await response.json()) as AiErrorEnvelope;
      } catch {
        // Fallback to auth error
      }
      if (maybeEnvelope && typeof maybeEnvelope.code === 'string') {
        throw new AiApiError(maybeEnvelope);
      }
      throw new AiApiError({
        code: 'unconfigured',
        message: 'Authentication required (401). Launch PreBase from your terminal.',
        retryable: false,
        action: 'Reopen authenticated link.',
      });
    }

    try {
      const parsed = (await response.json()) as Partial<AiErrorEnvelope>;
      if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
        throw new AiApiError({
          code: parsed.code,
          message: parsed.message,
          retryable: Boolean(parsed.retryable),
          action: typeof parsed.action === 'string' ? parsed.action : 'Retry or check AI settings.',
          retry_after_secs: parsed.retry_after_secs ?? null,
        });
      }
    } catch (e) {
      if (e instanceof AiApiError) throw e;
    }

    throw new AiApiError({
      code: 'internal_error',
      message: `AI request failed with HTTP ${response.status}.`,
      retryable: false,
      action: 'Check AI Settings and retry.',
    });
  }

  return response.json() as Promise<T>;
}
