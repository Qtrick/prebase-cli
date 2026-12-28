import type {
  DeclaredEdge,
  DependencyEdge,
  GraphSnapshot,
  InterfaceEdge,
  OperationalEdge,
  RelationshipKind,
  RelationshipScope,
  ResolutionBasis,
} from '../types/graph';

export type EdgeSemanticCategory =
  | 'import'
  | 'export'
  | 'dynamic'
  | 'type_only'
  | 'declared'
  | 'api_contract'
  | 'operational'
  | 'mixed'
  | 'unknown';

/** Canonical type-only predicate matching Rust `DependencyEdge::is_type_only()`. */
export function isTypeOnlyEdge(edge: DependencyEdge): boolean {
  if (
    edge.relationship_kind === 'Declared' ||
    edge.relationship_kind === 'ApiContract' ||
    edge.relationship_kind === 'Operational' ||
    edge.declared_edge ||
    edge.interface_edge ||
    edge.operational_edge
  ) {
    return false;
  }
  if (edge.evidence.length > 0) {
    return edge.evidence.every((e) => e.is_type_only);
  }
  return edge.relationship_kind === 'TypeOnly';
}

export interface EdgeFacetCounts {
  sourceCount: number;
  declaredCount: number;
  interfaceCount: number;
  operationalCount: number;
  totalCount: number;
}

export function getEdgeFacetCounts(edge: DependencyEdge): EdgeFacetCounts {
  const sourceCount =
    edge.relationship_kind === 'Declared' ||
    edge.relationship_kind === 'ApiContract' ||
    edge.relationship_kind === 'Operational'
      ? 0
      : Math.max(edge.evidence.length, 1);
  const declaredCount = edge.declared_edge?.evidence.length ?? 0;
  const interfaceCount = edge.interface_edge?.evidence.length ?? 0;
  const operationalCount = edge.operational_edge?.evidence.length ?? 0;
  return {
    sourceCount,
    declaredCount,
    interfaceCount,
    operationalCount,
    totalCount: sourceCount + declaredCount + interfaceCount + operationalCount,
  };
}

export function getEdgeDistinctKinds(edge: DependencyEdge): RelationshipKind[] {
  if (
    edge.relationship_kind === 'Declared' ||
    edge.relationship_kind === 'ApiContract' ||
    edge.relationship_kind === 'Operational'
  ) {
    return [];
  }
  if (edge.evidence.length === 0) {
    return [edge.relationship_kind];
  }
  const seen = new Set<RelationshipKind>();
  for (const ev of edge.evidence) {
    seen.add(ev.relationship_kind);
  }
  return Array.from(seen);
}

export function getEdgeSemanticCategory(edge: DependencyEdge): EdgeSemanticCategory {
  if (edge.relationship_kind === 'Declared') return 'declared';
  if (edge.relationship_kind === 'ApiContract') return 'api_contract';
  if (edge.relationship_kind === 'Operational') return 'operational';
  if (edge.declared_edge || edge.interface_edge || edge.operational_edge) return 'mixed';
  if (isTypeOnlyEdge(edge)) return 'type_only';
  const kinds = getEdgeDistinctKinds(edge);
  const hasMixedUsage =
    edge.evidence.some((e) => e.is_type_only) && edge.evidence.some((e) => !e.is_type_only);
  if (kinds.length > 1 || hasMixedUsage) return 'mixed';
  const only = kinds[0] ?? edge.relationship_kind;
  switch (only) {
    case 'Import':
      return 'import';
    case 'Export':
      return 'export';
    case 'DynamicImport':
      return 'dynamic';
    case 'TypeOnly':
      return 'type_only';
    default:
      return 'unknown';
  }
}

export interface EdgeSemanticsSummary {
  totalPairs: number;
  totalOccurrences: number;
  kindCounts: Record<RelationshipKind, number>;
  typeOnlyPairs: number;
  category: EdgeSemanticCategory;
  basisSummary: ResolutionBasis | 'Mixed';
}

