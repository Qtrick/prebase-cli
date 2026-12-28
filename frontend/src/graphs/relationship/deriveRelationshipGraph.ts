import { DependencyEdge, FileNode, GraphSnapshot } from '../../types/graph';
import type { DerivedRepositoryStructure, RepositoryArea } from '../../utils/repositoryAreas';
import {
  DeriveRelationshipOptions,
  OmissionStats,
  RelationshipColumn,
  RelationshipDepth,
  RelationshipDirection,
  RelationshipEdge,
  RelationshipFocus,
  RelationshipGraphData,
  RelationshipNode,
} from './relationshipTypes';

const DEFAULT_MAX_NODES = 120;
const DEFAULT_MAX_EDGES = 240;

function emptyOmissionStats(): OmissionStats {
  return {
    totalDirectDependents: 0,
    omittedDirectDependents: 0,
    totalDirectDependencies: 0,
    omittedDirectDependencies: 0,
    totalSecondHopDependents: 0,
    omittedSecondHopDependents: 0,
    totalSecondHopDependencies: 0,
    omittedSecondHopDependencies: 0,
    totalEdges: 0,
    omittedEdges: 0,
    isCapped: false,
  };
}

function emptyGraphData(
  depth: RelationshipDepth,
  direction: RelationshipDirection
): RelationshipGraphData {
  return {
    focusKind: null,
    focusNode: null,
    focusArea: null,
    nodes: [],
    edges: [],
    nodesById: new Map(),
    columns: [],
    omission: emptyOmissionStats(),
    depth,
    direction,
  };
}

function splitBudget(
  a: FileNode[],
  b: FileNode[],
  budget: number
): { keptA: FileNode[]; keptB: FileNode[]; remaining: number } {
  const total = a.length + b.length;
  if (total <= budget) {
    return { keptA: a, keptB: b, remaining: budget - total };
  }
  const half = Math.floor(budget / 2);
  if (a.length <= half) {
    return { keptA: a, keptB: b.slice(0, budget - a.length), remaining: 0 };
  }
  if (b.length <= half) {
    return { keptA: a.slice(0, budget - b.length), keptB: b, remaining: 0 };
  }
  return { keptA: a.slice(0, half), keptB: b.slice(0, budget - half), remaining: 0 };
}

function collectFinalEdges(
  relevantEdges: DependencyEdge[],
  nodesById: Map<string, RelationshipNode>,
  isDirectEdge: (edge: DependencyEdge) => boolean,
  maxEdges: number
): { finalEdges: RelationshipEdge[]; totalCandidateEdges: number; omittedEdgesCount: number } {
  const edgePairKeys = new Set<string>();
  const mutualPairKeys = new Set<string>();

  for (const edge of relevantEdges) {
    if (nodesById.has(edge.source_file_id) && nodesById.has(edge.target_file_id)) {
      const pairKey = `${edge.source_file_id}->${edge.target_file_id}`;
      const reverseKey = `${edge.target_file_id}->${edge.source_file_id}`;
      edgePairKeys.add(pairKey);
      if (edgePairKeys.has(reverseKey)) {
        mutualPairKeys.add(pairKey);
        mutualPairKeys.add(reverseKey);
      }
    }
  }

  const edgePriority = (edge: DependencyEdge): number => {
    if (isDirectEdge(edge)) return 1;
    const src = nodesById.get(edge.source_file_id);
    const tgt = nodesById.get(edge.target_file_id);
    if (src?.isDirectNeighbor && tgt?.isDirectNeighbor) return 2;
    return 3;
  };

  const candidateEdges = relevantEdges
    .filter((edge) => nodesById.has(edge.source_file_id) && nodesById.has(edge.target_file_id))
    .sort((a, b) => edgePriority(a) - edgePriority(b) || a.id.localeCompare(b.id));

  const totalCandidateEdges = candidateEdges.length;
  const keptEdgesList = candidateEdges.slice(0, maxEdges);
  const omittedEdgesCount = Math.max(0, totalCandidateEdges - maxEdges);

  const finalEdges: RelationshipEdge[] = keptEdgesList.map((edge) => {
    const srcNode = nodesById.get(edge.source_file_id)!;
    const tgtNode = nodesById.get(edge.target_file_id)!;
    return {
      edge,
      sourceRole: srcNode.role,
      targetRole: tgtNode.role,
      isDirectToFocus: isDirectEdge(edge),
      isMutual: mutualPairKeys.has(`${edge.source_file_id}->${edge.target_file_id}`),
      isSelfLoop: edge.source_file_id === edge.target_file_id,
    };
  });

  return { finalEdges, totalCandidateEdges, omittedEdgesCount };
}

