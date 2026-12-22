import type { DependencyEdge } from '../types/graph';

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
      ? JSON.stringify([sourceId, targetId, edge.relationship_kind]) : edge.id;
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
