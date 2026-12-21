import type { RelationshipLayoutResult, LayoutNode } from './relationshipLayout';

export interface RelationshipGroup {
  id: string;
  title: string;
  role: string;
  nodes: LayoutNode[];
  x: number;
  y: number;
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
      return { id: node.id, title: node.node.filename, role: node.role, nodes: [node], x: node.x, y: node.y };
    }), groupByFile, isLiteral:true };
  }
  const groups: RelationshipGroup[] = [];
  for (const header of layout.headers) {
    const nodes = layout.nodes.filter(n => n.role === header.role);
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
      groups.push({id, title: folder, role: header.role, nodes: members,
        x: header.columnIndex * 300, y: (index - (entries.length - 1) / 2) * 100});
    });
  }
  return {groups, groupByFile, isLiteral:false};
}
