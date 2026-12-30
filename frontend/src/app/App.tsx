import React, { Suspense, lazy, useEffect, useState, useCallback, useRef, useMemo } from 'react';
import {
  DependencyEdge,
  FileNode,
  GraphSnapshot,
  RelationshipScope,
  RepositoryInfo,
  WatcherHealth,
  ViewportInsets,
  CycleGroup,
  DependencyPathResult,
  CochangeAssociation,
} from '../types/graph';
import { projectSnapshotForScope } from '../utils/graphPresentation';
import { ProductSelect } from '../components/ProductSelect';
import { CommitMembershipStatus, CommitSummary, ComparisonMembershipResult, GitStatus, ServerEvent } from '../types/temporal';
import { api, initSession, defaultNetworkCoordinator } from '../transport/api';
import { registerWorkspaceNavigateHandler } from '../transport/workspaceNavigation';
import { NetworkCanvas, RevealRequest } from '../graphs/network/NetworkCanvas';
import { RelationshipCanvas, Viewport2D } from '../graphs/relationship/RelationshipCanvas';
import type {
  FocusedNetworkLayoutPreset,
} from '../graphs/relationship/focusedNetworkPhysics';
import {
  resolveFreshnessAlertState,
  resolveWatcherStatusInfo,
  reconcileSelectedNodeOnSnapshot,
  reconcileSelectedEdgeOnSnapshot,
  reconcileSelectedAreaOnSnapshot,
} from '../transport/statusInfo';
import {
  reconcileFocusNodeOnSnapshot,
  reconcileFocusHistoryOnSnapshot,
  pushFocusHistory,
  popFocusHistory,
  resolveBackTargetName,
} from '../graphs/relationship/relationshipHistory';
import { usePresence } from '../utils/usePresence';
import { MOTION_TIMINGS, useMotionPolicy } from '../utils/motionPolicy';
import type {
  RelationshipArrangement,
  RelationshipFocus,
  RelationshipNodeAppearance,
} from '../graphs/relationship/relationshipTypes';
import {
  buildSpatialMorphPlan,
  type SpatialActivationIntent,
} from '../graphs/relationship/spatialTransition';
const TemporalCanvas = lazy(() =>
  import('../graphs/temporal/TemporalCanvas').then((m) => ({ default: m.TemporalCanvas }))
);
import { SearchBox } from '../search/SearchBox';
import { Inspector } from '../inspector/Inspector';
import { FolderInspector } from '../inspector/FolderInspector';
const ComparisonInspector = lazy(() =>
  import('../inspector/ComparisonInspector').then((m) => ({ default: m.ComparisonInspector }))
);
const CommitInspector = lazy(() =>
  import('../inspector/CommitInspector').then((m) => ({ default: m.CommitInspector }))
);
import { BranchSelector, RepositoryViewContext } from '../components/BranchSelector';
import { ComparisonBar } from '../components/ComparisonBar';
import { HistoryComparisonDetail } from '../components/HistoryComparisonDetail';
import { HistoryComparisonTabContent } from '../components/HistoryComparisonTabContent';
import { HistorySearchBar } from '../components/HistorySearchBar';
import { HistoryActivityStrip } from '../components/HistoryActivityStrip';
import { SegmentInspector } from '../inspector/SegmentInspector';
import type { EvolutionSegmentItem } from '../graphs/temporal/evolutionLayout';
const AiSettingsModal = lazy(() =>
  import('../components/AiSettingsModal').then((m) => ({ default: m.AiSettingsModal }))
);
import { AreaEdge, deriveRepositoryStructure } from '../utils/repositoryAreas';
import { deriveRepositoryFolders, reconcileFolderPath } from '../utils/repositoryFolders';
import {
  ActiveComparisonState,
  buildCommitParentComparisonState,
  buildComparisonGraphModel,
  ComparisonStatusFilter,
} from '../utils/comparisonGraph';
import {
  deriveComparisonBranchChoices,
  pickDefaultComparisonPair,
} from '../utils/branchChoices';
import {
  BranchInfo,
  ComparisonFileEntry,
  ComparisonMode,
  HistorySearchItem,
} from '../types/temporal';
import {
  Share2,
  Clock,
  Maximize2,
  RotateCcw,
  CheckCircle2,
  Loader2,
  AlertCircle,
  AlertTriangle,
  WifiOff,
  PauseCircle,
  FolderGit2,
  Layers,
  X,
  Radio,
  RefreshCw,
  Sun,
  Moon,
  ArrowDown,
  Compass,
  Target,
  Download,
  Filter,
  SlidersHorizontal,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Check,
  ZoomIn,
  ZoomOut,
  Settings,
  FileWarning,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  GitCompare,
  FileCode,
  Sparkles,
} from 'lucide-react';
import {
  MAX_HISTORY_COMPARE_WIDTH,
  MAX_LEFT_PANE_WIDTH,
  MAX_RIGHT_PANE_WIDTH,
  MIN_HISTORY_COMPARE_WIDTH,
  MIN_HISTORY_TIMELINE_WIDTH,
  MIN_LEFT_PANE_WIDTH,
  MIN_RIGHT_PANE_WIDTH,
  WorkspaceLayoutPrefs,
  clampPaneWidth,
  readLayoutPrefs,
  useChatController,
  writeLayoutPrefs,
} from '../utils/chatController';
import {
  ComparisonEndpointRole,
  HistoryComparisonDraft,
  activateSlotPicking,
  createInitialHistoryComparisonDraft,
  exitComparisonSession,
  handleTimelineCommitClick,
  isDraftComplete,
  releaseEndpointRole,
  setComparisonMode as setDraftComparisonMode,
  setEndpointPair as setDraftEndpointPair,
  setEndpointRole as setDraftEndpointRole,
  setSelectedMergeBase as setDraftSelectedMergeBase,
  startCommitParentComparison,
  startPairComparisonSession,
  swapEndpoints as swapDraftEndpoints,
} from '../utils/historyComparisonSelection';
import {
  ComparisonPresentationState,
  LeftDetailTab,
  createInitialComparisonPresentation,
  reconcilePresentationAiEnabled,
  resetPresentationOnExit,
  selectLeftTab,
  selectRightTab,
} from '../utils/comparisonPresentation';
import { useHorizontalTabDrag } from '../utils/useHorizontalTabDrag';
import { AiSettingsResponse } from '../types/ai';
const ChatPage = lazy(() =>
  import('../components/ChatPage').then((m) => ({ default: m.ChatPage }))
);
import { PreBaseMark } from './PreBaseMark';
import {
  readHideGroupLabelsPreference,
  writeHideGroupLabelsPreference,
} from '../utils/graphPreferences';
import { SettingsPage, readWorkspacePreferences, writeWorkspacePreferences, WorkspacePreferences, SettingsCategory, Network2DView } from '../components/SettingsPage';
import { AiTaskSessionProvider, AiTaskSessionStatus } from '../components/AiTaskSession';
import { HistoryGroupingPanel } from '../components/HistoryGroupingPanel';
import { ArchitectureComparison, ArchitectureLens, ArchitectureSelection } from '../types/architecture';
import { architectureMatchesPair, architectureQuery, buildArchitecturePresentation, canonicalComparisonSnapshots } from '../utils/architectureComparison';
import { AnalysisPage } from '../components/AnalysisPage';
import {
  parseWorkspaceRoute,
  serializeWorkspaceRoute,
  WorkspaceDestination,
} from './workspaceRoute';
import './App.css';
import './Workspace.css';

export interface InitialUrlParams {
  destination: WorkspaceDestination;
  lastCenter: 'network' | 'history';
  activeTab: 'network' | 'temporal' | 'chat';
  networkViewMode: '2d' | '3d';
  network2dView: Network2DView | null;
  settingsCategory: SettingsCategory;
  initialFocusPath: string | null;
  initialFocusArea: string | null;
  initialRev: string | null;
}

export function parseInitialUrlParams(search: string): InitialUrlParams {
  const route = parseWorkspaceRoute(search);
  return {
    destination: route.destination,
    lastCenter: route.lastCenter,
    activeTab: route.lastCenter === 'history' ? 'temporal' : 'network',
    networkViewMode: route.networkViewMode,
    network2dView: route.network2dView,
    settingsCategory: route.settingsCategory,
    initialFocusPath: route.focusPath,
    initialFocusArea: route.focusArea,
    initialRev: route.rev,
  };
}

/**
 * Resolves the initial focus node from the requested focus path against snapshot nodes
 * using strict deterministic precedence:
 * 1. Exact canonical relative path or canonical file ID match.
 * 2. Case-insensitive relative path match (only if unambiguous).
 * 3. Exact filename match (only if unambiguous).
 * 4. Case-insensitive filename match (only if unambiguous).
 * Preserves exact whitespace and Unicode so paths with whitespace are not corrupted.
 */
export function resolveInitialFocusNode(
  targetPath: string | null | undefined,
  nodes: readonly FileNode[]
): FileNode | null {
  if (!targetPath) return null;

  // 1. Exact canonical relative path or exact file ID match
  const exact = nodes.find(
    (n) => n.relative_path === targetPath || n.id === targetPath
  );
  if (exact) return exact;

  // 2. Case-insensitive relative path match (only if unambiguous)
  const targetLower = targetPath.toLowerCase();
  const caseInsensitiveMatches = nodes.filter(
    (n) => n.relative_path.toLowerCase() === targetLower
  );
  if (caseInsensitiveMatches.length === 1) {
    return caseInsensitiveMatches[0];
  }

  // 3. Exact filename match (only if unambiguous)
  const filenameMatches = nodes.filter((n) => n.filename === targetPath);
  if (filenameMatches.length === 1) {
    return filenameMatches[0];
  }

  // 4. Case-insensitive filename match (only if unambiguous)
  const filenameLowerMatches = nodes.filter(
    (n) => n.filename.toLowerCase() === targetLower
  );
  if (filenameLowerMatches.length === 1) {
    return filenameLowerMatches[0];
  }

  return null;
}

export interface KeyboardShortcutTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (attr: string) => string | null;
}

export interface KeyboardShortcutEventLike {
  target?: EventTarget | KeyboardShortcutTargetLike | null;
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

export function shouldIgnoreGlobalShortcut(e: KeyboardShortcutEventLike): boolean {
  const target = e.target as (KeyboardShortcutTargetLike & { isContentEditable?: boolean }) | null | undefined;
  if (!target) return true;
  const targetTag = (target as HTMLElement).tagName?.toLowerCase();
  const isEditable =
    targetTag === 'input' ||
    targetTag === 'textarea' ||
    targetTag === 'select' ||
    Boolean(target.isContentEditable) ||
    target.getAttribute?.('contenteditable') === 'true' ||
    target.getAttribute?.('role') === 'textbox';
  if (isEditable) return true;

  if (e.isComposing || e.keyCode === 229) return true;

  return false;
}

export function hasModifierCombination(e: KeyboardShortcutEventLike): boolean {
  return Boolean(e.metaKey || e.ctrlKey || e.altKey);
}

export const App: React.FC = () => {
  // Read initial route, center view, focus, and committed revision from URL
  const initialParams = useMemo(() => {
    return parseInitialUrlParams(typeof window !== 'undefined' ? window.location.search : '');
  }, []);

  const [mainView, setMainView] = useState<WorkspaceDestination>(initialParams.destination);
  const previousCenterViewRef = useRef<'network' | 'history'>(initialParams.lastCenter);
  const activeTab: 'network' | 'temporal' = mainView === 'history' ? 'temporal' : 'network';
  const isAiSettingsOpen = mainView === 'settings';
  const isAnalysisOpen = mainView === 'analysis';
  const setActiveTab = useCallback((t: 'network' | 'temporal') => {
    const v = t === 'temporal' ? 'history' : 'network';
    previousCenterViewRef.current = v;
    setMainView(v);
  }, []);
  const setIsAiSettingsOpen = useCallback((open: boolean) => {
    setMainView(open ? 'settings' : previousCenterViewRef.current);
  }, []);
  const setIsAnalysisOpen = useCallback((open: boolean) => {
    setMainView(open ? 'analysis' : previousCenterViewRef.current);
  }, []);

  const [layoutPrefs, setLayoutPrefs] = useState<WorkspaceLayoutPrefs>(() => readLayoutPrefs());
  const updateLayoutPrefs = useCallback(
    (updater: (prev: WorkspaceLayoutPrefs) => WorkspaceLayoutPrefs, persist = true) => {
      setLayoutPrefs((prev) => {
        const next = updater(prev);
        if (persist) writeLayoutPrefs(next);
        return next;
      });
    },
    []
  );
  const [aiSettings, setAiSettings] = useState<AiSettingsResponse | null>(null);
  const [networkViewMode, setNetworkViewMode] = useState<'3d' | '2d'>(initialParams.networkViewMode);
  const [nodeAppearance, setNodeAppearance] = useState<RelationshipNodeAppearance>('compact');
  const [effective2DArrangement, setEffective2DArrangement] = useState<RelationshipArrangement>('network');
  const [relationshipNetworkPreset, setRelationshipNetworkPreset] = useState<FocusedNetworkLayoutPreset>('balanced');
  const [relationshipLayoutResetCounter, setRelationshipLayoutResetCounter] = useState(0);
  const [relationshipFocus, setRelationshipFocus] = useState<RelationshipFocus>(null);
  const focusNodeId = relationshipFocus?.kind === 'file' ? relationshipFocus.nodeId : null;
  const setFocusNodeId = useCallback(
    (next: string | null | ((prev: string | null) => string | null)) => {
      setRelationshipFocus((prev) => {
        const prevFileId = prev?.kind === 'file' ? prev.nodeId : null;
        const resolved = typeof next === 'function' ? next(prevFileId) : next;
        return resolved ? { kind: 'file', nodeId: resolved } : null;
      });
    },
    []
  );
  const [focusHistory, setFocusHistory] = useState<string[]>([]);
  const [missingFocusPath, setMissingFocusPath] = useState<string | null>(null);
  const [independent2DViewport, setIndependent2DViewport] = useState<Viewport2D>({ panX: 0, panY: 0, zoom: 1.0 });
  const persistedNetworkCameraRef = useRef<{ repoId: string; camera: import('../types/graph').NetworkCamera } | null>(null);
  const networkOverviewCaptureRef = useRef<(() => import('../graphs/relationship/spatialTransition').SpatialSourceFrame) | null>(null);
  const relationshipCaptureRef = useRef<(() => import('../graphs/relationship/spatialTransition').SpatialSourceFrame | null) | null>(null);
  const focusResolvedRef = useRef(false);
  const pendingNavFocusRef = useRef<string | null>(null);
  const liveNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLiveNoticeTimeRef = useRef<number>(0);
  const commitsRequestTokenRef = useRef(0);
  const commitsAbortControllerRef = useRef<AbortController | null>(null);

  // Theme state
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try { return localStorage.getItem('prebase_theme') === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
  });

  // 3D Network Graph preference: hide group labels while holding the graph
  const [hideGroupLabelsOnMovement, setHideGroupLabelsOnMovement] = useState<boolean>(() =>
    readHideGroupLabelsPreference()
  );

