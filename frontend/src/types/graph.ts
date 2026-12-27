export type NodeKind = 'Source' | 'Test' | 'Config' | 'Doc' | 'Other';
export type NodeAnalysisStatus = 'Pending' | 'Analyzed' | 'PartiallyAnalyzed' | 'Excluded' | 'Failed' | 'Unsupported';

export interface FileNode {
  id: string;
  relative_path: string;
  filename: string;
  language: string;
  size_bytes: number;
  file_kind: NodeKind;
  analysis_status: NodeAnalysisStatus;
  direct_dependency_count: number;
  direct_dependent_count: number;
}

export type RelationshipKind = 'Import' | 'Export' | 'DynamicImport' | 'TypeOnly';
export type EdgeLayer = 'source' | 'declared' | 'api';
export type ProjectedRelationshipKind = RelationshipKind | 'Declared' | 'ApiContract';
export type ResolutionStatus = 'ResolvedInternal' | 'ExternalPackage' | 'Unresolved' | 'Unsupported';
export type ResolutionBasis = 'ExactFile' | 'ModuleConvention' | 'CrateFallback' | 'LegacyUnknown';

export interface DependencyEvidence {
  source_file_id: string;
  import_specifier: string;
  line: number;
  column: number;
  relationship_kind: RelationshipKind;
  is_type_only: boolean;
  resolution_basis?: ResolutionBasis;
}

export interface DependencyEdge {
  id: string;
  source_file_id: string;
  target_file_id: string;
  relationship_kind: ProjectedRelationshipKind;
  resolution_status: ResolutionStatus;
  evidence: DependencyEvidence[];
  edge_layer?: EdgeLayer;
  declared_edge?: DeclaredEdge;
  interface_edge?: InterfaceEdge;
}

export type RelationshipScope = 'source' | 'declared' | 'api' | 'all';
export type DeclaredRelationCategory =
  | 'package_dependency'
  | 'config_reference'
  | 'build_input'
  | 'resource_reference'
  | 'artifact_bridge';

export type InterfaceRelationCategory =
  | 'api_call'
  | 'endpoint_declaration'
  | 'contract_reference'
  | 'service_bridge';

export interface InterfaceEvidence {
  origin_file_id: string;
  mechanism: string;
  http_method?: string | null;
  route_or_contract: string;
  normalized_path?: string | null;
  handler_symbol?: string | null;
  schema_ref?: string | null;
  service_association?: string | null;
  line?: number | null;
  column?: number | null;
  status_label: string;
  supporting_witnesses?: string[];
}

export interface InterfaceEdge {
  id: string;
  source_file_id: string;
  target_file_id: string;
  category: InterfaceRelationCategory;
  resolution_status: ResolutionStatus;
  evidence: InterfaceEvidence[];
}

export interface DeclaredEvidence {
  origin_file_id: string;
  mechanism: string;
  key_or_specifier: string;
  target_literal: string;
  line?: number | null;
  column?: number | null;
  scope_qualifier?: string | null;
  status_label: string;
  supporting_witnesses?: string[];
}

export interface DeclaredEdge {
  id: string;
  source_file_id: string;
  target_file_id: string;
  category: DeclaredRelationCategory;
  resolution_status: ResolutionStatus;
  evidence: DeclaredEvidence[];
}

export interface WorkspaceMembership {
  root_file_id: string;
  member_file_id: string;
  ecosystem: string;
  label: string;
}

export interface DeclaredCoverageSummary {
  manifests_examined: number;
  configs_examined: number;
  resource_files_examined: number;
  declared_pairs: number;
  declared_occurrences: number;
  external_declarations: number;
  unresolved_declarations: number;
  ambiguous_declarations: number;
  unsupported_declarations: number;
  workspace_memberships: number;
}

export interface InterfaceCoverageSummary {
  api_files_examined: number;
  contract_files_examined: number;
  interface_pairs: number;
  interface_occurrences: number;
  api_call_links: number;
  endpoint_declaration_links: number;
  contract_reference_links: number;
  service_bridge_links: number;
  unresolved_interface_links: number;
  ambiguous_interface_links: number;
  external_interface_links: number;
}

export interface AnalysisCoverage {
  total_discovered: number;
  total_analyzed: number;
  total_excluded: number;
  total_issues: number;
  is_complete: boolean;
  total_external_references?: number;
  total_unresolved_references?: number;
  total_unsupported_files?: number;
  declared_coverage?: DeclaredCoverageSummary | null;
  interface_coverage?: InterfaceCoverageSummary | null;
}

export interface AnalysisIssue {
  file_path: string;
  issue_kind: string;
  message: string;
  line?: number | null;
  column?: number | null;
}

export type CycleClassification = 'RuntimeRelevant' | 'TypeOnly' | 'MixedStructural';

export interface CycleGroup {
  id: string;
  files: string[];
  example_cycle: string[];
  is_type_only: boolean;
  edge_count: number;
  classification?: CycleClassification;
}

export interface HighlyDependedFile {
  file_id: string;
  relative_path: string;
  dependent_count: number;
  dependency_count: number;
}

export interface ConnectedArea {
  area_id: string;
  outbound_count: number;
  inbound_count: number;
}

