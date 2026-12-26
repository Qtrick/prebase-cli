use std::fs;
use std::path::Path;

use prebase_core::model::{FileSymbolFacts, SymbolBinding, SymbolOccurrence, SymbolReferenceRole};
use prebase_parser::RepositoryAnalyzer;
use tempfile::TempDir;

fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent directories");
    }
    fs::write(path, content).expect("write fixture file");
}

fn symbol_facts<'a>(
    result: &'a prebase_parser::AnalysisResult,
    file_id: &str,
) -> &'a FileSymbolFacts {
    result
        .index
        .get_symbol_facts(file_id)
        .unwrap_or_else(|| panic!("missing symbol facts for '{file_id}'"))
}

fn find_binding<'a>(facts: &'a FileSymbolFacts, local_name: &str) -> &'a SymbolBinding {
    facts
        .bindings
        .iter()
        .find(|b| b.local_name == local_name)
        .unwrap_or_else(|| {
            panic!(
                "missing binding '{local_name}' in '{}'; available: {:?}",
                facts.file_id,
                facts
                    .bindings
                    .iter()
                    .map(|b| &b.local_name)
                    .collect::<Vec<_>>()
            )
        })
}

fn matching_calls<'a>(
    facts: &'a FileSymbolFacts,
    symbol_name: &str,
    target_file_id: &str,
) -> Vec<&'a SymbolOccurrence> {
    facts
        .outgoing_occurrences
        .iter()
        .filter(|occ| {
            occ.symbol_name == symbol_name
                && occ.role == SymbolReferenceRole::Call
                && occ.target_file_id == target_file_id
        })
        .collect()
}

#[test]
fn test_rust_symbol_corpus_reexports_unresolved_and_shadowing() {
    let tmp = TempDir::new().expect("create tempdir");
    let root = tmp.path();

    write_file(
        root,
        "Cargo.toml",
        r#"[package]
name = "corpus_rust"
version = "0.1.0"
edition = "2021"
"#,
    );
    write_file(
        root,
        "src/lib.rs",
        r#"pub mod engine;
pub mod consumer;

pub use engine::{calculate, Runner as PublicRunner};
pub use engine::nested::ready;

pub fn root_only() {}
"#,
    );
    write_file(
        root,
        "src/engine.rs",
        r#"pub fn calculate() {}
pub struct Runner;

pub mod nested {
    pub fn ready() {}
}
"#,
    );
    write_file(
        root,
        "src/consumer.rs",
        r#"use crate::{calculate, PublicRunner, ready, root_only};
use crate::not_a_real_item;

fn go() {
    calculate();
    ready();
    root_only();
}

fn shadowed(calculate: fn()) {
    calculate();
    let ready = || {};
    ready();
}
"#,
    );

    let result = RepositoryAnalyzer::default()
        .analyze_path(root)
        .expect("analyze rust corpus");

    let consumer = symbol_facts(&result, "src/consumer.rs");

    assert_eq!(
        find_binding(consumer, "calculate")
            .defining_file_id
            .as_deref(),
        Some("src/engine.rs")
    );
    assert_eq!(
        find_binding(consumer, "PublicRunner")
            .defining_file_id
            .as_deref(),
        Some("src/engine.rs")
    );
    assert_eq!(
        find_binding(consumer, "ready").defining_file_id.as_deref(),
        Some("src/engine.rs")
    );
    assert_eq!(
        find_binding(consumer, "root_only")
            .defining_file_id
            .as_deref(),
        Some("src/lib.rs")
    );

    let missing_binding = find_binding(consumer, "not_a_real_item");
    assert_eq!(
        missing_binding.defining_file_id, None,
        "not_a_real_item must not resolve to a defining file"
    );
    assert!(
        result.snapshot.issues.iter().any(|issue| {
            issue.file_path == "src/consumer.rs"
                && issue.issue_kind == "UnresolvedInternalTarget"
                && issue.message.contains("not_a_real_item")
        }),
        "expected UnresolvedInternalTarget issue for crate::not_a_real_item, got: {:?}",
        result.snapshot.issues
    );

    // Only the unshadowed calls in `go()` (lines 5, 6, 7) should produce cross-file Call occurrences;
    // the shadowed calls in `shadowed()` (lines 11, 13) must not produce false cross-file Calls.
    let calc_calls = matching_calls(consumer, "calculate", "src/engine.rs");
    assert_eq!(
        calc_calls.len(),
        1,
        "expected exactly 1 unshadowed Call occurrence for calculate, got: {calc_calls:?}"
    );
    assert_eq!(calc_calls[0].line, 5);

    let ready_calls = matching_calls(consumer, "ready", "src/engine.rs");
    assert_eq!(
        ready_calls.len(),
        1,
        "expected exactly 1 unshadowed Call occurrence for ready, got: {ready_calls:?}"
    );
    assert_eq!(ready_calls[0].line, 6);

    let root_calls = matching_calls(consumer, "root_only", "src/lib.rs");
    assert_eq!(
        root_calls.len(),
        1,
        "expected exactly 1 Call occurrence for root_only, got: {root_calls:?}"
    );
    assert_eq!(root_calls[0].line, 7);
}

