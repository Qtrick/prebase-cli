use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use prebase_core::model::AnalysisIssue;
use prebase_server::ai::credentials::{AiPreferencesStore, InMemoryTestCredentialStore};
use prebase_server::ai::gemini::ReqwestGeminiTransport;
use prebase_server::ai::{
    AiContextSelector, AiErrorCode, AiPrepareTaskRequest, AiService, AiTaskOutput,
    AnalysisIssueAdviceResponse, AnalysisIssueSpec, ChatAnswerBlock, ChatBlockKind, ClaimType,
    CredentialPersistenceMode, GroundedClaim, IssueFixSuggestion, ModelSelection,
    MultiBranchHighlight, MultiBranchOverviewResponse, RepositoryChatResponse,
    AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION, AI_MULTI_BRANCH_OVERVIEW_SCHEMA_VERSION,
    AI_REPO_CHAT_SCHEMA_VERSION,
};
use prebase_server::AppState;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const CANARY_KEY: &str = "AIzaFakeWireCanaryKey0123456789abcdef";

// ---------------------------------------------------------------------------
// Local loopback HTTP mock server for ReqwestGeminiTransport wire tests
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct CapturedHttpRequest {
    method: String,
    target: String,
    #[allow(dead_code)]
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

#[derive(Debug, Clone)]
struct MockHttpResponse {
    status_line: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockHttpResponse {
    fn json(status: u16, reason: &str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: format!("HTTP/1.1 {status} {reason}"),
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: body.into(),
        }
    }

    fn to_wire_bytes(&self) -> Vec<u8> {
        let mut raw = format!("{}\r\n", self.status_line);
        for (k, v) in &self.headers {
            raw.push_str(&format!("{k}: {v}\r\n"));
        }
        raw.push_str(&format!("Content-Length: {}\r\n", self.body.len()));
        raw.push_str("Connection: close\r\n\r\n");
        let mut out = raw.into_bytes();
        out.extend_from_slice(&self.body);
        out
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<CapturedHttpRequest> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let header_end;
    loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }

    let head_str = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head_str.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();

    let mut headers = HashMap::new();
    let mut content_length = 0usize;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    while buf.len() < header_end + content_length {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = buf[header_end..buf.len().min(header_end + content_length)].to_vec();

    Some(CapturedHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

async fn spawn_mock_gemini_server(
    responses: Vec<MockHttpResponse>,
) -> (
    String,
    Arc<Mutex<Vec<CapturedHttpRequest>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let captured = Arc::new(Mutex::new(Vec::new()));
    let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
    let captured_bg = captured.clone();

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let req = match read_http_request(&mut stream).await {
                Some(r) => r,
                None => continue,
            };
            captured_bg.lock().unwrap().push(req);
            let resp = queue.lock().unwrap().pop_front().unwrap_or_else(|| {
                MockHttpResponse::json(500, "Internal Server Error", br#"{"error":"exhausted"}"#)
            });
            let _ = stream.write_all(&resp.to_wire_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });

    (base_url, captured, handle)
}

fn default_models_catalog_response() -> MockHttpResponse {
    let body = serde_json::json!({
        "models": [
            {
                "name": "models/gemini-3.8-flash",
                "displayName": "Gemini 3.8 Flash",
                "version": "001",
                "supportedGenerationMethods": ["generateContent"],
                "inputTokenLimit": 1000000,
                "outputTokenLimit": 65536
            },
            {
                "name": "models/gemini-3.5-flash-lite",
                "displayName": "Gemini 3.5 Flash-Lite",
                "version": "001",
                "supportedGenerationMethods": ["generateContent"],
                "inputTokenLimit": 1000000,
                "outputTokenLimit": 65536
            }
        ]
    });
    MockHttpResponse::json(200, "OK", serde_json::to_vec(&body).unwrap())
}

fn gemini_text_candidate_json(inner_json_str: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {
                "parts": [{ "text": inner_json_str }]
            }
        }],
        "usageMetadata": {
            "promptTokenCount": 140,
            "candidatesTokenCount": 55
        }
    }))
    .unwrap()
}

fn gemini_raw_parts_json(parts: Vec<serde_json::Value>) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {
                "parts": parts
            }
        }],
        "usageMetadata": {
            "promptTokenCount": 180,
            "candidatesTokenCount": 40
        }
    }))
    .unwrap()
}

