import { DependencyEdge } from '../../../types/graph';
import { AreaEdge } from '../../../utils/repositoryAreas';
import { CanvasThemeMode, getCanvasThemeTokens } from '../../../utils/canvasTheme';
import {
  EdgeSemanticCategory,
  getEdgeSemanticCategory,
  isTypeOnlyEdge,
} from '../../../utils/graphPresentation';

export interface EdgeVisualDescriptor {
  color: string;
  width: number;
  alpha: number;
  dash: number[];
  priority: number;
  showArrow: boolean;
}

export function resolveSemanticEdgeStyle(
  category: EdgeSemanticCategory,
  theme: CanvasThemeMode = 'dark'
): { color: string; dash: number[]; label: string } {
  const tokens = getCanvasThemeTokens(theme);
  switch (category) {
    case 'import':
      return { color: tokens.edgeImport, dash: [], label: 'Source import' };
    case 'export':
      return { color: tokens.edgeExport, dash: [], label: 'Re-export' };
    case 'dynamic':
      return { color: tokens.edgeDynamic, dash: [6, 3], label: 'Dynamic import' };
    case 'type_only':
      return { color: tokens.edgeTypeOnly, dash: [4, 4], label: 'Type-only' };
    case 'declared':
      return {
        color: theme === 'light' ? '#b45309' : '#fbbf24',
        dash: [3, 3],
        label: 'Declared build/config',
      };
    case 'api_contract':
      return {
        color: theme === 'light' ? '#0284c7' : '#38bdf8',
        dash: [6, 3],
        label: 'API & contract',
      };
    case 'operational':
      return {
        color: theme === 'light' ? '#059669' : '#34d399',
        dash: [2, 3],
        label: 'Tests & workflows',
      };
    case 'mixed':
      return { color: tokens.edgeMixed, dash: [], label: 'Mixed sources' };
    default:
      return { color: tokens.areaEdgeDefault, dash: [], label: 'Unclassified' };
  }
}

export function resolveAreaEdgeVisual(
  areaEdge: AreaEdge,
  isSelected: boolean,
  isHovered: boolean,
  zoom: number,
  theme: 'dark' | 'light' = 'dark',
  semanticCategory?: EdgeSemanticCategory
): EdgeVisualDescriptor {
  const tokens = getCanvasThemeTokens(theme);
  const baseWeight = Math.min(3.4, Math.max(1.3, 0.95 + 0.55 * Math.log2(1 + areaEdge.edgeCount)));
  const sem = semanticCategory ? resolveSemanticEdgeStyle(semanticCategory, theme) : null;

  if (isSelected) {
    return {
      color: tokens.accentSky,
      width: Math.max(2.6, (baseWeight + 1.4) / zoom),
      alpha: 1.0,
      dash: sem?.dash ?? [],
      priority: 150,
      showArrow: true,
    };
  }

  if (isHovered) {
    return {
      color: sem?.color ?? tokens.accentBrand,
      width: Math.max(2.3, (baseWeight + 1.0) / zoom),
      alpha: 0.95,
      dash: sem?.dash ?? [],
      priority: 120,
      showArrow: true,
    };
  }

  return {
    color: sem?.color ?? tokens.areaEdgeDefault,
    width: Math.max(1.2, baseWeight / Math.max(0.6, zoom)),
    alpha: sem ? 0.68 : 0.56,
    dash: sem?.dash ?? [],
    priority: 50,
    showArrow: zoom >= 0.45,
  };
}

