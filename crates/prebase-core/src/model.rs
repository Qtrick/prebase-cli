use serde::{Deserialize, Serialize};

pub const CURRENT_SCHEMA_VERSION: &str = "1.1.0";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum IndexingStatus {
    NotStarted,
    Scanning,
    Parsing,
    Resolving,
    Ready,
    Partial,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum WatcherHealth {
    Active,
    Degraded,
    #[default]
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepositoryInfo {
    pub repository_id: String,
    pub repository_root_display: String,
    pub repository_name: String,
    pub analysis_revision: u64,
    pub indexing_status: IndexingStatus,
    pub watcher_health: WatcherHealth,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FileKind {
    Source,
    Test,
    Config,
    Doc,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NodeAnalysisStatus {
    Pending,
    Analyzed,
    PartiallyAnalyzed,
    Excluded,
    Failed,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileNode {
    pub id: String,
    pub relative_path: String,
    pub filename: String,
    pub language: String,
    pub size_bytes: u64,
    pub file_kind: FileKind,
    pub analysis_status: NodeAnalysisStatus,
    pub direct_dependency_count: usize,
    pub direct_dependent_count: usize,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Default,
)]
pub enum RelationshipKind {
    #[default]
    Import,
    Export,
    DynamicImport,
    TypeOnly,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Default,
)]
pub enum ResolutionBasis {
    ExactFile,
    ModuleConvention,
    CrateFallback,
    #[default]
    LegacyUnknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResolutionStatus {
    ResolvedInternal,
    ExternalPackage,
    Unresolved,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct DependencyEvidence {
    pub source_file_id: String,
    pub import_specifier: String,
    pub line: usize,
    pub column: usize,
    pub relationship_kind: RelationshipKind,
    pub is_type_only: bool,
    #[serde(default)]
    pub resolution_basis: ResolutionBasis,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DependencyEdge {
    pub id: String,
    pub source_file_id: String,
    pub target_file_id: String,
    pub relationship_kind: RelationshipKind,
    pub resolution_status: ResolutionStatus,
    pub evidence: Vec<DependencyEvidence>,
}

impl DependencyEdge {
    pub fn make_edge_id(source: &str, target: &str) -> String {
        if !source.contains("->")
            && !target.contains("->")
            && !source.contains('%')
            && !target.contains('%')
        {
            format!("{source}->{target}")
        } else {
            let esc = |s: &str| s.replace('%', "%25").replace("->", "%2D%3E");
            format!("{}->{}", esc(source), esc(target))
        }
    }

    pub fn relationship_priority(kind: RelationshipKind) -> u8 {
        match kind {
            RelationshipKind::Import => 4,
            RelationshipKind::Export => 3,
            RelationshipKind::DynamicImport => 2,
            RelationshipKind::TypeOnly => 1,
        }
    }

    /// Derive the backward-compatible summary `RelationshipKind` from canonical evidence.
    pub fn derive_summary_kind(
        evidence: &[DependencyEvidence],
        fallback: RelationshipKind,
    ) -> RelationshipKind {
        if evidence.is_empty() {
            return fallback;
        }
        if evidence.iter().all(|e| e.is_type_only) {
            return RelationshipKind::TypeOnly;
        }
        evidence
            .iter()
            .filter(|e| !e.is_type_only)
            .map(|e| e.relationship_kind)
            .max_by_key(|k| Self::relationship_priority(*k))
            .unwrap_or(fallback)
    }

    /// Canonical predicate: true iff all evidence is type-only (or legacy empty-evidence `TypeOnly`).
    pub fn is_type_only(&self) -> bool {
        if self.evidence.is_empty() {
            self.relationship_kind == RelationshipKind::TypeOnly
        } else {
            self.evidence.iter().all(|e| e.is_type_only)
        }
    }

    pub fn has_runtime_relevant(&self) -> bool {
        !self.is_type_only()
    }

    pub fn distinct_kinds(&self) -> Vec<RelationshipKind> {
        if self.evidence.is_empty() {
            return vec![self.relationship_kind];
        }
        let mut kinds: Vec<RelationshipKind> =
            self.evidence.iter().map(|e| e.relationship_kind).collect();
        kinds.sort_by_key(|k| std::cmp::Reverse(Self::relationship_priority(*k)));
        kinds.dedup();
        kinds
    }

    pub fn is_mixed_kinds(&self) -> bool {
        self.distinct_kinds().len() > 1
            || (self.evidence.iter().any(|e| e.is_type_only)
                && self.evidence.iter().any(|e| !e.is_type_only))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnalysisCoverage {
    pub total_discovered: usize,
    pub total_analyzed: usize,
    pub total_excluded: usize,
    pub total_issues: usize,
    pub is_complete: bool,
    #[serde(default)]
    pub total_external_references: usize,
    #[serde(default)]
    pub total_unresolved_references: usize,
    #[serde(default)]
    pub total_unsupported_files: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnalysisIssue {
    pub file_path: String,
    pub issue_kind: String,
    pub message: String,
    pub line: Option<usize>,
    pub column: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SymbolReferenceRole {
    Call,
    Reference,
    TypeReference,
    Reexport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolDefinition {
    pub id: String,
    pub file_id: String,
    pub name: String,
    pub kind: String,
    pub start_line: u32,
    pub end_line: u32,
    pub is_exported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolBinding {
    pub local_name: String,
    pub original_name: String,
    pub specifier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_file_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defining_file_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_symbol_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reexport_chain: Vec<String>,
    pub line: usize,
    pub is_type_only: bool,
    pub is_reexport: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolOccurrence {
    pub source_file_id: String,
    pub line: usize,
    pub column: usize,
    pub symbol_name: String,
    pub role: SymbolReferenceRole,
    pub target_file_id: String,
    pub target_symbol_id: String,
    pub target_line: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_chain: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileSymbolFacts {
    pub file_id: String,
    pub definitions: Vec<SymbolDefinition>,
    pub bindings: Vec<SymbolBinding>,
    pub outgoing_occurrences: Vec<SymbolOccurrence>,
    pub incoming_occurrences: Vec<SymbolOccurrence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GraphSnapshot {
    pub schema_version: String,
    pub repository_id: String,
    pub revision: u64,
    pub nodes: Vec<FileNode>,
    pub edges: Vec<DependencyEdge>,
    pub coverage: AnalysisCoverage,
    pub issues: Vec<AnalysisIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insights: Option<ArchitecturalInsights>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum CycleClassification {
    #[default]
    RuntimeRelevant,
    TypeOnly,
    MixedStructural,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CycleGroup {
    pub id: String,
    pub files: Vec<String>,
    pub example_cycle: Vec<String>,
    pub is_type_only: bool,
    pub edge_count: usize,
    #[serde(default)]
    pub classification: CycleClassification,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HighlyDependedFile {
    pub file_id: String,
    pub relative_path: String,
    pub dependent_count: usize,
    pub dependency_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectedArea {
    pub area_id: String,
    pub outbound_count: usize,
    pub inbound_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AreaCoupling {
    pub area_id: String,
    pub file_count: usize,
    pub analyzed_file_count: usize,
    pub internal_edge_count: usize,
    pub outbound_edge_count: usize,
    pub inbound_edge_count: usize,
    pub connected_areas: Vec<ConnectedArea>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticsSummary {
    pub total_discovered: usize,
    pub total_analyzed: usize,
    #[serde(default)]
    pub total_fully_analyzed: usize,
    pub total_partially_analyzed: usize,
    pub total_unsupported: usize,
    pub total_failed: usize,
    pub total_unresolved_imports: usize,
    pub total_issues: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchitecturalInsights {
    pub cycle_groups: Vec<CycleGroup>,
    pub total_cycle_files: usize,
    pub highly_depended_files: Vec<HighlyDependedFile>,
    pub area_couplings: Vec<AreaCoupling>,
    pub diagnostics_summary: DiagnosticsSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImpactItem {
    pub file_id: String,
    pub relative_path: String,
    pub depth: usize,
    pub is_type_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileImpactAnalysis {
    pub file_id: String,
    pub direct_dependents_count: usize,
    pub transitive_dependents_count: usize,
    pub total_impact_count: usize,
    pub is_part_of_cycle: bool,
    pub cycle_group_id: Option<String>,
    pub impacted_files: Vec<ImpactItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum PathDirection {
    #[default]
    Outgoing,
    Incoming,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DependencyPath {
    pub nodes: Vec<String>,
    pub edges: Vec<DependencyEdge>,
    pub hops: usize,
    pub is_type_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DependencyPathResult {
    Found(DependencyPath),
    NotFound,
    SameFile { file_id: String, hops: usize },
    MissingEndpoint(String),
}

impl Serialize for DependencyPathResult {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        match self {
            Self::Found(path) => {
                let mut s = serializer.serialize_struct("DependencyPathResult", 2)?;
                s.serialize_field("status", "found")?;
                s.serialize_field("path", path)?;
                s.end()
            }
            Self::NotFound => {
                let mut s = serializer.serialize_struct("DependencyPathResult", 1)?;
                s.serialize_field("status", "not_found")?;
                s.end()
            }
            Self::SameFile { file_id, hops } => {
                let mut s = serializer.serialize_struct("DependencyPathResult", 3)?;
                s.serialize_field("status", "same_file")?;
                s.serialize_field("file_id", file_id)?;
                s.serialize_field("hops", hops)?;
                s.end()
            }
            Self::MissingEndpoint(missing_file_id) => {
                let mut s = serializer.serialize_struct("DependencyPathResult", 2)?;
                s.serialize_field("status", "missing_endpoint")?;
                s.serialize_field("missing_file_id", missing_file_id)?;
                s.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for DependencyPathResult {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct SameFileHelper {
            file_id: String,
            #[serde(default)]
            hops: usize,
        }

        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Helper {
            Tagged {
                status: String,
                path: Option<DependencyPath>,
                file_id: Option<String>,
                hops: Option<usize>,
                missing_file_id: Option<String>,
            },
            LegacyFound {
                #[serde(rename = "Found")]
                found: DependencyPath,
            },
            #[allow(dead_code)]
            LegacyNotFound(String),
            LegacySameFile {
                #[serde(rename = "SameFile")]
                same_file: SameFileHelper,
            },
            LegacyMissingEndpoint {
                #[serde(rename = "MissingEndpoint")]
                missing: String,
            },
        }

        match Helper::deserialize(deserializer)? {
            Helper::Tagged {
                status,
                path,
                file_id,
                hops,
                missing_file_id,
            } => match status.as_str() {
                "found" => path
                    .map(Self::Found)
                    .ok_or_else(|| serde::de::Error::missing_field("path")),
                "same_file" => {
                    let fid = file_id.unwrap_or_default();
                    Ok(Self::SameFile {
                        file_id: fid,
                        hops: hops.unwrap_or(0),
                    })
                }
                "missing_endpoint" => {
                    Ok(Self::MissingEndpoint(missing_file_id.unwrap_or_default()))
                }
                _ => Ok(Self::NotFound),
            },
            Helper::LegacyFound { found } => Ok(Self::Found(found)),
            Helper::LegacyNotFound(_) => Ok(Self::NotFound),
            Helper::LegacySameFile { same_file } => Ok(Self::SameFile {
                file_id: same_file.file_id,
                hops: same_file.hops,
            }),
            Helper::LegacyMissingEndpoint { missing } => Ok(Self::MissingEndpoint(missing)),
        }
    }
}

impl DependencyPathResult {
    pub fn is_found(&self) -> bool {
        matches!(self, Self::Found(_))
    }

    pub fn is_not_found(&self) -> bool {
        matches!(self, Self::NotFound)
    }

    pub fn path(&self) -> Option<&DependencyPath> {
        match self {
            Self::Found(p) => Some(p),
            _ => None,
        }
    }

    pub fn hops(&self) -> usize {
        match self {
            Self::Found(p) => p.hops,
            Self::SameFile { hops, .. } => *hops,
            _ => 0,
        }
    }
}