async fn setup_ai_and_state(
    base_url: String,
    root: PathBuf,
    prefs_path: PathBuf,
    repo_id: &str,
) -> (Arc<AiService>, Arc<AppState>) {
    setup_ai_and_state_with_port(base_url, root, prefs_path, repo_id, None, 0).await
}

async fn setup_ai_and_state_with_port(
    base_url: String,
    root: PathBuf,
    prefs_path: PathBuf,
    repo_id: &str,
    bootstrap_token: Option<String>,
    port: u16,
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
            root,
            repo_id.to_string(),
            repo_id.to_string(),
            "test-token".to_string(),
            bootstrap_token,
            port,
            false,
        )
        .with_ai_service(ai.clone()),
    );
    (ai, state)
}

fn run_git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(repo)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn setup_git_repo_with_branches() -> (TempDir, PathBuf, String, String, String) {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().canonicalize().unwrap();
    run_git(&repo, &["init", "-b", "main"]);
    run_git(&repo, &["config", "user.name", "PreBase Wire Test"]);
    run_git(&repo, &["config", "user.email", "wire@prebase.dev"]);

    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(
        repo.join("src/lib.rs"),
        "pub fn greet() -> &'static str {\n    \"hello\"\n}\n",
    )
    .unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "feat: initial lib"]);
    let ref_sha = run_git(&repo, &["rev-parse", "HEAD"]);

    run_git(&repo, &["checkout", "-b", "feature-a"]);
    fs::write(
        repo.join("src/lib.rs"),
        "pub fn greet() -> &'static str {\n    \"hello from a\"\n}\n",
    )
    .unwrap();
    fs::write(repo.join("src/alpha.rs"), "pub fn alpha() -> u32 { 1 }\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "feat(alpha): add alpha module"]);
    let cand_a_sha = run_git(&repo, &["rev-parse", "HEAD"]);

    run_git(&repo, &["checkout", "main"]);
    run_git(&repo, &["checkout", "-b", "feature-b"]);
    fs::write(
        repo.join("src/lib.rs"),
        "pub fn greet() -> &'static str {\n    \"hello from b\"\n}\n",
    )
    .unwrap();
    fs::write(repo.join("src/beta.rs"), "pub fn beta() -> u32 { 2 }\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "feat(beta): add beta module"]);
    let cand_b_sha = run_git(&repo, &["rev-parse", "HEAD"]);

    run_git(&repo, &["checkout", "main"]);
    (dir, repo, ref_sha, cand_a_sha, cand_b_sha)
}

fn setup_issue_repo() -> (TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("src/typed.ts"),
        "export type X = import('./other').Foo[];\nexport const ok = 1;\n",
    )
    .unwrap();
    (dir, root)
}

fn publish_working_tree_with_issue(state: &Arc<AppState>, root: &Path) {
    let analyzer = prebase_parser::RepositoryAnalyzer::default();
    let mut analyzed = analyzer.analyze_path(root).unwrap();
    analyzed.snapshot.repository_id = state.repo_id.clone();
    analyzed.snapshot.issues.push(AnalysisIssue {
        file_path: "src/typed.ts".to_string(),
        issue_kind: "SyntaxWarning".to_string(),
        message: "Parser recovered over type import".to_string(),
        line: Some(1),
        column: Some(17),
    });
    state
        .publish_network(analyzed.snapshot, analyzed.index, vec![], None)
        .unwrap();
}