export function deriveRelationshipGraph(
  snapshot: GraphSnapshot | null,
  focusNodeId: string | null,
  options: DeriveRelationshipOptions = {}
): RelationshipGraphData {
  const depth: RelationshipDepth = options.depth ?? 1;
  const direction: RelationshipDirection = options.direction ?? 'both';
  const filterKinds = options.filterKinds && options.filterKinds.length > 0 ? options.filterKinds : null;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const maxEdges = options.maxEdges ?? DEFAULT_MAX_EDGES;

  if (!snapshot || !focusNodeId) {
    return emptyGraphData(depth, direction);
  }

  const nodeMap = new Map<string, FileNode>();
  for (const node of snapshot.nodes) {
    nodeMap.set(node.id, node);
  }

  const focusNode = nodeMap.get(focusNodeId) || null;
  if (!focusNode) {
    return emptyGraphData(depth, direction);
  }

  // Pre-filter snapshot edges by relationship kind if requested
  const relevantEdges = filterKinds
    ? snapshot.edges.filter(
        (e) =>
          e.relationship_kind === 'Declared' ||
          e.relationship_kind === 'ApiContract' ||
          e.relationship_kind === 'Operational' ||
          filterKinds.includes(e.relationship_kind)
      )
    : snapshot.edges;

  // 1. Discover Direct Dependents (incoming: source -> focus) and Direct Dependencies (outgoing: focus -> target)
  const directDependentIds = new Set<string>();
  const directDependencyIds = new Set<string>();

  for (const edge of relevantEdges) {
    if (edge.target_file_id === focusNodeId && edge.source_file_id !== focusNodeId) {
      if (nodeMap.has(edge.source_file_id)) {
        directDependentIds.add(edge.source_file_id);
      }
    }
    if (edge.source_file_id === focusNodeId && edge.target_file_id !== focusNodeId) {
      if (nodeMap.has(edge.target_file_id)) {
        directDependencyIds.add(edge.target_file_id);
      }
    }
  }

  const includeDependents = direction === 'both' || direction === 'dependents';
  const includeDependencies = direction === 'both' || direction === 'dependencies';

  // 2. Discover Second-Hop Nodes if depth === 2
  const secondHopDependentIds = new Set<string>();
  const secondHopDependencyIds = new Set<string>();

  if (depth === 2) {
    if (includeDependents) {
      for (const edge of relevantEdges) {
        if (
          directDependentIds.has(edge.target_file_id) &&
          edge.source_file_id !== focusNodeId &&
          !directDependentIds.has(edge.source_file_id) &&
          !directDependencyIds.has(edge.source_file_id) &&
          nodeMap.has(edge.source_file_id)
        ) {
          secondHopDependentIds.add(edge.source_file_id);
        }
      }
    }

    if (includeDependencies) {
      for (const edge of relevantEdges) {
        if (
          directDependencyIds.has(edge.source_file_id) &&
          edge.target_file_id !== focusNodeId &&
          !directDependencyIds.has(edge.target_file_id) &&
          !directDependentIds.has(edge.target_file_id) &&
          !secondHopDependentIds.has(edge.target_file_id) &&
          nodeMap.has(edge.target_file_id)
        ) {
          secondHopDependencyIds.add(edge.target_file_id);
        }
      }
    }
  }

  // Sort candidate nodes deterministically by relative_path
  const sortNodesByPath = (ids: Set<string>): FileNode[] => {
    return Array.from(ids)
      .map((id) => nodeMap.get(id)!)
      .filter(Boolean)
      .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
  };

  const allDirectDependents = includeDependents ? sortNodesByPath(directDependentIds) : [];
  const allDirectDependencies = includeDependencies ? sortNodesByPath(directDependencyIds) : [];
  const allSecondHopDependents = includeDependents && depth === 2 ? sortNodesByPath(secondHopDependentIds) : [];
  const allSecondHopDependencies = includeDependencies && depth === 2 ? sortNodesByPath(secondHopDependencyIds) : [];

  // Quota allocation for caps
  // Focus takes 1 node
  let remainingNodeBudget = Math.max(0, maxNodes - 1);

  // Allocate direct neighbors first
  const directSplit = splitBudget(allDirectDependents, allDirectDependencies, remainingNodeBudget);
  const keptDirectDependents = directSplit.keptA;
  const keptDirectDependencies = directSplit.keptB;
  remainingNodeBudget = directSplit.remaining;

  // Allocate second-hop neighbors with remaining budget
  let keptSecondHopDependents: FileNode[] = [];
  let keptSecondHopDependencies: FileNode[] = [];

  if (remainingNodeBudget > 0 && depth === 2) {
    const secondSplit = splitBudget(allSecondHopDependents, allSecondHopDependencies, remainingNodeBudget);
    keptSecondHopDependents = secondSplit.keptA;
    keptSecondHopDependencies = secondSplit.keptB;
    remainingNodeBudget = secondSplit.remaining;
  }

  // Build finalized nodes list and map
  const finalNodes: RelationshipNode[] = [];
  const nodesById = new Map<string, RelationshipNode>();

  // Add Focus
  const focusRelNode: RelationshipNode = {
    node: focusNode,
    role: 'focus',
    columnIndex: 0,
    rowIndex: 0,
    isDirectNeighbor: false,
    hopDistance: 0,
  };
  finalNodes.push(focusRelNode);
  nodesById.set(focusNode.id, focusRelNode);

  // Add Direct Dependents (Column -1)
  keptDirectDependents.forEach((n) => {
    if (nodesById.has(n.id)) return;
    const relNode: RelationshipNode = {
      node: n,
      role: 'dependent-1',
      columnIndex: -1,
      rowIndex: finalNodes.filter((x) => x.role === 'dependent-1').length,
      isDirectNeighbor: true,
      hopDistance: 1,
    };
    finalNodes.push(relNode);
    nodesById.set(n.id, relNode);
  });

  // Add Direct Dependencies (Column 1)
  keptDirectDependencies.forEach((n) => {
    if (nodesById.has(n.id)) return;
    const relNode: RelationshipNode = {
      node: n,
      role: 'dependency-1',
      columnIndex: 1,
      rowIndex: finalNodes.filter((x) => x.role === 'dependency-1').length,
      isDirectNeighbor: true,
      hopDistance: 1,
    };
    finalNodes.push(relNode);
    nodesById.set(n.id, relNode);
  });

  // Add Second-Hop Dependents (Column -2)
  keptSecondHopDependents.forEach((n) => {
    if (nodesById.has(n.id)) return;
    const relNode: RelationshipNode = {
      node: n,
      role: 'dependent-2',
      columnIndex: -2,
      rowIndex: finalNodes.filter((x) => x.role === 'dependent-2').length,
      isDirectNeighbor: false,
      hopDistance: 2,
    };
    finalNodes.push(relNode);
    nodesById.set(n.id, relNode);
  });

  // Add Second-Hop Dependencies (Column 2)
  keptSecondHopDependencies.forEach((n) => {
    if (nodesById.has(n.id)) return;
    const relNode: RelationshipNode = {
      node: n,
      role: 'dependency-2',
      columnIndex: 2,
      rowIndex: finalNodes.filter((x) => x.role === 'dependency-2').length,
      isDirectNeighbor: false,
      hopDistance: 2,
    };
    finalNodes.push(relNode);
    nodesById.set(n.id, relNode);
  });

  const { finalEdges, totalCandidateEdges, omittedEdgesCount } = collectFinalEdges(
    relevantEdges,
    nodesById,
    (edge) => edge.source_file_id === focusNodeId || edge.target_file_id === focusNodeId,
    maxEdges
  );

  // Calculate Omission Stats
  const omittedDirectDependents = allDirectDependents.length - keptDirectDependents.length;
  const omittedDirectDependencies = allDirectDependencies.length - keptDirectDependencies.length;
  const omittedSecondHopDependents = allSecondHopDependents.length - keptSecondHopDependents.length;
  const omittedSecondHopDependencies = allSecondHopDependencies.length - keptSecondHopDependencies.length;

  const isCapped =
    omittedDirectDependents > 0 ||
    omittedDirectDependencies > 0 ||
    omittedSecondHopDependents > 0 ||
    omittedSecondHopDependencies > 0 ||
    omittedEdgesCount > 0;

  const omission: OmissionStats = {
    totalDirectDependents: allDirectDependents.length,
    omittedDirectDependents,
    totalDirectDependencies: allDirectDependencies.length,
    omittedDirectDependencies,
    totalSecondHopDependents: allSecondHopDependents.length,
    omittedSecondHopDependents,
    totalSecondHopDependencies: allSecondHopDependencies.length,
    omittedSecondHopDependencies,
    totalEdges: totalCandidateEdges,
    omittedEdges: omittedEdgesCount,
    isCapped,
  };

  // Build Column metadata
  const columns: RelationshipColumn[] = [];

  if (includeDependents && depth === 2) {
    columns.push({
      role: 'dependent-2',
      columnIndex: -2,
      title: 'Files using dependents',
      subtitle: '2nd-hop dependents · Indirectly affected',
      nodes: finalNodes.filter((n) => n.role === 'dependent-2'),
      omittedCount: omittedSecondHopDependents,
      totalCount: allSecondHopDependents.length,
    });
  }

  if (includeDependents) {
    columns.push({
      role: 'dependent-1',
      columnIndex: -1,
      title: 'Files that use this file',
      subtitle: 'Direct dependents · Incoming',
      nodes: finalNodes.filter((n) => n.role === 'dependent-1'),
      omittedCount: omittedDirectDependents,
      totalCount: allDirectDependents.length,
    });
  }

  columns.push({
    role: 'focus',
    columnIndex: 0,
    title: 'Selected File',
    subtitle: focusNode.relative_path,
    nodes: [focusRelNode],
    omittedCount: 0,
    totalCount: 1,
  });

  if (includeDependencies) {
    columns.push({
      role: 'dependency-1',
      columnIndex: 1,
      title: 'Files this file uses',
      subtitle: 'Direct dependencies · Outgoing',
      nodes: finalNodes.filter((n) => n.role === 'dependency-1'),
      omittedCount: omittedDirectDependencies,
      totalCount: allDirectDependencies.length,
    });
  }

  if (includeDependencies && depth === 2) {
    columns.push({
      role: 'dependency-2',
      columnIndex: 2,
      title: 'Files used by dependencies',
      subtitle: '2nd-hop dependencies · Indirectly used',
      nodes: finalNodes.filter((n) => n.role === 'dependency-2'),
      omittedCount: omittedSecondHopDependencies,
      totalCount: allSecondHopDependencies.length,
    });
  }

  return {
    focusKind: 'file',
    focusNode,
    focusArea: null,
    nodes: finalNodes,
    edges: finalEdges,
    nodesById,
    columns,
    omission,
    depth,
    direction,
  };
}

