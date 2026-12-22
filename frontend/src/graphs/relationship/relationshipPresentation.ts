import type { RelationshipLayoutResult, LayoutNode } from './relationshipLayout';
import { orderGroupedLanePositions } from './relationshipRouting';

export interface RelationshipGroup {
  id: string;
  title: string;
  subtitle: string;
  role: string;
  columnIndex: number;
  nodes: LayoutNode[];
  x: number;
  y: number;
}

export function conciseRoleHeaderTitle(role: string, fallbackTitle: string): string {
  switch (role) {
    case 'dependent-2':
      return '2-hop dependents';
    case 'dependent-1':
      return 'Dependents';
    case 'dependency-1':
      return 'Dependencies';
    case 'dependency-2':
      return '2-hop dependencies';
    default:
      return fallbackTitle;
  }
}

function splitFolderTitle(folderPath: string): { title: string; parent: string } {
  if (!folderPath || folderPath === '(root)') return { title: '(root)', parent: '' };
  const parts = folderPath.split('/').filter(Boolean);
  if (parts.length <= 1) return { title: parts[0] ?? folderPath, parent: '' };
  const title = parts[parts.length - 1];
  const parent = parts.slice(0, -1).join('/');
  return { title, parent };
}

/** Folder disclosure stays within directed ranks. Ordinary scopes retain literal files. */
export function groupRelationshipLayout(layout: RelationshipLayoutResult, viewport?: {width:number;height:number}): {
  groups: RelationshipGroup[]; groupByFile: Map<string, string>; isLiteral: boolean;
} {
  const groupByFile = new Map<string, string>();
  const fit = viewport ? Math.min((viewport.width - 64) / Math.max(1,layout.bounds.width), (viewport.height - 64) / Math.max(1,layout.bounds.height)) : 1;
  if (layout.nodes.length <= 40 && fit >= 0.65) {
    return { groups: [...layout.nodes].sort((a,b)=>a.id.localeCompare(b.id)).map(node => {
      groupByFile.set(node.id, node.id);
      return {
        id: node.id,
        title: node.node.filename,
        subtitle: node.node.relative_path,
        role: node.role,
        columnIndex: node.columnIndex,
        nodes: [node],
        x: node.x,
        y: node.y,
      };
    }), groupByFile, isLiteral:true };
  }

  const rawGroups: RelationshipGroup[] = [];
  const roleColumnIndex = new Map<string, number>();

  for (const header of layout.headers) {
    roleColumnIndex.set(header.role, header.columnIndex);
    const nodes = layout.nodes.filter(n => n.role === header.role);
    if (nodes.length === 0) continue;
    // Coarsen real folder ancestry only as far as needed for a bounded readable band.
    let depth = 6;
    let byFolder = new Map<string, LayoutNode[]>();
    do {
      byFolder = new Map();
      for (const node of nodes) {
        const parts = node.node.relative_path.replace(/\\/g, '/').split('/').slice(0, -1);
        const folder = parts.slice(0, depth).join('/') || '(root)';
        const list = byFolder.get(folder) ?? [];
        list.push(node); byFolder.set(folder, list);
      }
      depth--;
    } while (byFolder.size > 6 && depth >= 1);

    const entries = [...byFolder].sort(([a], [b]) => a.localeCompare(b));
    entries.forEach(([folder, members], index) => {
      const id = JSON.stringify([header.role, folder]);
      members.sort((a, b) => a.node.relative_path.localeCompare(b.node.relative_path));
      members.forEach(n => groupByFile.set(n.id, id));
      const { title, parent } = splitFolderTitle(folder);
      rawGroups.push({
        id,
        title: members.length === 1 ? members[0].node.filename : title,
        subtitle: members.length === 1 ? members[0].node.relative_path : parent,
        role: header.role,
        columnIndex: header.columnIndex,
        nodes: members,
        x: header.columnIndex * 320,
        y: (index - (entries.length - 1) / 2) * 108,
      });
    });
  }

  // Disambiguate duplicate group titles within the same layout by appending last parent segment.
  const titleCounts = new Map<string, number>();
  for (const g of rawGroups) {
    if (g.nodes.length > 1) {
      titleCounts.set(g.title, (titleCounts.get(g.title) ?? 0) + 1);
    }
  }
  for (const g of rawGroups) {
    if (g.nodes.length > 1 && (titleCounts.get(g.title) ?? 0) > 1 && g.subtitle) {
      const seg = g.subtitle.split('/').pop();
      if (seg) g.title = `${seg}/${g.title}`;
    }
  }

  // Order groups within each column using bounded barycentric sweeps to minimize crossings.
  const groupLinks: Array<{ sourceId: string; targetId: string }> = [];
  const seenPairs = new Set<string>();
  for (const e of layout.edges) {
    const sg = groupByFile.get(e.sourceId);
    const tg = groupByFile.get(e.targetId);
    if (!sg || !tg || sg === tg) continue;
    const key = `${sg}->${tg}`;
    if (!seenPairs.has(key)) {
      seenPairs.add(key);
      groupLinks.push({ sourceId: sg, targetId: tg });
    }
  }

  const orderedGroups = orderGroupedLanePositions(rawGroups, groupLinks, roleColumnIndex);
  return { groups: orderedGroups, groupByFile, isLiteral: false };
}