// ---------------------------------------------------------------------------
// 1. Positive raw Gemini JSON wire tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_wire_positive_analysis_issue_advice_with_suggestions() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let advice = AnalysisIssueAdviceResponse {
        schema_version: AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION.to_string(),
        likely_cause: "TypeScript import-type array syntax triggered parser recovery.".to_string(),
        suggestions: vec![IssueFixSuggestion {
            title: "Use explicit type import".to_string(),
            rationale: "Avoids inline import() inside type expression.".to_string(),
            suggested_change: Some(
                "import type { Foo } from './other';\nexport type X = Foo[];".to_string(),
            ),
            evidence_ids: vec!["e1".to_string()],
        }],
        how_to_verify: vec!["Re-run prebase analyze on src/typed.ts".to_string()],
        limitations: vec![],
        insufficient_evidence: false,
        agent_handoff: None,
        agent_handoff_warning: None,
    };
    let wire_payload = gemini_text_candidate_json(&serde_json::to_string(&advice).unwrap());

    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;

    let (ai, state) =
        setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-advice-pos").await;
    publish_working_tree_with_issue(&state, &root);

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
                    issue_kind: "syntax_warning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();
    assert!(prep.items.iter().any(|i| i.id == "e1"));

    let result = ai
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

    match &result.output {
        AiTaskOutput::AnalysisIssueAdvice(resp) => {
            assert!(!resp.insufficient_evidence);
            assert_eq!(resp.suggestions.len(), 1);
            assert_eq!(resp.suggestions[0].title, "Use explicit type import");
        }
        other => panic!("expected AnalysisIssueAdvice, got {other:?}"),
    }
    assert!(result.cited_items.iter().any(|i| i.id == "e1"));

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].method, "GET");
    assert!(reqs[0].target.starts_with("/models"));
    assert_eq!(reqs[1].method, "POST");
    assert!(reqs[1].target.contains(":streamGenerateContent"));
    handle.abort();
}

#[tokio::test]
async fn test_wire_positive_analysis_issue_advice_insufficient_evidence_empty_suggestions() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let advice = AnalysisIssueAdviceResponse {
        schema_version: AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION.to_string(),
        likely_cause: "Insufficient local context to determine whether './other' exports Foo."
            .to_string(),
        suggestions: vec![],
        how_to_verify: vec!["Inspect src/other.ts exports".to_string()],
        limitations: vec![
            "Referenced module './other' was not included in the excerpt.".to_string(),
        ],
        insufficient_evidence: true,
        agent_handoff: None,
        agent_handoff_warning: None,
    };
    let wire_payload = gemini_text_candidate_json(&serde_json::to_string(&advice).unwrap());

    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;

    let (ai, state) =
        setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-advice-insuff").await;
    publish_working_tree_with_issue(&state, &root);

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
                    issue_kind: "syntax_warning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let result = ai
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

    match &result.output {
        AiTaskOutput::AnalysisIssueAdvice(resp) => {
            assert!(resp.insufficient_evidence);
            assert!(resp.suggestions.is_empty());
            assert_eq!(resp.limitations.len(), 1);
        }
        other => panic!("expected AnalysisIssueAdvice, got {other:?}"),
    }
    assert!(result.cited_items.is_empty());
    handle.abort();
}