export function summarizeEdgesSemantics(edges: readonly DependencyEdge[]): EdgeSemanticsSummary {
  const kindCounts: Record<RelationshipKind, number> = {
    Import: 0,
    Export: 0,
    DynamicImport: 0,
    TypeOnly: 0,
  };
  let totalOccurrences = 0;
  let typeOnlyPairs = 0;
  const categories = new Set<EdgeSemanticCategory>();
  const bases = new Set<ResolutionBasis>();

  for (const edge of edges) {
    if (isTypeOnlyEdge(edge)) typeOnlyPairs++;
    categories.add(getEdgeSemanticCategory(edge));
    if (
      edge.relationship_kind === 'Declared' ||
      edge.relationship_kind === 'ApiContract' ||
      edge.relationship_kind === 'Operational'
    ) {
      totalOccurrences +=
        edge.declared_edge?.evidence.length ??
        edge.interface_edge?.evidence.length ??
        edge.operational_edge?.evidence.length ??
        1;
      continue;
    }
    if (edge.evidence.length === 0) {
      kindCounts[edge.relationship_kind] = (kindCounts[edge.relationship_kind] ?? 0) + 1;
      totalOccurrences += 1;
      bases.add('LegacyUnknown');
    } else {
      for (const ev of edge.evidence) {
        kindCounts[ev.relationship_kind] = (kindCounts[ev.relationship_kind] ?? 0) + 1;
        totalOccurrences += 1;
        bases.add(ev.resolution_basis ?? 'LegacyUnknown');
      }
      totalOccurrences +=
        (edge.declared_edge?.evidence.length ?? 0) +
        (edge.interface_edge?.evidence.length ?? 0) +
        (edge.operational_edge?.evidence.length ?? 0);
    }
  }

  let category: EdgeSemanticCategory = 'unknown';
  if (categories.size === 1) {
    category = Array.from(categories)[0]!;
  } else if (categories.size > 1) {
    category = 'mixed';
  }

  const basisSummary: ResolutionBasis | 'Mixed' =
    bases.size === 1 ? Array.from(bases)[0]! : bases.size > 1 ? 'Mixed' : 'LegacyUnknown';

  return {
    totalPairs: edges.length,
    totalOccurrences,
    kindCounts,
    typeOnlyPairs,
    category,
    basisSummary,
  };
}

export type LinkVisibility = 'auto' | 'focused' | 'all';
export type DetailLevel = 'overview' | 'detail';

/** CSS scale, deliberately independent of backing-store DPR. */
export function chooseDetailLevel(scale: number, previous: DetailLevel = 'overview'): DetailLevel {
  return scale >= (previous === 'detail' ? 1 : 1.12) ? 'detail' : 'overview';
}

export interface LinkLedger {
  eligible: number;
  individual: number;
  aggregate: number;
  represented: number;
  deferred: number;
  omitted: number;
}

export interface ProjectedLink {
  id: string;
  sourceId: string;
  targetId: string;
  contributors: DependencyEdge[];
}

/** Bound literal emphasis while retaining exact deferred access and prioritizing active/focus links. */
export function limitLiteralLinks(
  projection: { links: ProjectedLink[]; ledger: LinkLedger },
  budget: number,
  selectedEdgeId: string | null,
  priorityNodeIds?: ReadonlySet<string>,
): { links: ProjectedLink[]; ledger: LinkLedger } {
  if (projection.links.length <= budget) return projection;
  const priorityScore = (link: ProjectedLink) => {
    if (link.contributors.some(e => e.id === selectedEdgeId)) return 3;
    if (priorityNodeIds && (priorityNodeIds.has(link.sourceId) || priorityNodeIds.has(link.targetId))) return 2;
    return 0;
  };
  const links = [...projection.links].sort((a, b) =>
    priorityScore(b) - priorityScore(a) || a.id.localeCompare(b.id)
  ).slice(0, Math.max(0, budget));
  const represented = new Set(links.flatMap(l => l.contributors.map(e => e.id))).size;
  const individual = links.filter(l => l.contributors.length === 1).length;
  return { links, ledger: { ...projection.ledger, individual, aggregate: links.length - individual,
    represented, deferred: projection.ledger.eligible - projection.ledger.omitted - represented } };
}

