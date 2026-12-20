import { describe, expect, it } from 'vitest';
import { chooseDetailLevel, projectLinks, limitLiteralLinks } from '../graphPresentation';
import type { DependencyEdge, RelationshipKind } from '../../types/graph';

const edge = (id: string, source: string, target: string, kind: RelationshipKind = 'Import'): DependencyEdge => ({
  id, source_file_id: source, target_file_id: target, relationship_kind: kind,
  resolution_status: 'ResolvedInternal', evidence: [],
});
const groups = new Map([['a', 'in'], ['b', 'in'], ['c', 'out'], ['d', 'out']]);

describe('screen-space graph presentation', () => {
  it('keeps semantic detail stable while zoom jitters around its entry threshold', () => {
    let lod = chooseDetailLevel(.5);
    expect(lod).toBe('overview');
    lod = chooseDetailLevel(1.13, lod);
    for (const scale of [1.1, 1.01, 1.09]) lod = chooseDetailLevel(scale, lod);
    expect(lod).toBe('detail');
    lod = chooseDetailLevel(.99, lod);
    expect(lod).toBe('overview');
    expect(chooseDetailLevel(1.1, lod)).toBe('overview');
  });

  it('groups only matching ordered endpoints and relationship kinds with exact contributors', () => {
    const edges = [edge('ac', 'a', 'c'), edge('bd', 'b', 'd'), edge('ca', 'c', 'a'), edge('typed', 'a', 'c', 'TypeOnly'), edge('local', 'a', 'b')];
    const before = JSON.stringify(edges);
    const p = projectLinks(edges, groups, 'auto', new Set(), true);
    expect(p.links.map(l => l.contributors.map(e => e.id))).toEqual([['ac', 'bd'], ['ca'], ['typed'], ['local']]);
    expect(p.links[0]).toMatchObject({ sourceId: 'in', targetId: 'out' });
    expect(p.links[1]).toMatchObject({ sourceId: 'out', targetId: 'in' });
    expect(p.ledger).toEqual({ eligible: 5, individual: 3, aggregate: 1, represented: 5, deferred: 0, omitted: 0 });
    expect(JSON.stringify(edges)).toBe(before);
  });

  it('deduplicates canonical identities and reconciles unknown endpoints, focused deferrals and hard omissions', () => {
    const ac = edge('ac', 'a', 'c');
    const p = projectLinks([ac, ac, edge('bd', 'b', 'd'), edge('missing', 'a', 'unknown')], groups, 'focused', new Set(['a']), true, 4);
    expect(p.links.flatMap(l => l.contributors.map(e => e.id))).toEqual(['ac']);
    expect(p.ledger).toEqual({ eligible: 7, individual: 1, aggregate: 0, represented: 1, deferred: 2, omitted: 4 });
    expect(p.ledger.represented + p.ledger.deferred + p.ledger.omitted).toBe(p.ledger.eligible);
  });

  it('preserves sparse literal links and makes Focused and All distinct without changing topology', () => {
    const edges = [edge('ac', 'a', 'c'), edge('bd', 'b', 'd')];
    expect(projectLinks(edges, groups, 'auto', new Set(), false).ledger.individual).toBe(2);
    expect(projectLinks(edges, groups, 'auto', new Set(), true).ledger.aggregate).toBe(1);
    expect(projectLinks(edges, groups, 'focused', new Set(['a']), true).ledger.represented).toBe(1);
    expect(projectLinks(edges, groups, 'all', new Set(['a']), true).ledger.individual).toBe(2);
    expect(projectLinks(edges, groups, 'focused', new Set(['in']), true).ledger.represented).toBe(2);
    expect(edges).toHaveLength(2);
  });
});

 describe('literal link budget', () => {
  it('keeps the chosen high-degree relation and reconciles bounded deferred coverage deterministically', () => {
    const edges = Array.from({length: 60}, (_, i) => edge(`edge-${String(i).padStart(2, '0')}`, 'a', 'c'));
    const full = projectLinks(edges, groups, 'all', new Set(), false, 7);
    const before = JSON.stringify(full);
    const bounded = limitLiteralLinks(full, 24, 'edge-59');
    expect(bounded.links).toHaveLength(24);
    expect(bounded.links[0].contributors[0].id).toBe('edge-59');
    expect(bounded.ledger).toEqual({eligible:67, individual:24, aggregate:0, represented:24, deferred:36, omitted:7});
    expect(limitLiteralLinks({...full, links:[...full.links].reverse()}, 24, 'edge-59')).toEqual(bounded);
    expect(JSON.stringify(full)).toBe(before);
    expect(full.links).toHaveLength(60);
    expect(limitLiteralLinks(full, 80, null)).toBe(full);
  });
  it('handles an empty visibility budget without disguising deferred canonical edges as omissions', () => {
    const full = projectLinks([edge('ac', 'a', 'c')], groups, 'all', new Set(), false);
    const bounded = limitLiteralLinks(full, 0, 'ac');
    expect(bounded.links).toEqual([]);
    expect(bounded.ledger).toMatchObject({eligible:1, represented:0, deferred:1, omitted:0});
  });
});