#[tokio::test]
async fn test_wire_positive_multi_branch_overview() {
    let (dir, repo, ref_sha, cand_a_sha, cand_b_sha) = setup_git_repo_with_branches();
    let prefs_path = dir.path().join("prefs.json");

    let (base_url, captured, handle) =
        spawn_mock_gemini_server(vec![default_models_catalog_response()]).await;
    let (ai, state) =
        setup_ai_and_state(base_url.clone(), repo.clone(), prefs_path, "repo-mb-pos").await;

    let prep = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::MultiBranchOverview {
                reference_commit: ref_sha.clone(),
                reference_label: None,
                semantics: None,
                candidates: vec![
                    prebase_server::architecture::MultiBranchCandidateInput {
                        branch_id: "cand-a".to_string(),
                        label: "cand-a".to_string(),
                        commit: cand_a_sha.clone(),
                    },
                    prebase_server::architecture::MultiBranchCandidateInput {
                        branch_id: "cand-b".to_string(),
                        label: "cand-b".to_string(),
                        commit: cand_b_sha.clone(),
                    },
                ],
            },
        )
        .await
        .unwrap();

    // Extract a valid evidence ID and branch_id from the prepared bundle
    let first_ev_id = prep
        .items
        .first()
        .expect("expected evidence items")
        .id
        .clone();
    let branch_id = prep
        .items
        .iter()
        .find_map(|item| {
            item.text
                .strip_prefix("branch_id=")
                .and_then(|rest| rest.split_whitespace().next())
                .map(|s| (s.to_string(), item.id.clone()))
        })
        .expect("expected branch_id item in MultiBranchOverview evidence");

    drop(captured);
    handle.abort();

    // Rebind mock server on a fresh service or wait — we already prepared on `ai` and cached catalog.
    // Let's run a single mock server with both catalog and generate response upfront by constructing
    // branch_id deterministically, or better: `ai` has `transport` pointing to the first server,
    // so let's instead prepare with a 2-response server? No, we need `branch_id` from `prep.items`!
    // We can inspect `branch_id` from this `prep`, then run a fresh `spawn_mock_gemini_server` with
    // both `[default_models_catalog_response(), MockHttpResponse::json(200, "OK", wire_payload)]`!
    let overview = MultiBranchOverviewResponse {
        schema_version: AI_MULTI_BRANCH_OVERVIEW_SCHEMA_VERSION.to_string(),
        summary: GroundedClaim {
            claim: "Both candidate branches modify src/lib.rs and add separate modules."
                .to_string(),
            claim_type: ClaimType::ObservedImplementation,
            evidence_ids: vec![first_ev_id.clone()],
        },
        branch_highlights: vec![MultiBranchHighlight {
            branch_id: branch_id.0.clone(),
            claim: "Candidate branch diverges from main in src/lib.rs.".to_string(),
            claim_type: ClaimType::ObservedImplementation,
            evidence_ids: vec![branch_id.1.clone()],
        }],
        cross_branch_overlaps: vec![GroundedClaim {
            claim: "src/lib.rs is touched across candidates.".to_string(),
            claim_type: ClaimType::ObservedImplementation,
            evidence_ids: vec![first_ev_id.clone()],
        }],
        inspect_next: vec![],
        limitations: vec![],
    };
    let wire_payload = gemini_text_candidate_json(&serde_json::to_string(&overview).unwrap());

    let (base_url2, captured2, handle2) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;
    let prefs_path2 = dir.path().join("prefs2.json");
    let (ai2, state2) = setup_ai_and_state(base_url2, repo, prefs_path2, "repo-mb-pos-2").await;

    let prep2 = ai2
        .prepare_task(
            &state2,
            "client-1",
            AiPrepareTaskRequest::MultiBranchOverview {
                reference_commit: ref_sha,
                reference_label: None,
                semantics: None,
                candidates: vec![
                    prebase_server::architecture::MultiBranchCandidateInput {
                        branch_id: "cand-a".to_string(),
                        label: "cand-a".to_string(),
                        commit: cand_a_sha.clone(),
                    },
                    prebase_server::architecture::MultiBranchCandidateInput {
                        branch_id: "cand-b".to_string(),
                        label: "cand-b".to_string(),
                        commit: cand_b_sha.clone(),
                    },
                ],
            },
        )
        .await
        .unwrap();

    let result = ai2
        .execute_preparation(
            &state2,
            "client-1",
            &prep2.preparation_id,
            &prep2.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();

    match &result.output {
        AiTaskOutput::MultiBranchOverview(resp) => {
            assert_eq!(resp.schema_version, AI_MULTI_BRANCH_OVERVIEW_SCHEMA_VERSION);
            assert_eq!(resp.branch_highlights.len(), 1);
            assert_eq!(resp.branch_highlights[0].branch_id, branch_id.0);
        }
        other => panic!("expected MultiBranchOverview, got {other:?}"),
    }
    assert!(result.cited_items.iter().any(|i| i.id == first_ev_id));
    assert!(result.cited_items.iter().any(|i| i.id == branch_id.1));
    assert_eq!(captured2.lock().unwrap().len(), 2);
    handle2.abort();
}

#[tokio::test]
async fn test_wire_positive_repository_chat() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let chat_resp = RepositoryChatResponse {
        schema_version: AI_REPO_CHAT_SCHEMA_VERSION.to_string(),
        summary: "src/typed.ts defines type X and constant ok.".to_string(),
        blocks: vec![ChatAnswerBlock {
            kind: ChatBlockKind::Paragraph,
            heading: Some("Overview".to_string()),
            text: Some("The file exports type X using an inline import type.".to_string()),
            items: vec![],
            claim_type: ClaimType::ObservedImplementation,
            evidence_ids: vec!["e1".to_string()],
        }],
        suggested_paths: vec![],
        limitations: vec![],
    };
    let wire_payload = gemini_text_candidate_json(&serde_json::to_string(&chat_resp).unwrap());

    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;

    let (ai, state) = setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-chat-pos").await;
    publish_working_tree_with_issue(&state, &root);

    let prep = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::RepositoryChat {
                context: AiContextSelector::WorkingTree {
                    published_revision: 1,
                },
                question: "What does src/typed.ts export?".to_string(),
                attached_paths: vec![],
                context_references: vec![],
                history: vec![],
            },
        )
        .await
        .unwrap();

    let result = ai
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

    match &result.output {
        AiTaskOutput::RepositoryChat(resp) => {
            assert_eq!(resp.schema_version, AI_REPO_CHAT_SCHEMA_VERSION);
            assert_eq!(resp.blocks.len(), 1);
        }
        other => panic!("expected RepositoryChat, got {other:?}"),
    }
    assert!(result.cited_items.iter().any(|i| i.id == "e1"));

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert!(reqs[1]
        .target
        .ends_with("/models/gemini-3.8-flash:generateContent"));
    handle.abort();
}

