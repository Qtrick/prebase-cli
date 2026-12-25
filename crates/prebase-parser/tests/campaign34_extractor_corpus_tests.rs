use std::collections::{HashMap, HashSet};
use std::fs;

use prebase_core::model::{RelationshipKind, ResolutionBasis};
use prebase_parser::{
    ImportResolver, RepositoryAnalyzer, ResolvedTarget, RustCrateInfo, SourceParser,
    UnresolvedReasonKind,
};
use tempfile::TempDir;

#[test]
fn test_js_ts_hand_labeled_corpus() {
    let mut parser = SourceParser::new();

    // 1. import { type Foo } from './a' -> TypeOnly
    let imps = parser
        .parse_file(".ts", "import { type Foo } from './a';")
        .unwrap();
    assert_eq!(imps.len(), 1);
    assert_eq!(imps[0].specifier, "./a");
    assert_eq!(imps[0].relationship_kind, RelationshipKind::TypeOnly);
    assert!(imps[0].is_type_only);

    // 2. import { Foo, type Bar } from './a' -> Import, is_type_only == false
    let imps = parser
        .parse_file(".ts", "import { Foo, type Bar } from './a';")
        .unwrap();
    assert_eq!(imps.len(), 1);
    assert_eq!(imps[0].specifier, "./a");
    assert_eq!(imps[0].relationship_kind, RelationshipKind::Import);
    assert!(!imps[0].is_type_only);

    // 3. export { type T } from './a' -> Export, is_type_only == true
    let imps = parser
        .parse_file(".ts", "export { type T } from './a';")
        .unwrap();
    assert_eq!(imps.len(), 1);
    assert_eq!(imps[0].specifier, "./a");
    assert_eq!(imps[0].relationship_kind, RelationshipKind::Export);
    assert!(imps[0].is_type_only);

    // 4. export default './target.ts' -> no import
    let imps = parser
        .parse_file(".ts", "export default './target.ts';")
        .unwrap();
    assert!(
        imps.is_empty(),
        "export default string literal must not produce an import: {imps:?}"
    );

    // 5. require(dynamicVar, './fake') -> no import
    let imps = parser
        .parse_file(".js", "const x = require(dynamicVar, './fake');")
        .unwrap();
    assert!(
        imps.is_empty(),
        "multi-arg/dynamic require must not produce an import: {imps:?}"
    );

    // 6. import('./ok') -> DynamicImport
    let imps = parser
        .parse_file(".ts", "const m = import('./ok');")
        .unwrap();
    assert_eq!(imps.len(), 1);
    assert_eq!(imps[0].specifier, "./ok");
    assert_eq!(imps[0].relationship_kind, RelationshipKind::DynamicImport);

    // 7. import(`./tmpl`) -> DynamicImport
    let imps = parser
        .parse_file(".ts", "const m = import(`./tmpl`);")
        .unwrap();
    assert_eq!(imps.len(), 1);
    assert_eq!(imps[0].specifier, "./tmpl");
    assert_eq!(imps[0].relationship_kind, RelationshipKind::DynamicImport);

    // 8. import(`./${dyn}`) -> no import
    let imps = parser
        .parse_file(".ts", "const m = import(`./${dyn}`);")
        .unwrap();
    assert!(
        imps.is_empty(),
        "interpolated template literal dynamic import must not produce an import: {imps:?}"
    );

    // 9. import 'https://example.com/a.js' -> extracted, resolved as Unsupported
    let imps = parser
        .parse_file(".js", "import 'https://example.com/a.js';")
        .unwrap();
    assert_eq!(imps.len(), 1);
    assert_eq!(imps[0].specifier, "https://example.com/a.js");
    let resolver = ImportResolver::new(HashSet::from(["src/index.js".to_string()]), None);
    assert!(matches!(
        resolver.resolve("src/index.js", &imps[0].specifier),
        ResolvedTarget::Unsupported(_)
    ));

    // 10. Control-character specifier sanitization
    let imps = parser
        .parse_file(".ts", "import \"./safe\\u0000\\u0007path\";")
        .unwrap();
    assert_eq!(imps.len(), 1);
    assert!(
        !imps[0].specifier.chars().any(|c| c.is_control()),
        "extracted specifier must strip control chars: {:?}",
        imps[0].specifier
    );
    let raw_ctrl = parser
        .parse_file(".ts", "import \"./ctrl\x01\x1fpath\";")
        .unwrap();
    assert_eq!(raw_ctrl.len(), 1);
    assert!(
        !raw_ctrl[0].specifier.chars().any(|c| c.is_control()),
        "extracted specifier must strip raw ASCII control chars: {:?}",
        raw_ctrl[0].specifier
    );
}

