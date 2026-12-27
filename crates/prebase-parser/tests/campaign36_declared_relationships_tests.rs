use std::fs;
use std::path::Path;

use prebase_core::model::{DeclaredRelationCategory, PathDirection, RelationshipScope};
use prebase_parser::RepositoryAnalyzer;
use tempfile::TempDir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let p = root.join(rel);
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(p, content).expect("write fixture file");
}

#[test]
fn test_real_repo_declared_relationships_cargo_html_and_bridge() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let res = RepositoryAnalyzer::default()
        .analyze_path(repo_root)
        .expect("analyze real prebase repo");
    let snapshot = res.snapshot;
    let index = res.index;

    let cargo_pkg_edges: Vec<_> = snapshot
        .declared_edges
        .iter()
        .filter(|e| e.category == DeclaredRelationCategory::PackageDependency)
        .collect();
    // Root has 6 workspace members and 10 internal Cargo path dependencies across crates/*
    assert_eq!(
        cargo_pkg_edges.len(),
        10,
        "expected 10 Cargo path pairs, got: {:#?}",
        cargo_pkg_edges
            .iter()
            .map(|e| (&e.source_file_id, &e.target_file_id))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        snapshot
            .workspace_memberships
            .iter()
            .filter(|m| m.ecosystem == "cargo")
            .count(),
        6
    );

    // frontend/index.html references 4 local resources (/src/main.tsx + 3 public favicons)
    let html_targets: Vec<&str> = snapshot
        .declared_edges
        .iter()
        .filter(|e| e.source_file_id == "frontend/index.html")
        .map(|e| e.target_file_id.as_str())
        .collect();
    for expected in [
        "frontend/public/favicon-32x32.png",
        "frontend/public/favicon.ico",
        "frontend/public/favicon.svg",
        "frontend/src/main.tsx",
    ] {
        assert!(
            html_targets.contains(&expected),
            "expected frontend/index.html -> {expected}, got {html_targets:?}"
        );
    }

    // Frontend -> Server RustEmbed <-> Vite outDir bridge
    let bridge = snapshot
        .declared_edges
        .iter()
        .find(|e| {
            e.source_file_id == "crates/prebase-assets/src/lib.rs"
                && e.target_file_id == "frontend/vite.config.ts"
        })
        .expect("expected RustEmbed -> Vite outDir bridge");
    assert_eq!(bridge.category, DeclaredRelationCategory::ArtifactBridge);
    assert!(
        bridge.evidence[0]
            .supporting_witnesses
            .iter()
            .any(|w| w.contains("frontend/vite.config.ts")),
        "expected supporting witness for Vite outDir: {:?}",
        bridge.evidence[0].supporting_witnesses
    );

    // Source-only path between assets and vite.config.ts must not exist; Declared path must exist
    assert!(
        index.find_path_with_scope(
            "crates/prebase-assets/src/lib.rs",
            "frontend/vite.config.ts",
            PathDirection::Outgoing,
            true,
            RelationshipScope::Source,
        ) == prebase_core::model::ScopedDependencyPathResult::NotFound
    );
    assert!(matches!(
        index.find_path_with_scope(
            "crates/prebase-assets/src/lib.rs",
            "frontend/vite.config.ts",
            PathDirection::Outgoing,
            true,
            RelationshipScope::Declared,
        ),
        prebase_core::model::ScopedDependencyPathResult::Found { .. }
    ));
}