// ---------------------------------------------------------------------------
// 2. Negative raw wire tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_wire_negative_missing_likely_cause() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let missing_likely_cause = serde_json::json!({
        "schema_version": AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION,
        "suggestions": [{
            "title": "Fix import",
            "rationale": "Cleaner syntax",
            "evidence_ids": ["e1"]
        }],
        "how_to_verify": [],
        "limitations": [],
        "insufficient_evidence": false
    });
    let wire_payload = gemini_text_candidate_json(&missing_likely_cause.to_string());

    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;

    let (ai, state) =
        setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-neg-cause").await;
    publish_working_tree_with_issue(&state, &root);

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
                    issue_kind: "syntax_warning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let err = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::InvalidStructuredResponse);
    handle.abort();
}

#[tokio::test]
async fn test_wire_negative_empty_suggestions_when_sufficient_evidence() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let empty_suggestions = AnalysisIssueAdviceResponse {
        schema_version: AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION.to_string(),
        likely_cause: "Some cause".to_string(),
        suggestions: vec![],
        how_to_verify: vec![],
        limitations: vec![],
        insufficient_evidence: false,
        agent_handoff: None,
        agent_handoff_warning: None,
    };
    let wire_payload =
        gemini_text_candidate_json(&serde_json::to_string(&empty_suggestions).unwrap());

    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;

    let (ai, state) = setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-neg-sugg").await;
    publish_working_tree_with_issue(&state, &root);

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
                    issue_kind: "syntax_warning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let err = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::InvalidStructuredResponse);
    handle.abort();
}

#[tokio::test]
async fn test_wire_negative_unknown_evidence_ids() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let bad_cite = AnalysisIssueAdviceResponse {
        schema_version: AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION.to_string(),
        likely_cause: "Parser recovery".to_string(),
        suggestions: vec![IssueFixSuggestion {
            title: "Use import type".to_string(),
            rationale: "Avoids inline import".to_string(),
            suggested_change: None,
            evidence_ids: vec!["e999_invented".to_string()],
        }],
        how_to_verify: vec![],
        limitations: vec![],
        insufficient_evidence: false,
        agent_handoff: None,
        agent_handoff_warning: None,
    };
    let wire_payload = gemini_text_candidate_json(&serde_json::to_string(&bad_cite).unwrap());

    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;

    let (ai, state) = setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-neg-cite").await;
    publish_working_tree_with_issue(&state, &root);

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
                    issue_kind: "syntax_warning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let err = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::InvalidEvidenceCitation);
    handle.abort();
}

#[tokio::test]
async fn test_wire_negative_malformed_json() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(
            200,
            "OK",
            br#"{"candidates": [{"finishReason": "STOP""#.to_vec(),
        ),
    ])
    .await;

    let (ai, state) =
        setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-neg-malformed").await;
    publish_working_tree_with_issue(&state, &root);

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
                    issue_kind: "syntax_warning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let err = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::UpstreamMalformed);
    handle.abort();
}

#[tokio::test]
async fn test_wire_negative_max_tokens_truncation() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let truncated_payload = serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "MAX_TOKENS",
            "content": {
                "parts": [{ "text": "{\"schema_version\":\"1.0\",\"likely_cause\":\"cut off" }]
            }
        }]
    }))
    .unwrap();

    // Automatic budget mode retries once on MAX_TOKENS, so queue two MAX_TOKENS responses.
    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", truncated_payload.clone()),
        MockHttpResponse::json(200, "OK", truncated_payload),
    ])
    .await;

    let (ai, state) =
        setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-neg-trunc").await;
    publish_working_tree_with_issue(&state, &root);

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
                    issue_kind: "syntax_warning".to_string(),
                    line: Some(1),
                    column: Some(17),
                    message: None,
                },
            },
        )
        .await
        .unwrap();

    let err = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::Truncated);
    assert_eq!(captured.lock().unwrap().len(), 3);
    handle.abort();
}