#[test]
fn test_rust_hand_labeled_corpus() {
    let mut parser = SourceParser::new();

    // 1. #[path = "custom.rs"] mod a; mod b; -> mod b must NOT inherit custom.rs!
    let rust_src = r#"
        #[path = "custom.rs"]
        mod a;
        mod b;
    "#;
    let imps = parser.parse_file(".rs", rust_src).unwrap();
    assert_eq!(imps.len(), 2);
    assert!(
        !imps[1].specifier.contains("custom.rs"),
        "mod b must NOT inherit #[path = \"custom.rs\"]: {:?}",
        imps[1].specifier
    );

    let known_files = HashSet::from([
        "crates/app/src/lib.rs".to_string(),
        "crates/app/src/custom.rs".to_string(),
        "crates/app/src/b.rs".to_string(),
        "crates/other/src/lib.rs".to_string(),
    ]);
    let mut rust_crates = HashMap::new();
    rust_crates.insert(
        "app".to_string(),
        RustCrateInfo {
            name: "app".to_string(),
            normalized_name: "app".to_string(),
            crate_dir: "crates/app".to_string(),
            src_dir: "crates/app/src".to_string(),
            lib_entry: Some("crates/app/src/lib.rs".to_string()),
            main_entry: None,
        },
    );
    rust_crates.insert(
        "other_crate".to_string(),
        RustCrateInfo {
            name: "other-crate".to_string(),
            normalized_name: "other_crate".to_string(),
            crate_dir: "crates/other".to_string(),
            src_dir: "crates/other/src".to_string(),
            lib_entry: Some("crates/other/src/lib.rs".to_string()),
            main_entry: None,
        },
    );

    let resolver = ImportResolver::with_all(known_files, Vec::new(), HashMap::new(), rust_crates);

    assert_eq!(
        resolver.resolve("crates/app/src/lib.rs", &imps[0].specifier),
        ResolvedTarget::Internal("crates/app/src/custom.rs".to_string())
    );
    assert_eq!(
        resolver.resolve("crates/app/src/lib.rs", &imps[1].specifier),
        ResolvedTarget::Internal("crates/app/src/b.rs".to_string())
    );

    // 2. use crate::not_real::Thing; -> Unresolved(MissingInternalTarget), NOT lib.rs
    let crate_missing = resolver.resolve("crates/app/src/lib.rs", "crate::not_real::Thing");
    assert!(
        matches!(
            crate_missing,
            ResolvedTarget::Unresolved(UnresolvedReasonKind::MissingInternalTarget, _)
        ),
        "expected MissingInternalTarget, got {crate_missing:?}"
    );

    // 3. use other_crate::Missing; -> CrateFallback basis
    let (other_resolved, other_basis) =
        resolver.resolve_with_basis("crates/app/src/lib.rs", "other_crate::Missing");
    assert_eq!(
        other_resolved,
        ResolvedTarget::Internal("crates/other/src/lib.rs".to_string())
    );
    assert_eq!(other_basis, ResolutionBasis::CrateFallback);

    // 4. use std::collections::HashMap; -> External
    assert!(matches!(
        resolver.resolve("crates/app/src/lib.rs", "std::collections::HashMap"),
        ResolvedTarget::External(_)
    ));
}

#[test]
fn test_python_hand_labeled_corpus() {
    // 1. import ctypes, tomllib, zoneinfo -> External
    let known_files = HashSet::from([
        "app.py".to_string(),
        "mod_a.py".to_string(),
        "mod_a.pyi".to_string(),
    ]);
    let resolver = ImportResolver::new(known_files, None);

    for stdlib_mod in ["ctypes", "tomllib", "zoneinfo"] {
        assert!(
            matches!(
                resolver.resolve("app.py", stdlib_mod),
                ResolvedTarget::External(_)
            ),
            "stdlib module '{stdlib_mod}' must resolve as External"
        );
    }

    // 2. .py takes precedence over .pyi
    assert_eq!(
        resolver.resolve("app.py", "mod_a"),
        ResolvedTarget::Internal("mod_a.py".to_string())
    );

    // 3. .pyi stub -> is_type_only == true when analyzed
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    fs::write(root.join("helper.py"), "def fn():\n    return 1\n").unwrap();
    fs::write(root.join("stub.pyi"), "import helper\n").unwrap();

    let analyzer = RepositoryAnalyzer::default();
    let result = analyzer.analyze_path(root).expect("analyze python repo");
    let stub_edge = result
        .snapshot
        .edges
        .iter()
        .find(|e| e.source_file_id == "stub.pyi" && e.target_file_id == "helper.py")
        .expect("stub.pyi -> helper.py edge must exist");

    assert!(stub_edge.is_type_only(), ".pyi stub edge must be type-only");
    assert!(
        stub_edge.evidence.iter().all(|ev| ev.is_type_only),
        "all evidence from .pyi stub must have is_type_only == true"
    );
}
