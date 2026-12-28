import { AnalysisCoverage, AreaCoupling, CycleGroup, DiagnosticsSummary, RelationshipScope } from './graph';

export type ArchitectureStatus = 'added' | 'removed' | 'changed' | 'unchanged';
export type ArchitectureLens = 'files' | 'relationships' | 'areas' | 'cycles';
export type ArchitectureLayer = 'source' | 'declared' | 'api' | 'operational';
export interface FileCorrespondence {
  id: number;
  base_path: string | null;
  target_path: string | null;
  renamed: boolean;
}
export interface RelationshipDelta {
  id: number;
  layer?: ArchitectureLayer;
  source: number;
  target: number;
  status: ArchitectureStatus;
  base_edge_id: string | null;
  target_edge_id: string | null;
  kind_changed: boolean;
  type_semantics_changed: boolean;
  evidence_changed: boolean;
  location_changed: boolean;
  endpoint_renamed: boolean;
  uncertain: boolean;
}
export interface AreaDelta {
  area_id: string;
  base: AreaCoupling | null;
  target: AreaCoupling | null;
  members_entered: number[];
  members_left: number[];
  changed: boolean;
}
export interface CouplingDelta {
  source_area: string;
  target_area: string;
  base_relationships: number[];
  target_relationships: number[];
  changed: boolean;
}
export interface CycleDelta {
  status: string;
  base_cycles: CycleGroup[];
  target_cycles: CycleGroup[];
  uncertain: boolean;
}
export interface ArchitectureComparison {
  repository_id: string;
  effective_base_commit: string | null;
  effective_target_commit: string;
  semantics: string;
  selected_parent: number | null;
  computation_ms: number;
  delta: {
    analysis_policy: string;
    scope?: RelationshipScope;
    limitations?: string[];
    base_coverage: AnalysisCoverage;
    target_coverage: AnalysisCoverage;
    base_diagnostics: DiagnosticsSummary;
    target_diagnostics: DiagnosticsSummary;
    files: FileCorrespondence[];
    relationships: RelationshipDelta[];
    relationship_counts: Record<ArchitectureStatus | 'uncertain', number>;
    areas: AreaDelta[];
    couplings: CouplingDelta[];
    cycles: CycleDelta[];
    rejected_rename_candidates: number;
  };
}
export type ArchitectureSelection =
  | { kind: 'relationship'; id: number }
  | { kind: 'area'; id: string }
  | { kind: 'coupling'; source: string; target: string }
  | { kind: 'cycle'; index: number }
  | null;