// ---------------------------------------------------------------------------
// 3. Tool loop test for ResolvedChatContext::Multi
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_wire_multi_branch_chat_tool_loop_and_rejections() {
    let (dir, repo, ref_sha, cand_a_sha, cand_b_sha) = setup_git_repo_with_branches();
    let prefs_path = dir.path().join("prefs.json");

    // Round 1: invoke get_comparison_summary, inspect_commit, and read_source_excerpt(side: "target")
    let round1_parts = vec![
        serde_json::json!({
            "functionCall": {
                "name": "get_comparison_summary",
                "args": {}
            }
        }),
        serde_json::json!({
            "functionCall": {
                "name": "inspect_commit",
                "args": { "commit_id": &cand_a_sha[..7] }
            }
        }),
        serde_json::json!({
            "functionCall": {
                "name": "read_source_excerpt",
                "args": {
                    "path": "src/lib.rs",
                    "side": "target",
                    "start_line": 1,
                    "end_line": 10
                }
            }
        }),
    ];

    // Round 2: final RepositoryChatResponse citing e2 (added by read_source_excerpt; e1 is initial context)
    // Note: if initial multi-branch context has N items, read_source_excerpt adds the next sequential e-id.
    // We'll cite "e1" which is guaranteed in initial context, and inspect the Round 2 wire request
    // to verify the functionResponse payloads from all three tools!
    let final_chat = RepositoryChatResponse {
        schema_version: AI_REPO_CHAT_SCHEMA_VERSION.to_string(),
        summary: "Compared reference main against feature-a and feature-b.".to_string(),
        blocks: vec![ChatAnswerBlock {
            kind: ChatBlockKind::Paragraph,
            heading: Some("Multi-Branch Findings".to_string()),
            text: Some(
                "Reference main defines greet() returning 'hello', while feature-a adds alpha.rs."
                    .to_string(),
            ),
            items: vec![],
            claim_type: ClaimType::ObservedImplementation,
            evidence_ids: vec!["e1".to_string()],
        }],
        suggested_paths: vec![],
        limitations: vec![],
    };

    // Rejection rounds (separate preparations reusing cached catalog):
    let reject_search_history = gemini_raw_parts_json(vec![serde_json::json!({
        "functionCall": {
            "name": "search_history",
            "args": { "query": "alpha" }
        }
    })]);
    let reject_short_side = gemini_raw_parts_json(vec![serde_json::json!({
        "functionCall": {
            "name": "read_source_excerpt",
            "args": { "path": "src/lib.rs", "side": "abc" }
        }
    })]);
    let reject_list_changed = gemini_raw_parts_json(vec![serde_json::json!({
        "functionCall": {
            "name": "list_changed_files",
            "args": {}
        }
    })]);

    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", gemini_raw_parts_json(round1_parts)),
        MockHttpResponse::json(
            200,
            "OK",
            gemini_text_candidate_json(&serde_json::to_string(&final_chat).unwrap()),
        ),
        MockHttpResponse::json(200, "OK", reject_search_history),
        MockHttpResponse::json(200, "OK", reject_short_side),
        MockHttpResponse::json(200, "OK", reject_list_changed),
    ])
    .await;

    let (ai, state) = setup_ai_and_state(base_url, repo, prefs_path, "repo-mb-tools").await;

    let multi_ctx = AiContextSelector::MultiBranchComparison {
        reference_commit: ref_sha.clone(),
        candidate_commits: vec![cand_a_sha.clone(), cand_b_sha.clone()],
        semantics: "two_dot".to_string(),
    };

    // Execute positive multi-tool loop
    let prep = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::RepositoryChat {
                context: multi_ctx.clone(),
                question: "Summarize differences across branches.".to_string(),
                attached_paths: vec![],
                context_references: vec![],
                history: vec![],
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
        AiTaskOutput::RepositoryChat(chat) => {
            assert_eq!(
                chat.summary,
                "Compared reference main against feature-a and feature-b."
            );
        }
        other => panic!("expected RepositoryChat, got {other:?}"),
    }

    // Verify tool declarations in Round 1 and tool responses in Round 2 over the wire
    {
        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 3);
        let r1_body: serde_json::Value = serde_json::from_slice(&reqs[1].body).unwrap();
        let decl_names: Vec<&str> = r1_body["tools"][0]["functionDeclarations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|d| d["name"].as_str())
            .collect();
        assert!(decl_names.contains(&"get_comparison_summary"));
        assert!(decl_names.contains(&"inspect_commit"));
        assert!(decl_names.contains(&"read_source_excerpt"));
        assert!(decl_names.contains(&"search_history"));

        let r2_body: serde_json::Value = serde_json::from_slice(&reqs[2].body).unwrap();
        let contents = r2_body["contents"].as_array().unwrap();
        let fn_parts = contents.last().unwrap()["parts"].as_array().unwrap();
        assert_eq!(fn_parts.len(), 3);
        assert_eq!(
            fn_parts[0]["functionResponse"]["name"],
            "get_comparison_summary"
        );
        assert_eq!(
            fn_parts[0]["functionResponse"]["response"]["reference_commit"],
            ref_sha
        );
        assert_eq!(fn_parts[1]["functionResponse"]["name"], "inspect_commit");
        assert_eq!(
            fn_parts[1]["functionResponse"]["response"]["hash"],
            cand_a_sha
        );
        assert_eq!(
            fn_parts[2]["functionResponse"]["name"],
            "read_source_excerpt"
        );
        assert_eq!(
            fn_parts[2]["functionResponse"]["response"]["side"],
            "target"
        );
        assert!(fn_parts[2]["functionResponse"]["response"]["excerpt"]
            .as_str()
            .unwrap()
            .contains("hello"));
    }

    // Rejection 1: search_history in ResolvedChatContext::Multi
    let prep_rej1 = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::RepositoryChat {
                context: multi_ctx.clone(),
                question: "Search history".to_string(),
                attached_paths: vec![],
                context_references: vec![],
                history: vec![],
            },
        )
        .await
        .unwrap();
    let err1 = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep_rej1.preparation_id,
            &prep_rej1.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err1.code, AiErrorCode::ContextUnavailable);

    // Rejection 2: read_source_excerpt with side < 4 hex chars
    let prep_rej2 = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::RepositoryChat {
                context: multi_ctx.clone(),
                question: "Read short side".to_string(),
                attached_paths: vec![],
                context_references: vec![],
                history: vec![],
            },
        )
        .await
        .unwrap();
    let err2 = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep_rej2.preparation_id,
            &prep_rej2.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err2.code, AiErrorCode::ContextUnavailable);

    // Rejection 3: list_changed_files in ResolvedChatContext::Multi
    let prep_rej3 = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::RepositoryChat {
                context: multi_ctx,
                question: "List changed files".to_string(),
                attached_paths: vec![],
                context_references: vec![],
                history: vec![],
            },
        )
        .await
        .unwrap();
    let err3 = ai
        .execute_preparation(
            &state,
            "client-1",
            &prep_rej3.preparation_id,
            &prep_rej3.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err3.code, AiErrorCode::ContextUnavailable);

    handle.abort();
}

