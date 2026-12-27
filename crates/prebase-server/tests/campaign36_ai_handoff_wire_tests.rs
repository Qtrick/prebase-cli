use std::collections::VecDeque;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};

use prebase_core::model::AnalysisIssue;
use prebase_parser::RepositoryAnalyzer;
use prebase_server::ai::credentials::{AiPreferencesStore, InMemoryTestCredentialStore};
use prebase_server::ai::gemini::ReqwestGeminiTransport;
use prebase_server::ai::{
    AgentHandoffMode, AgentHandoffPlan, AiContextSelector, AiPrepareTaskRequest, AiService,
    AiTaskOutput, AnalysisIssueAdviceResponse, AnalysisIssueSpec, CredentialPersistenceMode,
    IssueFixSuggestion, AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION,
};
use prebase_server::AppState;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const CANARY_KEY: &str = "AIzaSyMockCampaign36KeyValue00000000";

async fn spawn_mock_gemini_server(
    responses: Vec<(u16, Vec<u8>)>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let queue = Arc::new(Mutex::new(VecDeque::from(responses)));

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            while let Ok(n) = stream.read(&mut tmp).await {
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let (status, body) = queue
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or((500, br#"{"error":"exhausted"}"#.to_vec()));
            let resp = format!(
                "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.shutdown().await;
        }
    });

    (format!("http://{addr}"), handle)
}

fn models_catalog_json() -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "models": [
            {
                "name": "models/gemini-3.8-flash",
                "displayName": "Gemini 3.8 Flash",
                "version": "001",
                "supportedGenerationMethods": ["generateContent"],
                "inputTokenLimit": 1000000,
                "outputTokenLimit": 65536
            }
        ]
    }))
    .unwrap()
}

fn gemini_candidate(inner_json: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": { "parts": [{ "text": inner_json }] }
        }],
        "usageMetadata": { "promptTokenCount": 120, "candidatesTokenCount": 60 }
    }))
    .unwrap()
}

fn setup_repo_with_issue() -> (TempDir, PathBuf) {
    let dir = TempDir::new().unwrap();
    let root = dir.path().to_path_buf();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"c36-wire-fx","private":true}"#,
    )
    .unwrap();
    fs::write(
        root.join("src/typed.ts"),
        "export type X = import('./other').Foo[];\nexport function runDemo() { return 1; }\n",
    )
    .unwrap();
    Command::new("git")
        .current_dir(&root)
        .args(["init", "-b", "main"])
        .output()
        .unwrap();
    (dir, root)
}

async fn setup_ai_state(
    base_url: String,
    root: PathBuf,
    prefs_path: PathBuf,
) -> (Arc<AiService>, Arc<AppState>) {
    let transport = Arc::new(ReqwestGeminiTransport::with_base_url(base_url).unwrap());
    let cred_store = Arc::new(InMemoryTestCredentialStore::new());
    let ai = Arc::new(AiService::new(
        cred_store,
        transport,
        AiPreferencesStore::with_path(Some(prefs_path)),
    ));
    ai.set_credential(CANARY_KEY.to_string(), CredentialPersistenceMode::Session)
        .await
        .unwrap();
    ai.update_settings(Some(true), None, None, None, None, None)
        .unwrap();
    ai.test_connection_and_refresh_models().await.unwrap();

    let state = Arc::new(
        AppState::new(
            root.clone(),
            "c36-wire".to_string(),
            "c36-wire".to_string(),
            "tok".to_string(),
            None,
            0,
            false,
        )
        .with_ai_service(ai.clone()),
    );
    let mut analyzed = RepositoryAnalyzer::default().analyze_path(&root).unwrap();
    analyzed.snapshot.repository_id = state.repo_id.clone();
    analyzed.snapshot.issues.push(AnalysisIssue {
        file_path: "src/typed.ts".to_string(),
        issue_kind: "SyntaxWarning".to_string(),
        message: "Parser recovered over inline import type".to_string(),
        line: Some(1),
        column: Some(17),
    });
    state
        .publish_network(analyzed.snapshot, analyzed.index, vec![], None)
        .unwrap();
    (ai, state)
}

