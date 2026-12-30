use std::fs;
use std::path::Path;

use prebase_core::checks::query_related_checks;
use prebase_core::model::{OperationalRelationCategory, RelationshipScope};
use prebase_parser::RepositoryAnalyzer;

#[test]
fn self_repo_extracts_workflows_scripts_package_checks_and_related_checks() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let analyzer = RepositoryAnalyzer::new(Default::default());
    let result = analyzer
        .analyze_path(repo_root)
        .expect("self repo analysis should succeed");

    let op_edges = &result.snapshot.operational_edges;
    assert!(
        !op_edges.is_empty(),
        "expected self repo to extract operational_edges"
    );

    // ci.yml -> scripts/ci_suite_runner.py (failure-isolated CI inventory runner)
    assert!(
        op_edges.iter().any(|e| {
            e.source_file_id == ".github/workflows/ci.yml"
                && e.target_file_id == "scripts/ci_suite_runner.py"
                && e.category == OperationalRelationCategory::CheckInvocation
        }),
        "expected ci.yml -> scripts/ci_suite_runner.py CheckInvocation"
    );

    // ci.yml aggregate gate job: ci-gate needs both test and test-windows
    let ci_gate_job = result
        .snapshot
        .workflow_jobs
        .iter()
        .find(|j| j.file_id == ".github/workflows/ci.yml" && j.job_id == "ci-gate")
        .expect("expected ci.yml ci-gate job");
    assert!(ci_gate_job.needs.contains(&"test".to_string()));
    assert!(ci_gate_job.needs.contains(&"test-windows".to_string()));

    // release.yml job order: verify -> build-release -> create-release
    let build_job = result
        .snapshot
        .workflow_jobs
        .iter()
        .find(|j| j.file_id == ".github/workflows/release.yml" && j.job_id == "build-release")
        .expect("expected release.yml build-release job");
    assert!(build_job.needs.contains(&"verify".to_string()));

    let release_job = result
        .snapshot
        .workflow_jobs
        .iter()
        .find(|j| j.file_id == ".github/workflows/release.yml" && j.job_id == "create-release")
        .expect("expected release.yml create-release job");
    assert!(release_job.needs.contains(&"build-release".to_string()));

    // Related checks on frontend/src/utils/graphPresentation.ts
    let checks = query_related_checks(
        &result.index,
        "working_tree",
        "frontend/src/utils/graphPresentation.ts",
        2,
        25,
    )
    .expect("checks query should succeed");
    assert!(
        !checks.direct_references.is_empty(),
        "expected direct test references for graphPresentation.ts"
    );
    assert!(
        checks
            .suggested_commands
            .iter()
            .any(|c| c.argv == vec!["npm", "test"]
                && c.working_directory == "frontend"
                && !c.executed),
        "expected npm test in frontend as unexecuted suggested command"
    );
}