/** A draw projection only. Neither canonical edges nor traversal caps are changed. */
export function projectLinks(
  edges: readonly DependencyEdge[],
  groupByFile: ReadonlyMap<string, string>,
  policy: LinkVisibility,
  focusIds: ReadonlySet<string>,
  aggregate: boolean,
  omitted = 0,
): { links: ProjectedLink[]; ledger: LinkLedger } {
  const links = new Map<string, ProjectedLink>();
  const unique = new Map(edges.map(e => [e.id, e]));
  let deferred = 0;
  for (const edge of unique.values()) {
    const sourceId = groupByFile.get(edge.source_file_id);
    const targetId = groupByFile.get(edge.target_file_id);
    const incident = focusIds.has(edge.source_file_id) || focusIds.has(edge.target_file_id) ||
      (sourceId !== undefined && focusIds.has(sourceId)) || (targetId !== undefined && focusIds.has(targetId));
    if (!sourceId || !targetId || (policy === 'focused' && !incident)) {
      deferred++;
      continue;
    }
    const key = aggregate && policy !== 'all'
      ? JSON.stringify([sourceId, targetId]) : edge.id;
    const existing = links.get(key);
    if (existing) existing.contributors.push(edge);
    else links.set(key, { id: key, sourceId, targetId, contributors: [edge] });
  }
  const result = [...links.values()];
  const individual = result.filter(l => l.contributors.length === 1).length;
  return { links: result, ledger: {
    eligible: unique.size + omitted, individual, aggregate: result.length - individual,
    represented: unique.size - deferred, deferred, omitted,
  } };
}

export interface PaintedRect { id: string; x: number; y: number; width: number; height: number; fontSize?: number }
export interface PaintedLink { id: string; contributorIds: string[]; points: Array<{ x: number; y: number }> }
export interface PresentationFrame {
  view: 'areas' | 'relationships';
  scopeKey?: string | null;
  revisionKey?: string;
  appearance?: 'compact' | 'detailed';
  depth?: number;
  lod: DetailLevel;
  transitionPhase?: 'settled' | 'animating';
  frameGeneration: number;
  viewport: { x: number; y: number; k: number };
  safeBounds: { x: number; y: number; width: number; height: number };
  cards: PaintedRect[];
  labels: PaintedRect[];
  edges: PaintedLink[];
  ledger: LinkLedger;
}
declare global { interface Window { __prebaseGraphPresentation?: PresentationFrame } }

const DECLARED_CATEGORY_LABELS: Record<DeclaredEdge['category'], string> = {
  package_dependency: 'Package dependency',
  config_reference: 'Config reference',
  build_input: 'Build input',
  resource_reference: 'Resource reference',
  artifact_bridge: 'Artifact bridge',
};

export function formatDeclaredCategory(category: DeclaredEdge['category']): string {
  return DECLARED_CATEGORY_LABELS[category] ?? category;
}

export function formatInterfaceCategory(category: InterfaceEdge['category']): string {
  switch (category) {
    case 'api_call':
      return 'API call';
    case 'endpoint_declaration':
      return 'Endpoint declaration';
    case 'contract_reference':
      return 'Contract reference';
    case 'service_bridge':
      return 'Service bridge';
  }
}

export function projectDeclaredEdge(dedge: DeclaredEdge): DependencyEdge {
  return {
    id: dedge.id,
    source_file_id: dedge.source_file_id,
    target_file_id: dedge.target_file_id,
    relationship_kind: 'Declared',
    resolution_status: dedge.resolution_status,
    evidence: [],
    edge_layer: 'declared',
    declared_edge: dedge,
  };
}

