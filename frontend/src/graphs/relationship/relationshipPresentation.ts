import type { RelationshipLayoutResult, LayoutNode } from './relationshipLayout';

export interface RelationshipGroup {
  id: string;
  title: string;
  role: string;
  nodes: LayoutNode[];
  x: number;
  y: number;
}

/** Real folder membership, partitioned by traversal role. Never invents dependencies. */
export function groupRelationshipLayout(layout: RelationshipLayoutResult): {
  groups: RelationshipGroup[]; groupByFile: Map<string, string>;
} {
  const byKey = new Map<string, RelationshipGroup>();
  const groupByFile = new Map<string, string>();
  for (const node of layout.nodes) {
    const path = node.node.relative_path.replace(/\\/g, '/');
    const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '(root)';
    const key = JSON.stringify([node.role, folder]);
    let group = byKey.get(key);
    if (!group) {
      group = { id: key, title: folder, role: node.role, nodes: [], x: 0, y: 0 };
      byKey.set(key, group);
    }
    group.nodes.push(node);
    groupByFile.set(node.id, key);
  }
  let groups = [...byKey.values()].sort((a, b) => a.id.localeCompare(b.id));
  // A role is an authoritative traversal partition. At repository-scale density,
  // disclose its exact folder/file membership instead of painting dozens of proxies.
  if (groups.length > 12) {
    const roles = new Map<string, RelationshipGroup>();
    for (const group of groups) {
      let role = roles.get(group.role);
      if (!role) {
        const header = layout.headers.find(h => h.role === group.role);
        role = { id: `role:${group.role}`, role: group.role, title: header?.title ?? group.role, nodes: [], x: 0, y: 0 };
        roles.set(group.role, role);
      }
      role.nodes.push(...group.nodes);
      for (const node of group.nodes) groupByFile.set(node.id, role.id);
    }
    groups = [...roles.values()];
  }
  for (const header of layout.headers) {
    const band = groups.filter(g => g.role === header.role);
    const cols = Math.max(1, Math.floor(header.width / 250));
    const rows = Math.ceil(band.length / cols);
    band.forEach((group, index) => {
      group.nodes.sort((a, b) => a.node.relative_path.localeCompare(b.node.relative_path));
      group.x = header.x + ((index % cols) - (Math.min(cols, band.length) - 1) / 2) * 250;
      group.y = layout.bounds.centerY + (Math.floor(index / cols) - (rows - 1) / 2) * 200;
    });
  }
  return { groups, groupByFile };
}
