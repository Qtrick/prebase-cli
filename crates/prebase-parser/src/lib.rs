pub mod analyzer;
pub mod api_contracts;
pub mod ast;
pub mod declared;
pub mod operational;
pub mod resolver;
pub mod tsconfig;
pub mod yaml_safe;

pub use analyzer::{AnalysisResult, ExtractionCache, ExtractionStats, RepositoryAnalyzer};
pub use ast::{ParsedImport, SourceParser};
pub use resolver::{ImportResolver, ResolvedTarget, RustCrateInfo, UnresolvedReasonKind};
pub use tsconfig::{clean_jsonc, TsConfig};

#[cfg(test)]
mod tests {
    use super::*;
    use prebase_core::model::RelationshipKind;
    use std::collections::HashSet;

    #[test]
    fn test_tree_sitter_import_extractions() {
        let mut parser = SourceParser::new();

        let code = r#"
            // Leading comment
            import React, { useState, useEffect } from "react";
            import * as utils from "./utils";
            import "./styles.css";
            import type { AppProps } from "./types";
            export { Button } from "./components/Button";
            export * from "./components/Card";
            export type * from "./types/api";

            const helper = require("./legacyHelper");
            const dynamicModule = import("./lazyFeature");

            function test() {
                // Nested comment with "fake/import"
                console.log("hello");
            }
        "#;

        let imports = parser.parse_file(".tsx", code).unwrap();

        // 1. react
        let react_imp = imports.iter().find(|i| i.specifier == "react").unwrap();
        assert_eq!(react_imp.relationship_kind, RelationshipKind::Import);
        assert!(!react_imp.is_type_only);

        // 2. ./utils
        let utils_imp = imports.iter().find(|i| i.specifier == "./utils").unwrap();
        assert_eq!(utils_imp.relationship_kind, RelationshipKind::Import);

        // 3. ./styles.css
        let styles_imp = imports
            .iter()
            .find(|i| i.specifier == "./styles.css")
            .unwrap();
        assert_eq!(styles_imp.relationship_kind, RelationshipKind::Import);

        // 4. import type from ./types
        let type_imp = imports.iter().find(|i| i.specifier == "./types").unwrap();
        assert_eq!(type_imp.relationship_kind, RelationshipKind::TypeOnly);
        assert!(type_imp.is_type_only);

        // 5. export from ./components/Button
        let exp_btn = imports
            .iter()
            .find(|i| i.specifier == "./components/Button")
            .unwrap();
        assert_eq!(exp_btn.relationship_kind, RelationshipKind::Export);

        // 6. export * from ./components/Card
        let exp_card = imports
            .iter()
            .find(|i| i.specifier == "./components/Card")
            .unwrap();
        assert_eq!(exp_card.relationship_kind, RelationshipKind::Export);

        // 7. export type * from ./types/api
        let exp_type = imports
            .iter()
            .find(|i| i.specifier == "./types/api")
            .unwrap();
        assert_eq!(exp_type.relationship_kind, RelationshipKind::Export);
        assert!(exp_type.is_type_only);

        // 8. require("./legacyHelper")
        let req_imp = imports
            .iter()
            .find(|i| i.specifier == "./legacyHelper")
            .unwrap();
        assert_eq!(req_imp.relationship_kind, RelationshipKind::Import);

        // 9. import("./lazyFeature")
        let dyn_imp = imports
            .iter()
            .find(|i| i.specifier == "./lazyFeature")
            .unwrap();
        assert_eq!(dyn_imp.relationship_kind, RelationshipKind::DynamicImport);

        // Ensure comment strings were NOT extracted
        assert!(!imports.iter().any(|i| i.specifier.contains("fake/import")));
    }