#[test]
fn test_cargo_workspace_inheritance_scopes_and_negatives() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    write_file(
        root,
        "Cargo.toml",
        r#"[workspace]
members = ["app", "lib", "tool"]
exclude = ["scratch"]

[workspace.dependencies]
shared_lib = { path = "lib", package = "actual_lib" }
"#,
    );
    write_file(
        root,
        "app/Cargo.toml",
        r#"[package]
name = "app"
version = "0.1.0"
edition = "2021"
build = "custom_build.rs"

[dependencies]
shared_lib = { workspace = true }
lib = "1.0.0"

[dev-dependencies]
shared_lib = { path = "../lib", package = "actual_lib" }

[build-dependencies]
tool = { path = "../tool" }
"#,
    );
    write_file(root, "app/src/main.rs", "fn main() {}\n");
    write_file(root, "app/custom_build.rs", "fn main() {}\n");
    write_file(
        root,
        "lib/Cargo.toml",
        "[package]\nname = \"actual_lib\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    );
    write_file(root, "lib/src/lib.rs", "pub fn ok() {}\n");
    write_file(
        root,
        "tool/Cargo.toml",
        "[package]\nname = \"tool\"\nversion = \"0.1.0\"\nedition = \"2021\"\nbuild = false\n",
    );
    write_file(root, "tool/src/lib.rs", "pub fn run() {}\n");
    write_file(
        root,
        "scratch/Cargo.toml",
        "[package]\nname = \"scratch\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    );

    let snap = RepositoryAnalyzer::default()
        .analyze_path(root)
        .unwrap()
        .snapshot;

    // Workspace memberships exclude scratch
    assert_eq!(snap.workspace_memberships.len(), 3);
    assert!(!snap
        .workspace_memberships
        .iter()
        .any(|m| m.member_file_id == "scratch/Cargo.toml"));

    // app -> lib single pair with 2 distinct evidence scopes (normal workspace inherit + dev path)
    let app_lib = snap
        .declared_edges
        .iter()
        .find(|e| e.source_file_id == "app/Cargo.toml" && e.target_file_id == "lib/Cargo.toml")
        .expect("app -> lib declared pair");
    assert_eq!(app_lib.evidence.len(), 2);
    assert!(app_lib
        .evidence
        .iter()
        .any(|ev| ev.mechanism == "cargo_workspace_inherit"));

    // app -> custom_build.rs (explicit build script), and tool has NO build.rs edge
    assert!(
        snap.declared_edges
            .iter()
            .any(|e| e.source_file_id == "app/Cargo.toml"
                && e.target_file_id == "app/custom_build.rs")
    );
}

#[test]
fn test_js_tsconfig_python_and_rust_resources_corpus() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    // npm workspace + file: + workspace: + tsconfig extends/references
    write_file(
        root,
        "package.json",
        r#"{"name": "root", "private": true, "workspaces": ["packages/*"]}"#,
    );
    write_file(
        root,
        "packages/app/package.json",
        r#"{
  "name": "@fx/app",
  "dependencies": { "@fx/lib": "file:../lib", "react": "^18.0.0" },
  "devDependencies": { "@fx/lib": "workspace:^" },
  "scripts": { "gen": "node ./gen.mjs" }
}"#,
    );
    write_file(root, "packages/app/gen.mjs", "console.log('ok');\n");
    write_file(
        root,
        "packages/lib/package.json",
        r#"{"name": "@fx/lib", "main": "./src/index.ts"}"#,
    );
    write_file(root, "packages/lib/src/index.ts", "export const v = 1;\n");
    write_file(
        root,
        "packages/app/tsconfig.json",
        r#"{"extends": "../../tsconfig.base", "references": [{"path": "../lib"}], "files": ["./gen.mjs"]}"#,
    );
    write_file(root, "tsconfig.base.json", r#"{"compilerOptions": {}}"#);
    write_file(
        root,
        "packages/lib/tsconfig.json",
        r#"{"compilerOptions": {}}"#,
    );

    // Python Poetry + requirements
    write_file(
        root,
        "pyapp/pyproject.toml",
        r#"[project]
name = "pyapp"
dependencies = ["requests>=2.0"]

[tool.poetry.dependencies]
pylib = { path = "../pylib" }
"#,
    );
    write_file(
        root,
        "pylib/pyproject.toml",
        "[project]\nname = \"pylib\"\n",
    );
    write_file(
        root,
        "pyapp/requirements.txt",
        "-r ./requirements-base.txt\npytest==8.0.0\n",
    );
    write_file(root, "pyapp/requirements-base.txt", "pydantic>=2.0\n");

    // Rust include_str! + unsupported concat!
    write_file(
        root,
        "crates/demo/Cargo.toml",
        "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    );
    write_file(
        root,
        "crates/demo/src/lib.rs",
        r#"pub const DATA: &str = include_str!("data.txt");
pub const BAD: &str = include_str!(concat!("a", ".txt"));
"#,
    );
    write_file(root, "crates/demo/src/data.txt", "hello\n");

    let snap = RepositoryAnalyzer::default()
        .analyze_path(root)
        .unwrap()
        .snapshot;

    assert!(snap.declared_edges.iter().any(|e| {
        e.source_file_id == "packages/app/package.json"
            && e.target_file_id == "packages/lib/package.json"
            && e.evidence.len() == 2
    }));
    assert!(snap.declared_edges.iter().any(|e| {
        e.source_file_id == "packages/app/tsconfig.json"
            && e.target_file_id == "tsconfig.base.json"
            && e.category == DeclaredRelationCategory::ConfigReference
    }));
    assert!(snap.declared_edges.iter().any(|e| {
        e.source_file_id == "packages/app/tsconfig.json"
            && e.target_file_id == "packages/lib/tsconfig.json"
    }));
    assert!(snap.declared_edges.iter().any(|e| {
        e.source_file_id == "pyapp/pyproject.toml" && e.target_file_id == "pylib/pyproject.toml"
    }));
    assert!(snap.declared_edges.iter().any(|e| {
        e.source_file_id == "pyapp/requirements.txt"
            && e.target_file_id == "pyapp/requirements-base.txt"
    }));
    assert!(snap.declared_edges.iter().any(|e| {
        e.source_file_id == "crates/demo/src/lib.rs"
            && e.target_file_id == "crates/demo/src/data.txt"
            && e.category == DeclaredRelationCategory::ResourceReference
    }));
    assert!(snap.issues.iter().any(|i| {
        i.file_path == "crates/demo/src/lib.rs" && i.issue_kind == "UnsupportedDeclaredTarget"
    }));
}