// ---------------------------------------------------------------------------
// 4. RepositoryChat respects saved Preferred model selection
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_wire_repository_chat_respects_saved_preferred_model() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let chat_resp = RepositoryChatResponse {
        schema_version: AI_REPO_CHAT_SCHEMA_VERSION.to_string(),
        summary: "Answered using preferred model.".to_string(),
        blocks: vec![ChatAnswerBlock {
            kind: ChatBlockKind::Paragraph,
            heading: None,
            text: Some("src/typed.ts exports X and ok.".to_string()),
            items: vec![],
            claim_type: ClaimType::ObservedImplementation,
            evidence_ids: vec!["e1".to_string()],
        }],
        suggested_paths: vec![],
        limitations: vec![],
    };
    let wire_payload = gemini_text_candidate_json(&serde_json::to_string(&chat_resp).unwrap());

    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", wire_payload),
    ])
    .await;

    let (ai, state) =
        setup_ai_and_state(base_url, root.clone(), prefs_path, "repo-pref-model").await;
    ai.update_settings_full(
        None,
        None,
        Some(ModelSelection::Preferred {
            model_id: "gemini-3.5-flash-lite".to_string(),
        }),
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap();
    publish_working_tree_with_issue(&state, &root);

    let prep = ai
        .prepare_task(
            &state,
            "client-1",
            AiPrepareTaskRequest::RepositoryChat {
                context: AiContextSelector::WorkingTree {
                    published_revision: 1,
                },
                question: "Which model is used?".to_string(),
                attached_paths: vec![],
                context_references: vec![],
                history: vec![],
            },
        )
        .await
        .unwrap();
    assert_eq!(prep.model_id, "gemini-3.5-flash-lite");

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
    assert_eq!(res.provenance.model_id, "gemini-3.5-flash-lite");

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert!(
        reqs[1]
            .target
            .ends_with("/models/gemini-3.5-flash-lite:generateContent"),
        "expected wire request to target preferred model gemini-3.5-flash-lite, got {}",
        reqs[1].target
    );
    handle.abort();
}