  const toggleHideGroupLabelsOnMovement = useCallback(() => {
    setHideGroupLabelsOnMovement((prev) => {
      const next = !prev;
      writeHideGroupLabelsPreference(next);
      return next;
    });
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('prebase_theme', next); } catch { /* Keep the session preference. */ }
      document.documentElement.setAttribute('data-theme', next);
      document.documentElement.style.colorScheme = next;
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
  }, [theme]);

  // Network state
  const [repoInfo, setRepoInfo] = useState<RepositoryInfo | null>(null);
  const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const [status, setStatus] = useState<string>('Scanning');
  const [error, setError] = useState<string | null>(null);

  const [selectedNode, setSelectedNode] = useState<FileNode | null>(null);
  const selectedNodeRef = useRef(selectedNode);
  selectedNodeRef.current = selectedNode;
  const [selectedEdge, setSelectedEdge] = useState<DependencyEdge | null>(null);
  const [selectedAreaEdge, setSelectedAreaEdge] = useState<AreaEdge | null>(null);
  const [selectedAreaIds, setSelectedAreaIds] = useState<string[]>([]);
  const selectedAreaId = selectedAreaIds.length === 1 ? selectedAreaIds[0] : null;
  const selectedAreaIdRef = useRef(selectedAreaId);
  selectedAreaIdRef.current = selectedAreaId;
  const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(null);
  const [gitEventVersion, setGitEventVersion] = useState(0);

  // Campaign 02: Revision-aware repository context & two-branch comparison state
  const [viewContext, setViewContext] = useState<RepositoryViewContext>({ kind: 'working-tree' });
  const viewContextRef = useRef(viewContext);
  viewContextRef.current = viewContext;
  const [committedSnapshot, setCommittedSnapshot] = useState<GraphSnapshot | null>(null);
  const [pendingBranchLabel, setPendingBranchLabel] = useState<string | null>(null);
  const [branchSwitchError, setBranchSwitchError] = useState<string | null>(null);
  const contextRequestGenRef = useRef(0);
  const contextAbortRef = useRef<AbortController | null>(null);

  const [isCompareOpen, setIsCompareOpen] = useState(false);
  const [standaloneCommitComparison, setStandaloneCommitComparison] = useState(false);
  const [suspendedComparison, setSuspendedComparison] = useState<ActiveComparisonState | null>(null);
  const [architectureData, setArchitectureData] = useState<ArchitectureComparison | null>(null);
  const [architectureLens, setArchitectureLens] = useState<ArchitectureLens>('files');
  const [architectureSelection, setArchitectureSelection] = useState<ArchitectureSelection>(null);
  const [architectureShowUnchanged, setArchitectureShowUnchanged] = useState(false);
  const [comparisonSide, setComparisonSide] = useState<'base' | 'target'>('target');
  const [settingsKeyResetToken, setSettingsKeyResetToken] = useState(0);
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory>(initialParams.settingsCategory);
  const [relationshipScope, setRelationshipScope] = useState<RelationshipScope>('source');
  const [showCochangeOverlay, setShowCochangeOverlay] = useState(false);
  const [cochangeOverviewAssociations, setCochangeOverviewAssociations] = useState<CochangeAssociation[]>([]);
  const [workspacePreferences, setWorkspacePreferences] = useState(readWorkspacePreferences);
  const [network2DView, setNetwork2DView] = useState<Network2DView>(() => {
    if (initialParams.network2dView) return initialParams.network2dView;
    if (initialParams.networkViewMode === '2d' && initialParams.initialFocusPath) {
      return 'relationships';
    }
    return readWorkspacePreferences().network2dView ?? 'areas';
  });
  const [areaMapFocusedAreaId, setAreaMapFocusedAreaId] = useState<string | null>(initialParams.initialFocusArea);
  const initialRevRestoredRef = useRef(false);
  const [pendingInitialRev, setPendingInitialRev] = useState<string | null>(initialParams.initialRev);
  const pendingInitialRevRef = useRef<string | null>(initialParams.initialRev);
  pendingInitialRevRef.current = pendingInitialRev;
  const workspacePreferencesRef = useRef(workspacePreferences);
  workspacePreferencesRef.current = workspacePreferences;
  const [preferencePersistenceError, setPreferencePersistenceError] = useState(false);
  const updateWorkspacePreferences = useCallback(
    (next: WorkspacePreferences | ((prev: WorkspacePreferences) => WorkspacePreferences)) => {
      const resolved =
        typeof next === 'function' ? next(workspacePreferencesRef.current) : next;
      workspacePreferencesRef.current = resolved;
      setWorkspacePreferences(resolved);
      setPreferencePersistenceError(!writeWorkspacePreferences(resolved));
    },
    []
  );
  const motionPolicy = useMotionPolicy(workspacePreferences.disableTransitionalAnimations);
  const workspaceDestinationOpenRef = useRef(false);
  workspaceDestinationOpenRef.current = isAiSettingsOpen || isAnalysisOpen;
  const [aiConfigGeneration, setAiConfigGeneration] = useState<number | null>(null);
  const [aiReady, setAiReady] = useState<import('../types/ai').AiReadinessState | null>(null);
  const isCompareOpenRef = useRef(isCompareOpen);
  isCompareOpenRef.current = isCompareOpen;
  const [compareBranches, setCompareBranches] = useState<BranchInfo[]>([]);
  const [compareCurrentRef, setCompareCurrentRef] = useState<string | null>(null);
  const [comparison, setComparison] = useState<ActiveComparisonState | null>(null);
  const [compareBaseRef, setCompareBaseRef] = useState<string>('');
  const [compareTargetRef, setCompareTargetRef] = useState<string>('');
  const [compareMode, setCompareMode] = useState<ComparisonMode>('tip');
  const [compareFilter, setCompareFilter] = useState<ComparisonStatusFilter>('all');
  const [activeHotspotId, setActiveHotspotId] = useState<string | null>(null);
  const [hotspotPaths, setHotspotPaths] = useState<string[] | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [selectedComparisonEntry, setSelectedComparisonEntry] =
    useState<ComparisonFileEntry | null>(null);
  const compareReqGenRef = useRef(0);
  const compareAbortRef = useRef<AbortController | null>(null);
  const [selectedLanguageFilter, setSelectedLanguageFilter] = useState<'all' | 'typescript' | 'rust' | 'python'>('all');
  const [sourceOnlyFilter, setSourceOnlyFilter] = useState<boolean>(false);
  const [revealRequest, setRevealRequest] = useState<RevealRequest | null>(null);
  const [keepGraphCentered, setKeepGraphCentered] = useState(true);
  const [announcement, setAnnouncement] = useState<string>('');

  // Temporal state & Anchor Pagination
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [commits, setCommits] = useState<CommitSummary[]>([]);
  const [selectedCommit, setSelectedCommit] = useState<CommitSummary | null>(null);
  const [temporalLoading, setTemporalLoading] = useState(false);
  const [temporalFilterPath, setTemporalFilterPath] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMoreCommits, setHasMoreCommits] = useState(false);
  const [totalCommits, setTotalCommits] = useState<number | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [temporalError, setTemporalError] = useState<string | null>(null);

  // Campaign 20/23: History direct two-commit & parent comparison state (single draft authority)
  const [historyCompareDraft, setHistoryCompareDraft] = useState<HistoryComparisonDraft>(() =>
    createInitialHistoryComparisonDraft()
  );
  const [sameCommitPromptOpen, setSameCommitPromptOpen] = useState(false);
  const [historyComparison, setHistoryComparison] = useState<ActiveComparisonState | null>(null);
  const [historyComparisonMembership, setHistoryComparisonMembership] =
    useState<ComparisonMembershipResult | null>(null);
  const [historyMembershipMap, setHistoryMembershipMap] = useState<
    Record<string, CommitMembershipStatus>
  >({});
  const [historyComparisonLoading, setHistoryComparisonLoading] = useState(false);
  const [historyComparisonError, setHistoryComparisonError] = useState<string | null>(null);
  const historyCompareBaseCommit = historyCompareDraft.baseHash ?? '';
  const historyCompareTargetCommit = historyCompareDraft.targetHash ?? '';
  const historyCompareMode = historyCompareDraft.mode;
  const [historyCompareFilter, setHistoryCompareFilter] = useState<ComparisonStatusFilter>('all');
  const [historySelectedEntry, setHistorySelectedEntry] = useState<ComparisonFileEntry | null>(null);
  const [historyMobilePane, setHistoryMobilePane] = useState<'timeline' | 'details'>('details');
  const historyStageRef = useRef<HTMLDivElement | null>(null);
  const [historyStageWidth, setHistoryStageWidth] = useState<number>(0);
  const [comparisonPresentation, setComparisonPresentation] =
    useState<ComparisonPresentationState>(() =>
      createInitialComparisonPresentation()
    );
  const loadedHistoryKeyRef = useRef<string>('');
  const commitsRef = useRef<CommitSummary[]>(commits);
  commitsRef.current = commits;
  const [historyViewMode, setHistoryViewMode] = useState<'commits' | 'evolution'>('commits');
  const [expandedSegmentIds, setExpandedSegmentIds] = useState<Set<string>>(() => new Set());
  const [selectedHistorySegment, setSelectedHistorySegment] =
    useState<EvolutionSegmentItem | null>(null);
  const [searchRevealHashes, setSearchRevealHashes] = useState<Set<string>>(() => new Set());
  const historyScrollTopRef = useRef(0);
  const [revealCommitRequest, setRevealCommitRequest] = useState<{
    hash: string;
    timestamp: number;
  } | null>(null);
  const historyCompareGenRef = useRef(0);
  const historyCompareAbortRef = useRef<AbortController | null>(null);
  const historyMembershipAbortRef = useRef<AbortController | null>(null);
  const attemptedMembershipHashesRef = useRef<{ pairKey: string; hashes: Set<string> }>({
    pairKey: '',
    hashes: new Set(),
  });
  const [activeThemeGroupId, setActiveThemeGroupId] = useState<string | null>(null);
  const [activeThemeMemberHashes, setActiveThemeMemberHashes] = useState<Set<string> | null>(null);

  const historyMembershipStatusMap = useMemo(() => {
    const entries = Object.entries(historyMembershipMap);
    return entries.length > 0 ? new Map<string, CommitMembershipStatus>(entries) : null;
  }, [historyMembershipMap]);

  // Live SSE sync & watcher state
  const [sessionInitialized, setSessionInitialized] = useState(false);
  const [liveRevision, setLiveRevision] = useState<number>(0);
  const [observedRevision, setObservedRevision] = useState<number>(0);
  const [liveNotice, setLiveNotice] = useState<string | null>(null);
  const [watcherHealth, setWatcherHealth] = useState<WatcherHealth>('active');
  const [sseState, setSseState] = useState<'connected' | 'reconnecting' | 'error'>('connected');
  const [isDelayedReconnecting, setIsDelayedReconnecting] = useState(false);
  const [reconciliationFailed, setReconciliationFailed] = useState(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const coordinator = defaultNetworkCoordinator;
  const [isFreshnessBubbleOpen, setIsFreshnessBubbleOpen] = useState(false);
  const [dismissedFreshnessEpisode, setDismissedFreshnessEpisode] = useState<string | null>(null);
  const lastFreshnessEpisodeRef = useRef<string | null>(null);

  // View triggers (true bounding box fit view & reset view & zoom)
  const [fitViewCounter, setFitViewCounter] = useState(0);
  const [resetViewCounter, setResetViewCounter] = useState(0);
  const [zoomInCounter, setZoomInCounter] = useState(0);
  const [zoomOutCounter, setZoomOutCounter] = useState(0);

  // Viewport insets (header is now in normal document flow; uniform stage margins)
  const networkInsets = useMemo<ViewportInsets>(() => ({
    top: 20,
    bottom: 20,
    left: 20,
    right: 20,
  }), []);

  // Path Explorer & Cycle Group state
  const [selectedCycleGroup, setSelectedCycleGroup] = useState<CycleGroup | null>(null);
  const [activeDependencyPath, setActiveDependencyPath] = useState<DependencyPathResult | null>(null);
  const [isPathExplorerOpen, setIsPathExplorerOpen] = useState(false);
  const [pathExplorerSourceNode, setPathExplorerSourceNode] = useState<FileNode | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);

  const freshnessAlert = useMemo(
    () =>
      resolveFreshnessAlertState({
        watcherHealth,
        sseState,
        liveRevision: Math.max(observedRevision, liveRevision),
        appliedRevision: snapshot?.revision ?? 0,
        isDelayedReconnecting,
        reconciliationFailed,
        isUpdating: isUpdating || coordinator.hasPendingNewerRevision(),
        isHistoricalOrCompare: isCompareOpen || viewContext.kind === 'committed',
      }),
    [
      watcherHealth,
      sseState,
      observedRevision,
      liveRevision,
      snapshot?.revision,
      isDelayedReconnecting,
      reconciliationFailed,
      isUpdating,
      coordinator,
      isCompareOpen,
      viewContext.kind,
    ]
  );

  useEffect(() => {
    const ep = freshnessAlert.episodeKey;
    if (!ep || !freshnessAlert.shouldAutoOpen) {
      if (
        freshnessAlert.kind === 'live' ||
        freshnessAlert.kind === 'updating' ||
        freshnessAlert.kind === 'historical'
      ) {
        setIsFreshnessBubbleOpen(false);
      }
      if (freshnessAlert.kind === 'live') {
        setDismissedFreshnessEpisode(null);
      }
      lastFreshnessEpisodeRef.current = ep;
      return;
    }
    if (ep !== lastFreshnessEpisodeRef.current && ep !== dismissedFreshnessEpisode) {
      setIsFreshnessBubbleOpen(true);
    }
    lastFreshnessEpisodeRef.current = ep;
  }, [
    freshnessAlert.episodeKey,
    freshnessAlert.shouldAutoOpen,
    freshnessAlert.kind,
    dismissedFreshnessEpisode,
  ]);

  useEffect(() => {
    if (!showCochangeOverlay) {
      setCochangeOverviewAssociations([]);
      return;
    }
    const controller = new AbortController();
    const rev = viewContext.kind === 'committed' ? viewContext.commitId : undefined;
    api
      .getCochange({ kind: 'area', rev, commits: 200, minSupport: 2, limit: 30 }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setCochangeOverviewAssociations(res.associations);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCochangeOverviewAssociations([]);
        }
      });
    return () => controller.abort();
  }, [showCochangeOverlay, viewContext]);

  // Toolbar menus state
  const [isFilterMenuOpen, setIsFilterMenuOpen] = useState(false);
  const [isViewMenuOpen, setIsViewMenuOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const viewMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setIsFilterMenuOpen(false);
      }
      if (viewMenuRef.current && !viewMenuRef.current.contains(e.target as Node)) {
        setIsViewMenuOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsFilterMenuOpen(false);
        setIsViewMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleEscape);
    };
  }, []);

  // Compute highlighted nodes and edges for Path Explorer and Cycle Group Focus
  const highlightedNodeIds = useMemo<Set<string> | undefined>(() => {
    if (selectedCycleGroup) {
      return new Set(selectedCycleGroup.files);
    }
    if (activeDependencyPath?.status === 'found') {
      return new Set(activeDependencyPath.path.nodes);
    }
    return undefined;
  }, [selectedCycleGroup, activeDependencyPath]);

  const highlightedEdgeIds = useMemo<Set<string> | undefined>(() => {
    if (activeDependencyPath?.status === 'found') {
      return new Set(activeDependencyPath.path.edges.map((e) => e.id));
    }
    return undefined;
  }, [activeDependencyPath]);

  // SSE Reconnecting Grace Period (2.0s delay prevents flashing "Reconnecting..." on brief blips)
  useEffect(() => {
    if (sseState === 'reconnecting') {
      reconnectTimerRef.current = setTimeout(() => {
        setIsDelayedReconnecting(true);
      }, 2000);
    } else {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      setIsDelayedReconnecting(false);
    }
    return () => {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
    };
  }, [sseState]);

  // 1. Initial session bootstrap & repository info
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;

    const checkStatus = async () => {
      try {
        const repo = await api.getRepository();
        if (cancelled) return;
        setRepoInfo(repo);
        if (repo.watcher_health) {
          setWatcherHealth(repo.watcher_health);
        }

        const st = await api.getStatus();
        if (cancelled) return;
        setStatus(st.indexing_status);
        if (st.watcher_health) {
          setWatcherHealth(st.watcher_health);
        }

        if (st.indexing_status === 'Ready') {
          const snap = await api.getNetwork();
          if (cancelled) return;
          if (applySnapshotRef.current) {
            applySnapshotRef.current(snap, ['*']);
          } else if (coordinator.shouldApplySnapshot(snap.revision)) {
            coordinator.recordAppliedRevision(snap.revision);
            setSnapshot(snap);
            setLiveRevision(snap.revision);

            // Resolve initial or queued CLI navigation focus target once snapshot is available
            // Defer resolution if an initial ?rev= is still resolving so working tree never invalidates historical-only focus.
            const targetPath = pendingNavFocusRef.current ?? initialParams.initialFocusPath;
            if (targetPath && !focusResolvedRef.current && !pendingInitialRevRef.current) {
              focusResolvedRef.current = true;
              pendingNavFocusRef.current = null;
              const matched = resolveInitialFocusNode(targetPath, snap.nodes);
              if (matched) {
                setSelectedNode(matched);
                setFocusNodeId(matched.id);
                setMissingFocusPath(null);
              } else {
                setMissingFocusPath(targetPath);
              }
            }
          }
        } else if (st.indexing_status === 'Failed') {
          if (!cancelled) {
            setError('Repository analysis failed. Please check CLI terminal output.');
          }
        } else {
          if (!cancelled) {
            timer = setTimeout(checkStatus, 700);
          }
        }
      } catch (err: unknown) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(`Failed to connect to local server: ${msg}`);
      }
    };

    // Initialize session from bootstrap token first, then start fetching
    initSession()
      .then((initRes) => {
        if (cancelled) return;
        if (!initRes.success) {
          if (initRes.isAuthError) {
            setError(
              initRes.error ||
              'Authentication failed: bootstrap token invalid or already consumed. Please check your terminal and use the URL printed under "Server running at".'
            );
          } else {
            setError(
              initRes.error ||
              'Could not reach local server. Please verify PreBase is running in your terminal.'
            );
          }
          return;
        }
        setSessionInitialized(true);
        checkStatus();
        api.getGitStatus().then((gs) => {
          if (!cancelled) setGitStatus(gs);
        }).catch(() => { });
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(`Failed to initialize session: ${msg}`);
      });

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  const showLiveNotice = useCallback((message: string, duration = 3500) => {
    const now = Date.now();
    // ponytail: throttle rapid notification churn to prevent visual and screen-reader flooding
    if (now - lastLiveNoticeTimeRef.current < 1500 && liveNoticeTimerRef.current) {
      return;
    }
    lastLiveNoticeTimeRef.current = now;
    if (liveNoticeTimerRef.current) clearTimeout(liveNoticeTimerRef.current);
    setLiveNotice(message);
    liveNoticeTimerRef.current = setTimeout(() => {
      setLiveNotice(null);
      liveNoticeTimerRef.current = null;
    }, duration);
  }, []);

  const reconciliationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (liveNoticeTimerRef.current) clearTimeout(liveNoticeTimerRef.current);
      if (commitsAbortControllerRef.current) commitsAbortControllerRef.current.abort();
      if (reconciliationTimerRef.current) clearTimeout(reconciliationTimerRef.current);
      contextAbortRef.current?.abort();
      compareAbortRef.current?.abort();
      historyCompareAbortRef.current?.abort();
      historyMembershipAbortRef.current?.abort();
      coordinator.reset();
    };
  }, [coordinator]);

  const activeRev = viewContext.kind === 'committed' ? viewContext.commitId : null;
  const activeRevRef = useRef(activeRev);
  activeRevRef.current = activeRev;

  // 2. Fetch Git commit history with anchor pagination (working-tree HEAD or committed rev)
  const loadCommits = useCallback(async (filterPath?: string | null, isBackground = false) => {
    // Clear isLoadingMore so superseding loadCommits never leaves pagination disabled
    setIsLoadingMore(false);
    const currentToken = ++commitsRequestTokenRef.current;
    if (commitsAbortControllerRef.current) {
      commitsAbortControllerRef.current.abort();
    }
    const controller = new AbortController();
    commitsAbortControllerRef.current = controller;
    const revAnchor = activeRevRef.current;
    const historyKey = `${revAnchor ?? 'HEAD'}:${filterPath ?? ''}`;
    const hasWarmData =
      loadedHistoryKeyRef.current === historyKey && commitsRef.current.length > 0;

    if (!isBackground && !hasWarmData) {
      setTemporalLoading(true);
    }
    setTemporalError(null);
    try {
      if (filterPath) {
        const res = await api.getFileHistory(filterPath, 50, null, controller.signal, revAnchor);
        if (currentToken !== commitsRequestTokenRef.current) return;
        loadedHistoryKeyRef.current = historyKey;
        setCommits(res.commits);
        setNextCursor(res.next_cursor || null);
        setHasMoreCommits(res.has_more ?? false);
        setTotalCommits(res.total_commits ?? res.commits.length);
      } else {
        const res = await api.getHistory(50, null, controller.signal, revAnchor);
        if (currentToken !== commitsRequestTokenRef.current) return;
        loadedHistoryKeyRef.current = historyKey;
        setCommits(res.commits);
        setNextCursor(res.next_cursor);
        setHasMoreCommits(res.has_more);
        setTotalCommits(res.total_commits);
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (currentToken !== commitsRequestTokenRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      // Defect G: Preserve existing commits during temporary error; do not wipe out history
      setTemporalError(msg);
    } finally {
      if (currentToken === commitsRequestTokenRef.current) {
        setTemporalLoading(false);
        setIsLoadingMore(false);
      }
    }
  }, []);

  const handleLoadMoreCommits = useCallback(async () => {
    if (!nextCursor || isLoadingMore) return;
    if (commitsAbortControllerRef.current) {
      commitsAbortControllerRef.current.abort();
    }
    const controller = new AbortController();
    commitsAbortControllerRef.current = controller;
    const currentToken = ++commitsRequestTokenRef.current;
    const revAnchor = activeRevRef.current;
    setIsLoadingMore(true);
    try {
      if (temporalFilterPath) {
        const res = await api.getFileHistory(
          temporalFilterPath,
          50,
          nextCursor,
          controller.signal,
          revAnchor
        );
        if (currentToken !== commitsRequestTokenRef.current) return;
        setCommits((prev) => [...prev, ...res.commits]);
        setNextCursor(res.next_cursor || null);
        setHasMoreCommits(res.has_more ?? false);
        setTotalCommits(res.total_commits ?? null);
      } else {
        const res = await api.getHistory(50, nextCursor, controller.signal, revAnchor);
        if (currentToken !== commitsRequestTokenRef.current) return;
        setCommits((prev) => [...prev, ...res.commits]);
        setNextCursor(res.next_cursor);
        setHasMoreCommits(res.has_more);
        setTotalCommits(res.total_commits);
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (currentToken !== commitsRequestTokenRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('410') || msg.includes('StaleCursor')) {
        showLiveNotice('Commit history updated on disk. Reloading history from HEAD...');
        setIsLoadingMore(false);
        loadCommits(temporalFilterPath);
        return;
      }
      setTemporalError(`Failed to load older commits: ${msg}`);
    } finally {
      if (currentToken === commitsRequestTokenRef.current) {
        setIsLoadingMore(false);
      }
    }
  }, [nextCursor, isLoadingMore, loadCommits, temporalFilterPath, showLiveNotice]);

  const handleSelectAndRevealSearchCommit = useCallback(
    async (item: HistorySearchItem) => {
      setSelectedHistorySegment(null);
      setSearchRevealHashes((prev) => {
        if (prev.has(item.hash)) return prev;
        const next = new Set(prev);
        next.add(item.hash);
        return next;
      });
      const existing = commits.find((c) => c.hash.toLowerCase() === item.hash.toLowerCase());
      if (existing) {
        setSelectedCommit(existing);
        setRevealCommitRequest({ hash: existing.hash, timestamp: Date.now() });
        return;
      }

      const fallbackSummary: CommitSummary = {
        hash: item.hash,
        short_hash: item.short_hash,
        parent_hashes: item.parent_hashes,
        author_name: item.author_name,
        author_email: '',
        author_timestamp: item.author_timestamp,
        summary: item.subject,
        lane: 0,
      };
      setSelectedCommit(fallbackSummary);

      // Bounded pagination to reveal unloaded commit in the DAG (up to 5 pages of 200)
      if (!nextCursor || !hasMoreCommits || item.topo_index >= 1000) {
        return;
      }
      if (commitsAbortControllerRef.current) {
        commitsAbortControllerRef.current.abort();
      }
      const controller = new AbortController();
      commitsAbortControllerRef.current = controller;
      const currentToken = ++commitsRequestTokenRef.current;
      const revAnchor = activeRevRef.current;
      setIsLoadingMore(true);
      try {
        let cursorIter: string | null = nextCursor;
        let more: boolean = hasMoreCommits;
        let total = totalCommits;
        const appended: CommitSummary[] = [];
        let foundInAppended = false;
        for (let pageIdx = 0; pageIdx < 5 && cursorIter && more; pageIdx++) {
          if (temporalFilterPath) {
            const res = await api.getFileHistory(
              temporalFilterPath,
              200,
              cursorIter,
              controller.signal,
              revAnchor
            );
            if (currentToken !== commitsRequestTokenRef.current) return;
            appended.push(...res.commits);
            cursorIter = res.next_cursor || null;
            more = res.has_more ?? false;
            total = res.total_commits ?? total;
            if (res.commits.some((c) => c.hash.toLowerCase() === item.hash.toLowerCase())) {
              foundInAppended = true;
              break;
            }
          } else {
            const res = await api.getHistory(200, cursorIter, controller.signal, revAnchor);
            if (currentToken !== commitsRequestTokenRef.current) return;
            appended.push(...res.commits);
            cursorIter = res.next_cursor;
            more = res.has_more;
            total = res.total_commits;
            if (res.commits.some((c) => c.hash.toLowerCase() === item.hash.toLowerCase())) {
              foundInAppended = true;
              break;
            }
          }
        }
        if (appended.length > 0) {
          setCommits((prev) => {
            const seen = new Set(prev.map((c) => c.hash));
            const unique = appended.filter((c) => !seen.has(c.hash));
            return [...prev, ...unique];
          });
          setNextCursor(cursorIter);
          setHasMoreCommits(more);
          setTotalCommits(total);
        }
        if (foundInAppended) {
          setRevealCommitRequest({ hash: item.hash, timestamp: Date.now() });
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
      } finally {
        if (currentToken === commitsRequestTokenRef.current) {
          setIsLoadingMore(false);
        }
      }
    },
    [commits, nextCursor, hasMoreCommits, totalCommits, temporalFilterPath]
  );

  // Load commits when active tab is temporal and key is not already warm (gated by session initialization)
  useEffect(() => {
    if (sessionInitialized && !error && activeTab === 'temporal') {
      const targetKey = `${activeRevRef.current ?? 'HEAD'}:${temporalFilterPath ?? ''}`;
      if (loadedHistoryKeyRef.current !== targetKey || commitsRef.current.length === 0) {
        loadCommits(temporalFilterPath);
      }
    }
  }, [sessionInitialized, error, activeTab, temporalFilterPath, loadCommits]);

  // Stable refs for background SSE callbacks without effect churn
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const temporalFilterPathRef = useRef(temporalFilterPath);
  temporalFilterPathRef.current = temporalFilterPath;
  const loadCommitsRef = useRef(loadCommits);
  loadCommitsRef.current = loadCommits;
  const reconciliationAttemptsRef = useRef(0);

  // Bounded snapshot reconciliation with exponential backoff after failed fetch or network drop
  const scheduleSnapshotReconciliation = useCallback(() => {
    if (reconciliationTimerRef.current) return;
    const attempt = reconciliationAttemptsRef.current;
    if (attempt >= 10) {
      setReconciliationFailed(true);
      setIsUpdating(false);
      return;
    }
    const delay = Math.min(8000, 200 * Math.pow(1.5, Math.min(attempt, 6)));

    reconciliationTimerRef.current = setTimeout(() => {
      reconciliationTimerRef.current = null;
      api
        .getStatus()
        .then((st) => {
          if (st.watcher_health) setWatcherHealth(st.watcher_health);
          if (coordinator.shouldApplySnapshot(st.revision)) {
            setIsUpdating(true);
            coordinator.recordObservedEventRevision(st.revision);
            api
              .getNetwork()
              .then((newSnap) => {
                applySnapshotRef.current?.(newSnap, ['*']);
                if (coordinator.isConverged()) {
                  reconciliationAttemptsRef.current = 0;
                  setReconciliationFailed(false);
                  setIsUpdating(false);
                } else {
                  reconciliationAttemptsRef.current++;
                  if (reconciliationAttemptsRef.current < 10) {
                    scheduleSnapshotReconciliation();
                  } else {
                    setReconciliationFailed(true);
                    setIsUpdating(false);
                  }
                }
              })
              .catch(() => {
                reconciliationAttemptsRef.current++;
                if (reconciliationAttemptsRef.current < 10) {
                  scheduleSnapshotReconciliation();
                } else {
                  setReconciliationFailed(true);
                  setIsUpdating(false);
                }
              });
          } else {
            // Server revision already applied or not newer
            if (coordinator.isConverged()) {
              reconciliationAttemptsRef.current = 0;
              setReconciliationFailed(false);
              setIsUpdating(false);
            } else {
              reconciliationAttemptsRef.current++;
              if (reconciliationAttemptsRef.current < 10) {
                scheduleSnapshotReconciliation();
              } else {
                setReconciliationFailed(true);
                setIsUpdating(false);
              }
            }
          }
        })
        .catch(() => {
          reconciliationAttemptsRef.current++;
          if (reconciliationAttemptsRef.current < 10) {
            scheduleSnapshotReconciliation();
          } else {
            setReconciliationFailed(true);
            setIsUpdating(false);
          }
        });
    }, delay);
  }, [coordinator]);

  const handleManualReconcile = useCallback(() => {
    setReconciliationFailed(false);
    reconciliationAttemptsRef.current = 0;
    api
      .getStatus()
      .then((st) => {
        if (st.watcher_health) setWatcherHealth(st.watcher_health);
        coordinator.recordObservedEventRevision(st.revision);
        return api.getNetwork();
      })
      .then((snap) => {
        applySnapshotRef.current?.(snap, ['*']);
      })
      .catch(() => {
        scheduleSnapshotReconciliation();
      });
  }, [coordinator, scheduleSnapshotReconciliation]);

  // Stable ref for applySnapshot
  const applySnapshotRef = useRef<((newSnap: GraphSnapshot, changedFiles: string[]) => void) | null>(null);

  // 3. Authenticated Server-Sent Events (SSE) for Live Updates & Reconnection Reconciliation
  useEffect(() => {
    if (!sessionInitialized || error) return;
    let isCancelled = false;

    const applySnapshot = (newSnap: GraphSnapshot, changedFiles: string[]) => {
      if (isCancelled) return;
      const shouldApply = coordinator.shouldApplySnapshot(newSnap.revision);
      if (shouldApply) {
        coordinator.recordAppliedRevision(newSnap.revision);
        setReconciliationFailed(false);
        reconciliationAttemptsRef.current = 0;
        setSnapshot(newSnap);
        setLiveRevision(newSnap.revision);
        setStatus('Ready');

        // Flash subtle live-update toast only for background updates, not initial load
        if (snapshotRef.current !== null) {
          const fileNotice =
            changedFiles.length > 0 && changedFiles[0] !== '*'
              ? `${changedFiles.length} file(s) updated`
              : 'Graph reanalyzed';
          showLiveNotice(`Live update: ${fileNotice} (rev ${newSnap.revision})`);
        }

        // Defect D: Resolve initial or queued CLI navigation focus target once first snapshot is applied.
        // Defer resolution if an initial ?rev= is still resolving so working tree never invalidates historical-only focus.
        const targetPath = pendingNavFocusRef.current ?? initialParams.initialFocusPath;
        if (targetPath && !focusResolvedRef.current && !pendingInitialRevRef.current) {
          focusResolvedRef.current = true;
          pendingNavFocusRef.current = null;
          const matched = resolveInitialFocusNode(targetPath, newSnap.nodes);
          if (matched) {
            setSelectedNode(matched);
            setFocusNodeId(matched.id);
            setMissingFocusPath(null);
          } else {
            setMissingFocusPath(targetPath);
          }
        }

        // Re-sync selections only when actively viewing the live working tree (and no initial rev restore is pending)
        if (!pendingInitialRevRef.current && viewContextRef.current.kind === 'working-tree' && !isCompareOpenRef.current) {
          setSelectedNode((prev) => reconcileSelectedNodeOnSnapshot(prev, newSnap.nodes));
          setSelectedEdge((prev) => reconcileSelectedEdgeOnSnapshot(prev, newSnap.edges));
          setSelectedAreaIds((prev) =>
            prev.filter((areaId) => reconcileSelectedAreaOnSnapshot(areaId, newSnap.nodes) !== null)
          );
          setAreaMapFocusedAreaId((prev) => {
            if (!prev) return null;
            const nextStruct = deriveRepositoryStructure(newSnap.nodes, newSnap.edges);
            return nextStruct.areaMap.has(prev) ? prev : null;
          });
          setSelectedFolderPath((prev) => {
            if (!prev) return null;
            const nextFolders = deriveRepositoryFolders(newSnap.nodes);
            return reconcileFolderPath(prev, nextFolders.folderMap);
          });
          setFocusNodeId((prev) => {
            const { nextFocusNodeId, missingNotice } = reconcileFocusNodeOnSnapshot(prev, newSnap.nodes);
            if (missingNotice) setMissingFocusPath(missingNotice);
            return nextFocusNodeId;
          });
          setFocusHistory((prev) => reconcileFocusHistoryOnSnapshot(prev, newSnap.nodes));
        }
      }

      // Trailing fetch check: executes even if the incoming snapshot was stale/rejected,
      // ensuring newer announced revisions are never stranded!
      if (coordinator.hasPendingNewerRevision()) {
        setIsUpdating(true);
        if (!shouldApply) {
          // If the snapshot we just received did not advance the revision, do not immediately re-fetch in a tight loop.
          // Schedule bounded reconciliation with backoff.
          scheduleSnapshotReconciliation();
        } else {
          api
            .getNetwork()
            .then((newerSnap) => applySnapshot(newerSnap, ['*']))
            .catch(() => {
              scheduleSnapshotReconciliation();
            });
        }
      } else {
        setIsUpdating(false);
      }
    };

    applySnapshotRef.current = applySnapshot;

    const unsubscribe = api.subscribeToEvents(
      (event: ServerEvent) => {
        setSseState('connected');
        if (event.type === 'network.updated') {
          const { revision, changed_files } = event.data;
          if (coordinator.shouldProcessSseEvent(revision)) {
            setIsUpdating(true);
            coordinator.recordObservedEventRevision(revision);
            setObservedRevision((prev) => Math.max(prev, revision));
            api
              .getNetwork()
              .then((newSnap) => applySnapshot(newSnap, changed_files))
              .catch(() => {
                scheduleSnapshotReconciliation();
              });
          }
        } else if (event.type === 'git.updated') {
          api.getGitStatus().then(setGitStatus).catch(() => { });
          setGitEventVersion((v) => v + 1);
          if (activeTabRef.current === 'temporal' && viewContextRef.current.kind === 'working-tree') {
            loadCommitsRef.current(temporalFilterPathRef.current, true);
          }
        } else if (event.type === 'reconcile.required') {
          api.getGitStatus().then((gs) => {
            if (!isCancelled) setGitStatus(gs);
          }).catch(() => { });
          setGitEventVersion((v) => v + 1);
          if (activeTabRef.current === 'temporal' && viewContextRef.current.kind === 'working-tree') {
            loadCommitsRef.current(temporalFilterPathRef.current, true);
          }
          api.getStatus().then((st) => {
            if (st.watcher_health) setWatcherHealth(st.watcher_health);
            if (coordinator.shouldApplySnapshot(st.revision)) {
              setIsUpdating(true);
              coordinator.recordObservedEventRevision(st.revision);
              setObservedRevision((prev) => Math.max(prev, st.revision));
              api
                .getNetwork()
                .then((newSnap) => applySnapshot(newSnap, ['*']))
                .catch(() => {
                  scheduleSnapshotReconciliation();
                });
            }
          }).catch(() => { });
        }
      },
      (status) => {
        setSseState(status);
        if (status === 'connected') {
          // Re-fetch git status & history on reconnect to reconcile missed Git updates (Defect H)
          api.getGitStatus().then((gs) => {
            if (!isCancelled) setGitStatus(gs);
          }).catch(() => { });
          if (activeTabRef.current === 'temporal') {
            loadCommitsRef.current(temporalFilterPathRef.current, true);
          }
          // Re-fetch status on reconnect to reconcile any missed network updates
          api.getStatus().then((st) => {
            if (st.watcher_health) setWatcherHealth(st.watcher_health);
            if (coordinator.shouldApplySnapshot(st.revision)) {
              setIsUpdating(true);
              coordinator.recordObservedEventRevision(st.revision);
              setObservedRevision((prev) => Math.max(prev, st.revision));
              api
                .getNetwork()
                .then((newSnap) => applySnapshot(newSnap, ['*']))
                .catch(() => {
                  scheduleSnapshotReconciliation();
                });
            }
          }).catch(() => { });
        }
      }
    );

    return () => {
      isCancelled = true;
      applySnapshotRef.current = null;
      if (reconciliationTimerRef.current) {
        clearTimeout(reconciliationTimerRef.current);
        reconciliationTimerRef.current = null;
      }
      unsubscribe();
    };
  }, [sessionInitialized, error, coordinator, scheduleSnapshotReconciliation, showLiveNotice]);

  // Wire CLI session-reuse workspace navigation hook
  useEffect(() => {
    return registerWorkspaceNavigateHandler(({ view, focus }) => {
      if (view === 'temporal') {
        setActiveTab('temporal');
      } else {
        setActiveTab('network');
        setNetworkViewMode(view);
        if (view === '2d' && focus) {
          setNetwork2DView('relationships');
        }
      }

      if (focus) {
        // Clear stale selection/overlay state when CLI explicitly navigates to a new focus target
        setSelectedEdge(null);
        setSelectedCycleGroup(null);
        setActiveDependencyPath(null);
        setSelectedCommit(null);
        setRevealRequest(null);

        const currentSnap = snapshotRef.current;
        if (currentSnap) {
          pendingNavFocusRef.current = null;
          focusResolvedRef.current = true;
          const matched = resolveInitialFocusNode(focus, currentSnap.nodes);
          if (matched) {
            setSelectedNode(matched);
            setFocusNodeId(matched.id);
            setMissingFocusPath(null);
          } else {
            setMissingFocusPath(focus);
          }
        } else {
          pendingNavFocusRef.current = focus;
          focusResolvedRef.current = false;
        }
      }
    });
  }, []);

  // 4. Global Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 1. Ignore if typing in editable element, dialog, or during IME composition
      if (workspaceDestinationOpenRef.current || shouldIgnoreGlobalShortcut(e)) return;
      if (
        e.key === 'Escape' &&
        typeof document !== 'undefined' &&
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }

      // 2. Escape key clears selection
      if (e.key === 'Escape') {
        setSelectedNode(null);
        setSelectedEdge(null);
        setSelectedCommit(null);
        setRevealRequest(null);
        setSelectedCycleGroup(null);
        setActiveDependencyPath(null);
        return;
      }

      // 3. Do not hijack browser shortcuts or modifier key combinations (Cmd/Ctrl/Alt)
      if (hasModifierCombination(e)) return;

      if (e.key === 'c' || e.key === 'C') {
        if (activeTabRef.current === 'network') {
          setKeepGraphCentered((prev) => {
            const next = !prev;
            setAnnouncement(next ? 'Keep centered on' : 'Keep centered off');
            return next;
          });
        }
      } else if (e.key === '1') {
        setActiveTab('network');
      } else if (e.key === '2') {
        setActiveTab('temporal');
      } else if (e.key === 'v' || e.key === 'V') {
        if (activeTabRef.current === 'network') {
          switchNetworkModeRef.current?.();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const exit2DTo3DRef = useRef<(() => void) | null>(null);
  const switchNetworkModeRef = useRef<(() => void) | null>(null);
  const cancelGraphPresentationRef = useRef<(() => void) | null>(null);

  // Mode switching handlers
  const handleSwitchNetworkMode = useCallback(
    (mode: '3d' | '2d') => {
      if (mode === networkViewMode) return;
      cancelGraphPresentationRef.current?.();
      if (mode === '3d') {
        if (networkViewMode === '2d' && exit2DTo3DRef.current) {
          exit2DTo3DRef.current();
          return;
        }
        setNetworkViewMode('3d');
        return;
      }
      if (selectedNode) {
        setRelationshipFocus({ kind: 'file', nodeId: selectedNode.id });
        setMissingFocusPath(null);
      } else if (selectedAreaId) {
        setRelationshipFocus({ kind: 'area', areaId: selectedAreaId });
        setAreaMapFocusedAreaId(selectedAreaId);
        setMissingFocusPath(null);
      }
      setNetworkViewMode('2d');
    },
    [networkViewMode, selectedNode, selectedAreaId]
  );

  const handleSelectNetwork2DView = useCallback(
    (next: Network2DView) => {
      if (next === network2DView) return;
      cancelGraphPresentationRef.current?.();
      if (next === 'relationships') {
        if (selectedNode) {
          setRelationshipFocus({ kind: 'file', nodeId: selectedNode.id });
          setMissingFocusPath(null);
        } else if (selectedAreaId ?? areaMapFocusedAreaId) {
          setRelationshipFocus({ kind: 'area', areaId: (selectedAreaId ?? areaMapFocusedAreaId)! });
          setMissingFocusPath(null);
        } else {
          setRelationshipFocus(null);
        }
      } else {
        if (relationshipFocus?.kind === 'area') {
          setAreaMapFocusedAreaId(relationshipFocus.areaId);
        }
      }
      setNetwork2DView(next);
      updateWorkspacePreferences((prev) => ({ ...prev, network2dView: next }));
    },
    [
      network2DView,
      selectedNode,
      selectedAreaId,
      areaMapFocusedAreaId,
      relationshipFocus,
      updateWorkspacePreferences,
    ]
  );

  switchNetworkModeRef.current = () =>
    handleSwitchNetworkMode(networkViewMode === '2d' ? '3d' : '2d');

  const comparisonModel = useMemo(
    () => (isCompareOpen && comparison ? buildComparisonGraphModel(comparison, compareFilter) : null),
    [isCompareOpen, comparison, compareFilter]
  );

  useEffect(() => {
    setActiveHotspotId(null);
    setHotspotPaths(null);
  }, [comparison?.baseRef, comparison?.targetRef, comparison?.mode, comparison?.selectedCommitSummary?.hash]);

  const architecturePair = comparison ? architectureQuery(comparison) : '';
  useEffect(() => { setArchitectureData(null); setArchitectureSelection(null); setArchitectureLens('files'); setComparisonSide('target'); }, [architecturePair]);
  const architecturePresentation = useMemo(() => {
    if (!comparison || !architectureData || architectureLens === 'files' || !architectureMatchesPair(architectureData, comparison)) return null;
    const sides = canonicalComparisonSnapshots(comparison);
    return buildArchitecturePresentation(architectureData, sides.base, sides.target, architectureLens, architectureSelection, architectureShowUnchanged);
  }, [comparison, architectureData, architectureLens, architectureSelection, architectureShowUnchanged]);
  const comparisonCanonical = useMemo(() => comparison ? canonicalComparisonSnapshots(comparison) : null, [comparison]);
  const comparisonSideSnapshot = comparisonCanonical?.[comparisonSide] ?? null;

  const hasSnapshot = Boolean(snapshot);
  useEffect(() => {
    if (!hasSnapshot) return;
    let active = true;
    api
      .getAiSettings()
      .then((s) => {
        if (!active) return;
        setAiSettings(s);
        setAiConfigGeneration(s.config_generation);
        const configured = s.credential_state === 'stored' || s.credential_state === 'session_only';
        const autoSendForRepo = Boolean(
          s.repo_id &&
          (s.approved_auto_send_repos?.includes(s.repo_id) ||
            (s.transmission_policy?.mode === 'send_on_requested_action' &&
              s.transmission_policy.repo_id === s.repo_id))
        );
        const autoSummaryForRepo = Boolean(
          s.repo_id && s.approved_auto_summary_repos?.includes(s.repo_id)
        );
        setAiReady({
          enabled: s.enabled,
          configured,
          sendOnRequestedAction: autoSendForRepo,
          autoSummariesEnabled: Boolean(s.enabled && s.auto_summaries_enabled),
          autoSummaryApprovedForRepo: autoSummaryForRepo,
          autoSummaryGeneration: s.auto_summary_generation,
          repoId: s.repo_id,
        });
      })
      .catch(() => {
        // Non-blocking: AiTaskPanel treats null as unconfigured until opened
      });
    return () => {
      active = false;
    };
  }, [hasSnapshot]);

  const effectiveComparisonMatchingIds = useMemo(() => {
    if (!comparisonModel) return null;
    if (!hotspotPaths) return comparisonModel.matchingIds;
    const pathSet = new Set(hotspotPaths);
    const filtered = new Set<string>();
    for (const node of comparisonModel.snapshot.nodes) {
      if (comparisonModel.matchingIds.has(node.id) && (pathSet.has(node.relative_path) || pathSet.has(node.id))) {
        filtered.add(node.id);
      }
    }
    return filtered;
  }, [comparisonModel, hotspotPaths]);

  const effectiveComparisonFilterActive = Boolean(
    comparisonModel && (comparisonModel.filterActive || hotspotPaths !== null)
  );

  const graphVisibleCount = useMemo(() => {
    if (!comparisonModel) return 0;
    if (!effectiveComparisonFilterActive) return comparisonModel.snapshot.nodes.length;
    return effectiveComparisonMatchingIds?.size ?? 0;
  }, [comparisonModel, effectiveComparisonFilterActive, effectiveComparisonMatchingIds]);

  const activeSnapshot = useMemo(() => {
    if (architecturePresentation) return architecturePresentation.snapshot;
    if (comparisonModel) return comparisonModel.snapshot;
    const base = viewContext.kind === 'committed' ? committedSnapshot : snapshot;
    return projectSnapshotForScope(base, relationshipScope);
  }, [architecturePresentation, comparisonModel, viewContext, committedSnapshot, snapshot, relationshipScope]);

  const handleRefocusNode2D = useCallback(
    (newNodeId: string) => {
      setFocusHistory((prev) => pushFocusHistory(prev, focusNodeId, newNodeId));
      setFocusNodeId(newNodeId);
      setMissingFocusPath(null);
      const node = activeSnapshot?.nodes.find((n) => n.id === newNodeId);
      if (node) {
        setSelectedNode(node);
      }
    },
    [focusNodeId, activeSnapshot]
  );

  const handleBackFocus2D = useCallback(() => {
    let remaining = [...focusHistory];
    while (remaining.length > 0) {
      const { nextHistory, prevFocusId } = popFocusHistory(remaining);
      remaining = nextHistory;
      if (prevFocusId) {
        const node = activeSnapshot?.nodes.find((n) => n.id === prevFocusId);
        if (node) {
          setFocusHistory(remaining);
          setFocusNodeId(prevFocusId);
          setSelectedNode(node);
          setSelectedEdge(null);
          setMissingFocusPath(null);
          return;
        }
      }
    }
    setFocusHistory([]);
  }, [focusHistory, activeSnapshot]);

  // URL synchronization: waits until session initialization finishes so bootstrap auth
  // and initial focus resolution are never stripped prematurely, and preserves history.state.
  useEffect(() => {
    if (!sessionInitialized || typeof window === 'undefined') return;
    const focusPath =
      networkViewMode === '2d'
        ? activeSnapshot?.nodes.find((n) => n.id === focusNodeId)?.relative_path ?? missingFocusPath ?? null
        : selectedNode?.relative_path ?? null;
    const revParam =
      viewContext.kind === 'committed'
        ? viewContext.commitId
        : pendingInitialRev;
    const newSearch = serializeWorkspaceRoute(
      {
        destination: mainView,
        lastCenter: previousCenterViewRef.current,
        networkViewMode,
        network2dView: networkViewMode === '2d' ? network2DView : null,
        settingsCategory,
        focusPath,
        focusArea: networkViewMode === '2d' && network2DView === 'areas' ? areaMapFocusedAreaId : null,
        rev: revParam,
      },
      window.location.search,
      {
        preservePendingFocus: Boolean(
          !focusResolvedRef.current && (pendingNavFocusRef.current ?? initialParams.initialFocusPath)
        ),
        pendingFocusPath: pendingNavFocusRef.current ?? initialParams.initialFocusPath,
      }
    );
    const cleanUrl = window.location.pathname + (newSearch ? `?${newSearch}` : '') + window.location.hash;
    const currentUrl = window.location.pathname + window.location.search + window.location.hash;
    if (cleanUrl !== currentUrl) {
      window.history.replaceState(window.history.state, '', cleanUrl);
    }
  }, [
    sessionInitialized,
    mainView,
    networkViewMode,
    network2DView,
    settingsCategory,
    focusNodeId,
    selectedNode,
    activeSnapshot,
    missingFocusPath,
    areaMapFocusedAreaId,
    viewContext,
    pendingInitialRev,
    initialParams.initialFocusPath,
  ]);

  const repoStructure = useMemo(
    () => (activeSnapshot ? deriveRepositoryStructure(activeSnapshot.nodes, activeSnapshot.edges) : null),
    [activeSnapshot]
  );

  const folderIndex = useMemo(
    () => (activeSnapshot ? deriveRepositoryFolders(activeSnapshot.nodes) : null),
    [activeSnapshot]
  );

  const reconcileSelectionsToSnapshot = useCallback(
    (targetSnap: GraphSnapshot, { preserveFocus = false }: { preserveFocus?: boolean } = {}) => {
      if (!preserveFocus) {
        setSelectedNode((prev) => reconcileSelectedNodeOnSnapshot(prev, targetSnap.nodes));
      }
      setSelectedEdge((prev) => reconcileSelectedEdgeOnSnapshot(prev, targetSnap.edges));
      const nextStruct = deriveRepositoryStructure(targetSnap.nodes, targetSnap.edges);
      setSelectedAreaIds((prev) =>
        prev.filter((areaId) => reconcileSelectedAreaOnSnapshot(areaId, targetSnap.nodes) !== null)
      );
      setAreaMapFocusedAreaId((prev) => (prev && nextStruct.areaMap.has(prev) ? prev : null));
      setSelectedAreaEdge(null);
      setSelectedCycleGroup(null);
      setActiveDependencyPath(null);
      if (preserveFocus) {
        setSelectedFolderPath(null);
        setFocusHistory([]);
        return;
      }
      setSelectedFolderPath((prev) => {
        if (!prev) return null;
        const nextFolders = deriveRepositoryFolders(targetSnap.nodes);
        return reconcileFolderPath(prev, nextFolders.folderMap);
      });
      setRelationshipFocus((prev) => {
        if (!prev) return null;
        if (prev.kind === 'area') {
          return nextStruct.areaMap.has(prev.areaId) ? prev : null;
        }
        const { nextFocusNodeId, missingNotice } = reconcileFocusNodeOnSnapshot(prev.nodeId, targetSnap.nodes);
        if (missingNotice) setMissingFocusPath(missingNotice);
        return nextFocusNodeId ? { kind: 'file', nodeId: nextFocusNodeId } : null;
      });
      setFocusHistory((prev) => reconcileFocusHistoryOnSnapshot(prev, targetSnap.nodes));
    },
    []
  );

  const openCommittedRevision = useCallback(
    async (revOrCommit: string, displayLabel: string, fullRef?: string) => {
      setIsCompareOpen(false);
      setComparison(null);
      setSelectedComparisonEntry(null);
      compareAbortRef.current?.abort();
      compareReqGenRef.current += 1;

      contextAbortRef.current?.abort();
      const controller = new AbortController();
      contextAbortRef.current = controller;
      const reqGen = ++contextRequestGenRef.current;

      setPendingBranchLabel(displayLabel);
      setBranchSwitchError(null);

      try {
        const resolved = await api.resolveGitRevision(revOrCommit, controller.signal);
        if (reqGen !== contextRequestGenRef.current) return;

        const nextSnap = await api.getNetwork(controller.signal, resolved.commit_id);
        if (reqGen !== contextRequestGenRef.current) return;

        const resolvedDisplayRef =
          /^[0-9a-f]{12,64}$/i.test(displayLabel.trim()) &&
            resolved.commit_id.toLowerCase().startsWith(displayLabel.trim().toLowerCase())
            ? resolved.short_commit_id
            : displayLabel;
        setCommittedSnapshot(nextSnap);
        setViewContext({
          kind: 'committed',
          commitId: resolved.commit_id,
          shortCommitId: resolved.short_commit_id,
          displayRef: resolvedDisplayRef,
          fullRef: fullRef || revOrCommit,
        });
        pendingInitialRevRef.current = null;
        setPendingInitialRev(null);
        setPendingBranchLabel(null);
        const pendingFocusTarget = pendingNavFocusRef.current ?? initialParams.initialFocusPath;
        if (pendingFocusTarget && !focusResolvedRef.current) {
          focusResolvedRef.current = true;
          pendingNavFocusRef.current = null;
          const matched = resolveInitialFocusNode(pendingFocusTarget, nextSnap.nodes);
          if (matched) {
            setSelectedNode(matched);
            setFocusNodeId(matched.id);
            setMissingFocusPath(null);
          } else {
            setMissingFocusPath(pendingFocusTarget);
          }
          reconcileSelectionsToSnapshot(nextSnap, { preserveFocus: true });
        } else {
          reconcileSelectionsToSnapshot(nextSnap);
        }
        loadedHistoryKeyRef.current = '';
        setSelectedCommit(null);
        setSelectedHistorySegment(null);
        setExpandedSegmentIds(new Set());
        setCommits([]);
        setNextCursor(null);
        setHasMoreCommits(false);
        setActiveThemeGroupId(null);
        setActiveThemeMemberHashes(null);
        setAnnouncement(`Switched to committed branch ${displayLabel} (${resolved.short_commit_id})`);
        if (activeTabRef.current === 'temporal') {
          activeRevRef.current = resolved.commit_id;
          void loadCommits(temporalFilterPathRef.current);
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqGen !== contextRequestGenRef.current) return;
        setPendingBranchLabel(null);
        const rawMsg = err instanceof Error ? err.message : 'Failed to load revision';
        const cleanReason = rawMsg.replace(/^API error \d+ on [^:]+:\s*/, '');
        setBranchSwitchError(`Could not load revision '${displayLabel}': ${cleanReason}`);
      }
    },
    [loadCommits, reconcileSelectionsToSnapshot]
  );

  const handleSelectCommittedBranch = useCallback(
    (branch: BranchInfo) => {
      void openCommittedRevision(branch.full_ref, branch.name, branch.full_ref);
    },
    [openCommittedRevision]
  );

  // Restore committed revision from `?rev=` once after session initialization completes
  useEffect(() => {
    if (!sessionInitialized || !initialParams.initialRev || initialRevRestoredRef.current) return;
    initialRevRestoredRef.current = true;
    const restorePromise = openCommittedRevision(
      initialParams.initialRev,
      initialParams.initialRev,
      initialParams.initialRev
    );
    const restoreGen = contextRequestGenRef.current;
    void restorePromise.finally(() => {
      if (contextRequestGenRef.current !== restoreGen) return;
      pendingInitialRevRef.current = null;
      setPendingInitialRev(null);
      // If revision failed to resolve and focus wasn't resolved yet, fall back to resolving against working tree
      const fallbackFocus = pendingNavFocusRef.current ?? initialParams.initialFocusPath;
      if (fallbackFocus && !focusResolvedRef.current && snapshotRef.current) {
        focusResolvedRef.current = true;
        pendingNavFocusRef.current = null;
        const matched = resolveInitialFocusNode(fallbackFocus, snapshotRef.current.nodes);
        if (matched) {
          setSelectedNode(matched);
          setFocusNodeId(matched.id);
          setMissingFocusPath(null);
        } else {
          setMissingFocusPath(fallbackFocus);
        }
      }
    });
  }, [sessionInitialized, initialParams.initialRev, initialParams.initialFocusPath, openCommittedRevision]);

  const handleReturnToWorkingTree = useCallback(() => {
    contextAbortRef.current?.abort();
    contextRequestGenRef.current += 1;
    pendingInitialRevRef.current = null;
    setPendingInitialRev(null);
    setIsCompareOpen(false);
    setComparison(null);
    setSelectedComparisonEntry(null);
    setPendingBranchLabel(null);
    setBranchSwitchError(null);
    setMissingFocusPath(null);
    setViewContext({ kind: 'working-tree' });
    setCommittedSnapshot(null);
    if (snapshotRef.current) {
      reconcileSelectionsToSnapshot(snapshotRef.current);
    }
    loadedHistoryKeyRef.current = '';
    setSelectedCommit(null);
    setSelectedHistorySegment(null);
    setExpandedSegmentIds(new Set());
    setCommits([]);
    setNextCursor(null);
    setHasMoreCommits(false);
    setActiveThemeGroupId(null);
    setActiveThemeMemberHashes(null);
    setAnnouncement('Returned to live working tree');
    if (activeTabRef.current === 'temporal') {
      activeRevRef.current = null;
      void loadCommits(temporalFilterPathRef.current);
    }
  }, [loadCommits, reconcileSelectionsToSnapshot]);

  const runComparison = useCallback(
    async (
      baseRef: string,
      targetRef: string,
      mode: ComparisonMode,
      branchesList: BranchInfo[],
      mergeBase?: string | null,
      pinnedPair?: [string, string]
    ) => {
      compareAbortRef.current?.abort();
      const controller = new AbortController();
      compareAbortRef.current = controller;
      const reqGen = ++compareReqGenRef.current;

      setCompareLoading(true);
      setCompareError(null);
      setSelectedComparisonEntry(null);

      try {
        const result = await api.compareGitBranches(
          pinnedPair?.[0] ?? baseRef,
          pinnedPair?.[1] ?? targetRef,
          mode,
          mergeBase,
          controller.signal
        );
        if (reqGen !== compareReqGenRef.current) return;

        const [baseSnap, targetSnap] = await Promise.all([
          api.getNetwork(controller.signal, result.effective_base_commit),
          api.getNetwork(controller.signal, result.effective_target_commit),
        ]);
        if (reqGen !== compareReqGenRef.current) return;

        const baseInfo = branchesList.find((b) => b.full_ref === baseRef);
        const targetInfo = branchesList.find((b) => b.full_ref === targetRef);

        setComparison({
          baseRef,
          baseName: baseInfo?.name || baseRef.replace(/^refs\/(heads|remotes)\//, ''),
          baseCommitId: result.base_commit,
          targetRef,
          targetName: targetInfo?.name || targetRef.replace(/^refs\/(heads|remotes)\//, ''),
          targetCommitId: result.target_commit,
          mode,
          selectedMergeBase: result.selected_merge_base ?? null,
          result,
          baseSnapshot: baseSnap,
          targetSnapshot: targetSnap,
          selectedCommit: null,
          selectedCommitSummary: null,
        });
        setCompareLoading(false);
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqGen !== compareReqGenRef.current) return;
        setCompareLoading(false);
        setCompareError(err instanceof Error ? err.message : 'Comparison failed');
      }
    },
    []
  );

  const handleOpenCompare = useCallback(async () => {
    compareAbortRef.current?.abort();
    const controller = new AbortController();
    compareAbortRef.current = controller;
    const reqGen = ++compareReqGenRef.current;

    setActiveTab('network');
    setStandaloneCommitComparison(false);
    setSuspendedComparison(null);
    setIsCompareOpen(true);
    setCompareFilter('all');
    setCompareError(null);
    setCompareLoading(true);
    setSelectedNode(null);
    setSelectedEdge(null);
    setSelectedFolderPath(null);
    setSelectedAreaIds([]);
    setSelectedAreaEdge(null);
    setRelationshipFocus(null);
    setAreaMapFocusedAreaId(null);
    setFocusHistory([]);

    try {
      const cat = await api.getGitBranches(controller.signal);
      if (reqGen !== compareReqGenRef.current || !isCompareOpenRef.current) return;
      const branches = cat.branches;
      setCompareBranches(branches);
      setCompareCurrentRef(cat.current_ref ?? null);
      if (branches.length === 0) {
        setCompareLoading(false);
        setCompareError('No committed branches available to compare.');
        return;
      }

      const derived = deriveComparisonBranchChoices(branches, cat.current_ref);
      const preferredBaseRef =
        viewContextRef.current.kind === 'committed'
          ? viewContextRef.current.fullRef
          : cat.current_ref;
      const { baseRef: defaultBase, targetRef: defaultTarget } = pickDefaultComparisonPair(
        derived,
        preferredBaseRef
      );

      setCompareBaseRef(defaultBase);
      setCompareTargetRef(defaultTarget);
      setCompareMode('tip');
      void runComparison(defaultBase, defaultTarget, 'tip', branches);
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (reqGen !== compareReqGenRef.current) return;
      setCompareLoading(false);
      setCompareError(err instanceof Error ? err.message : 'Failed to load branches');
    }
  }, [runComparison]);

  const handleExitCompare = useCallback(() => {
    compareAbortRef.current?.abort();
    compareReqGenRef.current += 1;
    setIsCompareOpen(false);
    setCompareLoading(false);
    setComparison(null);
    setSelectedComparisonEntry(null);
    setActiveHotspotId(null);
    setHotspotPaths(null);
    setCompareError(null);
    setSelectedNode(null);
    setSelectedEdge(null);
    setArchitectureData(null);
    setArchitectureLens('files');
    setArchitectureSelection(null);
    setRelationshipFocus(null);
    setAreaMapFocusedAreaId(null);
    setFocusHistory([]);
  }, []);

  // Refresh branch catalog metadata for History & Compare views without mutating pinned comparison results.
  useEffect(() => {
    if (!hasSnapshot) return;
    if (!isCompareOpen && activeTab !== 'temporal') return;
    if (isCompareOpen && standaloneCommitComparison && gitEventVersion > 0) return;
    const ctrl = new AbortController();
    api
      .getGitBranches(ctrl.signal)
      .then((cat) => {
        if (!ctrl.signal.aborted) {
          setCompareBranches(cat.branches);
          setCompareCurrentRef(cat.current_ref ?? null);
        }
      })
      .catch(() => { });
    return () => ctrl.abort();
  }, [hasSnapshot, isCompareOpen, activeTab, standaloneCommitComparison, gitEventVersion]);

  const handleSelectComparisonCommit = useCallback(
    async (commit: CommitSummary, parentIndex = 0) => {
      if (!comparison) return;
      compareAbortRef.current?.abort();
      const controller = new AbortController();
      compareAbortRef.current = controller;
      const reqGen = ++compareReqGenRef.current;

      setCompareLoading(true);
      setCompareError(null);
      setSelectedComparisonEntry(null);

      try {
        const commitComp = await api.getGitCommitComparison(
          commit.hash,
          parentIndex,
          controller.signal
        );
        if (reqGen !== compareReqGenRef.current) return;

        const [targetSnap, baseSnap] = await Promise.all([
          api.getNetwork(controller.signal, commitComp.commit_hash),
          commitComp.selected_parent_hash
            ? api.getNetwork(controller.signal, commitComp.selected_parent_hash)
            : Promise.resolve(null),
        ]);
        if (reqGen !== compareReqGenRef.current) return;

        setComparison((prev) =>
          prev
            ? {
              ...prev,
              selectedCommit: commitComp,
              selectedCommitSummary: commit,
              commitBaseSnapshot: baseSnap,
              commitTargetSnapshot: targetSnap,
            }
            : null
        );
        setCompareLoading(false);
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (reqGen !== compareReqGenRef.current) return;
        setCompareLoading(false);
        setCompareError(err instanceof Error ? err.message : 'Failed to load commit diff');
      }
    },
    [comparison]
  );

  const clearHistoryCompareResults = useCallback(() => {
    historyCompareAbortRef.current?.abort();
    historyMembershipAbortRef.current?.abort();
    historyCompareGenRef.current += 1;
    attemptedMembershipHashesRef.current = { pairKey: '', hashes: new Set() };
    setHistoryComparison(null);
    setHistoryComparisonMembership(null);
    setHistoryMembershipMap({});
    setHistoryComparisonLoading(false);
    setHistoryComparisonError(null);
    setHistorySelectedEntry(null);
  }, []);

  const ensureHistoryPaneVisible = useCallback(() => {
    setHistoryMobilePane('details');
    updateLayoutPrefs((prev) =>
      prev.historyComparePaneMode === 'hidden'
        ? { ...prev, historyComparePaneMode: 'docked' }
        : prev
    );
  }, [updateLayoutPrefs]);

  const runHistoryCommitPairComparison = useCallback(
    async (
      baseHash: string,
      targetHash: string,
      mode: ComparisonMode = 'tip',
      mergeBase?: string | null
    ) => {
      if (!baseHash || !targetHash) return;
      historyCompareAbortRef.current?.abort();
      const controller = new AbortController();
      historyCompareAbortRef.current = controller;
      const gen = ++historyCompareGenRef.current;

      setSameCommitPromptOpen(false);
      setHistoryCompareDraft((prev) => {
        const next = setDraftEndpointPair(prev, baseHash, targetHash, mode);
        return mergeBase !== undefined ? setDraftSelectedMergeBase(next, mergeBase) : next;
      });
      setHistorySelectedEntry(null);
      setHistoryCompareFilter('all');
      setHistoryComparisonLoading(true);
      setHistoryComparisonError(null);
      ensureHistoryPaneVisible();

      try {
        const result = await api.compareGitBranches(
          baseHash,
          targetHash,
          mode,
          mergeBase,
          controller.signal
        );
        if (gen !== historyCompareGenRef.current) return;

        const batchIds = commits.slice(0, 200).map((c) => c.hash);
        const [baseSnap, targetSnap, membership] = await Promise.all([
          api.getNetwork(controller.signal, result.effective_base_commit),
          result.effective_target_commit === result.effective_base_commit
            ? Promise.resolve<GraphSnapshot | null>(null)
            : api.getNetwork(controller.signal, result.effective_target_commit),
          batchIds.length > 0
            ? api
              .getGitCompareMembership(baseHash, targetHash, batchIds, controller.signal)
              .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (gen !== historyCompareGenRef.current) return;

        const baseSummary = commits.find((c) => c.hash.toLowerCase() === baseHash.toLowerCase()) ?? null;
        const targetSummary = commits.find((c) => c.hash.toLowerCase() === targetHash.toLowerCase()) ?? null;
        const resolvedTargetSnap = targetSnap ?? baseSnap;

        setHistoryComparison({
          scopeKind: 'commit_pair',
          originContext: 'history',
          baseRef: baseHash,
          baseName: baseSummary ? `${baseSummary.short_hash}` : baseHash.slice(0, 7),
          baseCommitId: result.base_commit,
          targetRef: targetHash,
          targetName: targetSummary ? `${targetSummary.short_hash}` : targetHash.slice(0, 7),
          targetCommitId: result.target_commit,
          mode,
          selectedMergeBase: result.selected_merge_base ?? null,
          result,
          baseSnapshot: baseSnap,
          targetSnapshot: resolvedTargetSnap,
          selectedCommit: null,
          selectedCommitSummary: null,
          baseCommitSummary: baseSummary,
          targetCommitSummary: targetSummary,
        });
        setHistoryComparisonMembership(membership);
        if (membership) {
          const map: Record<string, CommitMembershipStatus> = {};
          for (const e of membership.entries) {
            map[e.commit_id] = e.status;
          }
          setHistoryMembershipMap(map);
        } else {
          setHistoryMembershipMap({});
        }
        setHistoryComparisonLoading(false);
        setAnnouncement(
          `Compared ${baseHash.slice(0, 7)} and ${targetHash.slice(0, 7)}: ${result.files.length} changed files.`
        );
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (gen !== historyCompareGenRef.current) return;
        setHistoryComparison(null);
        setHistoryComparisonLoading(false);
        setHistoryComparisonError(
          err instanceof Error ? err.message : 'Commit comparison failed.'
        );
      }
    },
    [commits, ensureHistoryPaneVisible]
  );

  const applyHistoryEndpointRole = useCallback(
    (role: ComparisonEndpointRole, hash: string) => {
      setSameCommitPromptOpen(false);
      const next = setDraftEndpointRole(historyCompareDraft, role, hash);
      setHistoryCompareDraft(next);
      ensureHistoryPaneVisible();
      if (isDraftComplete(next) && next.baseHash && next.targetHash) {
        void runHistoryCommitPairComparison(next.baseHash, next.targetHash, next.mode);
      } else {
        clearHistoryCompareResults();
        setAnnouncement(
          role === 'base'
            ? `Base A ${hash.slice(0, 7)} selected. Select Target B.`
            : `Target B ${hash.slice(0, 7)} selected. Select Base A.`
        );
      }
    },
    [clearHistoryCompareResults, ensureHistoryPaneVisible, historyCompareDraft, runHistoryCommitPairComparison]
  );

  const applyHistoryEndpointRelease = useCallback(
    (role: ComparisonEndpointRole) => {
      setSameCommitPromptOpen(false);
      const next = releaseEndpointRole(historyCompareDraft, role);
      setHistoryCompareDraft(next);
      clearHistoryCompareResults();
      setAnnouncement(
        role === 'base'
          ? 'Released Base A. Select a replacement Base A commit.'
          : 'Released Target B. Select a replacement Target B commit.'
      );
    },
    [clearHistoryCompareResults, historyCompareDraft]
  );

  const handleCompareHistoryCommit = useCallback(
    async (commit: CommitSummary, parentIndex = 0) => {
      historyCompareAbortRef.current?.abort();
      const controller = new AbortController();
      historyCompareAbortRef.current = controller;
      const generation = ++historyCompareGenRef.current;

      setSameCommitPromptOpen(false);
      setHistoryCompareDraft((prev) =>
        startCommitParentComparison(
          prev,
          commit.hash,
          commit.parent_hashes[parentIndex] ?? null,
          parentIndex
        )
      );
      setActiveTab('temporal');
      setHistorySelectedEntry(null);
      setHistoryCompareFilter('all');
      setHistoryComparisonLoading(true);
      setHistoryComparisonError(null);
      ensureHistoryPaneVisible();

      try {
        const commitResult = await api.getGitCommitComparison(
          commit.hash,
          parentIndex,
          controller.signal
        );
        if (generation !== historyCompareGenRef.current) return;

        const [targetSnap, baseSnap] = await Promise.all([
          api.getNetwork(controller.signal, commitResult.commit_hash),
          commitResult.selected_parent_hash
            ? api.getNetwork(controller.signal, commitResult.selected_parent_hash)
            : Promise.resolve(null),
        ]);
        if (generation !== historyCompareGenRef.current) return;

        const state = buildCommitParentComparisonState({
          commit,
          commitComparison: commitResult,
          baseSnapshot: baseSnap,
          targetSnapshot: targetSnap,
          originContext: 'history',
        });
        setHistoryComparison(state);
        setHistoryComparisonMembership(null);
        const parentMap: Record<string, CommitMembershipStatus> = {};
        parentMap[commitResult.commit_hash] = 'target_only';
        if (commitResult.selected_parent_hash) {
          parentMap[commitResult.selected_parent_hash] = 'shared';
        }
        setHistoryMembershipMap(parentMap);
        setHistoryComparisonLoading(false);
        setAnnouncement(
          `Comparing ${commitResult.short_hash} with ${commitResult.is_root_commit ? 'empty tree' : 'parent'}.`
        );
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (generation !== historyCompareGenRef.current) return;
        setHistoryComparison(null);
        setHistoryComparisonLoading(false);
        setHistoryComparisonError(
          err instanceof Error ? err.message : 'Commit comparison failed.'
        );
      }
    },
    []
  );

  // Clear Evolution segment state cleanly when file history filter changes
  useEffect(() => {
    setSelectedHistorySegment(null);
    setExpandedSegmentIds(new Set());
  }, [temporalFilterPath]);

  // Classify newly loaded/paginated commits against active commit_pair comparison
  useEffect(() => {
    if (!historyComparison || historyComparison.scopeKind !== 'commit_pair') return;
    const pairKey = `${historyComparison.baseCommitId}..${historyComparison.targetCommitId}`;
    if (attemptedMembershipHashesRef.current.pairKey !== pairKey) {
      attemptedMembershipHashesRef.current = { pairKey, hashes: new Set() };
    }
    const missing = commits
      .filter(
        (c) =>
          historyMembershipMap[c.hash] === undefined &&
          !attemptedMembershipHashesRef.current.hashes.has(c.hash),
      )
      .slice(0, 200)
      .map((c) => c.hash);
    if (missing.length === 0) return;

    historyMembershipAbortRef.current?.abort();
    const ctrl = new AbortController();
    historyMembershipAbortRef.current = ctrl;
    api
      .getGitCompareMembership(
        historyComparison.baseCommitId,
        historyComparison.targetCommitId,
        missing,
        ctrl.signal
      )
      .then((res) => {
        if (ctrl.signal.aborted) return;
        // Mark attempted only after successful completion so aborts never poison hashes
        missing.forEach((h) => attemptedMembershipHashesRef.current.hashes.add(h));
        setHistoryComparisonMembership((prev) =>
          prev ? { ...prev, truncated: prev.truncated || res.truncated } : res
        );
        setHistoryMembershipMap((prev) => {
          const next = { ...prev };
          for (const e of res.entries) {
            next[e.commit_id] = e.status;
          }
          return next;
        });
      })
      .catch(() => { });
    return () => ctrl.abort();
  }, [commits, historyComparison, historyMembershipMap]);

  const handleExitHistoryCompare = useCallback(() => {
    clearHistoryCompareResults();
    setSameCommitPromptOpen(false);
    setHistoryCompareDraft((prev) => exitComparisonSession(prev));
    setComparisonPresentation(resetPresentationOnExit());
    setAnnouncement('Exited History commit comparison');
  }, [clearHistoryCompareResults]);

  const handleSelectThemeGroup = useCallback((groupId: string | null, memberHashes: string[]) => {
    setActiveThemeGroupId(groupId);
    setActiveThemeMemberHashes(
      groupId && memberHashes.length > 0
        ? new Set(memberHashes.map((h) => h.toLowerCase()))
        : null
    );
  }, []);

  const handleStartHistoryPairCompare = useCallback((initialBase?: CommitSummary | null) => {
    const base = initialBase ?? selectedCommit ?? null;
    clearHistoryCompareResults();
    setSameCommitPromptOpen(false);
    setHistoryCompareDraft((prev) => startPairComparisonSession(prev, base?.hash ?? null));
    ensureHistoryPaneVisible();
    if (base) {
      setSelectedCommit(base);
      setAnnouncement(
        `Base commit ${base.short_hash} selected. Click another commit in History to compare.`
      );
    } else {
      setAnnouncement('Select a Base commit in History to start comparison.');
    }
  }, [clearHistoryCompareResults, ensureHistoryPaneVisible, selectedCommit]);

  const handleSelectHistoryTemporalCommit = useCallback(
    (commit: CommitSummary | null) => {
      if (commit) {
        setSelectedHistorySegment(null);
      }
      if (!commit) {
        if (!historyCompareDraft.sessionActive && !historyComparison) {
          setSelectedCommit(null);
        }
        return;
      }
      const outcome = handleTimelineCommitClick(historyCompareDraft, commit.hash);
      if (outcome.action === 'released_endpoint') {
        setSelectedCommit(commit);
        applyHistoryEndpointRelease(outcome.role);
        return;
      }
      if (outcome.action === 'picked_endpoint') {
        setSelectedCommit(commit);
        applyHistoryEndpointRole(outcome.role, commit.hash);
        return;
      }
      if (outcome.action === 'same_commit_prompt') {
        setSelectedCommit(commit);
        setSameCommitPromptOpen(true);
        ensureHistoryPaneVisible();
        setAnnouncement('Same commit is assigned to both Base A and Target B. Choose which role to release.');
        return;
      }
      setSelectedCommit(commit);
    },
    [
      applyHistoryEndpointRelease,
      applyHistoryEndpointRole,
      ensureHistoryPaneVisible,
      historyCompareDraft,
      historyComparison,
    ]
  );

  const handleDrillOutHistoryComparisonToNetwork = useCallback(() => {
    if (!historyComparison) return;
    const isParent = historyComparison.scopeKind === 'commit_parent';
    setSuspendedComparison(null);
    setStandaloneCommitComparison(isParent);
    setComparison({ ...historyComparison, originContext: 'history' });
    setCompareBaseRef(historyComparison.baseCommitId);
    setCompareTargetRef(historyComparison.targetCommitId);
    setCompareMode(historyComparison.mode);
    setCompareFilter(historyCompareFilter);
    setSelectedComparisonEntry(historySelectedEntry);
    setIsCompareOpen(true);
    setActiveTab('network');
  }, [historyComparison, historyCompareFilter, historySelectedEntry]);

  const handleBackToBranchTips = useCallback(() => {
    if (standaloneCommitComparison || comparison?.originContext === 'history') {
      setIsCompareOpen(false);
      setComparison(null);
      setStandaloneCommitComparison(false);
      setActiveTab('temporal');
      return;
    }
    compareAbortRef.current?.abort();
    compareReqGenRef.current += 1;
    setCompareLoading(false);
    setSelectedComparisonEntry(null);
    setComparison((prev) =>
      prev
        ? {
          ...prev,
          selectedCommit: null,
          selectedCommitSummary: null,
          commitBaseSnapshot: null,
          commitTargetSnapshot: null,
        }
        : null
    );
  }, [standaloneCommitComparison, comparison?.originContext]);

  // Selection handlers (Decoupled from camera focus!)
  const handleSelectFolder = useCallback((folderPath: string | null) => {
    setSelectedFolderPath(folderPath);
    if (folderPath) {
      setSelectedNode(null);
      setSelectedEdge(null);
      setSelectedAreaEdge(null);
      setSelectedCycleGroup(null);
      setSelectedAreaIds([]);
    }
  }, []);

  const handleSelectNode = useCallback(
    (node: FileNode | null, options?: { reveal?: boolean; preserveFolder?: boolean }) => {
      setSelectedNode(node);
      if (node) {
        setSelectedEdge(null);
        setSelectedAreaEdge(null);
        setSelectedCycleGroup(null);
        if (!options?.preserveFolder) {
          setSelectedFolderPath(null);
        }
      }
      if (node && options?.reveal) {
        setRevealRequest({
          nodeId: node.id,
          timestamp: performance.now(),
          onlyIfOutside: false,
        });
      }
    },
    []
  );

  const handleExplicitRevealNode = useCallback((nodeId: string) => {
    setRevealRequest({
      nodeId,
      timestamp: performance.now(),
      onlyIfOutside: false,
    });
  }, []);

  const handleSelectEdge = useCallback((edge: DependencyEdge | null) => {
    setSelectedEdge(edge);
    if (edge) {
      setSelectedNode(null);
      setSelectedAreaEdge(null);
      setSelectedFolderPath(null);
    }
  }, []);

  const handleSelectArea = useCallback((areaId: string | null) => {
    setSelectedAreaIds(areaId ? [areaId] : []);
    setSelectedAreaEdge(null);
    if (areaId) {
      setSelectedNode(null);
      setSelectedEdge(null);
      setSelectedFolderPath(null);
      setSelectedCycleGroup(null);
    }
  }, []);

  const selectAreaInActiveView = useCallback(
    (areaId: string | null) => {
      handleSelectArea(areaId);
      if (networkViewMode === '2d') {
        if (network2DView === 'areas') {
          setAreaMapFocusedAreaId(areaId);
        } else if (network2DView === 'relationships') {
          setRelationshipFocus(areaId ? { kind: 'area', areaId } : null);
        }
      }
    },
    [handleSelectArea, networkViewMode, network2DView]
  );

  const handleSelectAreaEdge = useCallback((edge: AreaEdge | null) => {
    setSelectedAreaEdge(edge);
    if (edge) {
      setSelectedNode(null);
      setSelectedEdge(null);
      setSelectedFolderPath(null);
      setSelectedAreaIds((prev) => (prev.length === 1 ? prev : [edge.sourceAreaId]));
    }
  }, []);

  const handleToggleArea = useCallback((areaId: string) => {
    setSelectedAreaIds((prev) =>
      prev.includes(areaId)
        ? prev.filter((id) => id !== areaId)
        : [...prev, areaId]
    );
    setSelectedNode(null);
    setSelectedEdge(null);
    setSelectedAreaEdge(null);
    setSelectedFolderPath(null);
  }, []);

  const handleClearAreas = useCallback(() => {
    setSelectedAreaIds([]);
    setSelectedAreaEdge(null);
    setRelationshipFocus(null);
    setAreaMapFocusedAreaId(null);
    setFocusHistory([]);
  }, []);

  const [spatialMorphActive, setSpatialMorphActive] = useState(false);
  const morphCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const morphGenRef = useRef(0);
  const morphRafRef = useRef<number | null>(null);
  const spatialMorphDirRef = useRef<'3d-to-2d' | '2d-to-3d'>('3d-to-2d');

  const cancelSpatialMorph = useCallback(() => {
    morphGenRef.current += 1;
    if (morphRafRef.current !== null) {
      cancelAnimationFrame(morphRafRef.current);
      morphRafRef.current = null;
    }
    setSpatialMorphActive(false);
    if (typeof window !== 'undefined') {
      const dbg = (window as unknown as { __prebaseSpatialTransitionDebug?: { phase: string } }).__prebaseSpatialTransitionDebug;
      if (dbg && dbg.phase === 'morphing') {
        dbg.phase = 'cancelled';
      }
    }
  }, []);

  useEffect(() => {
    const wrongMode =
      (spatialMorphDirRef.current === '3d-to-2d' && networkViewMode !== '2d') ||
      (spatialMorphDirRef.current === '2d-to-3d' && networkViewMode !== '3d');
    if (!motionPolicy.motionEnabled || wrongMode || activeTab !== 'network' || isAiSettingsOpen || isAnalysisOpen) {
      cancelSpatialMorph();
    }
  }, [motionPolicy.motionEnabled, networkViewMode, activeTab, isAiSettingsOpen, isAnalysisOpen, cancelSpatialMorph]);

  cancelGraphPresentationRef.current = cancelSpatialMorph;

  // A captured morph is valid only for the snapshot and stage it measured.
  // Resize/revision invalidation retires its generation before another RAF.
  useEffect(() => {
    const invalidate = () => cancelSpatialMorph();
    window.addEventListener('resize', invalidate);
    return () => {
      window.removeEventListener('resize', invalidate);
      cancelSpatialMorph();
    };
  }, [activeSnapshot, cancelSpatialMorph]);

  useEffect(() => () => cancelSpatialMorph(), [cancelSpatialMorph]);

  const handleDrillDownIntent = useCallback(
    (intent: SpatialActivationIntent) => {
      cancelSpatialMorph();
      spatialMorphDirRef.current = '3d-to-2d';
      const gen = ++morphGenRef.current;

      if (intent.target.kind === 'file') {
        setSelectedNode(intent.target.node);
        setSelectedAreaIds([]);
        setSelectedEdge(null);
        setSelectedAreaEdge(null);
        setSelectedCycleGroup(null);
        setSelectedFolderPath(null);
        setRelationshipFocus({ kind: 'file', nodeId: intent.target.node.id });
        setNetwork2DView('relationships');
        setMissingFocusPath(null);
      } else {
        setSelectedAreaIds([intent.target.areaId]);
        setSelectedNode(null);
        setSelectedEdge(null);
        setSelectedAreaEdge(null);
        setSelectedCycleGroup(null);
        setSelectedFolderPath(null);
        setRelationshipFocus({ kind: 'area', areaId: intent.target.areaId });
        setAreaMapFocusedAreaId(intent.target.areaId);
        setMissingFocusPath(null);
      }
      setNetworkViewMode('2d');

      const targetId = intent.target.kind === 'file' ? intent.target.node.id : intent.target.areaId;
      // Area map hubs and relationship cards have different topology. Never
      // synthesize a relationship frame on the way to an area-map destination.
      if (!motionPolicy.motionEnabled || !activeSnapshot || intent.target.kind === 'area') {
        if (typeof window !== 'undefined') {
          (window as unknown as { __prebaseSpatialTransitionDebug?: unknown }).__prebaseSpatialTransitionDebug = {
            phase: 'committed',
            generation: gen,
            targetKind: intent.target.kind,
            targetId,
            durationMs: 0,
            frames: [],
          };
        }
        return;
      }

      const plan = buildSpatialMorphPlan(
        intent,
        activeSnapshot,
        repoStructure,
        relationshipNetworkPreset,
        nodeAppearance
      );
      if (!plan || plan.arrangement !== 'network') {
        // Horizontal layout owns its measured ready frame; a predicted spatial
        // interpolation cannot truthfully represent that different geometry.
        if (typeof window !== 'undefined') {
          (window as unknown as { __prebaseSpatialTransitionDebug?: unknown }).__prebaseSpatialTransitionDebug = {
            phase: 'committed', generation: gen, targetKind: intent.target.kind,
            targetId, durationMs: 0, frames: [],
          };
        }
        return;
      }

      const durationMs = 420;
      const startTime = performance.now();
      const focusSource = intent.sourceFrame.marksById.get(targetId);
      const focusStart = focusSource
        ? { x: focusSource.screenX, y: focusSource.screenY, r: focusSource.radius }
        : { x: plan.stageWidth / 2, y: plan.stageHeight / 2, r: 16 };
      const framesLog: Array<{ t: number; focusScreenX: number; focusScreenY: number; matchedCount: number }> = [];

      if (typeof window !== 'undefined') {
        (window as unknown as { __prebaseSpatialTransitionDebug?: unknown }).__prebaseSpatialTransitionDebug = {
          phase: 'morphing',
          generation: gen,
          targetKind: intent.target.kind,
          targetId,
          durationMs,
          frames: framesLog,
        };
      }

      setSpatialMorphActive(true);
      const isLightTheme = theme === 'light';

      const step = (now: number) => {
        if (morphGenRef.current !== gen) return;
        const rawT = Math.min(1, Math.max(0, (now - startTime) / durationMs));
        const ease = 1 - Math.pow(1 - rawT, 3);

        const canvas = morphCanvasRef.current;
        if (canvas) {
          const dpr = window.devicePixelRatio || 1;
          const w = plan.stageWidth;
          const h = plan.stageHeight;
          if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
          }
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.save();
            ctx.scale(dpr, dpr);
            ctx.clearRect(0, 0, w, h);

            // 1. Fade out unmatched source marks early
            const targetIds = new Set(plan.marks.map((m) => m.id));
            if (rawT < 0.45) {
              const fadeAlpha = Math.max(0, 1 - rawT / 0.45) * 0.6;
              ctx.save();
              for (const srcMark of intent.sourceFrame.marksById.values()) {
                if (targetIds.has(srcMark.id)) continue;
                ctx.globalAlpha = fadeAlpha * srcMark.alpha;
                ctx.beginPath();
                ctx.arc(srcMark.screenX, srcMark.screenY, srcMark.radius, 0, Math.PI * 2);
                ctx.fillStyle = isLightTheme ? '#94a3b8' : '#475569';
                ctx.fill();
              }
              ctx.restore();
            }

            // 2. Compute current interpolated positions for target marks
            const currentPos = new Map<string, { x: number; y: number; r: number; alpha: number }>();
            let matchedCount = 0;
            for (const m of plan.marks) {
              const src = intent.sourceFrame.marksById.get(m.id);
              if (src) {
                matchedCount += 1;
                currentPos.set(m.id, {
                  x: src.screenX + (m.targetX - src.screenX) * ease,
                  y: src.screenY + (m.targetY - src.screenY) * ease,
                  r: src.radius + (m.targetRadius - src.radius) * ease,
                  alpha: m.isFocus ? 1 : Math.min(1, 0.7 + 0.3 * ease),
                });
              } else {
                const startX = focusStart.x + (m.targetX - focusStart.x) * 0.25;
                const startY = focusStart.y + (m.targetY - focusStart.y) * 0.25;
                currentPos.set(m.id, {
                  x: startX + (m.targetX - startX) * ease,
                  y: startY + (m.targetY - startY) * ease,
                  r: Math.max(3, m.targetRadius * (0.5 + 0.5 * ease)),
                  alpha: Math.min(1, ease),
                });
              }
            }

            // 3. Fade in matched edges in second half
            if (rawT > 0.3) {
              const edgeAlpha = Math.min(0.65, ((rawT - 0.3) / 0.7) * 0.65);
              ctx.save();
              ctx.globalAlpha = edgeAlpha;
              ctx.strokeStyle = isLightTheme ? '#64748b' : '#64748b';
              ctx.lineWidth = 1.25;
              for (const edge of plan.edges) {
                const sp = currentPos.get(edge.sourceId);
                const tp = currentPos.get(edge.targetId);
                if (!sp || !tp) continue;
                ctx.beginPath();
                ctx.moveTo(sp.x, sp.y);
                ctx.lineTo(tp.x, tp.y);
                ctx.stroke();
              }
              ctx.restore();
            }

            // 4. Draw interpolated marks (focus last/topmost)
            const ordered = [...plan.marks].sort((a, b) => (a.isFocus ? 1 : 0) - (b.isFocus ? 1 : 0));
            for (const m of ordered) {
              const pos = currentPos.get(m.id);
              if (!pos) continue;
              ctx.save();
              ctx.globalAlpha = pos.alpha;
              ctx.beginPath();
              ctx.arc(pos.x, pos.y, pos.r, 0, Math.PI * 2);
              ctx.fillStyle = m.isFocus
                ? (isLightTheme ? '#ffffff' : '#111827')
                : (isLightTheme ? '#ffffff' : '#0f172a');
              ctx.fill();
              ctx.lineWidth = m.isFocus ? 2.2 : 1.5;
              ctx.strokeStyle = m.color;
              ctx.stroke();
              if (m.isFocus) {
                ctx.font = '600 12.5px system-ui, -apple-system, sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'top';
                ctx.fillStyle = isLightTheme ? '#0f172a' : '#f8fafc';
                ctx.fillText(m.label, pos.x, pos.y + pos.r + 5);
                if (framesLog.length < 120) {
                  framesLog.push({
                    t: Math.round(now - startTime),
                    focusScreenX: pos.x,
                    focusScreenY: pos.y,
                    matchedCount,
                  });
                }
              }
              ctx.restore();
            }

            ctx.restore();
          }
        }

        if (rawT < 1) {
          morphRafRef.current = requestAnimationFrame(step);
        } else {
          morphRafRef.current = null;
          setSpatialMorphActive(false);
          if (typeof window !== 'undefined') {
            const dbg = (window as unknown as { __prebaseSpatialTransitionDebug?: { phase: string } }).__prebaseSpatialTransitionDebug;
            if (dbg) dbg.phase = 'committed';
          }
        }
      };

      morphRafRef.current = requestAnimationFrame(step);
    },
    [cancelSpatialMorph, motionPolicy.motionEnabled, activeSnapshot, repoStructure, relationshipNetworkPreset, nodeAppearance, theme]
  );

  const handleReturnTo2DOverview = useCallback(() => {
    cancelSpatialMorph();
    setSelectedNode(null);
    setSelectedEdge(null);
    setSelectedAreaIds([]);
    setSelectedAreaEdge(null);
    setRelationshipFocus(null);
    setAreaMapFocusedAreaId(null);
    setFocusHistory([]);
    setSelectedFolderPath(null);
    setSelectedCycleGroup(null);
    setMissingFocusPath(null);
    setNetwork2DView('areas');
    setAnnouncement('Returned to 2D Repository Overview');
  }, [cancelSpatialMorph]);

  const handleExit2DTo3DOverview = useCallback(() => {
    cancelSpatialMorph();
    spatialMorphDirRef.current = '2d-to-3d';
    const gen = ++morphGenRef.current;
    const captured2D = relationshipCaptureRef.current?.() ?? null;
    const revisionKey = `${activeSnapshot?.repository_id ?? ''}:${activeSnapshot?.revision ?? 0}`;
    const captured3D = networkOverviewCaptureRef.current?.() ?? null;
    const matchingStage = captured2D && captured3D && captured3D.revisionKey === revisionKey &&
      captured3D.stageWidth === captured2D.stageWidth && captured3D.stageHeight === captured2D.stageHeight;
    const source2D = network2DView === 'relationships' && effective2DArrangement === 'network' &&
      captured2D?.revisionKey === revisionKey && matchingStage ? captured2D : null;

    // Atomic selection & focus cleanup so 3D overview lands unselected
    setSelectedNode(null);
    setSelectedEdge(null);
    setSelectedAreaIds([]);
    setSelectedAreaEdge(null);
    setRelationshipFocus(null);
    setAreaMapFocusedAreaId(null);
    setFocusHistory([]);
    setSelectedFolderPath(null);
    setSelectedCycleGroup(null);
    setActiveDependencyPath(null);
    setMissingFocusPath(null);
    setNetworkViewMode('3d');
    setAnnouncement('Returned to 3D Repository Overview');

    if (!motionPolicy.motionEnabled || !source2D || source2D.marksById.size === 0) {
      if (typeof window !== 'undefined') {
        (window as unknown as { __prebaseSpatialTransitionDebug?: unknown }).__prebaseSpatialTransitionDebug = {
          phase: 'committed',
          direction: '2d-to-3d',
          generation: gen,
          durationMs: 0,
          frames: [],
        };
      }
      return;
    }

    const durationMs = 420;
    const startTime = performance.now();
    const framesLog: Array<{ t: number; focusScreenX: number; focusScreenY: number; matchedCount: number }> = [];
    const primarySource =
      Array.from(source2D.marksById.values()).find((m) => m.isFocus) ??
      Array.from(source2D.marksById.values())[0];

    if (typeof window !== 'undefined') {
      (window as unknown as { __prebaseSpatialTransitionDebug?: unknown }).__prebaseSpatialTransitionDebug = {
        phase: 'morphing',
        direction: '2d-to-3d',
        generation: gen,
        durationMs,
        frames: framesLog,
      };
    }

    setSpatialMorphActive(true);
    const isLightTheme = theme === 'light';
    let target3D: import('../graphs/relationship/spatialTransition').SpatialSourceFrame | null = null;

    const step = (now: number) => {
      if (morphGenRef.current !== gen) return;
      if (!target3D) {
        const candidate = networkOverviewCaptureRef.current?.() ?? null;
        target3D = candidate?.revisionKey === revisionKey &&
          candidate.stageWidth === source2D.stageWidth &&
          candidate.stageHeight === source2D.stageHeight ? candidate : null;
      }
      const rawT = Math.min(1, Math.max(0, (now - startTime) / durationMs));
      const ease = 1 - Math.pow(1 - rawT, 3);

      const canvas = morphCanvasRef.current;
      if (canvas) {
        const dpr = window.devicePixelRatio || 1;
        const w = target3D?.stageWidth || source2D.stageWidth;
        const h = target3D?.stageHeight || source2D.stageHeight;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
          canvas.width = Math.round(w * dpr);
          canvas.height = Math.round(h * dpr);
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.save();
          ctx.scale(dpr, dpr);
          ctx.clearRect(0, 0, w, h);

          // 1. Fade in unmatched 3D overview marks
          if (target3D && rawT > 0.2) {
            const bgAlpha = Math.min(0.85, ((rawT - 0.2) / 0.8) * 0.85);
            ctx.save();
            for (const dst of target3D.marksById.values()) {
              if (source2D.marksById.has(dst.id)) continue;
              ctx.globalAlpha = bgAlpha * dst.alpha;
              ctx.beginPath();
              ctx.arc(dst.screenX, dst.screenY, dst.radius, 0, Math.PI * 2);
              ctx.fillStyle = isLightTheme ? '#94a3b8' : '#475569';
              ctx.fill();
            }
            ctx.restore();
          }

          // 2. Interpolate matched 2D marks -> 3D overview positions, and fade unmatched 2D marks
          let matchedCount = 0;
          let loggedFrame = false;
          for (const src of source2D.marksById.values()) {
            const dst = target3D?.marksById.get(src.id);
            if (dst) {
              matchedCount += 1;
              const x = src.screenX + (dst.screenX - src.screenX) * ease;
              const y = src.screenY + (dst.screenY - src.screenY) * ease;
              const r = src.radius + (dst.radius - src.radius) * ease;
              const alpha = Math.max(0.25, 1 - 0.15 * ease);

              ctx.save();
              ctx.globalAlpha = alpha;
              if (src.cardWidth && src.cardHeight && rawT < 0.5) {
                const cardFade = 1 - rawT / 0.5;
                ctx.globalAlpha = alpha * cardFade;
                ctx.beginPath();
                ctx.roundRect(x - src.cardWidth / 2, y - src.cardHeight / 2, src.cardWidth, src.cardHeight, 7);
                ctx.fillStyle = isLightTheme ? '#ffffff' : '#0f172a';
                ctx.fill();
                ctx.strokeStyle = src.color || '#2dd4bf';
                ctx.lineWidth = src.isFocus ? 2 : 1.5;
                ctx.stroke();
              }
              ctx.globalAlpha = src.cardWidth ? Math.min(1, rawT * 2) * alpha : alpha;
              ctx.beginPath();
              ctx.arc(x, y, r, 0, Math.PI * 2);
              ctx.fillStyle = isLightTheme ? '#ffffff' : '#0f172a';
              ctx.fill();
              ctx.lineWidth = src.isFocus ? 2 : 1.5;
              ctx.strokeStyle = src.color || '#2dd4bf';
              ctx.stroke();
              ctx.restore();

              if (!loggedFrame && (src.id === primarySource?.id || !target3D?.marksById.has(primarySource?.id ?? '')) && framesLog.length < 120) {
                loggedFrame = true;
                framesLog.push({
                  t: Math.round(now - startTime),
                  focusScreenX: x,
                  focusScreenY: y,
                  matchedCount,
                });
              }
            } else if (rawT < 0.45) {
              const fadeAlpha = Math.max(0, 1 - rawT / 0.45) * 0.7;
              ctx.save();
              ctx.globalAlpha = fadeAlpha;
              ctx.beginPath();
              ctx.arc(src.screenX, src.screenY, src.radius, 0, Math.PI * 2);
              ctx.fillStyle = isLightTheme ? '#94a3b8' : '#475569';
              ctx.fill();
              ctx.restore();
            }
          }

          ctx.restore();
        }
      }

      if (rawT < 1) {
        morphRafRef.current = requestAnimationFrame(step);
      } else {
        morphRafRef.current = null;
        setSpatialMorphActive(false);
        if (typeof window !== 'undefined') {
          const dbg = (window as unknown as { __prebaseSpatialTransitionDebug?: { phase: string } }).__prebaseSpatialTransitionDebug;
          if (dbg) dbg.phase = 'committed';
        }
      }
    };

    morphRafRef.current = requestAnimationFrame(step);
  }, [cancelSpatialMorph, motionPolicy.motionEnabled, theme, activeSnapshot, network2DView, effective2DArrangement]);

  exit2DTo3DRef.current = handleExit2DTo3DOverview;

  const handleExportCanvasImage = useCallback(() => {
    const activeCanvasSelector =
      activeTab === 'temporal'
        ? 'canvas.temporal-canvas'
        : networkViewMode === '2d'
          ? 'canvas.relationship-canvas'
          : 'canvas.network-canvas';
    const canvas =
      (document.querySelector(`main.main-content ${activeCanvasSelector}`) as HTMLCanvasElement | null) ||
      (document.querySelector('main.main-content canvas') as HTMLCanvasElement | null);
    if (!canvas) return;
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const mode =
        activeTab === 'temporal'
          ? 'git-temporal'
          : networkViewMode === '2d'
            ? 'relationship-2d'
            : 'network-3d';
      const fileName = `prebase-${mode}-${timestamp}.png`;

      if (canvas.toBlob) {
        canvas.toBlob((blob) => {
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.download = fileName;
          a.href = url;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          setAnnouncement('Graph image exported as PNG');
        }, 'image/png');
      } else {
        const dataUrl = canvas.toDataURL('image/png');
        const a = document.createElement('a');
        a.download = fileName;
        a.href = dataUrl;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setAnnouncement('Graph image exported as PNG');
      }
    } catch (err) {
      console.error('Failed to export canvas image:', err);
    }
  }, [activeTab, networkViewMode]);

  // Cross-Graph: Switch from Network Inspector to Temporal with file history filter
  const handleViewFileHistory = useCallback((filePath: string) => {
    setTemporalFilterPath(filePath);
    setActiveTab('temporal');
    setSelectedNode(null);
    setSelectedEdge(null);
  }, []);

  // Cross-Graph: Switch from Temporal Commit Inspector to Network Graph focused on file
  const handleNavigateToNetwork = useCallback((node: FileNode) => {
    setActiveTab('network');
    setSelectedCommit(null);
    setSelectedNode(node);
    setFocusNodeId(node.id);
    setMissingFocusPath(null);
    setSelectedEdge(null);
    setSelectedFolderPath(null);
    setSelectedAreaIds([]);
    setSelectedAreaEdge(null);
    setRelationshipFocus(null);
    setAreaMapFocusedAreaId(null);
    setFocusHistory([]);
    setSelectedCycleGroup(null);
    setRevealRequest({
      nodeId: node.id,
      timestamp: performance.now(),
      onlyIfOutside: false,
    });
  }, []);

  const activeScopedComparison =
    activeTab === 'temporal'
      ? historyComparison
      : activeTab === 'network'
        ? comparison
        : null;

  const currentAiContext = useMemo(() => {
    if (activeScopedComparison) {
      if (activeScopedComparison.selectedCommit) {
        return {
          kind: 'commit_comparison' as const,
          commit_hash: activeScopedComparison.selectedCommit.commit_hash,
          selected_parent_hash: activeScopedComparison.selectedCommit.selected_parent_hash ?? null,
          is_root_commit: activeScopedComparison.selectedCommit.is_root_commit,
        };
      }
      return {
        kind: 'branch_comparison' as const,
        base_commit: activeScopedComparison.result.base_commit,
        target_commit: activeScopedComparison.result.target_commit,
        effective_base_commit: activeScopedComparison.result.effective_base_commit,
        effective_target_commit: activeScopedComparison.result.effective_target_commit,
        mode: activeScopedComparison.result.mode,
        selected_merge_base: activeScopedComparison.result.selected_merge_base ?? null,
      };
    }
    if (activeTab === 'temporal' && selectedCommit) {
      return { kind: 'committed' as const, commit_id: selectedCommit.hash };
    }
    return viewContext.kind === 'committed'
      ? { kind: 'committed' as const, commit_id: viewContext.commitId }
      : { kind: 'working_tree' as const, published_revision: snapshot?.revision ?? 1 };
  }, [activeScopedComparison, activeTab, selectedCommit, viewContext, snapshot?.revision]);

  const currentAiContextLabel = useMemo(() => {
    if (activeScopedComparison) {
      if (activeScopedComparison.selectedCommit) {
        const shortC = activeScopedComparison.selectedCommit.short_hash;
        const parent = activeScopedComparison.selectedCommit.is_root_commit
          ? 'empty tree'
          : (activeScopedComparison.selectedCommit.selected_parent_hash ?? '').slice(0, 7);
        return `Commit ${shortC} vs ${parent}`;
      }
      const shortB = activeScopedComparison.result.effective_base_commit.slice(0, 7);
      const shortT = activeScopedComparison.result.effective_target_commit.slice(0, 7);
      return `Comparison: ${shortB} → ${shortT}`;
    }
    if (activeTab === 'temporal' && selectedCommit) {
      return `Commit ${selectedCommit.short_hash}`;
    }
    return viewContext.kind === 'committed'
      ? viewContext.displayRef === viewContext.shortCommitId
        ? `Commit ${viewContext.shortCommitId}`
        : `${viewContext.displayRef} (${viewContext.shortCommitId})`
      : `Working tree (r${snapshot?.revision ?? 1})`;
  }, [activeScopedComparison, activeTab, selectedCommit, viewContext, snapshot?.revision]);

  const chatController = useChatController(currentAiContext, currentAiContextLabel, aiSettings);

  const applyAiSettingsResponse = useCallback(
    (s: AiSettingsResponse) => {
      setAiSettings(s);
      setAiConfigGeneration(s.config_generation);
      const configured = s.credential_state === 'stored' || s.credential_state === 'session_only';
      const autoSendForRepo = Boolean(
        s.repo_id &&
        (s.approved_auto_send_repos?.includes(s.repo_id) ||
          (s.transmission_policy?.mode === 'send_on_requested_action' &&
            s.transmission_policy.repo_id === s.repo_id))
      );
      const autoSummaryForRepo = Boolean(
        s.repo_id && s.approved_auto_summary_repos?.includes(s.repo_id)
      );
      setAiReady({
        enabled: s.enabled,
        configured,
        sendOnRequestedAction: autoSendForRepo,
        autoSummariesEnabled: Boolean(s.enabled && s.auto_summaries_enabled),
        autoSummaryApprovedForRepo: autoSummaryForRepo,
        autoSummaryGeneration: s.auto_summary_generation,
        repoId: s.repo_id,
      });
      if (!s.enabled) {
        chatController.cancelAll();
        updateLayoutPrefs((prev) => ({ ...prev, agentPaneMode: 'closed' }));
      }
    },
    [chatController, updateLayoutPrefs]
  );

  useEffect(() => {
    if (aiSettings && !aiSettings.enabled && layoutPrefs.agentPaneMode !== 'closed') {
      chatController.cancelAll();
      updateLayoutPrefs((prev) => ({ ...prev, agentPaneMode: 'closed' }));
    }
  }, [aiSettings, chatController, layoutPrefs.agentPaneMode, updateLayoutPrefs]);

  const handleOpenInChat = useCallback(
    (result: import('../types/ai').AiRequestResult) => {
      if (!aiReady?.enabled) return;
      const targetPath = result.manifest.target_file;
      chatController.importResult(result, targetPath ? [targetPath] : []);
      updateLayoutPrefs((prev) => ({
        ...prev,
        agentPaneMode: prev.agentPaneMode === 'closed' ? 'docked' : prev.agentPaneMode,
      }));
    },
    [aiReady?.enabled, chatController, updateLayoutPrefs]
  );

  const handleAskAbout = useCallback(
    (
      promptText: string,
      attachedPaths: string[] = [],
      contextReferences: import('../types/ai').GraphContextReference[] = []
    ) => {
      if (!aiReady?.enabled) return;
      chatController.seedDraft(promptText, attachedPaths, contextReferences);
      updateLayoutPrefs((prev) => ({
        ...prev,
        agentPaneMode: prev.agentPaneMode === 'closed' ? 'docked' : prev.agentPaneMode,
      }));
    },
    [aiReady?.enabled, chatController, updateLayoutPrefs]
  );

  const handleInspectChatCitation = useCallback(
    (path: string, citationContext?: import('../types/ai').AiContextSelector) => {
      if (
        citationContext?.kind === 'committed' &&
        (viewContext.kind !== 'committed' || viewContext.commitId !== citationContext.commit_id)
      ) {
        void openCommittedRevision(citationContext.commit_id, citationContext.commit_id.slice(0, 7)).then(
          () => {
            setMainView('network');
            previousCenterViewRef.current = 'network';
          }
        );
        return;
      }
      const node = activeSnapshot?.nodes.find((n) => n.relative_path === path);
      if (node) {
        handleSelectNode(node);
        updateLayoutPrefs((prev) => ({ ...prev, leftPaneOpen: true }));
        if (mainView === 'analysis' || mainView === 'settings') {
          setMainView('network');
          previousCenterViewRef.current = 'network';
        }
      }
    },
    [activeSnapshot?.nodes, handleSelectNode, mainView, openCommittedRevision, updateLayoutPrefs, viewContext]
  );

  const startSplitterResize = useCallback(
    (side: 'left' | 'right' | 'historyCompare', e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const targetEl = e.currentTarget;
      try {
        targetEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if synthetic pointer event has no active pointer capture target
      }
      const startX = e.clientX;
      const startWidth =
        side === 'left'
          ? layoutPrefs.leftPaneWidth
          : side === 'right'
            ? layoutPrefs.rightPaneWidth
            : layoutPrefs.historyComparePaneWidth;
      document.body.classList.add('resizing-panes');
      let latestWidth = startWidth;

      const stageMaxCompare =
        historyStageWidth > 0
          ? Math.min(
            MAX_HISTORY_COMPARE_WIDTH,
            Math.max(MIN_HISTORY_COMPARE_WIDTH, historyStageWidth - MIN_HISTORY_TIMELINE_WIDTH - 6)
          )
          : MAX_HISTORY_COMPARE_WIDTH;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const raw = side === 'left' ? startWidth + dx : startWidth - dx;
        const maxAllowed =
          side === 'left'
            ? Math.min(MAX_LEFT_PANE_WIDTH, Math.max(MIN_LEFT_PANE_WIDTH, window.innerWidth - 420))
            : side === 'right'
              ? Math.min(MAX_RIGHT_PANE_WIDTH, Math.max(MIN_RIGHT_PANE_WIDTH, window.innerWidth - 420))
              : stageMaxCompare;
        const minAllowed =
          side === 'left'
            ? MIN_LEFT_PANE_WIDTH
            : side === 'right'
              ? MIN_RIGHT_PANE_WIDTH
              : MIN_HISTORY_COMPARE_WIDTH;
        latestWidth = clampPaneWidth(raw, minAllowed, maxAllowed, startWidth);
        updateLayoutPrefs(
          (prev) =>
            side === 'left'
              ? { ...prev, leftPaneWidth: latestWidth }
              : side === 'right'
                ? { ...prev, rightPaneWidth: latestWidth }
                : { ...prev, historyComparePaneWidth: latestWidth },
          false
        );
      };

      const onEnd = () => {
        document.body.classList.remove('resizing-panes');
        targetEl.removeEventListener('pointermove', onMove);
        targetEl.removeEventListener('pointerup', onEnd);
        targetEl.removeEventListener('pointercancel', onEnd);
        targetEl.removeEventListener('lostpointercapture', onEnd);
        window.removeEventListener('blur', onEnd);
        updateLayoutPrefs(
          (prev) =>
            side === 'left'
              ? { ...prev, leftPaneWidth: latestWidth }
              : side === 'right'
                ? { ...prev, rightPaneWidth: latestWidth }
                : { ...prev, historyComparePaneWidth: latestWidth },
          true
        );
      };

      targetEl.addEventListener('pointermove', onMove);
      targetEl.addEventListener('pointerup', onEnd);
      targetEl.addEventListener('pointercancel', onEnd);
      targetEl.addEventListener('lostpointercapture', onEnd);
      window.addEventListener('blur', onEnd);
    },
    [
      historyStageWidth,
      layoutPrefs.historyComparePaneWidth,
      layoutPrefs.leftPaneWidth,
      layoutPrefs.rightPaneWidth,
      updateLayoutPrefs,
    ]
  );

  const handleSplitterKeyDown = useCallback(
    (side: 'left' | 'right' | 'historyCompare', e: React.KeyboardEvent<HTMLDivElement>) => {
      const min =
        side === 'left'
          ? MIN_LEFT_PANE_WIDTH
          : side === 'right'
            ? MIN_RIGHT_PANE_WIDTH
            : MIN_HISTORY_COMPARE_WIDTH;
      const max =
        side === 'left'
          ? MAX_LEFT_PANE_WIDTH
          : side === 'right'
            ? MAX_RIGHT_PANE_WIDTH
            : historyStageWidth > 0
              ? Math.min(
                MAX_HISTORY_COMPARE_WIDTH,
                Math.max(MIN_HISTORY_COMPARE_WIDTH, historyStageWidth - MIN_HISTORY_TIMELINE_WIDTH - 6)
              )
              : MAX_HISTORY_COMPARE_WIDTH;
      const cur =
        side === 'left'
          ? layoutPrefs.leftPaneWidth
          : side === 'right'
            ? layoutPrefs.rightPaneWidth
            : layoutPrefs.historyComparePaneWidth;
      const step = e.shiftKey ? 48 : 16;
      let next: number | null = null;
      if (e.key === 'ArrowLeft') next = side === 'left' ? cur - step : cur + step;
      else if (e.key === 'ArrowRight') next = side === 'left' ? cur + step : cur - step;
      else if (e.key === 'Home') next = min;
      else if (e.key === 'End') next = max;
      if (next !== null) {
        e.preventDefault();
        const clamped = clampPaneWidth(next, min, max, cur);
        updateLayoutPrefs((prev) =>
          side === 'left'
            ? { ...prev, leftPaneWidth: clamped }
            : side === 'right'
              ? { ...prev, rightPaneWidth: clamped }
              : { ...prev, historyComparePaneWidth: clamped }
        );
      }
    },
    [
      historyStageWidth,
      layoutPrefs.historyComparePaneWidth,
      layoutPrefs.leftPaneWidth,
      layoutPrefs.rightPaneWidth,
      updateLayoutPrefs,
    ]
  );

  useEffect(() => {
    const el = historyStageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateWidth = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setHistoryStageWidth((prev) => (prev === w ? prev : w));
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeTab, commits.length, historyCompareDraft.sessionActive]);

  const openAiSettings = useCallback(() => {
    setSettingsCategory('ai');
    setIsAiSettingsOpen(true);
  }, [setIsAiSettingsOpen]);

  const aiEnabled = Boolean(aiReady?.enabled);
  const leftTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const leftTabKeys = useMemo<LeftDetailTab[]>(
    () =>
      aiEnabled
        ? ['inspector', 'files', 'similarity', 'architecture', 'summary']
        : ['inspector', 'files', 'similarity', 'architecture'],
    [aiEnabled]
  );
  const leftTabDrag = useHorizontalTabDrag(leftTabKeys, leftTabRefs);
  useEffect(() => {
    setComparisonPresentation((prev) => reconcilePresentationAiEnabled(prev, aiEnabled));
  }, [aiEnabled]);

  // Idle-preload lazy workspace chunks after initial session readiness so warm navigation has zero Suspense flash
  useEffect(() => {
    if (!sessionInitialized || typeof window === 'undefined') return;
    const timer = window.setTimeout(() => {
      void import('../graphs/temporal/TemporalCanvas');
      void import('../inspector/CommitInspector');
      void import('../inspector/ComparisonInspector');
      void import('../components/ChatPage');
    }, 350);
    return () => window.clearTimeout(timer);
  }, [sessionInitialized]);
  const leftPresence = usePresence(
    layoutPrefs.leftPaneOpen,
    motionPolicy.motionEnabled,
    MOTION_TIMINGS.paneOpenMs,
    MOTION_TIMINGS.paneCloseMs
  );
  const agentTargetOpen = aiEnabled && layoutPrefs.agentPaneMode !== 'closed';
  const agentPresence = usePresence(
    agentTargetOpen,
    motionPolicy.motionEnabled,
    MOTION_TIMINGS.paneOpenMs,
    MOTION_TIMINGS.paneCloseMs
  );

  // Preserve the last non-closed right pane mode so closing from expanded does not snap to docked.
  const settledAgentModeRef = useRef<'docked' | 'expanded'>(
    layoutPrefs.agentPaneMode === 'expanded' ? 'expanded' : 'docked'
  );
  const [renderedAgentMode, setRenderedAgentMode] = useState<'docked' | 'expanded'>(
    layoutPrefs.agentPaneMode === 'expanded' ? 'expanded' : 'docked'
  );
  const [agentModeSwitching, setAgentModeSwitching] = useState(false);
  const agentModeTimerRef = useRef<number | null>(null);
  const agentModeRafRef = useRef<number | null>(null);

  useEffect(() => {
    if (agentModeTimerRef.current !== null) {
      window.clearTimeout(agentModeTimerRef.current);
      agentModeTimerRef.current = null;
    }
    if (agentModeRafRef.current !== null) {
      window.cancelAnimationFrame(agentModeRafRef.current);
      agentModeRafRef.current = null;
    }
    if (layoutPrefs.agentPaneMode === 'closed') {
      setAgentModeSwitching(false);
      return;
    }
    const nextMode = layoutPrefs.agentPaneMode;
    settledAgentModeRef.current = nextMode;
    if (!motionPolicy.motionEnabled || !agentPresence.mounted || renderedAgentMode === nextMode) {
      setRenderedAgentMode(nextMode);
      setAgentModeSwitching(false);
      return;
    }
    // Dim content briefly, apply the single layout change, then reveal at the new width.
    setAgentModeSwitching(true);
    agentModeTimerRef.current = window.setTimeout(() => {
      agentModeTimerRef.current = null;
      setRenderedAgentMode(nextMode);
      agentModeRafRef.current = window.requestAnimationFrame(() => {
        agentModeRafRef.current = null;
        setAgentModeSwitching(false);
      });
    }, 85);
    return () => {
      if (agentModeTimerRef.current !== null) {
        window.clearTimeout(agentModeTimerRef.current);
        agentModeTimerRef.current = null;
      }
      if (agentModeRafRef.current !== null) {
        window.cancelAnimationFrame(agentModeRafRef.current);
        agentModeRafRef.current = null;
      }
    };
  }, [layoutPrefs.agentPaneMode, motionPolicy.motionEnabled, agentPresence.mounted, renderedAgentMode]);

  const effectiveAgentMode: 'docked' | 'expanded' =
    layoutPrefs.agentPaneMode === 'closed'
      ? settledAgentModeRef.current
      : renderedAgentMode;

  const leftSlotRef = useRef<HTMLElement | null>(null);
  const agentSlotRef = useRef<HTMLElement | null>(null);
  const isLeftClosing = leftPresence.phase === 'closing';
  const isAgentClosing = agentPresence.phase === 'closing';
  const isAnyPaneTransitioning =
    leftPresence.isTransitioning || agentPresence.isTransitioning || agentModeSwitching;

  const toolbarTierLock = useMemo(() => {
    if (!isAnyPaneTransitioning || typeof window === 'undefined') return undefined;
    const vw = window.innerWidth;
    if (vw <= 900) return undefined;
    const leftWorst =
      layoutPrefs.leftPaneOpen || leftPresence.mounted ? layoutPrefs.leftPaneWidth + 6 : 0;
    const rightWorst =
      aiEnabled &&
        (layoutPrefs.agentPaneMode === 'docked' ||
          (agentPresence.mounted && effectiveAgentMode === 'docked'))
        ? layoutPrefs.rightPaneWidth + 6
        : 0;
    const minCenter = vw - leftWorst - rightWorst;
    if (minCenter <= 480) return '480';
    if (minCenter <= 620) return '620';
    if (minCenter <= 820) return '820';
    return undefined;
  }, [
    isAnyPaneTransitioning,
    layoutPrefs.leftPaneOpen,
    layoutPrefs.leftPaneWidth,
    leftPresence.mounted,
    aiEnabled,
    layoutPrefs.agentPaneMode,
    layoutPrefs.rightPaneWidth,
    agentPresence.mounted,
    effectiveAgentMode,
  ]);

  useEffect(() => {
    const el = leftSlotRef.current as (HTMLElement & { inert?: boolean }) | null;
    if (!el) return;
    const retired = !leftPresence.mounted || isLeftClosing;
    el.inert = retired;
    if (isLeftClosing && document.activeElement && el.contains(document.activeElement)) {
      const rafId = window.requestAnimationFrame(() => {
        (document.querySelector('button[aria-label="Show repository inspector"]') as HTMLElement | null)?.focus();
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [leftPresence.mounted, isLeftClosing]);

  useEffect(() => {
    const el = agentSlotRef.current as (HTMLElement & { inert?: boolean }) | null;
    if (!el) return;
    const retired = !agentPresence.mounted || isAgentClosing;
    el.inert = retired;
    if (isAgentClosing && document.activeElement && el.contains(document.activeElement)) {
      const rafId = window.requestAnimationFrame(() => {
        (document.querySelector('button[aria-label="Toggle Ask PreBase"]') as HTMLElement | null)?.focus();
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [agentPresence.mounted, isAgentClosing]);
  const attachablePaths = useMemo(() => {
    if (!activeSnapshot) return [];
    return activeSnapshot.nodes
      .filter((n) => n.analysis_status !== 'Excluded')
      .map((n) => n.relative_path)
      .sort((a, b) => a.localeCompare(b));
  }, [activeSnapshot]);
  const analysisSnapshot = comparison
    ? comparison.selectedCommit
      ? comparison.commitTargetSnapshot
      : comparison.targetSnapshot
    : activeSnapshot;
  const analysisIssueCount = analysisSnapshot ? analysisSnapshot.issues.length : null;

  const renderFreshnessAnchor = (compact = false) => {
    const statusInfo = resolveWatcherStatusInfo(
      watcherHealth,
      sseState,
      liveRevision,
      isDelayedReconnecting,
      reconciliationFailed,
      isUpdating || coordinator.hasPendingNewerRevision()
    );
    const displayWatcherText =
      isCompareOpen || viewContext.kind === 'committed'
        ? `Working tree: ${statusInfo.text}`
        : statusInfo.text;

    return (
      <div className={`live-watcher-anchor${compact ? ' compact' : ''}`}>
        {isFreshnessBubbleOpen && (
          <div
            id="live-freshness-bubble"
            className={`live-freshness-bubble kind-${freshnessAlert.kind}`}
            role="region"
            aria-label="Live graph freshness status"
            aria-live="polite"
            data-testid="live-freshness-bubble"
          >
            <div className="freshness-bubble-header">
              <div className="freshness-bubble-title-group">
                {freshnessAlert.kind === 'live' && (
                  <CheckCircle2 size={16} className="freshness-bubble-icon" aria-hidden="true" />
                )}
                {freshnessAlert.kind === 'updating' && (
                  <RefreshCw size={16} className="freshness-bubble-icon" aria-hidden="true" />
                )}
                {freshnessAlert.kind === 'confirmed_stale' && (
                  <AlertTriangle size={16} className="freshness-bubble-icon" aria-hidden="true" />
                )}
                {freshnessAlert.kind === 'freshness_unknown' && (
                  <WifiOff size={16} className="freshness-bubble-icon" aria-hidden="true" />
                )}
                {freshnessAlert.kind === 'watcher_disabled' && (
                  <PauseCircle size={16} className="freshness-bubble-icon" aria-hidden="true" />
                )}
                {freshnessAlert.kind === 'historical' && (
                  <Clock size={16} className="freshness-bubble-icon" aria-hidden="true" />
                )}
                <span className="freshness-bubble-title">{freshnessAlert.title}</span>
              </div>
              <button
                type="button"
                className="freshness-bubble-close"
                aria-label="Dismiss freshness alert"
                data-testid="freshness-bubble-close"
                onClick={() => {
                  if (freshnessAlert.episodeKey) {
                    setDismissedFreshnessEpisode(freshnessAlert.episodeKey);
                  }
                  setIsFreshnessBubbleOpen(false);
                }}
              >
                <X size={12} />
              </button>
            </div>
            <p className="freshness-bubble-detail">{freshnessAlert.detail}</p>
            {freshnessAlert.canRetry && (
              <div className="freshness-bubble-actions">
                <button
                  type="button"
                  className="freshness-bubble-retry"
                  data-testid="freshness-bubble-retry"
                  onClick={() => handleManualReconcile()}
                >
                  <RefreshCw size={11} />
                  <span>Refresh graph</span>
                </button>
              </div>
            )}
            <span className="freshness-bubble-divet" aria-hidden="true" />
          </div>
        )}
        <button
          type="button"
          className={`live-watcher-badge ${reconciliationFailed || freshnessAlert.shouldAutoOpen ? 'interactive-retry' : ''}`}
          title={freshnessAlert.title}
          aria-expanded={isFreshnessBubbleOpen}
          aria-controls="live-freshness-bubble"
          data-testid="live-watcher-badge"
          onClick={() => setIsFreshnessBubbleOpen((prev) => !prev)}
          aria-label={displayWatcherText}
        >
          <Radio
            size={12}
            className={statusInfo.pulse ? 'pulse-icon' : ''}
            color={statusInfo.color}
          />
          <span>{displayWatcherText}</span>
        </button>
      </div>
    );
  };

  const comparisonUncertainEdges = useMemo(
    () =>
      architectureData
        ? new Set(architectureData.delta.relationships.filter((r) => r.uncertain).map((r) => `architecture:${r.id}`))
        : undefined,
    [architectureData]
  );
  const historyMergeBaseHashes = useMemo(
    () =>
      historyComparison && historyComparison.result.merge_bases.length > 0
        ? new Set(historyComparison.result.merge_bases)
        : null,
    [historyComparison]
  );

  const historyProtectedHashes = useMemo(() => {
    const out = new Set<string>();
    if (gitStatus?.head_commit) out.add(gitStatus.head_commit);
    for (const b of compareBranches) {
      if (b.commit_id) out.add(b.commit_id);
    }
    return out;
  }, [gitStatus?.head_commit, compareBranches]);

  return (
    <AiTaskSessionProvider
      configGeneration={aiConfigGeneration}
      autoSummaryGeneration={aiSettings?.auto_summary_generation ?? null}
      autoSummariesEnabled={Boolean(aiSettings?.enabled && aiSettings?.auto_summaries_enabled)}
      onOpenInChat={handleOpenInChat}
      onAskAbout={aiSettings?.enabled ? handleAskAbout : undefined}
    ><div className="app-shell">
        <div className="workspace-row">
          {/* 1. Left Contextual Pane */}
          <aside
            ref={leftSlotRef}
            className={`left-inspector-slot presence-${leftPresence.phase}`}
            style={{ width: leftPresence.phase === 'open' ? layoutPrefs.leftPaneWidth : 0 }}
            aria-hidden={!leftPresence.mounted || isLeftClosing ? true : undefined}
            onTransitionEnd={(e) => {
              if (e.target !== e.currentTarget || e.propertyName !== 'width') return;
              if (leftPresence.phase === 'closing') {
                leftPresence.finishExit();
              } else if (leftPresence.phase === 'open') {
                leftPresence.finishEnter();
              }
            }}
          >
            {leftPresence.mounted && (
              <div
                className="sidebar left-inspector-pane left-inspector-surface"
                style={{ width: layoutPrefs.leftPaneWidth }}
              >
                <div className="brand-header">
                  <div className="brand-logo">
                    <PreBaseMark size={18} />
                    <span className="brand-name">PreBase</span>
                  </div>
                  <div className="header-actions">
                    <button
                      className="theme-toggle-btn"
                      onClick={toggleTheme}
                      title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
                      aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
                    >
                      {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                    </button>
                    <button
                      type="button"
                      className="left-pane-collapse-btn"
                      onClick={() => updateLayoutPrefs((prev) => ({ ...prev, leftPaneOpen: false }))}
                      title="Collapse repository inspector"
                      aria-label="Collapse repository inspector"
                    >
                      <PanelLeftClose size={14} />
                    </button>
                  </div>
                </div>

                {/* Unified Repository & Branch Context Card */}
                <div className="repo-badge repo-identity-card">
                  <div className="repo-identity-main">
                    <FolderGit2 size={15} className="repo-icon" />
                    <div className="repo-meta">
                      <span className="repo-title">{repoInfo?.repository_name || 'Loading...'}</span>
                      <span className="repo-path mono">{repoInfo?.repository_root_display || ''}</span>
                    </div>
                  </div>
                  <BranchSelector
                    gitStatus={gitStatus}
                    repoRootKey={repoInfo?.repository_root_display || ''}
                    gitEventVersion={gitEventVersion}
                    viewContext={viewContext}
                    pendingBranchLabel={pendingBranchLabel}
                    branchSwitchError={branchSwitchError}
                    onDismissBranchError={() => setBranchSwitchError(null)}
                    onSelectWorkingTree={handleReturnToWorkingTree}
                    onSelectBranch={handleSelectCommittedBranch}
                    onOpenCompare={() => void handleOpenCompare()}
                  />
                </div>

                <div className="left-inspector-body" data-testid="left-contextual-inspector">
                  {(historyCompareDraft.sessionActive && historyComparison) && (
                    <div className="left-compare-tab-strip-wrap">
                      {leftTabDrag.overflow.left && (
                        <button
                          type="button"
                          className="tab-strip-scroll-btn"
                          onClick={() => leftTabDrag.scrollByStep(-84)}
                          aria-label="Scroll left sidebar tabs left"
                          tabIndex={-1}
                        >
                          <ChevronLeft size={12} aria-hidden="true" />
                        </button>
                      )}
                      <div
                        ref={leftTabDrag.stripRef}
                        className="left-compare-tab-strip"
                        role="tablist"
                        aria-label="Left sidebar comparison views"
                        {...leftTabDrag.stripProps}
                      >
                        {(
                          [
                            { key: 'inspector' as LeftDetailTab, shortLabel: 'Inspect', label: 'Inspector', icon: <Compass size={12} aria-hidden="true" /> },
                            { key: 'files' as LeftDetailTab, shortLabel: 'Files', label: 'Changed files', icon: <FileCode size={12} aria-hidden="true" /> },
                            { key: 'similarity' as LeftDetailTab, shortLabel: 'Similar', label: 'Snapshot similarity', icon: <Share2 size={12} aria-hidden="true" /> },
                            { key: 'architecture' as LeftDetailTab, shortLabel: 'Arch', label: 'Architecture', icon: <Layers size={12} aria-hidden="true" /> },
                            ...(aiEnabled
                              ? [{ key: 'summary' as LeftDetailTab, shortLabel: 'Summary', label: 'Summary', icon: <Sparkles size={12} aria-hidden="true" /> }]
                              : []),
                          ] as const
                        ).map(({ key, shortLabel, label, icon }) => {
                          const isSelected = comparisonPresentation.leftTab === key;
                          const ownedByRight = key !== 'inspector' && comparisonPresentation.rightTab === key;
                          return (
                            <button
                              key={key}
                              ref={(el) => {
                                leftTabRefs.current[key] = el;
                              }}
                              id={`left-tab-${key}`}
                              type="button"
                              role="tab"
                              tabIndex={isSelected ? 0 : -1}
                              aria-selected={isSelected}
                              aria-controls={`left-tabpanel-${key}`}
                              aria-label={label}
                              title={
                                ownedByRight
                                  ? `${label} (open in right pane — click to move to left)`
                                  : label
                              }
                              className={`comp-tab-btn left-compare-tab-btn ${isSelected ? 'active' : ''} ${ownedByRight ? 'owned-elsewhere' : ''}`}
                              onClick={() => {
                                setComparisonPresentation((prev) =>
                                  selectLeftTab(prev, key, aiEnabled)
                                );
                                leftTabDrag.scrollTabIntoView(key);
                              }}
                              onKeyDown={(e) => leftTabDrag.handleKeyDown(e, key)}
                            >
                              {icon}
                              <span className="left-compare-tab-label">{shortLabel}</span>
                            </button>
                          );
                        })}
                      </div>
                      {leftTabDrag.overflow.right && (
                        <button
                          type="button"
                          className="tab-strip-scroll-btn"
                          onClick={() => leftTabDrag.scrollByStep(84)}
                          aria-label="Scroll left sidebar tabs right"
                          tabIndex={-1}
                        >
                          <ChevronRight size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}

                  {historyCompareDraft.sessionActive &&
                    historyComparison &&
                    comparisonPresentation.leftTab !== 'inspector' ? (
                    <div className="left-compare-tab-body">
                      <div className="left-compare-pinned-banner" role="status">
                        <span className="mono">
                          Pinned: {historyComparison.baseName || historyComparison.baseCommitId.slice(0, 7)} → {historyComparison.targetName || historyComparison.targetCommitId.slice(0, 7)}
                        </span>
                      </div>
                      <HistoryComparisonTabContent
                        hostPrefix="left"
                        activeTab={comparisonPresentation.leftTab}
                        surfaceVisible={Boolean(
                          layoutPrefs.leftPaneOpen && !isAiSettingsOpen && !isAnalysisOpen
                        )}
                        comparison={historyComparison}
                        loadedCommits={commits}
                        availableBranches={compareBranches}
                        statusFilter={historyCompareFilter}
                        selectedEntry={historySelectedEntry}
                        onSelectEntry={setHistorySelectedEntry}
                        onChangeStatusFilter={setHistoryCompareFilter}
                        onSwitchToFilesTab={() =>
                          setComparisonPresentation((prev) =>
                            selectLeftTab(prev, 'files', aiEnabled)
                          )
                        }
                        onSelectCommitHash={(hash) => {
                          const found = commits.find(
                            (c) => c.hash.toLowerCase() === hash.toLowerCase()
                          );
                          if (found) {
                            setSelectedHistorySegment(null);
                            setSelectedCommit(found);
                            setRevealCommitRequest({
                              hash: found.hash,
                              timestamp: Date.now(),
                            });
                          }
                        }}
                        onSetComparisonPair={(baseHash, targetHash) => {
                          void runHistoryCommitPairComparison(baseHash, targetHash, 'tip');
                        }}
                        onOpenRevision={(commitId, label) => {
                          void openCommittedRevision(commitId, label).then(() => {
                            setActiveTab('network');
                          });
                        }}
                        architectureLens={architectureLens}
                        architectureSelection={architectureSelection}
                        architectureShowUnchanged={architectureShowUnchanged}
                        onArchitectureLensChange={setArchitectureLens}
                        onArchitectureSelectionChange={setArchitectureSelection}
                        onArchitectureShowUnchangedChange={setArchitectureShowUnchanged}
                        onArchitectureLoaded={setArchitectureData}
                        aiReady={aiReady}
                        onOpenAiSettings={openAiSettings}
                      />
                    </div>
                  ) : (
                    <div
                      id={historyCompareDraft.sessionActive && historyComparison ? 'left-tabpanel-inspector' : undefined}
                      role={historyCompareDraft.sessionActive && historyComparison ? 'tabpanel' : undefined}
                      aria-labelledby={historyCompareDraft.sessionActive && historyComparison ? 'left-tab-inspector' : undefined}
                      className="left-inspector-tabpanel"
                    >
                      {activeTab === 'temporal' ? (
                        selectedHistorySegment && !selectedCommit ? (
                          <SegmentInspector
                            segment={selectedHistorySegment}
                            isExpanded={expandedSegmentIds.has(selectedHistorySegment.segmentId)}
                            activeThemeMemberHashes={activeThemeMemberHashes}
                            onExpandToggle={(segId) => {
                              setExpandedSegmentIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(segId)) next.delete(segId);
                                else next.add(segId);
                                return next;
                              });
                            }}
                            onSelectCommit={(c) => {
                              setSelectedHistorySegment(null);
                              setSelectedCommit(c);
                              setRevealCommitRequest({ hash: c.hash, timestamp: Date.now() });
                            }}
                            onCompareRange={(baseHash, targetHash) => {
                              void runHistoryCommitPairComparison(baseHash, targetHash, 'tip');
                            }}
                            onClose={() => setSelectedHistorySegment(null)}
                          />
                        ) : (
                          <Suspense fallback={null}>
                            <CommitInspector
                              selectedCommit={selectedCommit}
                              snapshot={activeSnapshot}
                              onClose={() => setSelectedCommit(null)}
                              onNavigateToNetwork={handleNavigateToNetwork}
                              onCompareCommit={(commit) => void handleCompareHistoryCommit(commit)}
                              onStartPairCompareWithBase={(commit) => handleStartHistoryPairCompare(commit)}
                              onStartHistoryCompare={() => handleStartHistoryPairCompare(null)}
                              gitStatus={gitStatus}
                              totalCommits={totalCommits}
                              loadedCommitsCount={commits.length}
                              temporalFilterPath={temporalFilterPath}
                              onClearFilter={() => setTemporalFilterPath(null)}
                              hasMoreCommits={hasMoreCommits}
                              isLoadingMore={isLoadingMore}
                              onLoadMore={handleLoadMoreCommits}
                              viewContext={viewContext}
                              aiReady={aiReady}
                              onOpenAiSettings={openAiSettings}
                              surfaceActive={
                                activeTab === 'temporal' &&
                                layoutPrefs.leftPaneOpen &&
                                !isAiSettingsOpen &&
                                !isAnalysisOpen
                              }
                            />
                          </Suspense>
                        )
                      ) : isCompareOpen && comparison ? (
                        <Suspense fallback={null}>
                          <ComparisonInspector
                            standalone={standaloneCommitComparison}
                            comparison={comparison}
                            architectureLens={architectureLens}
                            architectureSelection={architectureSelection}
                            architectureShowUnchanged={architectureShowUnchanged}
                            onArchitectureLoaded={setArchitectureData}
                            onArchitectureLensChange={lens => { setArchitectureLens(lens); setArchitectureSelection(null); setSelectedComparisonEntry(null); setSelectedNode(null); setSelectedEdge(null); }}
                            onArchitectureSelectionChange={selection => { setArchitectureSelection(selection); if (selection) setArchitectureLens(selection.kind === 'relationship' ? 'relationships' : selection.kind === 'cycle' ? 'cycles' : 'areas'); setSelectedComparisonEntry(null); }}
                            onArchitectureShowUnchangedChange={setArchitectureShowUnchanged}
                            selectedEntry={selectedComparisonEntry}
                            onSelectEntry={(entry) => {
                              setSelectedComparisonEntry(entry);
                              if (entry && activeSnapshot) {
                                const matched = activeSnapshot.nodes.find((n) => n.relative_path === entry.path) ?? null;
                                setSelectedNode(matched);
                              } else {
                                setSelectedNode(null);
                              }
                            }}
                            onSelectCommit={(c) => void handleSelectComparisonCommit(c, 0)}
                            onBackToBranchTips={handleBackToBranchTips}
                            onOpenRevision={(commitId, label) => { setSuspendedComparison(comparison); void openCommittedRevision(commitId, label); }}
                            statusFilter={compareFilter}
                            onChangeStatusFilter={setCompareFilter}
                            graphVisibleCount={graphVisibleCount}
                            activeHotspotId={activeHotspotId}
                            onSelectHotspotFilter={(id, paths) => {
                              setActiveHotspotId(id);
                              setHotspotPaths(paths);
                            }}
                            aiReady={aiReady}
                            surfaceActive={
                              activeTab === 'network' &&
                              layoutPrefs.leftPaneOpen &&
                              !isAiSettingsOpen &&
                              !isAnalysisOpen
                            }
                            onOpenAiSettings={openAiSettings}
                            onExit={handleExitCompare}
                          />
                        </Suspense>
                      ) : !selectedNode &&
                        !selectedEdge &&
                        !selectedAreaEdge &&
                        selectedAreaIds.length === 0 &&
                        selectedFolderPath &&
                        folderIndex &&
                        repoStructure ? (
                        <FolderInspector
                          folderPath={selectedFolderPath}
                          folderIndex={folderIndex}
                          edges={activeSnapshot?.edges || []}
                          fileToAreaId={repoStructure.fileToAreaId}
                          areaMap={repoStructure.areaMap}
                          onClose={() => setSelectedFolderPath(null)}
                          onSelectFolder={(path) => handleSelectFolder(path)}
                          onSelectNode={(node) => {
                            handleSelectNode(node, { preserveFolder: true });
                            if (networkViewMode === '2d') {
                              setFocusNodeId(node.id);
                              setMissingFocusPath(null);
                            }
                          }}
                          onSelectArea={(areaId) => selectAreaInActiveView(areaId)}
                          networkViewMode={networkViewMode}
                          onSwitchTo3D={() => handleSwitchNetworkMode('3d')}
                          aiEnabled={Boolean(aiReady?.enabled)}
                        />
                      ) : (
                        <Inspector
                          relationshipScope={relationshipScope}
                          selectedNode={selectedNode}
                          selectedEdge={selectedEdge}
                          selectedAreaId={selectedAreaId}
                          selectedAreaIds={selectedAreaIds}
                          selectedAreaEdge={selectedAreaEdge}
                          onSelectAreaEdge={handleSelectAreaEdge}
                          onSelectArea={selectAreaInActiveView}
                          onToggleArea={handleToggleArea}
                          onClearAreas={() => {
                            if (networkViewMode === '2d') {
                              handleReturnTo2DOverview();
                            } else {
                              handleClearAreas();
                            }
                          }}
                          snapshot={activeSnapshot}
                          activeRev={activeRev}
                          workingTreeRevision={snapshot?.revision ?? 0}
                          aiReady={aiReady}
                          onOpenAiSettings={() => setIsAiSettingsOpen(true)}
                          onSelectNode={handleSelectNode}
                          onClose={() => {
                            setSelectedNode(null);
                            setSelectedEdge(null);
                            setSelectedAreaIds([]);
                            setSelectedAreaEdge(null);
                            setSelectedCycleGroup(null);
                            setActiveDependencyPath(null);
                          }}
                          onViewFileHistory={handleViewFileHistory}
                          onRevealNode={handleExplicitRevealNode}
                          networkViewMode={networkViewMode}
                          relationshipArrangement={effective2DArrangement}
                          relationshipNetworkPreset={relationshipNetworkPreset}
                          onSelectRelationshipNetworkPreset={setRelationshipNetworkPreset}
                          onResetRelationshipNetworkLayout={() => setRelationshipLayoutResetCounter((c) => c + 1)}
                          focusNodeId={focusNodeId}
                          onExplore2D={(node) => {
                            handleSwitchNetworkMode('2d');
                            setNetwork2DView('relationships');
                            updateWorkspacePreferences((prev) => ({
                              ...prev,
                              network2dView: 'relationships',
                            }));
                            setFocusNodeId(node.id);
                            setSelectedNode(node);
                          }}
                          onRefocus2D={handleRefocusNode2D}
                          onSwitchTo3D={() => handleSwitchNetworkMode('3d')}
                          onSwitchTo2D={() => handleSwitchNetworkMode('2d')}
                          onViewCommitInHistory={(commitSha: string) => {
                            setActiveTab('temporal');
                            setAnnouncement(`Switched to History for commit ${commitSha.slice(0, 7)}`);
                          }}
                          selectedCycleGroup={selectedCycleGroup}
                          onSelectCycleGroup={setSelectedCycleGroup}
                          isPathExplorerOpen={isPathExplorerOpen}
                          onTogglePathExplorer={setIsPathExplorerOpen}
                          pathExplorerSourceNode={pathExplorerSourceNode}
                          activeDependencyPath={activeDependencyPath}
                          onActivePathChange={setActiveDependencyPath}
                          pathOutOfScopeIn2D={Boolean(
                            networkViewMode === '2d' &&
                            !comparison &&
                            activeDependencyPath?.status === 'found' &&
                            (
                              (network2DView === 'areas' &&
                                areaMapFocusedAreaId &&
                                !activeDependencyPath.path.nodes.some(
                                  (nid) => repoStructure?.fileToAreaId.get(nid) === areaMapFocusedAreaId
                                )) ||
                              (network2DView === 'relationships' &&
                                focusNodeId &&
                                !activeDependencyPath.path.nodes.includes(focusNodeId))
                            )
                          )}
                          onRevealPathIn2D={() => {
                            setNetworkViewMode('2d');
                            setNetwork2DView('areas');
                            setAreaMapFocusedAreaId(null);
                            setAnnouncement('Revealed dependency path in 2D Area map');
                          }}
                          onOpenPathExplorer={(node) => {
                            setPathExplorerSourceNode(node);
                            setIsPathExplorerOpen(true);
                          }}
                          theme={theme}
                          surfaceActive={
                            activeTab === 'network' &&
                            layoutPrefs.leftPaneOpen &&
                            !isAiSettingsOpen &&
                            !isAnalysisOpen
                          }
                        />
                      )}
                    </div>
                  )}

                </div>

                <div className="sidebar-footer">
                  <AiTaskSessionStatus />
                  <div className="status-indicator">
                    {activeTab === 'network' && isCompareOpen && comparison ? (
                      <>
                        <CheckCircle2 size={15} color="#38bdf8" />
                        <span title={`${comparison.baseRef} → ${comparison.targetRef}`}>
                          Compare: {comparison.baseName || comparison.baseRef} → {comparison.targetName || comparison.targetRef}
                        </span>
                      </>
                    ) : viewContext.kind === 'committed' ? (
                      <>
                        <CheckCircle2 size={15} color="#a78bfa" />
                        <span>Committed ({viewContext.displayRef})</span>
                      </>
                    ) : status === 'Ready' ? (
                      <>
                        <CheckCircle2 size={15} color="#2dd4bf" />
                        <span>Index Ready (r{liveRevision})</span>
                      </>
                    ) : status === 'Failed' ? (
                      <>
                        <AlertCircle size={15} color="#ef4444" />
                        <span>Index Failed</span>
                      </>
                    ) : (
                      <>
                        <Loader2 size={15} className="spinner" color="#38bdf8" />
                        <span>{status}…</span>
                      </>
                    )}
                  </div>

                  {/* Live Watcher & SSE Stream Status (single authoritative mount point) */}
                  {renderFreshnessAnchor(false)}

                  {activeSnapshot && (
                    <div className="stats-summary">
                      <span className="stat-line">
                        <Layers size={13} /> {activeSnapshot.nodes.length} files
                      </span>
                      <span className="stat-line">
                        <Share2 size={13} /> {activeSnapshot.edges.length} relationships
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </aside>
          <div
            className={`pane-splitter${layoutPrefs.leftPaneOpen && !isLeftClosing ? '' : ' collapsed'}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize repository inspector"
            aria-valuemin={MIN_LEFT_PANE_WIDTH}
            aria-valuemax={MAX_LEFT_PANE_WIDTH}
            aria-valuenow={layoutPrefs.leftPaneWidth}
            aria-hidden={!layoutPrefs.leftPaneOpen || isLeftClosing ? true : undefined}
            tabIndex={layoutPrefs.leftPaneOpen && !isLeftClosing ? 0 : -1}
            onPointerDown={(e) => startSplitterResize('left', e)}
            onKeyDown={(e) => handleSplitterKeyDown('left', e)}
          />

          {/* 2. Main Workspace */}
          <main className="main-content" data-toolbar-lock={toolbarTierLock}>
            {mainView === 'analysis' ? (
              <AnalysisPage
                snapshot={viewContext.kind === 'committed' ? committedSnapshot : snapshot}
                contextLabel={viewContext.kind === 'committed' ? `Committed ${viewContext.commitId}` : `Working tree r${snapshot?.revision ?? 0}`}
                aiContext={
                  viewContext.kind === 'committed'
                    ? { kind: 'committed', commit_id: viewContext.commitId }
                    : snapshot
                      ? { kind: 'working_tree', published_revision: snapshot.revision }
                      : null
                }
                onClose={() => setIsAnalysisOpen(false)}
                onInspect={node => { setIsAnalysisOpen(false); setActiveTab('network'); handleSelectNode(node); }}
                sides={comparison ? {
                  base: (comparison.selectedCommit ? comparison.commitBaseSnapshot : comparison.baseSnapshot) ?? null,
                  target: (comparison.selectedCommit ? comparison.commitTargetSnapshot : comparison.targetSnapshot) ?? comparison.targetSnapshot,
                  baseLabel: `Base ${comparison.selectedCommit ? comparison.selectedCommit.selected_parent_hash ?? 'empty root tree' : comparison.result.effective_base_commit}`,
                  targetLabel: `Target ${comparison.selectedCommit ? comparison.selectedCommit.commit_hash : comparison.result.effective_target_commit}`,
                  baseCommit: comparison.selectedCommit ? comparison.selectedCommit.selected_parent_hash ?? null : comparison.result.effective_base_commit,
                  targetCommit: comparison.selectedCommit ? comparison.selectedCommit.commit_hash : comparison.result.effective_target_commit,
                } : undefined}
                onInspectSide={(node, side) => {
                  const commit = comparison?.selectedCommit
                    ? (side === 'base' ? comparison.selectedCommit.selected_parent_hash : comparison.selectedCommit.commit_hash)
                    : (side === 'base' ? comparison?.result.effective_base_commit : comparison?.result.effective_target_commit);
                  if (commit) {
                    void openCommittedRevision(commit, commit.slice(0, 8)).then(() => {
                      setIsAnalysisOpen(false);
                      setActiveTab('network');
                      handleSelectNode(node);
                    }).catch(() => { });
                  }
                }}
                aiReady={aiReady ? {
                  enabled: aiReady.enabled,
                  configured: aiReady.configured,
                  sendOnRequestedAction: aiReady.sendOnRequestedAction,
                  repoId: snapshot?.repository_id,
                } : null}
                onOpenAiSettings={() => { setIsAnalysisOpen(false); setIsAiSettingsOpen(true); }}
              />
            ) : mainView === 'settings' ? (
              <Suspense fallback={null}>
                <SettingsPage
                  visible={true}
                  onCategoryChange={(cat) => {
                    setSettingsCategory(cat);
                    setSettingsKeyResetToken((value) => value + 1);
                  }}
                  initialCategory={settingsCategory}
                  onClose={() => setIsAiSettingsOpen(false)}
                  theme={theme}
                  toggleTheme={toggleTheme}
                  hideLabels={hideGroupLabelsOnMovement}
                  toggleHideLabels={toggleHideGroupLabelsOnMovement}
                  preferences={workspacePreferences}
                  persistenceError={preferencePersistenceError}
                  systemReducedMotion={motionPolicy.systemReducedMotion}
                  onPreferences={updateWorkspacePreferences}
                  onOpenAnalysis={() => { setIsAnalysisOpen(true); }}
                >
                  <AiSettingsModal
                    embedded
                    visible={true}
                    keyResetToken={settingsKeyResetToken}
                    isOpen={true}
                    onClose={() => setIsAiSettingsOpen(false)}
                    viewContext={viewContext}
                    workingTreeRevision={snapshot?.revision ?? 0}
                    activeSnapshot={activeSnapshot}
                    selectedNodeId={selectedNode?.id ?? null}
                    isCompareMode={Boolean(comparison)}
                    onExitCompare={() => { void handleExitCompare(); }}
                    onSettingsUpdated={applyAiSettingsResponse}
                  />
                </SettingsPage>
              </Suspense>
            ) : (
              <>
                {/* Unified Workspace Chrome (Normal in-flow layout) */}
                <div className="workspace-chrome">
                  <header className="workspace-header primary-toolbar" role="toolbar" aria-label="Workspace controls">
                    <div className="primary-toolbar-left">
                      {activeTab === 'network' ? (
                        <SearchBox
                          files={activeSnapshot?.nodes || []}
                          folders={folderIndex?.folders || []}
                          areas={repoStructure?.areas || []}
                          onSelectNode={(node, options) => {
                            if (isCompareOpen && comparisonModel) {
                              setSelectedNode(node);
                              setSelectedComparisonEntry(comparisonModel.entryByNodeId.get(node.id) ?? null);
                              return;
                            }
                            handleSelectNode(node, options);
                            if (networkViewMode === '2d' && node) {
                              setFocusNodeId(node.id);
                              setMissingFocusPath(null);
                            }
                          }}
                          onSelectFolder={(folderPath) => {
                            handleSelectFolder(folderPath);
                          }}
                          onSelectArea={(areaId) => {
                            selectAreaInActiveView(areaId);
                          }}
                        />
                      ) : (
                        <div className="temporal-header-info">
                          <Clock size={15} color="var(--accent-brand)" />
                          <span>
                            {viewContext.kind === 'committed'
                              ? `Commit history (${viewContext.displayRef} @${viewContext.shortCommitId})`
                              : 'Commit history'}
                          </span>
                          {commits.length > 0 && (
                            <span className="dim">
                              ({commits.length} {totalCommits ? `of ${totalCommits}` : ''} commits)
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    {activeTab === 'network' && (
                      <div className="workspace-header-actions primary-toolbar-right">
                        <div className="network-mode-switcher" role="radiogroup" aria-label="Network View Mode">
                          <button
                            className={`mode-btn ${networkViewMode === '3d' ? 'active' : ''}`}
                            onClick={() => handleSwitchNetworkMode('3d')}
                            title="3D Repository Overview (Shortcut: V)"
                            role="radio"
                            aria-checked={networkViewMode === '3d'}
                          >
                            <Layers size={13} />
                            <span className="mode-full-label">3D Overview</span>
                            <span className="mode-short-label">3D</span>
                          </button>
                          <button
                            className={`mode-btn ${networkViewMode === '2d' ? 'active' : ''}`}
                            onClick={() => handleSwitchNetworkMode('2d')}
                            title="Contextual 2D Relationship Explorer (Shortcut: V)"
                            role="radio"
                            aria-checked={networkViewMode === '2d'}
                          >
                            <Compass size={13} />
                            <span className="mode-full-label">2D Graph</span>
                            <span className="mode-short-label">2D</span>
                          </button>
                        </div>

                        <div className="toolbar-scope-anchor" data-testid="relationship-scope-select">
                          <ProductSelect
                            id="relationship-scope-select"
                            ariaLabel="Relationship scope"
                            prefixLabel="Scope"
                            value={relationshipScope}
                            options={[
                              { value: 'source', label: 'Source' },
                              { value: 'declared', label: 'Declared' },
                              { value: 'api', label: 'API & contracts' },
                              { value: 'operational', label: 'Tests & workflows' },
                              { value: 'all', label: 'All indexed' },
                            ]}
                            onChange={(v) => setRelationshipScope(v as RelationshipScope)}
                          />
                        </div>

                        <div className="toolbar-menu-anchor" ref={filterMenuRef}>
                          <button
                            className={`toolbar-btn ${selectedLanguageFilter !== 'all' || sourceOnlyFilter || relationshipScope !== 'source' ? 'active' : ''}`}
                            onClick={() => setIsFilterMenuOpen((prev) => !prev)}
                            title="Filter repository files by scope or language"
                            aria-haspopup="menu"
                            aria-expanded={isFilterMenuOpen}
                          >
                            <Filter size={13} />
                            <span className="btn-label">Filters</span>
                            {(selectedLanguageFilter !== 'all' || sourceOnlyFilter || relationshipScope !== 'source') && <span className="active-filter-dot" />}
                            <ChevronDown size={11} className={`dropdown-chevron ${isFilterMenuOpen ? 'open' : ''}`} />
                          </button>
                          {isFilterMenuOpen && (
                            <div className="toolbar-dropdown-menu" role="menu" aria-label="Filter graph files">
                              <div className="menu-group-header">Relationship Scope</div>
                              {([
                                { value: 'source', label: 'Source' },
                                { value: 'declared', label: 'Declared' },
                                { value: 'api', label: 'API & contracts' },
                                { value: 'operational', label: 'Tests & workflows' },
                                { value: 'all', label: 'All indexed' },
                              ] as const).map((opt) => (
                                <button
                                  key={opt.value}
                                  className={`menu-item ${relationshipScope === opt.value ? 'selected' : ''}`}
                                  role="menuitemradio"
                                  aria-checked={relationshipScope === opt.value}
                                  onClick={() => {
                                    setRelationshipScope(opt.value);
                                    setIsFilterMenuOpen(false);
                                  }}
                                >
                                  <span>{opt.label}</span>
                                  {relationshipScope === opt.value && <Check size={13} />}
                                </button>
                              ))}
                              <div className="menu-divider" />
                              <div className="menu-group-header">File Visibility</div>
                              <button
                                className={`menu-item ${!sourceOnlyFilter ? 'selected' : ''}`}
                                role="menuitemradio"
                                aria-checked={!sourceOnlyFilter}
                                onClick={() => {
                                  setSourceOnlyFilter(false);
                                  setIsFilterMenuOpen(false);
                                }}
                              >
                                <span>All Discovered Files ({snapshot?.coverage.total_discovered || 0})</span>
                                {!sourceOnlyFilter && <Check size={13} />}
                              </button>
                              <button
                                className={`menu-item ${sourceOnlyFilter ? 'selected' : ''}`}
                                role="menuitemradio"
                                aria-checked={sourceOnlyFilter}
                                onClick={() => {
                                  setSourceOnlyFilter(true);
                                  setIsFilterMenuOpen(false);
                                }}
                              >
                                <span>Analyzed Code Only ({snapshot?.coverage.total_analyzed || 0})</span>
                                {sourceOnlyFilter && <Check size={13} />}
                              </button>
                              <div className="menu-divider" />
                              <div className="menu-group-header">Filter Language</div>
                              <button
                                className={`menu-item ${selectedLanguageFilter === 'all' ? 'selected' : ''}`}
                                role="menuitemradio"
                                aria-checked={selectedLanguageFilter === 'all'}
                                onClick={() => {
                                  setSelectedLanguageFilter('all');
                                  setIsFilterMenuOpen(false);
                                }}
                              >
                                <span>All Languages</span>
                                {selectedLanguageFilter === 'all' && <Check size={13} />}
                              </button>
                              <button
                                className={`menu-item ${selectedLanguageFilter === 'typescript' ? 'selected' : ''}`}
                                role="menuitemradio"
                                aria-checked={selectedLanguageFilter === 'typescript'}
                                onClick={() => {
                                  setSelectedLanguageFilter('typescript');
                                  setIsFilterMenuOpen(false);
                                }}
                              >
                                <span>TypeScript / JavaScript</span>
                                {selectedLanguageFilter === 'typescript' && <Check size={13} />}
                              </button>
                              <button
                                className={`menu-item ${selectedLanguageFilter === 'rust' ? 'selected' : ''}`}
                                role="menuitemradio"
                                aria-checked={selectedLanguageFilter === 'rust'}
                                onClick={() => {
                                  setSelectedLanguageFilter('rust');
                                  setIsFilterMenuOpen(false);
                                }}
                              >
                                <span>Rust</span>
                                {selectedLanguageFilter === 'rust' && <Check size={13} />}
                              </button>
                              <button
                                className={`menu-item ${selectedLanguageFilter === 'python' ? 'selected' : ''}`}
                                role="menuitemradio"
                                aria-checked={selectedLanguageFilter === 'python'}
                                onClick={() => {
                                  setSelectedLanguageFilter('python');
                                  setIsFilterMenuOpen(false);
                                }}
                              >
                                <span>Python</span>
                                {selectedLanguageFilter === 'python' && <Check size={13} />}
                              </button>
                              <div className="menu-divider" />
                              <div className="menu-section-title">Historical Overlay</div>
                              <button
                                className={`menu-item ${showCochangeOverlay ? 'selected' : ''}`}
                                role="menuitemcheckbox"
                                aria-checked={showCochangeOverlay}
                                data-testid="toggle-cochange-overlay"
                                title="Files or areas changed together in Git history; not a dependency."
                                onClick={() => {
                                  setShowCochangeOverlay((prev) => !prev);
                                  setIsFilterMenuOpen(false);
                                }}
                              >
                                <span>Co-change (Git history)</span>
                                {showCochangeOverlay && <Check size={13} />}
                              </button>
                            </div>
                          )}
                        </div>

                        <div className="action-btn-group view-controls">
                          <button
                            id="zoomIn"
                            className="ctrl-btn icon-only btn-secondary"
                            onClick={() => setZoomInCounter((c) => c + 1)}
                            title="Zoom In (Shortcut: +)"
                            aria-label="Zoom in"
                          >
                            <ZoomIn size={14} />
                          </button>
                          <button
                            id="zoomOut"
                            className="ctrl-btn icon-only btn-secondary"
                            onClick={() => setZoomOutCounter((c) => c + 1)}
                            title="Zoom Out (Shortcut: -)"
                            aria-label="Zoom out"
                          >
                            <ZoomOut size={14} />
                          </button>
                          <button
                            id="fitView"
                            className="ctrl-btn icon-only"
                            onClick={() => setFitViewCounter((c) => c + 1)}
                            title={networkViewMode === '2d' ? 'Fit 2D Relationship View (Shortcut: F)' : 'Fit View to All Nodes (Shortcut: F)'}
                            aria-label="Fit view"
                          >
                            <Maximize2 size={14} />
                          </button>
                          <button
                            id="resetCam"
                            className="ctrl-btn icon-only"
                            onClick={() => setResetViewCounter((c) => c + 1)}
                            title={networkViewMode === '2d' ? 'Reset 2D Camera (Shortcut: R)' : 'Reset Camera to Standard 3D View (Shortcut: R)'}
                            aria-label="Reset camera"
                          >
                            <RotateCcw size={14} />
                          </button>
                          {networkViewMode === '3d' && (
                            <button
                              id="centerLock"
                              className={`ctrl-btn icon-only ${keepGraphCentered ? 'active' : ''}`}
                              onClick={() => {
                                setKeepGraphCentered((prev) => {
                                  const next = !prev;
                                  setAnnouncement(next ? 'Keep centered on' : 'Keep centered off');
                                  return next;
                                });
                              }}
                              title={keepGraphCentered ? 'Keep graph centered (Active) (Shortcut: C)' : 'Center lock off (Shortcut: C)'}
                              role="checkbox"
                              aria-checked={keepGraphCentered}
                              aria-label="Keep graph centered"
                            >
                              <Target size={14} />
                            </button>
                          )}
                          <div className="toolbar-menu-anchor" ref={viewMenuRef}>
                            <button
                              className="ctrl-btn icon-only"
                              onClick={() => setIsViewMenuOpen((prev) => !prev)}
                              title="Export & view utilities"
                              aria-haspopup="menu"
                              aria-expanded={isViewMenuOpen}
                              aria-label="More view options"
                            >
                              <SlidersHorizontal size={14} />
                            </button>
                            {isViewMenuOpen && (
                              <div className="toolbar-dropdown-menu right-aligned view-options-menu" role="menu" aria-label="View options">
                                <button
                                  type="button"
                                  className="menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setZoomInCounter((c) => c + 1);
                                    setIsViewMenuOpen(false);
                                  }}
                                >
                                  <ZoomIn size={13} className="menu-item-icon" aria-hidden="true" />
                                  <span className="menu-item-label">Zoom In</span>
                                  <span className="menu-shortcut">+</span>
                                </button>
                                <button
                                  type="button"
                                  className="menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setZoomOutCounter((c) => c + 1);
                                    setIsViewMenuOpen(false);
                                  }}
                                >
                                  <ZoomOut size={13} className="menu-item-icon" aria-hidden="true" />
                                  <span className="menu-item-label">Zoom Out</span>
                                  <span className="menu-shortcut">-</span>
                                </button>
                                <button
                                  type="button"
                                  className="menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setFitViewCounter((c) => c + 1);
                                    setIsViewMenuOpen(false);
                                  }}
                                >
                                  <Maximize2 size={13} className="menu-item-icon" aria-hidden="true" />
                                  <span className="menu-item-label">Fit View</span>
                                  <span className="menu-shortcut">F</span>
                                </button>
                                <button
                                  type="button"
                                  className="menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setResetViewCounter((c) => c + 1);
                                    setIsViewMenuOpen(false);
                                  }}
                                >
                                  <RotateCcw size={13} className="menu-item-icon" aria-hidden="true" />
                                  <span className="menu-item-label">Reset Camera</span>
                                  <span className="menu-shortcut">R</span>
                                </button>
                                {networkViewMode === '3d' && (
                                  <>
                                    <div className="menu-divider" />
                                    <button
                                      type="button"
                                      className="menu-item menu-item-checkbox"
                                      role="menuitemcheckbox"
                                      aria-checked={hideGroupLabelsOnMovement}
                                      onClick={toggleHideGroupLabelsOnMovement}
                                    >
                                      <span
                                        className={`menu-checkbox-box ${hideGroupLabelsOnMovement ? 'checked' : ''}`}
                                        aria-hidden="true"
                                      >
                                        {hideGroupLabelsOnMovement && <Check size={10} strokeWidth={3} />}
                                      </span>
                                      <span className="menu-item-label">Hide group labels upon graph movement</span>
                                    </button>
                                  </>
                                )}
                                <div className="menu-divider" />
                                <button
                                  type="button"
                                  id="exportPNG"
                                  className="menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    handleExportCanvasImage();
                                    setIsViewMenuOpen(false);
                                  }}
                                  title="Export active view as PNG image"
                                >
                                  <Download size={13} className="menu-item-icon" aria-hidden="true" />
                                  <span className="menu-item-label">Export PNG</span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </header>

                  {/* Contextual Navigation Bar (Dedicated In-Flow Row) */}
                  {activeTab === 'network' && (
                    <nav className="context-nav-bar" role="navigation" aria-label="Graph Level Navigation">
                      <div className="network-breadcrumb-bar in-flow">
                        <button
                          type="button"
                          className={`crumb-btn ${!selectedAreaId && !selectedFolderPath && !selectedNode && !selectedEdge && !selectedAreaEdge && !selectedCycleGroup ? 'active' : ''}`}
                          onClick={() => {
                            if (networkViewMode === '2d') {
                              handleReturnTo2DOverview();
                              return;
                            }
                            handleSelectArea(null);
                            handleSelectFolder(null);
                            handleSelectNode(null);
                            handleSelectEdge(null);
                            handleSelectAreaEdge(null);
                            setSelectedCycleGroup(null);
                          }}
                          title="Return to Repository Overview"
                        >
                          <Layers size={12} className="crumb-icon" />
                          <span>Overview</span>
                        </button>

                        {selectedFolderPath && (() => {
                          const segments = selectedFolderPath.split('/').filter(Boolean);
                          const visibleStart = segments.length > 3 ? segments.length - 3 : 0;
                          return (
                            <>
                              {visibleStart > 0 && (
                                <>
                                  <span className="crumb-sep" aria-hidden="true">/</span>
                                  <button
                                    type="button"
                                    className="crumb-btn"
                                    onClick={() => handleSelectFolder(segments.slice(0, visibleStart).join('/'))}
                                    title={segments.slice(0, visibleStart).join('/')}
                                  >
                                    <span className="crumb-text">…</span>
                                  </button>
                                </>
                              )}
                              {segments.slice(visibleStart).map((seg, idx) => {
                                const fullSegPath = segments.slice(0, visibleStart + idx + 1).join('/');
                                const isLast = fullSegPath === selectedFolderPath;
                                return (
                                  <React.Fragment key={fullSegPath}>
                                    <span className="crumb-sep" aria-hidden="true">/</span>
                                    <button
                                      type="button"
                                      className={`crumb-btn ${isLast && !selectedNode ? 'active' : ''}`}
                                      onClick={() => handleSelectFolder(fullSegPath)}
                                      title={`Folder: ${fullSegPath}`}
                                    >
                                      <span className="crumb-target truncate">{seg}</span>
                                    </button>
                                  </React.Fragment>
                                );
                              })}
                            </>
                          );
                        })()}

                        {selectedAreaId && (
                          <>
                            <span className="crumb-sep" aria-hidden="true">/</span>
                            <button
                              type="button"
                              className={`crumb-btn ${!selectedNode && !selectedAreaEdge ? 'active' : ''}`}
                              onClick={() => {
                                handleSelectNode(null);
                                handleSelectAreaEdge(null);
                              }}
                              title={`Area: ${selectedAreaId}`}
                            >
                              <span className="crumb-label">Area:</span>
                              <span className="crumb-target truncate">{selectedAreaId}</span>
                            </button>
                          </>
                        )}

                        {selectedNode && (
                          <>
                            <span className="crumb-sep" aria-hidden="true">/</span>
                            <span
                              className="crumb-current"
                              title={selectedNode.relative_path || selectedNode.filename}
                            >
                              <span className="crumb-text truncate">{selectedNode.filename}</span>
                            </span>
                            {!(networkViewMode === '2d' && relationshipFocus?.kind === 'file') && (
                              <button
                                type="button"
                                className="crumb-clear-btn"
                                onClick={() => {
                                  if (networkViewMode === '2d' && relationshipFocus?.kind === 'area') {
                                    handleSelectArea(relationshipFocus.areaId);
                                  } else {
                                    handleSelectNode(null);
                                  }
                                }}
                                title="Deselect file"
                                aria-label="Deselect file"
                              >
                                <X size={12} />
                              </button>
                            )}
                          </>
                        )}

                        {selectedAreaEdge && !selectedNode && (
                          <>
                            <span className="crumb-sep" aria-hidden="true">/</span>
                            <span
                              className="crumb-current relationship-crumb"
                              title={`${selectedAreaEdge.sourceAreaId} → ${selectedAreaEdge.targetAreaId} (${selectedAreaEdge.edgeCount} links)`}
                            >
                              <span className="crumb-text truncate">
                                {selectedAreaEdge.sourceAreaId} → {selectedAreaEdge.targetAreaId} ({selectedAreaEdge.edgeCount})
                              </span>
                            </span>
                            <button
                              type="button"
                              className="crumb-clear-btn"
                              onClick={() => handleSelectAreaEdge(null)}
                              title="Deselect area relationship"
                              aria-label="Deselect area relationship"
                            >
                              <X size={12} />
                            </button>
                          </>
                        )}
                      </div>
                    </nav>
                  )}
                </div>

                {/* Live sync toast notification */}
                {liveNotice && workspacePreferences.showLiveNotices && (
                  <div className="live-toast" role="status" aria-live="polite">
                    <Radio size={14} color="#2dd4bf" />
                    <span>{liveNotice}</span>
                  </div>
                )}

                {/* Active Filter Banner in Temporal View */}
                {activeTab === 'temporal' && temporalFilterPath && (
                  <div className="temporal-filter-bar">
                    <span>
                      Showing history touching: <strong className="mono">{temporalFilterPath}</strong>
                      <span className="dim" style={{ marginLeft: '8px' }}>
                        (Dashed edges denote ancestry across omitted intermediate commits)
                      </span>
                    </span>
                    <button
                      className="clear-filter-btn"
                      onClick={() => setTemporalFilterPath(null)}
                      title="Clear file filter"
                    >
                      <X size={13} />
                      <span>Show All History</span>
                    </button>
                  </div>
                )}

                {/* View Content */}
                {error ? (
                  <div className="graph-container">
                    <div className="error-overlay">
                      <AlertCircle size={32} color="#ef4444" />
                      <h3>{error.includes('Authentication') ? 'Authentication Required' : 'Unable to load graph'}</h3>
                      <p>{error}</p>
                      <button
                        className="primary-btn history-retry-btn"
                        onClick={() => window.location.reload()}
                        style={{ marginTop: '12px' }}
                      >
                        Retry Connection
                      </button>
                    </div>
                  </div>
                ) : activeTab === 'network' ? (
                  <div className="graph-container">
                    {suspendedComparison && !isCompareOpen && <div className="comparison-return"><button type="button" className="workspace-button" onClick={() => { setComparison(suspendedComparison); setSuspendedComparison(null); setIsCompareOpen(true); setSelectedNode(null); setSelectedEdge(null); }}>Return to comparison</button></div>}
                    {isCompareOpen && (
                      <ComparisonBar
                        standalone={standaloneCommitComparison}
                        branches={compareBranches}
                        currentRef={compareCurrentRef}
                        comparison={comparison}
                        pendingBaseRef={compareBaseRef}
                        pendingTargetRef={compareTargetRef}
                        pendingMode={compareMode}
                        loading={compareLoading}
                        error={compareError}
                        statusFilter={compareFilter}
                        onChangeBase={(newBase) => {
                          setCompareBaseRef(newBase);
                          void runComparison(newBase, compareTargetRef, compareMode, compareBranches);
                        }}
                        onChangeTarget={(newTarget) => {
                          setCompareTargetRef(newTarget);
                          void runComparison(compareBaseRef, newTarget, compareMode, compareBranches);
                        }}
                        onSwap={() => {
                          const nextBase = compareTargetRef;
                          const nextTarget = compareBaseRef;
                          setCompareBaseRef(nextBase);
                          setCompareTargetRef(nextTarget);
                          const matchesPending = Boolean(
                            comparison &&
                            comparison.baseRef === compareBaseRef &&
                            comparison.targetRef === compareTargetRef
                          );
                          void runComparison(
                            nextBase,
                            nextTarget,
                            compareMode,
                            compareBranches,
                            compareMode === 'tip' || !matchesPending ? undefined : comparison?.selectedMergeBase,
                            matchesPending && comparison ? [comparison.result.target_commit, comparison.result.base_commit] : undefined
                          );
                        }}
                        onChangeMode={(newMode) => {
                          setCompareMode(newMode);
                          const matchesPending = Boolean(
                            comparison &&
                            comparison.baseRef === compareBaseRef &&
                            comparison.targetRef === compareTargetRef
                          );
                          void runComparison(
                            compareBaseRef,
                            compareTargetRef,
                            newMode,
                            compareBranches,
                            newMode === 'tip' || !matchesPending ? undefined : comparison?.selectedMergeBase,
                            matchesPending && comparison ? [comparison.result.base_commit, comparison.result.target_commit] : undefined
                          );
                        }}
                        onSelectMergeBase={(mergeBase) => {
                          const matchesPending = Boolean(
                            comparison &&
                            comparison.baseRef === compareBaseRef &&
                            comparison.targetRef === compareTargetRef
                          );
                          void runComparison(
                            compareBaseRef,
                            compareTargetRef,
                            compareMode,
                            compareBranches,
                            mergeBase,
                            matchesPending && comparison ? [comparison.result.base_commit, comparison.result.target_commit] : undefined
                          );
                        }}
                        onChangeFilter={setCompareFilter}
                        onSelectMergeParent={(parentIdx) => {
                          if (comparison?.selectedCommitSummary) {
                            void handleSelectComparisonCommit(comparison.selectedCommitSummary, parentIdx);
                          }
                        }}
                        onBackToBranchTips={handleBackToBranchTips}
                        onBackToHistory={handleBackToBranchTips}
                        onRefresh={() => {
                          if (comparison?.selectedCommitSummary) {
                            void handleSelectComparisonCommit(comparison.selectedCommitSummary, comparison.selectedCommit?.selected_parent_index ?? 0);
                            return;
                          }
                          void api
                            .getGitBranches()
                            .then((cat) => {
                              setCompareBranches(cat.branches);
                              setCompareCurrentRef(cat.current_ref ?? null);
                              void runComparison(compareBaseRef, compareTargetRef, compareMode, cat.branches, comparison?.selectedMergeBase);
                            })
                            .catch(() => {
                              void runComparison(compareBaseRef, compareTargetRef, compareMode, compareBranches, comparison?.selectedMergeBase);
                            });
                        }}
                        onExit={handleExitCompare}
                      />
                    )}
                    {!activeSnapshot ? (
                      <div className="loading-overlay">
                        <Loader2 size={36} className="spinner" color="#2dd4bf" />
                        <h3>Analyzing repository structure...</h3>
                        <p>Tree-sitter is extracting imports and resolving module dependencies.</p>
                      </div>
                    ) : activeSnapshot.nodes.length === 0 ? (
                      <div className="empty-overlay">
                        <h3>No supported source files found</h3>
                        <p>PreBase indexes JavaScript, TypeScript, Rust, and Python codebases. Place supported source files in this repository to explore their dependency graph.</p>
                      </div>
                    ) : (
                      <>
                        <div className="graph-mode-stage" style={{ position: 'relative', width: '100%', height: '100%' }}>
                          <div
                            className={`canvas-view-layer ${networkViewMode === '3d' ? 'active' : 'inactive'}`}
                            aria-hidden={networkViewMode !== '3d'}
                            ref={(el) => { if (el) el.inert = networkViewMode !== '3d'; }}
                          >
                            <NetworkCanvas
                              snapshot={activeSnapshot}
                              selectedNodeId={selectedNode?.id || null}
                              selectedEdgeId={selectedEdge?.id || null}
                              selectedAreaId={selectedAreaId}
                              selectedAreaIds={selectedAreaIds}
                              onSelectArea={id => { if (architecturePresentation && id) { setArchitectureLens('areas'); setArchitectureSelection({ kind: 'area', id }); setSelectedComparisonEntry(null); } else handleSelectArea(id); }}
                              selectedAreaEdge={selectedAreaEdge}
                              onSelectAreaEdge={handleSelectAreaEdge}
                              languageFilter={selectedLanguageFilter}
                              sourceOnlyFilter={sourceOnlyFilter}
                              highlightedNodeIds={architecturePresentation && architecturePresentation.highlightedNodeIds.size ? architecturePresentation.highlightedNodeIds : highlightedNodeIds}
                              highlightedEdgeIds={architecturePresentation && architecturePresentation.highlightedEdgeIds.size ? architecturePresentation.highlightedEdgeIds : highlightedEdgeIds}
                              comparisonEdgeStatuses={architecturePresentation?.edgeStatus}
                              comparisonUncertainEdges={comparisonUncertainEdges}
                              onSelectNode={(node) => {
                                if (isCompareOpen && comparisonModel) {
                                  setSelectedNode(node);
                                  setSelectedComparisonEntry(
                                    node ? (comparisonModel.entryByNodeId.get(node.id) ?? null) : null
                                  );
                                  return;
                                }
                                handleSelectNode(node);
                              }}
                              onSelectEdge={edge => {
                                if (architecturePresentation && edge) {
                                  const id = architecturePresentation.deltaByEdgeId.get(edge.id);
                                  if (id !== undefined) { setArchitectureSelection({ kind: 'relationship', id }); setSelectedComparisonEntry(null); setSelectedNode(null); setSelectedEdge(edge); }
                                  return;
                                }
                                handleSelectEdge(edge);
                              }}
                              revealRequest={revealRequest}
                              fitViewTrigger={fitViewCounter}
                              resetViewTrigger={resetViewCounter}
                              zoomInTrigger={zoomInCounter}
                              zoomOutTrigger={zoomOutCounter}
                              keepGraphCentered={keepGraphCentered}
                              onToggleCenterLock={() => setKeepGraphCentered((prev) => !prev)}
                              isVisible={networkViewMode === '3d' && !isAiSettingsOpen && !isAnalysisOpen}
                              insets={networkInsets}
                              onAnnounce={setAnnouncement}
                              theme={theme}
                              hideInternalBreadcrumb={true}
                              hideGroupLabelsOnMovement={hideGroupLabelsOnMovement}
                              showNavigationTips={workspacePreferences.showGraphTips}
                              onDismissNavigationTips={() => updateWorkspacePreferences((prev) => ({ ...prev, showGraphTips: false }))}
                              comparisonNodeStatuses={comparisonModel?.nodeStatusMap ?? null}
                              comparisonFilterActive={effectiveComparisonFilterActive}
                              comparisonMatchingIds={effectiveComparisonMatchingIds}
                              persistedCameraRef={persistedNetworkCameraRef}
                              onDrillDownIntent={handleDrillDownIntent}
                              captureOverviewRef={networkOverviewCaptureRef}
                            />
                          </div>
                          <div
                            className={`canvas-view-layer ${networkViewMode === '2d' ? 'active' : 'inactive'}`}
                            aria-hidden={networkViewMode !== '2d'}
                            ref={(el) => { if (el) el.inert = networkViewMode !== '2d'; }}
                            style={spatialMorphActive ? { opacity: 0, pointerEvents: 'none' } : undefined}
                          >
                            <div
                              className="network-2d-mode-bar"
                              role="radiogroup"
                              aria-label="2D graph view"
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                                  e.preventDefault();
                                  const nextView = network2DView === 'areas' ? 'relationships' : 'areas';
                                  handleSelectNetwork2DView(nextView);
                                  const targetBtn = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[
                                    nextView === 'areas' ? 0 : 1
                                  ];
                                  targetBtn?.focus();
                                }
                              }}
                            >
                              <button
                                type="button"
                                role="radio"
                                aria-checked={network2DView === 'areas'}
                                tabIndex={network2DView === 'areas' ? 0 : -1}
                                className={`network-2d-mode-btn ${network2DView === 'areas' ? 'active' : ''}`}
                                title="Area map: explore boundaries across repository"
                                onClick={() => handleSelectNetwork2DView('areas')}
                              >
                                Area map
                              </button>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={network2DView === 'relationships'}
                                tabIndex={network2DView === 'relationships' ? 0 : -1}
                                className={`network-2d-mode-btn ${network2DView === 'relationships' ? 'active' : ''}`}
                                title="Relationships: inspect dependencies around selected file or area"
                                onClick={() => handleSelectNetwork2DView('relationships')}
                              >
                                Relationships
                              </button>
                            </div>
                            {comparison && <div className="comparison-side-picker"><span>Canonical relationships:</span><button type="button" className="workspace-button" disabled={!comparisonCanonical?.base} aria-pressed={comparisonSide === 'base'} onClick={() => setComparisonSide('base')}>Base</button><button type="button" className="workspace-button" aria-pressed={comparisonSide === 'target'} onClick={() => setComparisonSide('target')}>Target</button></div>}
                            <RelationshipCanvas
                              snapshot={comparison ? comparisonSideSnapshot ?? comparisonCanonical!.target : activeSnapshot}
                              focus={relationshipFocus}
                              focusNodeId={focusNodeId}
                              repoStructure={comparison ? null : repoStructure}
                              selectedNodeId={selectedNode?.id || null}
                              selectedAreaId={selectedAreaId}
                              selectedEdgeId={selectedEdge?.id || null}
                              highlightedPathNodeIds={!comparison ? highlightedNodeIds : undefined}
                              highlightedPathEdgeIds={!comparison ? highlightedEdgeIds : undefined}
                              languageFilter={selectedLanguageFilter}
                              onSelectNode={handleSelectNode}
                              onSelectArea={(areaId) => handleSelectArea(areaId)}
                              onSelectAreaEdge={comparison ? undefined : edge => { setSelectedNode(null); setSelectedEdge(null); setSelectedAreaEdge(edge); }}
                              onSelectEdge={edge => {
                                if (comparison && edge && architectureData) {
                                  const delta = architectureData.delta.relationships.find(r => (comparisonSide === 'base' ? r.base_edge_id : r.target_edge_id) === edge.id);
                                  if (delta) { setArchitectureLens('relationships'); setArchitectureSelection({ kind: 'relationship', id: delta.id }); setSelectedComparisonEntry(null); }
                                } else handleSelectEdge(edge);
                              }}
                              onRefocusNode={handleRefocusNode2D}
                              onBackFocus={handleBackFocus2D}
                              canGoBack={focusHistory.length > 0}
                              backTargetName={resolveBackTargetName(
                                focusHistory,
                                (comparison
                                  ? comparisonSideSnapshot ?? comparisonCanonical!.target
                                  : activeSnapshot
                                ).nodes
                              )}
                              fitViewTrigger={fitViewCounter}
                              resetViewTrigger={resetViewCounter}
                              zoomInTrigger={zoomInCounter}
                              zoomOutTrigger={zoomOutCounter}
                              initialViewport={independent2DViewport}
                              onViewportChange={setIndependent2DViewport}
                              missingFocusPath={missingFocusPath}
                              theme={theme}
                              onAnnounce={setAnnouncement}
                              isVisible={networkViewMode === '2d' && !isAiSettingsOpen && !isAnalysisOpen}
                              nodeAppearance={nodeAppearance}
                              onNodeAppearanceChange={setNodeAppearance}
                              onEffectiveArrangementChange={setEffective2DArrangement}
                              networkPreset={relationshipNetworkPreset}
                              layoutResetCounter={relationshipLayoutResetCounter}
                              onResetNetworkLayout={() => setRelationshipLayoutResetCounter((c) => c + 1)}
                              cochangeAssociations={showCochangeOverlay ? cochangeOverviewAssociations : []}
                              onExit2D={handleReturnTo2DOverview}
                              captureFrameRef={relationshipCaptureRef}
                              network2DView={network2DView}
                              onSelectNetwork2DView={handleSelectNetwork2DView}
                              areaMapFocusedAreaId={areaMapFocusedAreaId}
                              onAreaMapFocusedAreaChange={setAreaMapFocusedAreaId}
                            />
                          </div>
                          {spatialMorphActive && (
                            <canvas
                              ref={morphCanvasRef}
                              className="spatial-morph-canvas"
                              aria-hidden="true"
                              style={{
                                position: 'absolute',
                                inset: 0,
                                width: '100%',
                                height: '100%',
                                pointerEvents: 'none',
                                zIndex: 25,
                              }}
                            />
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="graph-container history-workspace-container">
                    {commits.length > 0 && (
                      <div className="history-workspace-bar" role="region" aria-label="History controls">
                        <div className="history-workspace-context">
                          <span className="history-context-pill">
                            {viewContext.kind === 'committed'
                              ? `Branch: ${viewContext.displayRef}`
                              : gitStatus?.branch
                                ? `Branch: ${gitStatus.branch}`
                                : 'History'}
                          </span>
                          {temporalFilterPath && (
                            <span className="history-filter-chip mono" title={temporalFilterPath}>
                              File: {temporalFilterPath}
                            </span>
                          )}
                        </div>

                        {historyComparison && !historyComparisonLoading && (
                          <div className="history-legend" aria-label="Comparison legend">
                            <span className="history-legend-item base">A Base</span>
                            <span className="history-legend-item target">B Target</span>
                            {historyComparison.scopeKind === 'commit_pair' && (
                              <>
                                <span className="history-legend-item base-only">Base-only</span>
                                <span className="history-legend-item target-only">Target-only</span>
                                <span className="history-legend-item shared">Shared</span>
                                {historyComparisonMembership?.truncated && (
                                  <span className="history-legend-item unknown" title="History walk capped at 4000 commits">
                                    Partial scope
                                  </span>
                                )}
                              </>
                            )}
                          </div>
                        )}

                        <div className="history-workspace-actions">
                          {historyCompareDraft.sessionActive ||
                            historyComparison ||
                            historyComparisonLoading ||
                            historyComparisonError ? (
                            <>
                              {layoutPrefs.historyComparePaneMode === 'hidden' && (
                                <button
                                  type="button"
                                  className="comparison-action-btn history-show-compare-btn"
                                  onClick={() =>
                                    updateLayoutPrefs((prev) => ({
                                      ...prev,
                                      historyComparePaneMode: 'docked',
                                    }))
                                  }
                                  title="Show comparison pane"
                                >
                                  <PanelRightOpen size={13} aria-hidden="true" />
                                  <span>Show comparison</span>
                                </button>
                              )}
                              {historyCompareDraft.pickingRole &&
                                (!historyCompareBaseCommit || !historyCompareTargetCommit) && (
                                  <div className="history-pair-prompt" role="status">
                                    <span>
                                      {historyCompareBaseCommit
                                        ? `Base ${historyCompareBaseCommit.slice(0, 7)} — click Target B`
                                        : historyCompareTargetCommit
                                          ? `Target ${historyCompareTargetCommit.slice(0, 7)} — click Base A`
                                          : 'Click Base A in timeline'}
                                    </span>
                                  </div>
                                )}
                              <div className="history-mobile-pane-switch">
                                <button
                                  type="button"
                                  className={`comp-tab-btn ${historyMobilePane === 'timeline' ? 'active' : ''}`}
                                  onClick={() => setHistoryMobilePane('timeline')}
                                >
                                  Timeline
                                </button>
                                <button
                                  type="button"
                                  className={`comp-tab-btn ${historyMobilePane === 'details' ? 'active' : ''}`}
                                  onClick={() => setHistoryMobilePane('details')}
                                >
                                  Comparison
                                </button>
                              </div>
                              {(historyMobilePane === 'timeline' ||
                                layoutPrefs.historyComparePaneMode === 'hidden') && (
                                  <button
                                    type="button"
                                    className="comparison-exit-btn history-workspace-exit-btn"
                                    onClick={handleExitHistoryCompare}
                                  >
                                    <X size={13} aria-hidden="true" />
                                    <span>Exit compare</span>
                                  </button>
                                )}
                            </>
                          ) : (
                            <button
                              type="button"
                              className="comparison-action-btn history-compare-trigger-btn"
                              onClick={() => handleStartHistoryPairCompare(selectedCommit)}
                              title="Compare two commits in History"
                            >
                              <GitCompare size={13} aria-hidden="true" />
                              <span>Compare commits</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {temporalLoading ? (
                      <div className="loading-overlay">
                        <Loader2 size={36} className="spinner" color="#38bdf8" />
                        <h3>Loading commit history...</h3>
                        <p>Reading commit topology and lane allocations.</p>
                      </div>
                    ) : commits.length === 0 ? (
                      <div className="empty-overlay">
                        {temporalError && gitStatus?.is_git_repo !== false && !temporalError.toLowerCase().includes('not a git repository') ? (
                          <>
                            <AlertCircle size={36} color="#f59e0b" />
                            <h3>Failed to load Git history</h3>
                            <p>{temporalError}</p>
                            <button className="primary-btn" onClick={() => loadCommits(temporalFilterPath)}>
                              Retry Loading History
                            </button>
                          </>
                        ) : (
                          <>
                            <Clock size={36} color="#64748b" />
                            <h3>No Git commit history available</h3>
                            <p>
                              {temporalFilterPath
                                ? `No commits found touching "${temporalFilterPath}".`
                                : 'The target directory is not a Git repository or has 0 commits.'}
                            </p>
                            {temporalFilterPath && (
                              <button className="primary-btn" onClick={() => setTemporalFilterPath(null)}>
                                Clear File Filter
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    ) : (
                      <div
                        ref={historyStageRef}
                        className={`history-stage ${historyCompareDraft.sessionActive ||
                          historyComparison ||
                          historyComparisonLoading ||
                          historyComparisonError
                          ? `split-active pane-${historyMobilePane} compare-mode-${layoutPrefs.historyComparePaneMode}`
                          : ''
                          }`}
                      >
                        <div
                          className="history-timeline-pane"
                          aria-hidden={
                            (historyCompareDraft.sessionActive ||
                              Boolean(historyComparison) ||
                              historyComparisonLoading ||
                              Boolean(historyComparisonError)) &&
                              layoutPrefs.historyComparePaneMode === 'expanded'
                              ? true
                              : undefined
                          }
                        >
                          <div className="history-timeline-toolbar">
                            <HistorySearchBar
                              anchorCommit={
                                viewContext.kind === 'committed' ? viewContext.commitId : null
                              }
                              fileFilter={temporalFilterPath}
                              hasCommits={commits.length > 0}
                              onSelectAndRevealCommit={handleSelectAndRevealSearchCommit}
                              onSetComparisonBase={(hash) => applyHistoryEndpointRole('base', hash)}
                              onSetComparisonTarget={(hash) => applyHistoryEndpointRole('target', hash)}
                            />
                            <button
                              type="button"
                              className={`comparison-action-btn history-fold-toggle-btn ${historyViewMode === 'evolution' ? 'active' : ''}`}
                              aria-pressed={historyViewMode === 'evolution'}
                              title="Fold linear history to shorten the timeline. Expand a group to see individual commits."
                              onClick={() => {
                                setHistoryViewMode((prev) => {
                                  const next = prev === 'evolution' ? 'commits' : 'evolution';
                                  if (next === 'commits') {
                                    setSelectedHistorySegment(null);
                                  }
                                  return next;
                                });
                              }}
                            >
                              <Layers size={13} aria-hidden="true" />
                              <span>Fold history</span>
                            </button>
                          </div>
                          <HistoryGroupingPanel
                            commits={commits}
                            totalCommits={totalCommits}
                            anchorCommit={
                              viewContext.kind === 'committed'
                                ? viewContext.commitId
                                : commits[0]?.hash ?? ''
                            }
                            temporalFilterPath={temporalFilterPath}
                            historyComparison={
                              historyComparison
                                ? {
                                  scopeKind: historyComparison.scopeKind,
                                  baseCommitId: historyComparison.baseCommitId,
                                  targetCommitId: historyComparison.targetCommitId,
                                }
                                : null
                            }
                            membershipByHash={historyMembershipStatusMap}
                            selectedCommitHash={selectedCommit?.hash ?? null}
                            activeThemeGroupId={activeThemeGroupId}
                            onSelectThemeGroup={handleSelectThemeGroup}
                            onSelectCommitHash={(hash) => {
                              const found = commits.find((c) => c.hash.toLowerCase() === hash.toLowerCase());
                              if (found) {
                                setSelectedCommit(found);
                              }
                            }}
                            onSetComparisonBase={(hash) => applyHistoryEndpointRole('base', hash)}
                            onSetComparisonTarget={(hash) => applyHistoryEndpointRole('target', hash)}
                            onOpenAiSettings={openAiSettings}
                            aiReady={aiReady}
                            aiSettings={aiSettings}
                          />
                          <HistoryActivityStrip
                            commits={commits}
                            totalCommits={totalCommits}
                            selectedCommitHash={selectedCommit?.hash ?? null}
                            activeThemeMemberHashes={activeThemeMemberHashes}
                            searchMatchHashes={searchRevealHashes}
                            membershipByHash={historyMembershipStatusMap}
                            onJumpToCommitHash={(hash) => {
                              const found = commits.find((c) => c.hash.toLowerCase() === hash.toLowerCase());
                              if (found) setSelectedCommit(found);
                              setSelectedHistorySegment(null);
                              setRevealCommitRequest({ hash, timestamp: Date.now() });
                            }}
                          />
                          {temporalError && (
                            <div className="temporal-error-banner" role="alert">
                              <span>{temporalError}</span>
                              <button className="inline-retry-btn" onClick={() => loadCommits(temporalFilterPath)}>
                                Retry
                              </button>
                            </div>
                          )}
                          <Suspense fallback={null}>
                            <TemporalCanvas
                              commits={commits}
                              selectedCommitHash={selectedCommit?.hash || null}
                              onSelectCommit={handleSelectHistoryTemporalCommit}
                              isFiltered={Boolean(temporalFilterPath)}
                              fitViewTrigger={fitViewCounter}
                              resetViewTrigger={resetViewCounter}
                              theme={theme}
                              comparisonBaseHash={
                                historyComparison
                                  ? historyComparison.scopeKind === 'commit_parent'
                                    ? historyComparison.selectedCommit?.selected_parent_hash ?? null
                                    : historyComparison.baseCommitId
                                  : null
                              }
                              comparisonTargetHash={
                                historyComparison ? historyComparison.targetCommitId : null
                              }
                              pendingBaseHash={
                                historyCompareDraft.sessionActive && !historyComparison
                                  ? historyCompareDraft.baseHash
                                  : null
                              }
                              pendingTargetHash={
                                historyCompareDraft.sessionActive && !historyComparison
                                  ? historyCompareDraft.targetHash
                                  : null
                              }
                              isPairSelecting={
                                historyCompareDraft.sessionActive &&
                                historyCompareDraft.scopeKind === 'pair'
                              }
                              membershipByHash={
                                historyComparison ? historyMembershipMap : null
                              }
                              mergeBaseHashes={historyMergeBaseHashes}
                              activeThemeMemberHashes={activeThemeMemberHashes}
                              initialScrollTop={historyScrollTopRef.current}
                              onScrollTopChange={(y) => {
                                historyScrollTopRef.current = y;
                              }}
                              revealCommitRequest={revealCommitRequest}
                              viewMode={historyViewMode}
                              expandedSegmentIds={expandedSegmentIds}
                              selectedSegmentId={selectedHistorySegment?.segmentId ?? null}
                              onSelectSegment={(seg) => {
                                setSelectedHistorySegment(seg);
                                if (seg && !layoutPrefs.leftPaneOpen) {
                                  updateLayoutPrefs((prev) => ({ ...prev, leftPaneOpen: true }));
                                }
                              }}
                              onToggleSegment={(segId) => {
                                setExpandedSegmentIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(segId)) next.delete(segId);
                                  else next.add(segId);
                                  return next;
                                });
                              }}
                              searchRevealHashes={searchRevealHashes}
                              protectedHashes={historyProtectedHashes}
                              hasMoreOlderCommits={hasMoreCommits}
                              onAnnounce={setAnnouncement}
                            />
                          </Suspense>

                          {/* Reserved Bottom Pagination Bar */}
                          {hasMoreCommits && (
                            <div className="temporal-pagination-bar" role="region" aria-label="Commit pagination">
                              <button
                                className="pagination-btn"
                                disabled={isLoadingMore}
                                onClick={handleLoadMoreCommits}
                                aria-label="Load older commits"
                              >
                                {isLoadingMore ? (
                                  <>
                                    <Loader2 size={14} className="spinner" color="#38bdf8" />
                                    <span>Loading older commits...</span>
                                  </>
                                ) : (
                                  <>
                                    <ArrowDown size={14} color="#38bdf8" />
                                    <span>
                                      Load older commits ({commits.length} {totalCommits ? `of ${totalCommits}` : ''})
                                    </span>
                                  </>
                                )}
                              </button>
                            </div>
                          )}
                        </div>

                        {(historyCompareDraft.sessionActive ||
                          historyComparison ||
                          historyComparisonLoading ||
                          historyComparisonError) &&
                          (() => {
                            const paneMode = layoutPrefs.historyComparePaneMode;
                            const isStageNarrow = historyStageWidth > 0 && historyStageWidth < 620;
                            const maxCompareWidth =
                              historyStageWidth > 0
                                ? Math.min(
                                  MAX_HISTORY_COMPARE_WIDTH,
                                  Math.max(
                                    MIN_HISTORY_COMPARE_WIDTH,
                                    historyStageWidth - MIN_HISTORY_TIMELINE_WIDTH - 6
                                  )
                                )
                                : MAX_HISTORY_COMPARE_WIDTH;
                            const clampedCompareWidth = Math.max(
                              MIN_HISTORY_COMPARE_WIDTH,
                              Math.min(layoutPrefs.historyComparePaneWidth, maxCompareWidth)
                            );
                            const isCompareVisible =
                              activeTab === 'temporal' &&
                              paneMode !== 'hidden' &&
                              (!isStageNarrow || historyMobilePane === 'details');

                            return (
                              <>
                                {paneMode === 'docked' && !isStageNarrow && (
                                  <div
                                    role="separator"
                                    aria-orientation="vertical"
                                    aria-label="Resize comparison pane"
                                    aria-valuemin={MIN_HISTORY_COMPARE_WIDTH}
                                    aria-valuemax={maxCompareWidth}
                                    aria-valuenow={clampedCompareWidth}
                                    tabIndex={0}
                                    className="pane-splitter history-compare-splitter"
                                    onPointerDown={(e) => startSplitterResize('historyCompare', e)}
                                    onKeyDown={(e) => handleSplitterKeyDown('historyCompare', e)}
                                  />
                                )}
                                <div
                                  className={`history-compare-pane-shell mode-${paneMode}`}
                                  ref={(el) => {
                                    if (el) el.inert = paneMode === 'hidden';
                                  }}
                                  aria-hidden={paneMode === 'hidden' || undefined}
                                  style={
                                    paneMode === 'docked' && !isStageNarrow
                                      ? {
                                        width: `${clampedCompareWidth}px`,
                                        flex: `0 0 ${clampedCompareWidth}px`,
                                      }
                                      : undefined
                                  }
                                >
                                  <HistoryComparisonDetail
                                    comparison={historyComparison}
                                    membership={historyComparisonMembership}
                                    loading={historyComparisonLoading}
                                    error={historyComparisonError}
                                    loadedCommits={commits}
                                    pendingBaseCommit={historyCompareBaseCommit}
                                    pendingTargetCommit={historyCompareTargetCommit}
                                    pendingMode={historyCompareMode}
                                    temporalFilterPath={temporalFilterPath}
                                    statusFilter={historyCompareFilter}
                                    selectedEntry={historySelectedEntry}
                                    onSelectEntry={setHistorySelectedEntry}
                                    onChangeStatusFilter={setHistoryCompareFilter}
                                    onChangeBaseCommit={(baseHash) =>
                                      applyHistoryEndpointRole('base', baseHash)
                                    }
                                    onChangeTargetCommit={(targetHash) =>
                                      applyHistoryEndpointRole('target', targetHash)
                                    }
                                    onClearBaseCommit={() => applyHistoryEndpointRelease('base')}
                                    onClearTargetCommit={() => applyHistoryEndpointRelease('target')}
                                    onActivateSlotPicking={(role) =>
                                      setHistoryCompareDraft((prev) => activateSlotPicking(prev, role))
                                    }
                                    pickingRole={historyCompareDraft.pickingRole}
                                    sameCommitPromptOpen={sameCommitPromptOpen}
                                    onDismissSameCommitPrompt={() => setSameCommitPromptOpen(false)}
                                    onSwapCommits={() => {
                                      const swapped = swapDraftEndpoints(historyCompareDraft);
                                      if (swapped === historyCompareDraft || !swapped.baseHash || !swapped.targetHash) {
                                        return;
                                      }
                                      setHistoryCompareDraft(swapped);
                                      void runHistoryCommitPairComparison(
                                        swapped.baseHash,
                                        swapped.targetHash,
                                        swapped.mode
                                      );
                                    }}
                                    onChangeMode={(mode) => {
                                      setHistoryCompareDraft((prev) => setDraftComparisonMode(prev, mode));
                                      if (!historyCompareBaseCommit || !historyCompareTargetCommit) return;
                                      const matchesPending = Boolean(
                                        historyComparison &&
                                        historyComparison.baseCommitId === historyCompareBaseCommit &&
                                        historyComparison.targetCommitId === historyCompareTargetCommit
                                      );
                                      void runHistoryCommitPairComparison(
                                        historyCompareBaseCommit,
                                        historyCompareTargetCommit,
                                        mode,
                                        mode === 'tip' || !matchesPending
                                          ? undefined
                                          : historyComparison?.selectedMergeBase
                                      );
                                    }}
                                    availableBranches={compareBranches}
                                    onSelectCommitHash={(hash) => {
                                      const found = commits.find(
                                        (c) => c.hash.toLowerCase() === hash.toLowerCase()
                                      );
                                      if (found) {
                                        setSelectedHistorySegment(null);
                                        setSelectedCommit(found);
                                        setRevealCommitRequest({
                                          hash: found.hash,
                                          timestamp: Date.now(),
                                        });
                                      } else {
                                        setRevealCommitRequest({ hash, timestamp: Date.now() });
                                      }
                                    }}
                                    onSetComparisonPair={(baseHash, targetHash) => {
                                      void runHistoryCommitPairComparison(baseHash, targetHash, 'tip');
                                    }}
                                    onSelectMergeBase={(mb) => {
                                      if (!historyCompareBaseCommit || !historyCompareTargetCommit) return;
                                      void runHistoryCommitPairComparison(
                                        historyCompareBaseCommit,
                                        historyCompareTargetCommit,
                                        historyCompareMode,
                                        mb
                                      );
                                    }}
                                    onSelectMergeParent={(parentIdx) => {
                                      if (historyComparison?.selectedCommitSummary) {
                                        void handleCompareHistoryCommit(
                                          historyComparison.selectedCommitSummary,
                                          parentIdx
                                        );
                                      }
                                    }}
                                    onRefresh={() => {
                                      if (
                                        historyComparison?.scopeKind === 'commit_parent' &&
                                        historyComparison.selectedCommitSummary
                                      ) {
                                        void handleCompareHistoryCommit(
                                          historyComparison.selectedCommitSummary,
                                          historyComparison.selectedCommit?.selected_parent_index ?? 0
                                        );
                                      } else if (
                                        historyCompareBaseCommit &&
                                        historyCompareTargetCommit
                                      ) {
                                        void runHistoryCommitPairComparison(
                                          historyCompareBaseCommit,
                                          historyCompareTargetCommit,
                                          historyCompareMode,
                                          historyComparison?.selectedMergeBase
                                        );
                                      }
                                    }}
                                    onExit={handleExitHistoryCompare}
                                    activeDetailTab={comparisonPresentation.rightTab}
                                    onSelectDetailTab={(tab) =>
                                      setComparisonPresentation((prev) =>
                                        selectRightTab(prev, tab, aiEnabled)
                                      )
                                    }
                                    leftOwnedTab={comparisonPresentation.leftTab}
                                    paneMode={paneMode}
                                    onToggleExpandPane={() =>
                                      updateLayoutPrefs((prev) => ({
                                        ...prev,
                                        historyComparePaneMode:
                                          prev.historyComparePaneMode === 'expanded'
                                            ? 'docked'
                                            : 'expanded',
                                      }))
                                    }
                                    onHidePane={() =>
                                      updateLayoutPrefs((prev) => ({
                                        ...prev,
                                        historyComparePaneMode: 'hidden',
                                      }))
                                    }
                                    surfaceVisible={isCompareVisible}
                                    theme={theme}
                                    architectureData={architectureData}
                                    onDrillOutToNetwork={handleDrillOutHistoryComparisonToNetwork}
                                    onOpenRevision={(commitId, label) => {
                                      void openCommittedRevision(commitId, label).then(() => {
                                        setActiveTab('network');
                                      });
                                    }}
                                    architectureLens={architectureLens}
                                    architectureSelection={architectureSelection}
                                    architectureShowUnchanged={architectureShowUnchanged}
                                    onArchitectureLensChange={setArchitectureLens}
                                    onArchitectureSelectionChange={setArchitectureSelection}
                                    onArchitectureShowUnchangedChange={setArchitectureShowUnchanged}
                                    onArchitectureLoaded={setArchitectureData}
                                    aiReady={aiReady}
                                    onOpenAiSettings={openAiSettings}
                                    onAskAboutComparison={() => {
                                      if (!aiReady?.enabled) return;
                                      chatController.createNewThread();
                                      chatController.setComposerText(
                                        'What changes in this comparison in terms of features and behavior?'
                                      );
                                      updateLayoutPrefs((prev) => ({
                                        ...prev,
                                        agentPaneMode:
                                          prev.agentPaneMode === 'closed'
                                            ? 'docked'
                                            : prev.agentPaneMode,
                                      }));
                                    }}
                                  />
                                </div>
                              </>
                            );
                          })()}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </main>

          {/* Screen Reader Live Region for Accessibility Announcements */}
          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {announcement}
          </div>

          {aiEnabled && (
            <div
              className={`pane-splitter${layoutPrefs.agentPaneMode === 'docked' && !isAgentClosing ? '' : ' collapsed'}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize Ask PreBase pane"
              aria-valuemin={MIN_RIGHT_PANE_WIDTH}
              aria-valuemax={MAX_RIGHT_PANE_WIDTH}
              aria-valuenow={layoutPrefs.rightPaneWidth}
              aria-hidden={layoutPrefs.agentPaneMode !== 'docked' || isAgentClosing ? true : undefined}
              tabIndex={layoutPrefs.agentPaneMode === 'docked' && !isAgentClosing ? 0 : -1}
              onPointerDown={(e) => startSplitterResize('right', e)}
              onKeyDown={(e) => handleSplitterKeyDown('right', e)}
            />
          )}

          {aiEnabled && (
            <aside
              ref={agentSlotRef}
              className={`agent-pane-slot ${effectiveAgentMode} presence-${agentPresence.phase}${agentModeSwitching ? ' mode-switching' : ''}`}
              style={
                effectiveAgentMode !== 'expanded'
                  ? {
                    width: agentPresence.phase === 'open' ? layoutPrefs.rightPaneWidth : 0,
                  }
                  : undefined
              }
              aria-hidden={!agentPresence.mounted || isAgentClosing ? true : undefined}
              onTransitionEnd={(e) => {
                if (e.target !== e.currentTarget) return;
                const expectedProp = effectiveAgentMode === 'expanded' ? 'transform' : 'width';
                if (e.propertyName !== expectedProp) return;
                if (agentPresence.phase === 'closing') {
                  agentPresence.finishExit();
                } else if (agentPresence.phase === 'open') {
                  agentPresence.finishEnter();
                }
              }}
              aria-label="Ask PreBase"
            >
              {agentPresence.mounted && (
                <div
                  className={`agent-pane agent-pane-surface ${effectiveAgentMode}`}
                  style={effectiveAgentMode !== 'expanded' ? { width: layoutPrefs.rightPaneWidth } : undefined}
                >
                  <Suspense fallback={null}>
                    <ChatPage
                      currentContext={currentAiContext}
                      currentContextLabel={currentAiContextLabel}
                      threads={chatController.threads}
                      activeThreadId={chatController.activeThreadId}
                      composerText={chatController.composerText}
                      draftAttachedPaths={chatController.draftAttachedPaths}
                      attachablePaths={attachablePaths}
                      aiSettings={aiSettings}
                      showSuggestions={workspacePreferences.showChatSuggestions}
                      paneClosing={isAgentClosing || agentModeSwitching}
                      activeModelSelection={chatController.activeModelSelection}
                      activeReasoningEffort={chatController.activeReasoningEffort}
                      onSelectModelAndEffort={chatController.setActiveModelAndEffort}
                      onOpenModelSettings={() => {
                        setSettingsCategory('ai');
                        setMainView('settings');
                      }}
                      modelNotice={chatController.modelNotice}
                      isExpanded={layoutPrefs.agentPaneMode === 'expanded'}
                      onToggleExpand={() =>
                        updateLayoutPrefs((prev) => ({
                          ...prev,
                          agentPaneMode: prev.agentPaneMode === 'expanded' ? 'docked' : 'expanded',
                        }))
                      }
                      onClosePane={() =>
                        updateLayoutPrefs((prev) => ({ ...prev, agentPaneMode: 'closed' }))
                      }
                      onSelectThread={chatController.setActiveThreadId}
                      onNewThread={chatController.createNewThread}
                      onComposerTextChange={chatController.setComposerText}
                      draftContextRefs={chatController.draftContextRefs}
                      onRemoveDraftContextRef={chatController.removeDraftContextRef}
                      onRemoveThreadContextRef={chatController.removeThreadContextRef}
                      onAttachPath={(path) => {
                        chatController.seedDraft('', [path]);
                      }}
                      onRemoveDraftPath={(path) =>
                        chatController.removeDraftContextRef(`file:${path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}`)
                      }
                      onRemoveThreadPath={(threadId, path) =>
                        chatController.removeThreadContextRef(
                          threadId,
                          `file:${path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}`
                        )
                      }
                      onSendQuestion={() => void chatController.sendQuestion()}
                      onExecutePrepared={(tid, turnId, preview, consent, remember) =>
                        void chatController.executePreparedTurn(tid, turnId, preview, consent, remember)
                      }
                      onCancelPendingPreview={(tid, turnId) =>
                        chatController.updateTurn(tid, turnId, (t) => ({
                          ...t,
                          pendingPreview: null,
                          error: { message: 'Transmission canceled before sending.' },
                        }))
                      }
                      onStopThread={chatController.stopThread}
                      onInspectFile={handleInspectChatCitation}
                    />
                  </Suspense>
                </div>
              )}
            </aside>
          )}
        </div>

        {/* 4. Compact Bottom Navigation Bar */}
        <nav className="bottom-nav" aria-label="Main Navigation">
          <div className="bottom-nav-left">
            {!layoutPrefs.leftPaneOpen && (
              <>
                <button
                  type="button"
                  className="bottom-utility-btn"
                  onClick={() => updateLayoutPrefs((prev) => ({ ...prev, leftPaneOpen: true }))}
                  aria-label="Show repository inspector"
                  title="Show repository inspector"
                >
                  <PanelLeftOpen size={14} />
                  <span>Inspector</span>
                </button>
                {renderFreshnessAnchor(true)}
              </>
            )}
          </div>
          <div className="bottom-nav-destinations">
            <button
              type="button"
              className={`bottom-nav-item ${mainView === 'network' ? 'active' : ''}`}
              aria-current={mainView === 'network' ? 'page' : undefined}
              onClick={() => { previousCenterViewRef.current = 'network'; setMainView('network'); }}
              aria-label="Network"
            >
              <Share2 size={15} />
              <span>Network</span>
            </button>
            <button
              type="button"
              className={`bottom-nav-item ${mainView === 'history' ? 'active' : ''}`}
              aria-current={mainView === 'history' ? 'page' : undefined}
              onClick={() => { previousCenterViewRef.current = 'history'; setMainView('history'); }}
              aria-label="History"
            >
              <Clock size={15} />
              <span>History</span>
            </button>
            <button
              type="button"
              className={`bottom-nav-item ${mainView === 'analysis' ? 'active' : ''}`}
              aria-current={mainView === 'analysis' ? 'page' : undefined}
              aria-describedby={workspacePreferences.showAnalysisIndicators ? 'analysis-count-desc' : undefined}
              onClick={() => setMainView(mainView === 'analysis' ? previousCenterViewRef.current : 'analysis')}
              aria-label="Analysis"
            >
              <FileWarning size={15} />
              <span>Analysis</span>
              {workspacePreferences.showAnalysisIndicators && (
                <>
                  <span
                    className={`nav-count ${analysisIssueCount === null
                      ? 'is-unknown'
                      : analysisIssueCount > 0
                        ? 'is-positive'
                        : 'is-zero'
                      }`}
                  >
                    {analysisIssueCount === null
                      ? '—'
                      : analysisIssueCount > 99
                        ? '99+'
                        : analysisIssueCount}
                  </span>
                  <span id="analysis-count-desc" className="sr-only">
                    {analysisIssueCount === null
                      ? 'Diagnostics loading'
                      : `${analysisIssueCount} diagnostic issue${analysisIssueCount === 1 ? '' : 's'}`}
                  </span>
                </>
              )}
            </button>
            <button
              type="button"
              className={`bottom-nav-item ${mainView === 'settings' ? 'active' : ''}`}
              aria-current={mainView === 'settings' ? 'page' : undefined}
              onClick={() => {
                setMainView(mainView === 'settings' ? previousCenterViewRef.current : 'settings');
              }}
              aria-label="Settings"
            >
              <Settings size={15} />
              <span>Settings</span>
            </button>
          </div>

          <div className="bottom-nav-utilities">
            {aiEnabled && (
              <button
                type="button"
                className={`bottom-agent-toggle ${layoutPrefs.agentPaneMode !== 'closed' ? 'active' : ''}`}
                aria-expanded={layoutPrefs.agentPaneMode !== 'closed'}
                onClick={() =>
                  updateLayoutPrefs((prev) => ({
                    ...prev,
                    agentPaneMode: prev.agentPaneMode === 'closed' ? 'docked' : 'closed',
                  }))
                }
                aria-label="Toggle Ask PreBase"
              >
                <MessageSquare size={14} />
                <span>Ask PreBase</span>
                {chatController.hasActiveRequest && <span className="ai-spinner" aria-hidden="true" />}
              </button>
            )}
          </div>
        </nav>
      </div></AiTaskSessionProvider>
  );
};