    #[test]
    fn test_tree_sitter_syntax_resilience() {
        let mut parser = SourceParser::new();
        // Incomplete code with syntax errors
        let broken_code = r#"
            import { valid } from "./validModule";
            function broken( {
                missing_closing_paren...
            import type { Another } from "./another";
        "#;

        let imports = parser.parse_file(".ts", broken_code).unwrap();
        assert!(imports.iter().any(|i| i.specifier == "./validModule"));
    }

    #[test]
    fn test_rust_ast_import_extractions() {
        let mut parser = SourceParser::new();

        let rust_code = r#"
            // Representative forms from campaign specification
            mod graph;
            pub mod model;
            #[path = "custom_path.rs"]
            mod custom;

            // Inline module definition must NOT produce an external dependency
            mod tests {
                fn local_helper() {}
            }

            use crate::graph::Graph;
            use super::model::Node;
            use self::resolver::Resolver;
            use crate::model::{Node, Edge};
            pub use crate::graph::Graph;
            use crate::graph::Graph as DependencyGraph;
        "#;

        let (imports, has_errors) = parser
            .parse_file_with_diagnostics(".rs", rust_code)
            .unwrap();
        assert!(!has_errors);

        // 1. External module declarations
        let mod_graph = imports.iter().find(|i| i.specifier == "mod graph").unwrap();
        assert_eq!(mod_graph.relationship_kind, RelationshipKind::Import);

        let mod_model = imports.iter().find(|i| i.specifier == "mod model").unwrap();
        assert_eq!(mod_model.relationship_kind, RelationshipKind::Export);

        let mod_custom = imports
            .iter()
            .find(|i| i.specifier == "mod custom#[path=custom_path.rs]")
            .unwrap();
        assert_eq!(mod_custom.relationship_kind, RelationshipKind::Import);

        // Inline module 'tests' must NOT be extracted
        assert!(!imports.iter().any(|i| i.specifier.contains("tests")));

        // 2. Use statements
        assert!(imports.iter().any(|i| i.specifier == "crate::graph::Graph"
            && i.relationship_kind == RelationshipKind::Import));
        assert!(imports.iter().any(|i| i.specifier == "super::model::Node"));
        assert!(imports
            .iter()
            .any(|i| i.specifier == "self::resolver::Resolver"));
        assert!(imports.iter().any(|i| i.specifier == "crate::model::Node"));
        assert!(imports.iter().any(|i| i.specifier == "crate::model::Edge"));

        // Re-export: pub use crate::graph::Graph
        assert!(imports.iter().any(|i| i.specifier == "crate::graph::Graph"
            && i.relationship_kind == RelationshipKind::Export));
    }

    #[test]
    fn test_python_ast_import_extractions() {
        let mut parser = SourceParser::new();

        let py_code = r#"
            import utils
            import app.services
            import os as operating_system
            import json, sys

            from app.models import User, Item
            from . import helpers
            from .models import User
            from ..services import client

            if TYPE_CHECKING:
                from typing_heavy import ComplexType
        "#;

        let (imports, has_errors) = parser.parse_file_with_diagnostics(".py", py_code).unwrap();
        assert!(!has_errors);

        assert!(imports.iter().any(|i| i.specifier == "utils"));
        assert!(imports.iter().any(|i| i.specifier == "app.services"));
        // Alias is preserved as evidence without confusing specifier
        assert!(imports.iter().any(|i| i.specifier == "os"));
        assert!(imports.iter().any(|i| i.specifier == "json"));
        assert!(imports.iter().any(|i| i.specifier == "sys"));

        assert!(imports.iter().any(|i| i.specifier == "app.models:User"));
        assert!(imports.iter().any(|i| i.specifier == "app.models:Item"));
        assert!(imports.iter().any(|i| i.specifier == ".helpers"));
        assert!(imports.iter().any(|i| i.specifier == ".models:User"));
        assert!(imports.iter().any(|i| i.specifier == "..services:client"));

        // TYPE_CHECKING guard
        let tc_imp = imports
            .iter()
            .find(|i| i.specifier.contains("typing_heavy"))
            .expect("TYPE_CHECKING import must be parsed");
        assert!(tc_imp.is_type_only);
        assert_eq!(tc_imp.relationship_kind, RelationshipKind::TypeOnly);
    }

    #[test]
    fn test_import_resolver_relative_and_extensionless() {
        let mut known = HashSet::new();
        known.insert("src/index.ts".to_string());
        known.insert("src/utils/math.ts".to_string());
        known.insert("src/components/Header/index.tsx".to_string());
        known.insert("src/legacy.js".to_string());

        let resolver = ImportResolver::new(known, None);

        // 1. Relative extensionless import
        let res1 = resolver.resolve("src/index.ts", "./utils/math");
        assert_eq!(res1, ResolvedTarget::Internal("src/utils/math.ts".into()));

        // 2. Relative index file import
        let res2 = resolver.resolve("src/index.ts", "./components/Header");
        assert_eq!(
            res2,
            ResolvedTarget::Internal("src/components/Header/index.tsx".into())
        );

        // 3. Parent dir relative import
        let res3 = resolver.resolve("src/utils/math.ts", "../legacy");
        assert_eq!(res3, ResolvedTarget::Internal("src/legacy.js".into()));

        // 4. Modern extension variants (.cts, .mts, .mjs, .cjs) directory index imports
        let mut modern_known = HashSet::new();
        modern_known.insert("src/cjs_mod/index.cts".to_string());
        modern_known.insert("src/esm_mod/index.mts".to_string());
        modern_known.insert("src/mjs_mod/index.mjs".to_string());
        modern_known.insert("src/cjs2_mod/index.cjs".to_string());
        let modern_resolver = ImportResolver::new(modern_known, None);

        assert_eq!(
            modern_resolver.resolve("src/index.ts", "./cjs_mod"),
            ResolvedTarget::Internal("src/cjs_mod/index.cts".into())
        );
        assert_eq!(
            modern_resolver.resolve("src/index.ts", "./esm_mod"),
            ResolvedTarget::Internal("src/esm_mod/index.mts".into())
        );
        assert_eq!(
            modern_resolver.resolve("src/index.ts", "./mjs_mod"),
            ResolvedTarget::Internal("src/mjs_mod/index.mjs".into())
        );
        assert_eq!(
            modern_resolver.resolve("src/index.ts", "./cjs2_mod"),
            ResolvedTarget::Internal("src/cjs2_mod/index.cjs".into())
        );

        // 4. External package
        let res4 = resolver.resolve("src/index.ts", "react");
        assert_eq!(res4, ResolvedTarget::External("react".into()));

        // 5. Unresolved missing file
        let res5 = resolver.resolve("src/index.ts", "./nonexistent");
        assert!(matches!(res5, ResolvedTarget::Unresolved(..)));
    }

    #[test]
    fn test_repository_analyzer_e2e_on_disk() {
        use std::fs;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        let src_dir = root.join("src");
        let components_dir = src_dir.join("components");
        fs::create_dir_all(&components_dir).unwrap();

        // 1. src/index.ts -> imports ./components/App
        fs::write(
            src_dir.join("index.ts"),
            r#"
            import { App } from "./components/App";
            import "react";
            console.log(App);
            "#,
        )
        .unwrap();

        // 2. src/components/App.tsx -> imports ../utils and ./Header
        fs::write(
            components_dir.join("App.tsx"),
            r#"
            import { add } from "../utils";
            import { Header } from "./Header";
            export function App() { return Header(); }
            "#,
        )
        .unwrap();

        // 3. src/components/Header.tsx
        fs::write(
            components_dir.join("Header.tsx"),
            r#"
            export function Header() { return "header"; }
            "#,
        )
        .unwrap();

        // 4. src/utils.ts
        fs::write(
            src_dir.join("utils.ts"),
            r#"
            export function add(a: number, b: number) { return a + b; }
            "#,
        )
        .unwrap();

        // 5. Secret file that must be excluded: .env
        fs::write(root.join(".env"), "SECRET_API_KEY=12345").unwrap();

        let analyzer = RepositoryAnalyzer::default();
        let res = analyzer.analyze_path(root).unwrap();

        let snapshot = res.snapshot;
        assert_eq!(snapshot.nodes.len(), 4);
        assert!(!snapshot.nodes.iter().any(|n| n.relative_path == ".env"));

        // Edges:
        // index.ts -> App.tsx
        // App.tsx -> utils.ts
        // App.tsx -> Header.tsx
        assert_eq!(snapshot.edges.len(), 3);

        let index_edge = snapshot
            .edges
            .iter()
            .find(|e| e.source_file_id == "src/index.ts")
            .unwrap();
        assert_eq!(index_edge.target_file_id, "src/components/App.tsx");

        let app_to_utils = snapshot
            .edges
            .iter()
            .find(|e| {
                e.source_file_id == "src/components/App.tsx" && e.target_file_id == "src/utils.ts"
            })
            .unwrap();
        assert_eq!(app_to_utils.evidence.len(), 1);

        assert_eq!(snapshot.coverage.total_discovered, 4);
        assert_eq!(snapshot.coverage.total_analyzed, 4);
        assert!(snapshot.coverage.is_complete);
    }

    #[test]
    fn test_tsconfig_jsonc_trailing_commas_and_comments() {
        use crate::tsconfig::TsConfig;
        let jsonc = r#"
        {
            // Root comment
            "compilerOptions": {
                "baseUrl": "./src", // Inline comment
                /* Block comment */
                "paths": {
                    "@/*": ["*",], // Trailing comma in array
                }, // Trailing comma in object
            }, // Trailing comma in compilerOptions
        }
        "#;
        let parsed = TsConfig::parse_jsonc(jsonc, "")
            .expect("JSONC with comments and trailing commas must parse");
        assert_eq!(parsed.base_url.as_deref(), Some("./src"));
        assert_eq!(parsed.paths.len(), 1);
        assert_eq!(parsed.paths[0].0, "@/*");
        assert_eq!(parsed.paths[0].1, vec!["*".to_string()]);
    }

    #[test]
    fn test_analysis_status_lifecycle_and_unsupported_files() {
        use prebase_core::model::NodeAnalysisStatus;
        use std::fs;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        let src_dir = root.join("src");
        fs::create_dir_all(&src_dir).unwrap();

        // 1. Supported valid file -> Analyzed
        fs::write(src_dir.join("main.ts"), "console.log('hello');").unwrap();

        // 2. Unsupported file (e.g. documentation / markdown) -> Unsupported
        fs::write(root.join("README.md"), "# Project Readme").unwrap();

        // 3. Unsupported config file (e.g. TOML) -> Unsupported
        fs::write(root.join("config.toml"), "title = 'test'").unwrap();

        // 4. Supported file with syntax that fails to parse or produces issues
        fs::write(
            src_dir.join("broken.ts"),
            "import from from broken syntax {{{",
        )
        .unwrap();

        let analyzer = RepositoryAnalyzer::default();
        let res = analyzer.analyze_path(root).unwrap();
        let snapshot = res.snapshot;

        let main_node = snapshot
            .nodes
            .iter()
            .find(|n| n.relative_path == "src/main.ts")
            .unwrap();
        assert_eq!(main_node.analysis_status, NodeAnalysisStatus::Analyzed);

        let readme_node = snapshot
            .nodes
            .iter()
            .find(|n| n.relative_path == "README.md")
            .unwrap();
        assert_eq!(readme_node.analysis_status, NodeAnalysisStatus::Unsupported);

        let config_node = snapshot
            .nodes
            .iter()
            .find(|n| n.relative_path == "config.toml")
            .unwrap();
        assert_eq!(config_node.analysis_status, NodeAnalysisStatus::Unsupported);

        // Discovered files should be 4 total (main.ts, broken.ts, README.md, config.toml)
        assert_eq!(snapshot.coverage.total_discovered, 4);
        // Only valid parsed files count towards total_analyzed
        assert_eq!(snapshot.coverage.total_analyzed, 2); // main.ts and broken.ts (tree-sitter parses error nodes)
    }

    #[cfg(unix)]
    #[test]
    fn test_analyzer_captures_scanner_traversal_errors_as_issues() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::path::Path;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let src_dir = root.join("src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(src_dir.join("main.ts"), "export const a = 1;\n").unwrap();

        let unreadable_dir = root.join("locked_dir");
        fs::create_dir_all(&unreadable_dir).unwrap();
        fs::write(unreadable_dir.join("hidden.ts"), "const x = 2;\n").unwrap();
        fs::set_permissions(&unreadable_dir, fs::Permissions::from_mode(0o000)).unwrap();

        struct PermGuard<'a>(&'a Path);
        impl<'a> Drop for PermGuard<'a> {
            fn drop(&mut self) {
                let _ = fs::set_permissions(self.0, fs::Permissions::from_mode(0o755));
            }
        }
        let _guard = PermGuard(&unreadable_dir);

        let analyzer = RepositoryAnalyzer::default();
        let result = analyzer
            .analyze_path(root)
            .expect("analysis must complete and record diagnostics");

        let snapshot = result.snapshot;
        let traversal_issue = snapshot
            .issues
            .iter()
            .find(|i| i.issue_kind == "TraversalError");
        assert!(
            traversal_issue.is_some(),
            "snapshot must contain TraversalError issue: {:?}",
            snapshot.issues
        );
        let issue = traversal_issue.unwrap();
        assert_eq!(issue.file_path, ".");
        assert!(!issue.message.is_empty());

        assert!(snapshot.coverage.total_issues > 0);
        assert!(
            !snapshot.coverage.is_complete,
            "coverage.is_complete must be false when traversal issues exist"
        );
    }

    #[test]
    fn test_analyzer_cooperative_cancellation_during_parsing() {
        use std::fs;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let src_dir = root.join("src");
        fs::create_dir_all(&src_dir).unwrap();

        for i in 1..=5 {
            fs::write(
                src_dir.join(format!("file_{i}.ts")),
                format!("export const val_{i} = {i};\n"),
            )
            .unwrap();
        }

        let analyzer = RepositoryAnalyzer::default();

        // 1. Pre-cancelled
        let res_cancelled = analyzer.analyze_path_cancellable(root, || true);
        assert!(res_cancelled.is_err());
        assert!(res_cancelled.unwrap_err().contains("Analysis cancelled"));

        // 2. Mid-parse cancellation (abort after reading first file)
        let parse_count = Arc::new(AtomicUsize::new(0));
        let parse_count_clone = parse_count.clone();
        let res_mid = analyzer.analyze_path_cancellable(root, move || {
            parse_count_clone.fetch_add(1, Ordering::SeqCst) >= 2
        });
        assert!(res_mid.is_err());
        assert!(res_mid.unwrap_err().contains("Analysis cancelled"));
    }

    #[test]
    fn test_extraction_cache_equivalence_and_invalidation() {
        use std::fs;
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let src_dir = root.join("src");
        fs::create_dir_all(&src_dir).unwrap();

        fs::write(
            src_dir.join("a.ts"),
            "import { b } from './b';\nimport { missing } from './missing';\nexport const a = b + missing;\n",
        )
        .unwrap();
        fs::write(src_dir.join("b.ts"), "export const b = 1;\n").unwrap();
        fs::write(src_dir.join("c.ts"), "export const c = 2;\n").unwrap();

        let cache = Arc::new(ExtractionCache::default());
        let inc_analyzer =
            RepositoryAnalyzer::with_extraction_cache(Default::default(), cache.clone());
        let cold_analyzer = RepositoryAnalyzer::default();

        // 1. Cold run populates cache
        let r1 = inc_analyzer.analyze_path(root).unwrap();
        assert_eq!(r1.extraction_stats.files_parsed, 3);
        assert_eq!(r1.extraction_stats.cache_hits, 0);

        // 2. Same-content rerun -> 0 files parsed, exact parity
        let r2 = inc_analyzer.analyze_path(root).unwrap();
        assert_eq!(r2.extraction_stats.files_parsed, 0);
        assert_eq!(r2.extraction_stats.cache_hits, 3);
        let cold2 = cold_analyzer.analyze_path(root).unwrap();
        assert_eq!(r2.snapshot.nodes, cold2.snapshot.nodes);
        assert_eq!(r2.snapshot.edges, cold2.snapshot.edges);
        assert_eq!(r2.snapshot.issues, cold2.snapshot.issues);

        // 3. Same-byte-length edit to b.ts (e.g. change '1' to '2' or import './c')
        fs::write(
            src_dir.join("b.ts"),
            "import { c } from './c';\nexport const b = c;\n",
        )
        .unwrap();
        let r3 = inc_analyzer.analyze_path(root).unwrap();
        assert_eq!(r3.extraction_stats.files_parsed, 1);
        assert_eq!(r3.extraction_stats.cache_hits, 2);
        let cold3 = cold_analyzer.analyze_path(root).unwrap();
        assert_eq!(r3.snapshot.nodes, cold3.snapshot.nodes);
        assert_eq!(r3.snapshot.edges, cold3.snapshot.edges);
        assert_eq!(r3.snapshot.issues, cold3.snapshot.issues);

        // 4. Adding formerly missing target resolves unresolved import in cached a.ts
        fs::write(src_dir.join("missing.ts"), "export const missing = 42;\n").unwrap();
        let r4 = inc_analyzer.analyze_path(root).unwrap();
        assert_eq!(r4.extraction_stats.files_parsed, 1);
        assert_eq!(r4.extraction_stats.cache_hits, 3);
        let cold4 = cold_analyzer.analyze_path(root).unwrap();
        assert_eq!(r4.snapshot.nodes, cold4.snapshot.nodes);
        assert_eq!(r4.snapshot.edges, cold4.snapshot.edges);
        assert_eq!(r4.snapshot.issues, cold4.snapshot.issues);
        assert!(r4
            .snapshot
            .edges
            .iter()
            .any(|e| e.source_file_id == "src/a.ts" && e.target_file_id == "src/missing.ts"));

        // 5. Bounded LRU eviction
        let tiny_cache = ExtractionCache::new(2, 1024 * 1024);
        let tiny_analyzer =
            RepositoryAnalyzer::with_extraction_cache(Default::default(), Arc::new(tiny_cache));
        let r5 = tiny_analyzer.analyze_path(root).unwrap();
        assert!(r5.extraction_stats.cache_entries <= 2);
        assert!(r5.extraction_stats.evictions >= 2);
    }
}