/// Test-only HTTP server for Campaign 35 Analysis Issue Advice & Symbol UI browser verification.
#[tokio::test]
#[ignore = "interactive browser fixture; run with --ignored --nocapture and PREBASE_AI_BROWSER_PORT"]
async fn campaign35_ai_browser_fixture_server() {
    let (dir, root) = setup_issue_repo();
    let prefs_path = dir.path().join("prefs.json");

    let advice_json = serde_json::to_string(&AnalysisIssueAdviceResponse {
        schema_version: AI_ANALYSIS_ISSUE_ADVICE_SCHEMA_VERSION.to_string(),
        likely_cause: "src/typed.ts imports ./other, which is absent from the indexed repository."
            .to_string(),
        suggestions: vec![IssueFixSuggestion {
            title: "Create or fix the ./other import path".to_string(),
            rationale: "Verify whether ./other was moved or renamed and update the relative specifier in src/typed.ts."
                .to_string(),
            suggested_change: Some("import type { Foo } from './existing';".to_string()),
            evidence_ids: vec!["e1".to_string()],
        }],
        how_to_verify: vec!["Re-run prebase analyze on src/typed.ts".to_string()],
        limitations: vec![],
        insufficient_evidence: false,
        agent_handoff: Some(prebase_server::ai::types::AgentHandoffPlan {
            mode: prebase_server::ai::types::AgentHandoffMode::InvestigateFirst,
            objective: "Investigate missing ./other module import in src/typed.ts".to_string(),
            investigation_steps: vec![
                "Check whether ./other exists or was renamed in src/.".to_string(),
            ],
            conditional_fix_steps: vec![
                "Update the relative specifier in src/typed.ts only if ./other was moved."
                    .to_string(),
            ],
            verification_steps: vec!["Run project typecheck and prebase analyze.".to_string()],
            acceptance_criteria: vec![
                "Typecheck passes with zero unresolved internal target warnings.".to_string(),
            ],
            uncertainties: vec!["Whether ./other is generated by a build step.".to_string()],
            evidence_ids: vec!["e1".to_string()],
        }),
        agent_handoff_warning: None,
    })
    .unwrap();

    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        default_models_catalog_response(),
        MockHttpResponse::json(200, "OK", gemini_text_candidate_json(&advice_json)),
    ])
    .await;

    let port: u16 = std::env::var("PREBASE_AI_BROWSER_PORT")
        .unwrap_or_else(|_| "18765".into())
        .parse()
        .unwrap();
    let (ai, state) = setup_ai_and_state_with_port(
        base_url,
        root.clone(),
        prefs_path,
        "repo-c35-browser",
        Some("test-bootstrap".to_string()),
        port,
    )
    .await;
    publish_working_tree_with_issue(&state, &root);

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap();
    println!("CAMPAIGN35_AI_BROWSER_READY http://127.0.0.1:{port}/?bootstrap=test-bootstrap");
    axum::serve(listener, prebase_server::server::create_router(state))
        .with_graceful_shutdown(async {
            tokio::time::sleep(std::time::Duration::from_secs(120)).await;
        })
        .await
        .unwrap();
    let _ = ai;
    handle.abort();
}