export function projectInterfaceEdge(iedge: InterfaceEdge): DependencyEdge {
  return {
    id: iedge.id,
    source_file_id: iedge.source_file_id,
    target_file_id: iedge.target_file_id,
    relationship_kind: 'ApiContract',
    resolution_status: iedge.resolution_status,
    evidence: [],
    edge_layer: 'api',
    interface_edge: iedge,
  };
}

export function formatOperationalCategory(category: OperationalEdge['category']): string {
  switch (category) {
    case 'test_reference':
      return 'Test reference';
    case 'check_invocation':
      return 'Check invocation';
    case 'local_workflow_reuse':
      return 'Local workflow reuse';
    case 'local_operational_reference':
      return 'Operational reference';
  }
}

export function projectOperationalEdge(oedge: OperationalEdge): DependencyEdge {
  return {
    id: oedge.id,
    source_file_id: oedge.source_file_id,
    target_file_id: oedge.target_file_id,
    relationship_kind: 'Operational',
    resolution_status: oedge.resolution_status,
    evidence: [],
    edge_layer: 'operational',
    operational_edge: oedge,
  };
}

/**
 * Single authoritative frontend projection for RelationshipScope
 * (`source` | `declared` | `api` | `operational` | `all`).
 * Preserves true typed facets for DeclaredEdge, InterfaceEdge, and OperationalEdge
 * without coercing them into source Imports.
 */
export function projectSnapshotForScope(
  snapshot: GraphSnapshot | null,
  scope: RelationshipScope
): GraphSnapshot | null {
  if (!snapshot || scope === 'source') {
    return snapshot;
  }

  const declared = snapshot.declared_edges ?? [];
  const interfaces = snapshot.interface_edges ?? [];
  const operational = snapshot.operational_edges ?? [];
  const edgeByPair = new Map<string, DependencyEdge>();

  if (scope === 'all') {
    for (const edge of snapshot.edges) {
      edgeByPair.set(`${edge.source_file_id}\0${edge.target_file_id}`, {
        ...edge,
        evidence: [...edge.evidence],
        edge_layer: 'source',
      });
    }
  }

  if (scope === 'declared' || scope === 'all') {
    for (const dedge of declared) {
      const key = `${dedge.source_file_id}\0${dedge.target_file_id}`;
      const existing = edgeByPair.get(key);
      if (existing) {
        existing.declared_edge = dedge;
      } else {
        edgeByPair.set(key, projectDeclaredEdge(dedge));
      }
    }
  }

  if (scope === 'api' || scope === 'all') {
    for (const iedge of interfaces) {
      const key = `${iedge.source_file_id}\0${iedge.target_file_id}`;
      const existing = edgeByPair.get(key);
      if (existing) {
        existing.interface_edge = iedge;
      } else {
        edgeByPair.set(key, projectInterfaceEdge(iedge));
      }
    }
  }

  if (scope === 'operational' || scope === 'all') {
    for (const oedge of operational) {
      const key = `${oedge.source_file_id}\0${oedge.target_file_id}`;
      const existing = edgeByPair.get(key);
      if (existing) {
        existing.operational_edge = oedge;
      } else {
        edgeByPair.set(key, projectOperationalEdge(oedge));
      }
    }
  }

  const edges = Array.from(edgeByPair.values()).sort((a, b) => a.id.localeCompare(b.id));
  const outCounts = new Map<string, number>();
  const inCounts = new Map<string, number>();
  for (const e of edges) {
    if (e.resolution_status === 'ResolvedInternal') {
      outCounts.set(e.source_file_id, (outCounts.get(e.source_file_id) ?? 0) + 1);
      inCounts.set(e.target_file_id, (inCounts.get(e.target_file_id) ?? 0) + 1);
    }
  }

  const nodes = snapshot.nodes.map((n) => ({
    ...n,
    direct_dependency_count: outCounts.get(n.id) ?? 0,
    direct_dependent_count: inCounts.get(n.id) ?? 0,
  }));

  return {
    ...snapshot,
    nodes,
    edges,
  };
}