export function resolveNetworkEdgeVisual(
  edge: DependencyEdge,
  isConnectedToHighlight: boolean,
  activeHighlightId: string | null | undefined,
  zoom: number,
  entryNodeId?: string | null,
  theme: 'dark' | 'light' = 'dark',
  direction?: 'outgoing' | 'incoming' | 'both',
  comparisonStatus?: 'added' | 'removed' | 'changed' | 'unchanged',
  uncertain = false
): EdgeVisualDescriptor | null {
  const isLight = theme === 'light';
  if (comparisonStatus) {
    const color = comparisonStatus === 'added' ? (isLight ? '#047857' : '#34d399')
      : comparisonStatus === 'removed' ? (isLight ? '#b91c1c' : '#f87171')
      : comparisonStatus === 'changed' ? (isLight ? '#b45309' : '#fbbf24')
      : (isLight ? '#64748b' : '#94a3b8');
    return { color, width: Math.max(1.4, (isConnectedToHighlight ? 2.8 : 1.8) / zoom),
      alpha: comparisonStatus === 'unchanged' ? .22 : isConnectedToHighlight ? 1 : .85,
      dash: comparisonStatus === 'removed' ? [6, 4] : uncertain ? [2, 4] : [],
      priority: comparisonStatus === 'unchanged' ? 1 : 110, showArrow: true };
  }

  if (isConnectedToHighlight) {
    const isOutgoing = direction === 'outgoing';
    const isIncoming = direction === 'incoming';

    // Outgoing dependencies: Electric Cyan / Teal
    // Incoming dependencies: Soft Violet / Purple
    const highlightColor =
      edge.relationship_kind === 'ApiContract'
        ? (isLight ? '#0284c7' : '#38bdf8')
        : edge.relationship_kind === 'Declared'
          ? (isLight ? '#b45309' : '#fbbf24')
          : edge.relationship_kind === 'Operational'
            ? (isLight ? '#059669' : '#34d399')
            : isOutgoing
              ? (isLight ? '#0d9488' : '#2dd4bf')
              : isIncoming
                ? (isLight ? '#7c3aed' : '#a78bfa')
                : (isLight ? '#0d9488' : '#2dd4bf');

    return {
      color: highlightColor,
      width: Math.max(2.0, 2.4 / zoom),
      alpha: 1.0,
      dash:
        edge.relationship_kind === 'DynamicImport'
          ? [4, 4]
          : edge.relationship_kind === 'ApiContract'
            ? [6, 3]
            : edge.relationship_kind === 'Declared'
              ? [3, 3]
              : edge.relationship_kind === 'Operational'
                ? [2, 3]
                : [],
      priority: 100,
      showArrow: zoom >= 0.4,
    };
  }

  if (activeHighlightId) {
    return {
      color: isLight ? 'rgba(100, 116, 139, 0.08)' : 'rgba(148, 163, 184, 0.06)',
      width: 0.6 / zoom,
      alpha: 0.06,
      dash: [],
      priority: 0,
      showArrow: false,
    };
  }

  const isIncidentToEntry = Boolean(
    entryNodeId && (edge.source_file_id === entryNodeId || edge.target_file_id === entryNodeId)
  );

  if (isIncidentToEntry) {
    return {
      color: isLight ? 'rgba(217, 119, 6, 0.85)' : 'rgba(245, 158, 11, 0.85)',
      width: Math.max(1.3, 1.4 / zoom),
      alpha: 0.85,
      dash: [],
      priority: 9,
      showArrow: zoom >= 0.6,
    };
  }

  const category = getEdgeSemanticCategory(edge);
  const sem = resolveSemanticEdgeStyle(category, theme);

  if (category === 'dynamic') {
    if (zoom < 0.25) return null;
    return {
      color: sem.color,
      width: Math.max(1.1, 1.25 / zoom),
      alpha: 0.8,
      dash: sem.dash,
      priority: 8,
      showArrow: zoom >= 0.6,
    };
  }

  if (isTypeOnlyEdge(edge) || category === 'type_only') {
    if (zoom < 0.3) return null;
    return {
      color: sem.color,
      width: Math.max(1.0, 1.05 / zoom),
      alpha: 0.62,
      dash: sem.dash,
      priority: 2,
      showArrow: false,
    };
  }

  if (zoom < 0.2) return null;
  return {
    color: sem.color,
    width: Math.max(1.0, 1.1 / zoom),
    alpha: 0.62,
    dash: sem.dash,
    priority: category === 'mixed' ? 5 : 3,
    showArrow: zoom >= 0.8,
  };
}