export function deriveAreaRelationshipGraph(
  snapshot: GraphSnapshot | null,
  area: RepositoryArea | null,
  options: DeriveRelationshipOptions = {}
): RelationshipGraphData {
  const depth: RelationshipDepth = options.depth ?? 1;
  const direction: RelationshipDirection = options.direction ?? 'both';
  const filterKinds = options.filterKinds && options.filterKinds.length > 0 ? options.filterKinds : null;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const maxEdges = options.maxEdges ?? DEFAULT_MAX_EDGES;

  if (!snapshot || !area) {
    return emptyGraphData(depth, direction);
  }

  const nodeMap = new Map<string, FileNode>();
  for (const node of snapshot.nodes) {
    nodeMap.set(node.id, node);
  }

  const memberIds = new Set<string>();
  const allMembers: FileNode[] = [];
  for (const id of area.nodeIds) {
    const file = nodeMap.get(id);
    if (file && !memberIds.has(id)) {
      memberIds.add(id);
      allMembers.push(file);
    }
  }
  allMembers.sort(
    (a, b) => a.relative_path.localeCompare(b.relative_path) || a.id.localeCompare(b.id)
  );

  if (allMembers.length === 0) {
    return emptyGraphData(depth, direction);
  }

  const relevantEdges = filterKinds
    ? snapshot.edges.filter(
        (e) =>
          e.relationship_kind === 'Declared' ||
          e.relationship_kind === 'ApiContract' ||
          e.relationship_kind === 'Operational' ||
          filterKinds.includes(e.relationship_kind)
      )
    : snapshot.edges;

  const includeDependents = direction === 'both' || direction === 'dependents';
  const includeDependencies = direction === 'both' || direction === 'dependencies';

  const extDependentIds = new Set<string>();
  const extDependencyIds = new Set<string>();

  for (const edge of relevantEdges) {
    const srcIn = memberIds.has(edge.source_file_id);
    const tgtIn = memberIds.has(edge.target_file_id);
    if (tgtIn && !srcIn && nodeMap.has(edge.source_file_id)) {
      extDependentIds.add(edge.source_file_id);
    }
    if (srcIn && !tgtIn && nodeMap.has(edge.target_file_id)) {
      extDependencyIds.add(edge.target_file_id);
    }
  }

  const secondHopDepIds = new Set<string>();
  const secondHopUseIds = new Set<string>();
  if (depth === 2) {
    if (includeDependents) {
      for (const edge of relevantEdges) {
        if (
          extDependentIds.has(edge.target_file_id) &&
          !memberIds.has(edge.source_file_id) &&
          !extDependentIds.has(edge.source_file_id) &&
          !extDependencyIds.has(edge.source_file_id) &&
          nodeMap.has(edge.source_file_id)
        ) {
          secondHopDepIds.add(edge.source_file_id);
        }
      }
    }
    if (includeDependencies) {
      for (const edge of relevantEdges) {
        if (
          extDependencyIds.has(edge.source_file_id) &&
          !memberIds.has(edge.target_file_id) &&
          !extDependencyIds.has(edge.target_file_id) &&
          !extDependentIds.has(edge.target_file_id) &&
          !secondHopDepIds.has(edge.target_file_id) &&
          nodeMap.has(edge.target_file_id)
        ) {
          secondHopUseIds.add(edge.target_file_id);
        }
      }
    }
  }

  const sortByPath = (ids: Set<string>): FileNode[] =>
    Array.from(ids)
      .map((id) => nodeMap.get(id)!)
      .filter(Boolean)
      .sort((a, b) => a.relative_path.localeCompare(b.relative_path) || a.id.localeCompare(b.id));

  const allExtDependents = includeDependents ? sortByPath(extDependentIds) : [];
  const allExtDependencies = includeDependencies ? sortByPath(extDependencyIds) : [];
  const allSecondDependents = includeDependents && depth === 2 ? sortByPath(secondHopDepIds) : [];
  const allSecondDependencies = includeDependencies && depth === 2 ? sortByPath(secondHopUseIds) : [];

  // Reserve 1 visual slot for the central area anchor so total painted items <= maxNodes.
  let remainingBudget = Math.max(0, maxNodes - 1);
  const keptMembers = allMembers.slice(0, remainingBudget);
  remainingBudget = Math.max(0, remainingBudget - keptMembers.length);

  const extSplit = splitBudget(allExtDependents, allExtDependencies, remainingBudget);
  const keptExtDependents = extSplit.keptA;
  const keptExtDependencies = extSplit.keptB;
  remainingBudget = extSplit.remaining;

  let keptSecondDependents: FileNode[] = [];
  let keptSecondDependencies: FileNode[] = [];
  if (remainingBudget > 0 && depth === 2) {
    const secSplit = splitBudget(allSecondDependents, allSecondDependencies, remainingBudget);
    keptSecondDependents = secSplit.keptA;
    keptSecondDependencies = secSplit.keptB;
  }

  const finalNodes: RelationshipNode[] = [];
  const nodesById = new Map<string, RelationshipNode>();
  const appendNodes = (
    list: FileNode[],
    role: RelationshipNode['role'],
    columnIndex: number,
    isDirectNeighbor: boolean,
    hopDistance: number
  ) => {
    list.forEach((n, idx) => {
      if (nodesById.has(n.id)) return;
      const relNode: RelationshipNode = {
        node: n,
        role,
        columnIndex,
        rowIndex: idx,
        isDirectNeighbor,
        hopDistance,
      };
      finalNodes.push(relNode);
      nodesById.set(n.id, relNode);
    });
  };

  appendNodes(keptMembers, 'area-member', 0, true, 0);
  appendNodes(keptExtDependents, 'dependent-1', -1, true, 1);
  appendNodes(keptExtDependencies, 'dependency-1', 1, true, 1);
  appendNodes(keptSecondDependents, 'dependent-2', -2, false, 2);
  appendNodes(keptSecondDependencies, 'dependency-2', 2, false, 2);

  const { finalEdges, totalCandidateEdges, omittedEdgesCount } = collectFinalEdges(
    relevantEdges,
    nodesById,
    (edge) => memberIds.has(edge.source_file_id) || memberIds.has(edge.target_file_id),
    maxEdges
  );

  const omittedMembers = allMembers.length - keptMembers.length;
  const omittedDirectDependents = allExtDependents.length - keptExtDependents.length;
  const omittedDirectDependencies = allExtDependencies.length - keptExtDependencies.length;
  const omittedSecondHopDependents = allSecondDependents.length - keptSecondDependents.length;
  const omittedSecondHopDependencies = allSecondDependencies.length - keptSecondDependencies.length;

  const isCapped =
    omittedMembers > 0 ||
    omittedDirectDependents > 0 ||
    omittedDirectDependencies > 0 ||
    omittedSecondHopDependents > 0 ||
    omittedSecondHopDependencies > 0 ||
    omittedEdgesCount > 0;

  const omission: OmissionStats = {
    totalMembers: allMembers.length,
    omittedMembers,
    totalDirectDependents: allExtDependents.length,
    omittedDirectDependents,
    totalDirectDependencies: allExtDependencies.length,
    omittedDirectDependencies,
    totalSecondHopDependents: allSecondDependents.length,
    omittedSecondHopDependents,
    totalSecondHopDependencies: allSecondDependencies.length,
    omittedSecondHopDependencies,
    totalEdges: totalCandidateEdges,
    omittedEdges: omittedEdgesCount,
    isCapped,
  };

  const columns: RelationshipColumn[] = [];
  if (includeDependents && depth === 2) {
    columns.push({
      role: 'dependent-2',
      columnIndex: -2,
      title: 'Files using external dependents',
      subtitle: '2nd-hop external dependents',
      nodes: finalNodes.filter((n) => n.role === 'dependent-2'),
      omittedCount: omittedSecondHopDependents,
      totalCount: allSecondDependents.length,
    });
  }
  if (includeDependents) {
    columns.push({
      role: 'dependent-1',
      columnIndex: -1,
      title: 'External dependents',
      subtitle: 'Files outside area using members',
      nodes: finalNodes.filter((n) => n.role === 'dependent-1'),
      omittedCount: omittedDirectDependents,
      totalCount: allExtDependents.length,
    });
  }
  columns.push({
    role: 'area-member',
    columnIndex: 0,
    title: area.name,
    subtitle: `${allMembers.length} member${allMembers.length === 1 ? '' : 's'} · ${area.displayPath}`,
    nodes: finalNodes.filter((n) => n.role === 'area-member'),
    omittedCount: omittedMembers,
    totalCount: allMembers.length,
  });
  if (includeDependencies) {
    columns.push({
      role: 'dependency-1',
      columnIndex: 1,
      title: 'External dependencies',
      subtitle: 'Files outside area used by members',
      nodes: finalNodes.filter((n) => n.role === 'dependency-1'),
      omittedCount: omittedDirectDependencies,
      totalCount: allExtDependencies.length,
    });
  }
  if (includeDependencies && depth === 2) {
    columns.push({
      role: 'dependency-2',
      columnIndex: 2,
      title: 'Files used by external dependencies',
      subtitle: '2nd-hop external dependencies',
      nodes: finalNodes.filter((n) => n.role === 'dependency-2'),
      omittedCount: omittedSecondHopDependencies,
      totalCount: allSecondDependencies.length,
    });
  }

  return {
    focusKind: 'area',
    focusNode: null,
    focusArea: area,
    nodes: finalNodes,
    edges: finalEdges,
    nodesById,
    columns,
    omission,
    depth,
    direction,
  };
}

export function deriveFocusedRelationshipGraph(
  snapshot: GraphSnapshot | null,
  focus: RelationshipFocus,
  repoStructure: DerivedRepositoryStructure | null,
  options: DeriveRelationshipOptions = {}
): RelationshipGraphData {
  if (!focus) {
    return emptyGraphData(options.depth ?? 1, options.direction ?? 'both');
  }
  if (focus.kind === 'file') {
    return deriveRelationshipGraph(snapshot, focus.nodeId, options);
  }
  const area = repoStructure?.areaMap.get(focus.areaId) ?? null;
  return deriveAreaRelationshipGraph(snapshot, area, options);
}