#[test]
fn operational_corpus_test_refs_workflows_compose_and_negatives() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();

    fs::create_dir_all(root.join(".github/workflows")).unwrap();
    fs::create_dir_all(root.join("actions/local")).unwrap();
    fs::create_dir_all(root.join("crates/core/src")).unwrap();
    fs::create_dir_all(root.join("frontend/src")).unwrap();
    fs::create_dir_all(root.join("py_app/tests")).unwrap();
    fs::create_dir_all(root.join("scripts")).unwrap();

    fs::write(
        root.join("crates/core/src/lib.rs"),
        r#"
pub fn add(a: i32, b: i32) -> i32 { a + b }
#[cfg(test)]
mod tests {
    #[test]
    fn works() { assert_eq!(super::add(1, 2), 3); }
}
"#,
    )
    .unwrap();

    fs::write(
        root.join("frontend/package.json"),
        r#"{"name":"fe","scripts":{"test":"vitest run"}}"#,
    )
    .unwrap();
    fs::write(root.join("frontend/src/app.ts"), "export const val = 42;\n").unwrap();
    fs::write(
        root.join("frontend/src/consumer.ts"),
        "import { val } from './app';\nexport const doubled = val * 2;\n",
    )
    .unwrap();
    fs::write(
        root.join("frontend/src/app.test.ts"),
        "import { describe, it, expect } from 'vitest';\nimport { val } from './app';\ndescribe('app', () => { it('ok', () => expect(val).toBe(42)); });\n",
    )
    .unwrap();
    fs::write(
        root.join("frontend/src/consumer.test.ts"),
        "import { it } from 'vitest';\nimport { doubled } from './consumer';\nit('d', () => doubled);\n",
    )
    .unwrap();

    fs::write(root.join("py_app/core.py"), "def fn(): return 1\n").unwrap();
    fs::write(
        root.join("py_app/tests/test_py.py"),
        "from ..core import fn\ndef test_fn():\n    assert fn() == 1\n",
    )
    .unwrap();

    fs::write(root.join("scripts/check.py"), "print('ok')\n").unwrap();
    fs::write(root.join("scripts/fake.py"), "print('never')\n").unwrap();

    fs::write(
        root.join("actions/local/action.yml"),
        "name: Local\nruns:\n  using: composite\n  steps:\n    - run: python3 scripts/check.py\n",
    )
    .unwrap();
    fs::write(
        root.join(".github/workflows/reusable.yml"),
        "name: Reusable\non:\n  workflow_call:\njobs:\n  sub:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
    )
    .unwrap();
    fs::write(
        root.join(".github/workflows/ci.yml"),
        r#"
name: CI
on:
  push:
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./actions/local
      - name: Run checks
        if: always()
        run: |
          # python3 scripts/fake.py
          echo "python3 scripts/fake.py"
          python3 scripts/check.py
          npm --prefix frontend test
  package:
    needs: verify
    uses: ./.github/workflows/reusable.yml
"#,
    )
    .unwrap();

    fs::write(root.join("Dockerfile"), "FROM scratch\n").unwrap();
    fs::write(
        root.join("docker-compose.yml"),
        "services:\n  db:\n    image: postgres:16\n  web:\n    build: .\n    depends_on:\n      - db\n",
    )
    .unwrap();

    let analyzer = RepositoryAnalyzer::new(Default::default());
    let result = analyzer.analyze_path(root).unwrap();
    let op = &result.snapshot.operational_edges;

    // Positive links
    assert!(op.iter().any(|e| {
        e.source_file_id == "frontend/src/app.test.ts"
            && e.target_file_id == "frontend/src/app.ts"
            && e.category == OperationalRelationCategory::TestReference
    }));
    assert!(op.iter().any(|e| {
        e.source_file_id == ".github/workflows/ci.yml"
            && e.target_file_id == "actions/local/action.yml"
            && e.category == OperationalRelationCategory::LocalWorkflowReuse
    }));
    assert!(op.iter().any(|e| {
        e.source_file_id == ".github/workflows/ci.yml"
            && e.target_file_id
                == "crates/../.github/workflows/reusable.yml".replace("crates/../", "")
            && e.category == OperationalRelationCategory::LocalWorkflowReuse
    }));
    assert!(op.iter().any(|e| {
        e.source_file_id == ".github/workflows/ci.yml"
            && e.target_file_id == "scripts/check.py"
            && e.category == OperationalRelationCategory::CheckInvocation
    }));
    assert!(op.iter().any(|e| {
        e.source_file_id == "docker-compose.yml"
            && e.target_file_id == "Dockerfile"
            && e.category == OperationalRelationCategory::LocalOperationalReference
    }));

    // Negative: fake.py in comment and echo must NOT become an edge
    assert!(
        !op.iter().any(|e| e.target_file_id == "scripts/fake.py"),
        "comment/echo command must not create CheckInvocation edge"
    );

    // Query related checks on frontend/src/app.ts -> direct app.test.ts + indirect consumer.test.ts
    let checks =
        query_related_checks(&result.index, "working_tree", "frontend/src/app.ts", 2, 25).unwrap();
    assert_eq!(
        checks.direct_references[0].test_file,
        "frontend/src/app.test.ts"
    );
    assert!(
        checks
            .possible_impact
            .iter()
            .any(|p| p.test_file == "frontend/src/consumer.test.ts" && p.depth == 2),
        "expected indirect test consumer.test.ts at depth 2"
    );

    // Operational scope path traversal: ci.yml -> scripts/check.py
    let path_res = result.index.find_path_with_scope(
        ".github/workflows/ci.yml",
        "scripts/check.py",
        prebase_core::model::PathDirection::Outgoing,
        true,
        RelationshipScope::Operational,
    );
    match path_res {
        prebase_core::model::ScopedDependencyPathResult::Found { path } => {
            assert!(path.includes_operational);
            assert_eq!(path.hops, 1);
        }
        other => panic!("expected Operational path Found, got {other:?}"),
    }
}