export interface AreaCoupling {
  area_id: string;
  file_count: number;
  analyzed_file_count: number;
  internal_edge_count: number;
  outbound_edge_count: number;
  inbound_edge_count: number;
  connected_areas: ConnectedArea[];
}

export interface DiagnosticsSummary {
  total_discovered: number;
  total_analyzed: number;
  total_fully_analyzed?: number;
  total_partially_analyzed: number;
  total_unsupported: number;
  total_failed: number;
  total_unresolved_imports: number;
  total_issues: number;
}

export type PathDirection = 'outgoing' | 'incoming';

export interface DependencyPath {
  nodes: string[];
  edges: DependencyEdge[];
  hops: number;
  is_type_only: boolean;
}

export type DependencyPathResult =
  | { status: 'found'; path: DependencyPath }
  | { status: 'not_found'; from: string; to: string }
  | { status: 'same_file'; file_id: string; hops: 0 }
  | { status: 'missing_endpoint'; missing_file_id: string };

export interface ArchitecturalInsights {
  cycle_groups: CycleGroup[];
  total_cycle_files: number;
  highly_depended_files: HighlyDependedFile[];
  area_couplings: AreaCoupling[];
  diagnostics_summary: DiagnosticsSummary;
}

export interface ImpactItem {
  file_id: string;
  relative_path: string;
  depth: number;
  is_type_only: boolean;
}

export interface FileImpactAnalysis {
  file_id: string;
  direct_dependents_count: number;
  transitive_dependents_count: number;
  total_impact_count: number;
  is_part_of_cycle: boolean;
  cycle_group_id?: string | null;
  impacted_files: ImpactItem[];
}

export type ScopedHopLayer = 'source' | 'declared' | 'api';

export interface ScopedPathHop {
  source_file_id: string;
  target_file_id: string;
  layer: ScopedHopLayer;
  label: string;
}

export interface ScopedDependencyPath {
  scope: RelationshipScope;
  nodes: string[];
  hops_detail: ScopedPathHop[];
  hops: number;
  is_type_only: boolean;
  includes_declared: boolean;
  includes_api?: boolean;
}

export type ScopedDependencyPathResult =
  | { status: 'found'; path: ScopedDependencyPath }
  | { status: 'not_found' }
  | { status: 'same_file'; file_id: string; hops: 0 }
  | { status: 'missing_endpoint'; missing_file_id: string };

export interface GraphSnapshot {
  schema_version: string;
  repository_id: string;
  revision: number;
  nodes: FileNode[];
  edges: DependencyEdge[];
  declared_edges?: DeclaredEdge[];
  interface_edges?: InterfaceEdge[];
  workspace_memberships?: WorkspaceMembership[];
  coverage: AnalysisCoverage;
  issues: AnalysisIssue[];
  insights?: ArchitecturalInsights;
}

export type WatcherHealth = 'active' | 'degraded' | 'disabled';

export interface RepositoryInfo {
  repository_id: string;
  repository_root_display: string;
  repository_name: string;
  analysis_revision: number;
  indexing_status: 'NotStarted' | 'Scanning' | 'Parsing' | 'Resolving' | 'Ready' | 'Partial' | 'Failed';
  watcher_health: WatcherHealth;
}

export type SymbolReferenceRole = 'call' | 'reference' | 'type_reference' | 'reexport';

export interface SymbolDefinition {
  id: string;
  file_id: string;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  is_exported: boolean;
}

export interface SymbolBinding {
  local_name: string;
  original_name: string;
  specifier: string;
  target_file_id?: string | null;
  defining_file_id?: string | null;
  target_symbol_id?: string | null;
  reexport_chain?: string[];
  line: number;
  is_type_only: boolean;
  is_reexport: boolean;
}

export interface SymbolOccurrence {
  source_file_id: string;
  line: number;
  column: number;
  symbol_name: string;
  role: SymbolReferenceRole;
  target_file_id: string;
  target_symbol_id: string;
  target_line: number;
  binding_chain?: string[];
}

export interface FileSymbolFacts {
  file_id: string;
  definitions: SymbolDefinition[];
  bindings: SymbolBinding[];
  outgoing_occurrences: SymbolOccurrence[];
  incoming_occurrences: SymbolOccurrence[];
}

export interface FileInspection {
  file: FileNode;
  dependencies: FileNode[];
  dependents: FileNode[];
  outgoing_edges: DependencyEdge[];
  incoming_edges: DependencyEdge[];
  declared_outgoing_edges?: DeclaredEdge[];
  declared_incoming_edges?: DeclaredEdge[];
  interface_outgoing_edges?: InterfaceEdge[];
  interface_incoming_edges?: InterfaceEdge[];
  workspace_memberships?: WorkspaceMembership[];
  symbol_facts?: FileSymbolFacts | null;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface Point3D {
  x: number;
  y: number;
  z: number;
}

export interface Transform {
  x: number;
  y: number;
  k: number;
}

export type Quaternion = [number, number, number, number]; // [x, y, z, w]

export interface NetworkCamera {
  orientation?: Quaternion;
  yaw: number;
  pitch: number;
  panX: number;
  panY: number;
  zoom: number;
}

export interface ViewportInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