#[test]
fn test_js_ts_symbol_corpus_reexports_and_ambiguous_star_export() {
    let tmp = TempDir::new().expect("create tempdir");
    let root = tmp.path();

    write_file(
        root,
        "src/a.ts",
        r#"export function run() {}
export class Widget {}
"#,
    );
    write_file(
        root,
        "src/b.ts",
        r#"export { run as execute } from './a';
"#,
    );
    write_file(
        root,
        "src/c.ts",
        r#"import { execute } from './b';
execute();
"#,
    );

    // Ambiguous `export *` from two files defining `shared`.
    write_file(root, "src/x.ts", "export function shared() {}\n");
    write_file(root, "src/y.ts", "export function shared() {}\n");
    write_file(
        root,
        "src/barrel.ts",
        r#"export * from './x';
export * from './y';
"#,
    );
    write_file(
        root,
        "src/use_barrel.ts",
        r#"import { shared } from './barrel';
shared();
"#,
    );

    let result = RepositoryAnalyzer::default()
        .analyze_path(root)
        .expect("analyze js/ts corpus");

    let c_facts = symbol_facts(&result, "src/c.ts");
    let execute_binding = find_binding(c_facts, "execute");
    assert_eq!(
        execute_binding.defining_file_id.as_deref(),
        Some("src/a.ts")
    );
    assert!(
        execute_binding
            .reexport_chain
            .iter()
            .any(|hop| hop == "src/b.ts"),
        "expected reexport_chain to pass through src/b.ts, got: {:?}",
        execute_binding.reexport_chain
    );

    let run_calls = matching_calls(c_facts, "run", "src/a.ts");
    assert_eq!(
        run_calls.len(),
        1,
        "expected 1 Call occurrence for run targeting src/a.ts, got: {run_calls:?}"
    );

    let barrel_consumer = symbol_facts(&result, "src/use_barrel.ts");
    let ambiguous_binding = find_binding(barrel_consumer, "shared");
    assert_eq!(
        ambiguous_binding.defining_file_id, None,
        "ambiguous export * from two files must not guess a defining file: {ambiguous_binding:?}"
    );
    assert!(
        barrel_consumer.outgoing_occurrences.is_empty(),
        "ambiguous export * must not emit a guessed Call occurrence: {:?}",
        barrel_consumer.outgoing_occurrences
    );
}

#[test]
fn test_python_symbol_corpus_init_reexport() {
    let tmp = TempDir::new().expect("create tempdir");
    let root = tmp.path();

    write_file(
        root,
        "pkg/engine.py",
        r#"def run():
    return 1
"#,
    );
    write_file(
        root,
        "pkg/__init__.py",
        r#"from .engine import run as launch
"#,
    );
    write_file(
        root,
        "app.py",
        r#"from pkg import launch
launch()
"#,
    );

    let result = RepositoryAnalyzer::default()
        .analyze_path(root)
        .expect("analyze python corpus");

    let app_facts = symbol_facts(&result, "app.py");
    let launch_binding = find_binding(app_facts, "launch");
    assert_eq!(
        launch_binding.defining_file_id.as_deref(),
        Some("pkg/engine.py")
    );

    let run_calls = matching_calls(app_facts, "run", "pkg/engine.py");
    assert_eq!(
        run_calls.len(),
        1,
        "expected 1 Call occurrence for run targeting pkg/engine.py, got: {run_calls:?}"
    );
}