#[tokio::test]
async fn test_wire_tandem_agent_handoff_and_citation_preservation() {
    let (dir, root) = setup_repo_with_issue();
    let advice = AnalysisIssueAdviceResponse {
        schema_version: AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION.to_string(),
        likely_cause: "Tree-sitter grammar recovered on inline import type expression.".to_string(),
        suggestions: vec![IssueFixSuggestion {
            title: "Verify with TypeScript compiler".to_string(),
            rationale: "Valid TypeScript syntax should not be altered merely for parser recovery."
                .to_string(),
            suggested_change: None,
            evidence_ids: vec!["e1".to_string()],
        }],
        how_to_verify: vec!["Run tsc --noEmit".to_string()],
        limitations: vec!["Static recovery only.".to_string()],
        insufficient_evidence: false,
        agent_handoff: Some(AgentHandoffPlan {
            mode: AgentHandoffMode::InvestigateFirst,
            objective: "Confirm TS validity at src/typed.ts:1".to_string(),
            investigation_steps: vec!["Inspect src/typed.ts:1 and run tsc.".to_string()],
            conditional_fix_steps: vec!["Preserve valid TS syntax if tsc passes.".to_string()],
            verification_steps: vec!["tsc --noEmit".to_string()],
            acceptance_criteria: vec!["Typecheck passes.".to_string()],
            uncertainties: vec!["Parser grammar coverage.".to_string()],
            evidence_ids: vec!["e1".to_string(), "e2".to_string()],
        }),
        agent_handoff_warning: None,
    };

    let (base_url, handle) = spawn_mock_gemini_server(vec![
        (200, models_catalog_json()),
        (
            200,
            gemini_candidate(&serde_json::to_string(&advice).unwrap()),
        ),
    ])
    .await;
    let (ai, state) = setup_ai_state(base_url, root, dir.path().join("prefs.json")).await;

    let prep = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::AnalysisIssueAdvice {
                context: AiContextSelector::WorkingTree {
                    published_revision: 1,
                },
                issue: AnalysisIssueSpec {
                    file_path: "src/typed.ts".to_string(),
                    issue_kind: "SyntaxWarning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let res = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();

    match &res.output {
        AiTaskOutput::AnalysisIssueAdvice(out) => {
            let handoff = out.agent_handoff.as_ref().expect("expected agent_handoff");
            assert_eq!(handoff.mode, AgentHandoffMode::InvestigateFirst);
            assert!(out.agent_handoff_warning.is_none());
        }
        other => panic!("unexpected output: {other:?}"),
    }
    // Handoff-only citation e2 must survive cited_items filtering!
    assert!(res.cited_items.iter().any(|i| i.id == "e2"));
    handle.abort();
}

#[tokio::test]
async fn test_wire_malformed_handoff_degrades_gracefully_preserving_human_advice() {
    let (dir, root) = setup_repo_with_issue();
    let payload = serde_json::json!({
        "schema_version": AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION,
        "likely_cause": "Tree-sitter grammar recovered on inline import type expression.",
        "suggestions": [{
            "title": "Verify with tsc",
            "rationale": "Check compiler diagnostics.",
            "evidence_ids": ["e1"]
        }],
        "how_to_verify": ["Run tsc --noEmit"],
        "limitations": ["Static only."],
        "insufficient_evidence": false,
        "agent_handoff": {
            "mode": "investigate_first",
            "objective": "Bad handoff",
            "evidence_ids": ["e999_unknown"]
        }
    });

    let (base_url, handle) = spawn_mock_gemini_server(vec![
        (200, models_catalog_json()),
        (200, gemini_candidate(&payload.to_string())),
    ])
    .await;
    let (ai, state) = setup_ai_state(base_url, root, dir.path().join("prefs.json")).await;

    let prep = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::AnalysisIssueAdvice {
                context: AiContextSelector::WorkingTree {
                    published_revision: 1,
                },
                issue: AnalysisIssueSpec {
                    file_path: "src/typed.ts".to_string(),
                    issue_kind: "SyntaxWarning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let res = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();

    match &res.output {
        AiTaskOutput::AnalysisIssueAdvice(out) => {
            assert!(out.agent_handoff.is_none());
            assert!(out
                .agent_handoff_warning
                .as_deref()
                .unwrap_or("")
                .contains("Agent handoff unavailable"));
        }
        other => panic!("unexpected output: {other:?}"),
    }
    handle.abort();
}

#[tokio::test]
async fn test_file_overview_reuses_indexed_symbols_for_parity() {
    let (dir, root) = setup_repo_with_issue();
    let (base_url, handle) = spawn_mock_gemini_server(vec![(200, models_catalog_json())]).await;
    let (ai, state) = setup_ai_state(base_url, root, dir.path().join("prefs.json")).await;

    let prep = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::FileOverview {
                context: AiContextSelector::WorkingTree {
                    published_revision: 1,
                },
                target_file: "src/typed.ts".to_string(),
            },
        )
        .await
        .unwrap();

    assert!(prep
        .items
        .iter()
        .any(|i| i.text.contains("indexed symbols")));
    assert!(prep.items.iter().any(|i| i.text.contains("runDemo")));
    handle.abort();
}
