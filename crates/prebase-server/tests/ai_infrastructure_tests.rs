use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use prebase_core::index::GraphIndex;
use prebase_core::model::{
    AnalysisCoverage, FileKind, FileNode, GraphSnapshot, NodeAnalysisStatus,
};
use prebase_server::ai::context::prepare_diagnostic_bundle;
use prebase_server::ai::credentials::{
    AiPreferencesStore, CredentialStore, CredentialStoreError, InMemoryTestCredentialStore,
    SecretString,
};
use prebase_server::ai::gemini::{
    validate_model_id, BoxFuture, GeminiGenerateInput, GeminiGenerationOutput, GeminiTransport,
    ModelCatalogPageResult, ReqwestGeminiTransport, MAX_SUCCESS_RESPONSE_BYTES,
};
use prebase_server::ai::{
    AiContextSelector, AiError, AiErrorCode, AiPreferences, AiService, AiUsageMetadata,
    ConnectionStatus, CredentialPersistenceMode, CredentialSourceKind, CredentialState,
    DiagnosticMode, DiagnosticResponse, DiagnosticStatus, ModelMetadata, PreparedRequestPreview,
    AI_TASK_SCHEMA_VERSION,
};
use prebase_server::{create_router, AppState};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tower::ServiceExt;

const CANARY_KEY: &str = "AIzaFakeCanaryKey0123456789abcdefgh";
const CANARY_KEY_2: &str = "AIzaFakeCanaryKeySecond9876543210zyx";
const TEST_SESSION_TOKEN: &str = "test-session-token-ai-infra";
const TEST_PORT: u16 = 8080;

// ---------------------------------------------------------------------------
// Local loopback HTTP mock server for ReqwestGeminiTransport tests
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct CapturedHttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    #[allow(dead_code)]
    body: Vec<u8>,
}

#[derive(Debug, Clone)]
struct MockHttpResponse {
    status_line: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    override_content_length: Option<usize>,
}

impl MockHttpResponse {
    fn json(status: u16, reason: &str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status_line: format!("HTTP/1.1 {status} {reason}"),
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: body.into(),
            override_content_length: None,
        }
    }

    fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    fn to_wire_bytes(&self) -> Vec<u8> {
        let mut raw = format!("{}\r\n", self.status_line);
        for (k, v) in &self.headers {
            raw.push_str(&format!("{k}: {v}\r\n"));
        }
        let content_len = self.override_content_length.unwrap_or(self.body.len());
        raw.push_str(&format!("Content-Length: {content_len}\r\n"));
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

fn sample_generate_input(mode: DiagnosticMode, allowed_ids: &[&str]) -> GeminiGenerateInput {
    GeminiGenerateInput {
        model_id: "gemini-2.5-flash".to_string(),
        mode,
        items: vec![],
        max_output_tokens: 512,
        estimated_input_tokens: 400,
        allowed_evidence_ids: allowed_ids.iter().map(|s| s.to_string()).collect(),
    }
}

// ---------------------------------------------------------------------------
// Fake GeminiTransport for AiService & HTTP router tests
// ---------------------------------------------------------------------------

struct FakeGeminiTransport {
    list_calls: AtomicUsize,
    generate_calls: AtomicUsize,
    models: Mutex<Vec<ModelMetadata>>,
    next_generate: Mutex<Option<Result<GeminiGenerationOutput, AiError>>>,
    block_started: Option<Arc<Notify>>,
    block_release: Option<Arc<Notify>>,
}

impl FakeGeminiTransport {
    fn new() -> Self {
        Self {
            list_calls: AtomicUsize::new(0),
            generate_calls: AtomicUsize::new(0),
            models: Mutex::new(vec![ModelMetadata {
                id: "gemini-2.5-flash".to_string(),
                display_name: "Gemini 2.5 Flash".to_string(),
                version: Some("001".to_string()),
                description: None,
                input_token_limit: Some(1_000_000),
                output_token_limit: Some(8192),
                supported_generation_methods: vec!["generateContent".to_string()],
                structured_output_supported: true,
                is_recommended: true,
                is_preview: false,
            }]),
            next_generate: Mutex::new(None),
            block_started: None,
            block_release: None,
        }
    }

    fn with_blocking(block_started: Arc<Notify>, block_release: Arc<Notify>) -> Self {
        let mut s = Self::new();
        s.block_started = Some(block_started);
        s.block_release = Some(block_release);
        s
    }

    fn generate_call_count(&self) -> usize {
        self.generate_calls.load(Ordering::SeqCst)
    }
}

impl GeminiTransport for FakeGeminiTransport {
    fn list_models<'a>(
        &'a self,
        _api_key: &'a SecretString,
    ) -> BoxFuture<'a, Result<ModelCatalogPageResult, AiError>> {
        Box::pin(async move {
            self.list_calls.fetch_add(1, Ordering::SeqCst);
            Ok(ModelCatalogPageResult {
                models: self.models.lock().unwrap().clone(),
                partial: false,
            })
        })
    }

    fn generate_diagnostic<'a>(
        &'a self,
        _api_key: &'a SecretString,
        input: &'a GeminiGenerateInput,
    ) -> BoxFuture<'a, Result<GeminiGenerationOutput, AiError>> {
        Box::pin(async move {
            self.generate_calls.fetch_add(1, Ordering::SeqCst);
            if let (Some(started), Some(release)) = (&self.block_started, &self.block_release) {
                started.notify_waiters();
                release.notified().await;
            }
            if let Some(res) = self.next_generate.lock().unwrap().take() {
                return res;
            }
            let (status, evidence_ids) = match input.mode {
                DiagnosticMode::Synthetic => (DiagnosticStatus::SyntheticOk, vec![]),
                DiagnosticMode::Evidence | DiagnosticMode::MetadataOnly => {
                    let mut ids: Vec<String> = input.allowed_evidence_ids.iter().cloned().collect();
                    ids.sort();
                    if let Some(first) = ids.into_iter().next() {
                        (DiagnosticStatus::SufficientEvidence, vec![first])
                    } else {
                        (DiagnosticStatus::InsufficientEvidence, vec![])
                    }
                }
            };
            Ok(GeminiGenerationOutput {
                diagnostic: DiagnosticResponse {
                    schema_version: AI_TASK_SCHEMA_VERSION.to_string(),
                    status,
                    brief_observation: "Observed deterministic test evidence.".to_string(),
                    evidence_ids,
                    limitations: vec!["Synthetic test transport.".to_string()],
                },
                model_version: Some("001".to_string()),
                usage: AiUsageMetadata {
                    prompt_token_count: Some(120),
                    candidates_token_count: Some(40),
                    cached_content_token_count: None,
                    thoughts_token_count: None,
                    total_token_count: Some(160),
                    estimated_input_tokens: input.estimated_input_tokens,
                },
            })
        })
    }
}

// ---------------------------------------------------------------------------
// Git & AppState helpers
// ---------------------------------------------------------------------------

fn git_cmd(dir: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .args(args);
    let output = cmd.output().expect("failed to execute git command");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}

fn commit_all(dir: &Path, msg: &str) -> String {
    git_cmd(dir, &["add", "-A"]);
    git_cmd(dir, &["commit", "-m", msg]);
    git_cmd(dir, &["rev-parse", "HEAD"]).trim().to_string()
}

fn build_test_ai_service(
    prefs_path: Option<PathBuf>,
    transport: Arc<dyn GeminiTransport>,
) -> (Arc<AiService>, Arc<InMemoryTestCredentialStore>) {
    let cred_store = Arc::new(InMemoryTestCredentialStore::new());
    let prefs_store = AiPreferencesStore::with_path(prefs_path);
    let service = Arc::new(AiService::new(cred_store.clone(), transport, prefs_store));
    (service, cred_store)
}

fn build_app_state(root: &Path, ai: Arc<AiService>) -> Arc<AppState> {
    Arc::new(
        AppState::new(
            root.to_path_buf(),
            "ai-test-repo".into(),
            "repo-ai-test".into(),
            TEST_SESSION_TOKEN.into(),
            None,
            TEST_PORT,
            false,
        )
        .with_ai_service(ai),
    )
}

async fn setup_enabled_service(service: &AiService, persistence: CredentialPersistenceMode) {
    service
        .set_credential(CANARY_KEY.to_string(), persistence)
        .await
        .unwrap();
    service
        .update_settings(Some(true), None, None, None, None, None)
        .unwrap();
    service.test_connection_and_refresh_models().await.unwrap();
}

// ===========================================================================
// 1. Gemini HTTP transport & validation
// ===========================================================================

#[tokio::test]
async fn test_gemini_transport_header_auth_and_pagination() {
    let page1 = serde_json::json!({
        "models": [
            {
                "name": "models/gemini-2.5-flash",
                "displayName": "Gemini 2.5 Flash",
                "version": "001",
                "supportedGenerationMethods": ["generateContent"]
            },
            {
                "name": "models/text-embedding-004",
                "displayName": "Embedding",
                "supportedGenerationMethods": ["embedContent"]
            }
        ],
        "nextPageToken": "page_tok_2"
    });
    let page2 = serde_json::json!({
        "models": [
            {
                "name": "models/gemini-2.5-pro",
                "displayName": "Gemini 2.5 Pro",
                "version": "002",
                "supportedGenerationMethods": ["generateContent"]
            }
        ]
    });

    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        MockHttpResponse::json(200, "OK", serde_json::to_vec(&page1).unwrap()),
        MockHttpResponse::json(200, "OK", serde_json::to_vec(&page2).unwrap()),
    ])
    .await;

    let transport = ReqwestGeminiTransport::with_base_url(base_url).unwrap();
    let key = SecretString::new(CANARY_KEY.to_string()).unwrap();
    let catalog = transport.list_models(&key).await.unwrap();
    handle.abort();

    assert!(!catalog.partial);
    assert_eq!(catalog.models.len(), 2);
    assert_eq!(catalog.models[0].id, "gemini-2.5-flash");
    assert!(catalog.models[0].is_recommended);
    assert!(catalog.models[0].structured_output_supported);
    assert_eq!(catalog.models[1].id, "gemini-2.5-pro");

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].method, "GET");
    assert_eq!(reqs[0].target, "/models?pageSize=50");
    assert_eq!(reqs[1].target, "/models?pageSize=50&pageToken=page_tok_2");
    for req in reqs.iter() {
        assert_eq!(
            req.headers.get("x-goog-api-key").map(String::as_str),
            Some(CANARY_KEY)
        );
        assert!(!req.target.contains("key="));
        assert!(!req.target.contains(CANARY_KEY));
    }
}

#[tokio::test]
async fn test_gemini_transport_duplicate_page_token_and_max_pages_cap() {
    // Subcase A: duplicate pageToken stops immediately and marks partial=true
    let dup1 = serde_json::json!({
        "models": [{ "name": "models/gemini-2.5-flash", "supportedGenerationMethods": ["generateContent"] }],
        "nextPageToken": "dup-token"
    });
    let dup2 = serde_json::json!({
        "models": [{ "name": "models/gemini-2.5-pro", "supportedGenerationMethods": ["generateContent"] }],
        "nextPageToken": "dup-token"
    });
    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        MockHttpResponse::json(200, "OK", serde_json::to_vec(&dup1).unwrap()),
        MockHttpResponse::json(200, "OK", serde_json::to_vec(&dup2).unwrap()),
    ])
    .await;

    let transport = ReqwestGeminiTransport::with_base_url(base_url).unwrap();
    let key = SecretString::new(CANARY_KEY.to_string()).unwrap();
    let res = transport.list_models(&key).await.unwrap();
    handle.abort();

    assert!(res.partial, "duplicate pageToken must mark catalog partial");
    assert_eq!(captured.lock().unwrap().len(), 2);

    // Subcase B: MAX_MODEL_PAGES (5) cap with distinct tokens
    let pages: Vec<MockHttpResponse> = (1..=6)
        .map(|i| {
            let body = serde_json::json!({
                "models": [{ "name": format!("models/gemini-2.5-flash-{i}"), "supportedGenerationMethods": ["generateContent"] }],
                "nextPageToken": format!("tok-{i}")
            });
            MockHttpResponse::json(200, "OK", serde_json::to_vec(&body).unwrap())
        })
        .collect();
    let (base_url, captured, handle) = spawn_mock_gemini_server(pages).await;
    let transport = ReqwestGeminiTransport::with_base_url(base_url).unwrap();
    let res = transport.list_models(&key).await.unwrap();
    handle.abort();

    assert!(res.partial, "hitting MAX_MODEL_PAGES must mark partial");
    assert_eq!(captured.lock().unwrap().len(), 5);
}

#[tokio::test]
async fn test_gemini_transport_http_errors_and_canary_redaction() {
    let leaky_body = format!(r#"{{"error":{{"message":"Bad key {CANARY_KEY}"}}}}"#);
    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        MockHttpResponse::json(401, "Unauthorized", leaky_body.as_bytes().to_vec()),
        MockHttpResponse::json(403, "Forbidden", leaky_body.as_bytes().to_vec()),
        MockHttpResponse::json(429, "Too Many Requests", leaky_body.as_bytes().to_vec())
            .with_header("Retry-After", "42"),
        MockHttpResponse::json(503, "Service Unavailable", leaky_body.as_bytes().to_vec()),
    ])
    .await;

    let transport = ReqwestGeminiTransport::with_base_url(base_url).unwrap();
    let key = SecretString::new(CANARY_KEY.to_string()).unwrap();
    let input = sample_generate_input(DiagnosticMode::Synthetic, &[]);

    let e401 = transport
        .generate_diagnostic(&key, &input)
        .await
        .unwrap_err();
    assert_eq!(e401.code, AiErrorCode::InvalidKey);
    assert!(!e401.retryable);
    assert!(!serde_json::to_string(&e401).unwrap().contains(CANARY_KEY));

    let e403 = transport
        .generate_diagnostic(&key, &input)
        .await
        .unwrap_err();
    assert_eq!(e403.code, AiErrorCode::PermissionDenied);
    assert!(!e403.retryable);
    assert!(!serde_json::to_string(&e403).unwrap().contains(CANARY_KEY));

    let e429 = transport
        .generate_diagnostic(&key, &input)
        .await
        .unwrap_err();
    assert_eq!(e429.code, AiErrorCode::RateLimited);
    assert!(e429.retryable);
    assert_eq!(e429.retry_after_secs, Some(42));
    assert!(!serde_json::to_string(&e429).unwrap().contains(CANARY_KEY));

    let e503 = transport
        .generate_diagnostic(&key, &input)
        .await
        .unwrap_err();
    assert_eq!(e503.code, AiErrorCode::UpstreamUnavailable);
    assert!(e503.retryable);
    assert!(!serde_json::to_string(&e503).unwrap().contains(CANARY_KEY));

    handle.abort();
}

#[tokio::test]
async fn test_gemini_transport_redirect_rejection() {
    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![
        MockHttpResponse::json(302, "Found", b"".to_vec())
            .with_header("Location", "http://127.0.0.1:9/evil"),
        MockHttpResponse::json(302, "Found", b"".to_vec())
            .with_header("Location", "http://127.0.0.1:9/evil"),
    ])
    .await;

    let transport = ReqwestGeminiTransport::with_base_url(base_url).unwrap();
    let key = SecretString::new(CANARY_KEY.to_string()).unwrap();

    let err_models = transport.list_models(&key).await.unwrap_err();
    assert_eq!(err_models.code, AiErrorCode::NetworkError);

    let err_gen = transport
        .generate_diagnostic(&key, &sample_generate_input(DiagnosticMode::Synthetic, &[]))
        .await
        .unwrap_err();
    assert_eq!(err_gen.code, AiErrorCode::NetworkError);

    handle.abort();
    assert_eq!(captured.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn test_gemini_transport_hostile_model_id_rejection() {
    let (base_url, captured, handle) = spawn_mock_gemini_server(vec![]).await;
    let transport = ReqwestGeminiTransport::with_base_url(base_url).unwrap();
    let key = SecretString::new(CANARY_KEY.to_string()).unwrap();

    for hostile in [
        "",
        "../evil",
        "gemini-2.5-flash?key=leak",
        "models/gemini-2.5-flash",
        "gemini..flash",
        "gemini flash",
    ] {
        assert_eq!(
            validate_model_id(hostile).unwrap_err().code,
            AiErrorCode::ModelIncompatible,
            "hostile model id {hostile:?} should be rejected"
        );
        let mut input = sample_generate_input(DiagnosticMode::Synthetic, &[]);
        input.model_id = hostile.to_string();
        let err = transport
            .generate_diagnostic(&key, &input)
            .await
            .unwrap_err();
        assert_eq!(err.code, AiErrorCode::ModelIncompatible);
    }

    handle.abort();
    assert_eq!(
        captured.lock().unwrap().len(),
        0,
        "hostile model IDs must be rejected before any HTTP call"
    );
}

#[tokio::test]
async fn test_gemini_transport_malformed_truncation_safety_citations_function_call_and_size_cap() {
    let malformed_json = b"{not valid json".to_vec();
    let non_json = MockHttpResponse {
        status_line: "HTTP/1.1 200 OK".to_string(),
        headers: vec![("Content-Type".into(), "text/html".into())],
        body: b"<html>captive portal</html>".to_vec(),
        override_content_length: None,
    };
    let max_tokens = serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "MAX_TOKENS",
            "content": { "parts": [{ "text": "{}" }] }
        }]
    }))
    .unwrap();
    let safety_finish = serde_json::to_vec(&serde_json::json!({
        "candidates": [{ "finishReason": "SAFETY" }]
    }))
    .unwrap();
    let safety_prompt = serde_json::to_vec(&serde_json::json!({
        "promptFeedback": { "blockReason": "SAFETY" },
        "candidates": []
    }))
    .unwrap();
    let func_call = serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {
                "parts": [{ "functionCall": { "name": "shell", "args": {} } }]
            }
        }]
    }))
    .unwrap();
    let invented_id = serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {
                "parts": [{
                    "text": serde_json::json!({
                        "schema_version": AI_TASK_SCHEMA_VERSION,
                        "status": "sufficient_evidence",
                        "brief_observation": "Looks good.",
                        "evidence_ids": ["e999"],
                        "limitations": []
                    }).to_string()
                }]
            }
        }]
    }))
    .unwrap();
    let duplicate_id = serde_json::to_vec(&serde_json::json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {
                "parts": [{
                    "text": serde_json::json!({
                        "schema_version": AI_TASK_SCHEMA_VERSION,
                        "status": "sufficient_evidence",
                        "brief_observation": "Looks good.",
                        "evidence_ids": ["e1", "e1"],
                        "limitations": []
                    }).to_string()
                }]
            }
        }]
    }))
    .unwrap();
    let oversized_header = MockHttpResponse {
        status_line: "HTTP/1.1 200 OK".to_string(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: b"{}".to_vec(),
        override_content_length: Some(MAX_SUCCESS_RESPONSE_BYTES + 1),
    };

    let (base_url, _captured, handle) = spawn_mock_gemini_server(vec![
        MockHttpResponse::json(200, "OK", malformed_json),
        non_json,
        MockHttpResponse::json(200, "OK", max_tokens),
        MockHttpResponse::json(200, "OK", safety_finish),
        MockHttpResponse::json(200, "OK", safety_prompt),
        MockHttpResponse::json(200, "OK", func_call),
        MockHttpResponse::json(200, "OK", invented_id),
        MockHttpResponse::json(200, "OK", duplicate_id),
        oversized_header,
    ])
    .await;

    let transport = ReqwestGeminiTransport::with_base_url(base_url).unwrap();
    let key = SecretString::new(CANARY_KEY.to_string()).unwrap();
    let synth_input = sample_generate_input(DiagnosticMode::Synthetic, &[]);
    let ev_input = sample_generate_input(DiagnosticMode::Evidence, &["e1", "e2"]);

    assert_eq!(
        transport
            .generate_diagnostic(&key, &synth_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::UpstreamMalformed
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &synth_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::UpstreamMalformed
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &synth_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::Truncated
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &synth_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::BlockedSafety
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &synth_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::BlockedSafety
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &synth_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::InvalidStructuredResponse
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &ev_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::InvalidEvidenceCitation
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &ev_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::InvalidEvidenceCitation
    );
    assert_eq!(
        transport
            .generate_diagnostic(&key, &synth_input)
            .await
            .unwrap_err()
            .code,
        AiErrorCode::UpstreamMalformed
    );

    handle.abort();
}

// ===========================================================================
// 2. Credentials & preferences
// ===========================================================================

#[tokio::test]
async fn test_credentials_native_vs_session_vs_unavailable_store() {
    let dir = tempdir().unwrap();
    let prefs_path = dir.path().join("ai_settings.json");
    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, cred_store) = build_test_ai_service(Some(prefs_path.clone()), transport);

    // 1. Native store
    let resp = service
        .set_credential(CANARY_KEY.to_string(), CredentialPersistenceMode::Native)
        .await
        .unwrap();
    assert_eq!(resp.credential_state, CredentialState::Stored);
    assert_eq!(resp.credential_source, CredentialSourceKind::NativeVault);
    assert_eq!(cred_store.get_key().unwrap().expose(), CANARY_KEY);
    let prefs_disk = fs::read_to_string(&prefs_path).unwrap();
    assert!(prefs_disk.contains("\"has_stored_credential_hint\": true"));
    assert!(!prefs_disk.contains(CANARY_KEY));

    // 2. Session-only mode (does not overwrite vault with session key, keeps key in memory only)
    let resp = service
        .set_credential(CANARY_KEY_2.to_string(), CredentialPersistenceMode::Session)
        .await
        .unwrap();
    assert_eq!(resp.credential_state, CredentialState::SessionOnly);
    assert_eq!(resp.credential_source, CredentialSourceKind::SessionOnly);

    // 3. Vault locked/unavailable on set_credential -> UnavailableOrLocked, no plaintext fallback
    let (locked_service, locked_store) = build_test_ai_service(
        Some(dir.path().join("locked_settings.json")),
        Arc::new(FakeGeminiTransport::new()),
    );
    *locked_store.fail_set.lock().unwrap() = Some(CredentialStoreError::UnavailableOrLocked(
        "Keychain locked".into(),
    ));

    let err = locked_service
        .set_credential(CANARY_KEY.to_string(), CredentialPersistenceMode::Native)
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::CredentialStoreUnavailable);
    assert_eq!(
        locked_service.get_settings().credential_state,
        CredentialState::UnavailableOrLocked
    );
    assert!(!dir.path().join("locked_settings.json").exists());

    // 4. Vault locked/unavailable on get_key during test_connection
    let (get_fail_service, get_fail_store) = build_test_ai_service(
        Some(dir.path().join("get_fail.json")),
        Arc::new(FakeGeminiTransport::new()),
    );
    get_fail_service
        .set_credential(CANARY_KEY.to_string(), CredentialPersistenceMode::Native)
        .await
        .unwrap();
    *get_fail_store.fail_get.lock().unwrap() = Some(CredentialStoreError::UnavailableOrLocked(
        "Vault locked".into(),
    ));

    let err = get_fail_service
        .test_connection_and_refresh_models()
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::CredentialStoreUnavailable);
    assert_eq!(
        get_fail_service.get_settings().credential_state,
        CredentialState::UnavailableOrLocked
    );
}

#[tokio::test]
async fn test_credential_replacement_and_deletion_invalidates_preparations_and_cache() {
    let dir = tempdir().unwrap();
    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, cred_store) =
        build_test_ai_service(Some(dir.path().join("ai_settings.json")), transport);
    let state = build_app_state(dir.path(), service.clone());

    setup_enabled_service(&service, CredentialPersistenceMode::Native).await;
    let gen1 = service.get_settings().config_generation;

    // Prepare + execute to populate cache
    let prep1 = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();
    service
        .execute_preparation(
            &state,
            "tab-1",
            &prep1.preparation_id,
            &prep1.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(service.get_settings().cache_stats.entry_count, 1);

    // Prepare a second preview before rotating key
    let stale_prep = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();

    // Replace key -> clears cache, preparations, models, resets connection_status, bumps generation
    let after_replace = service
        .set_credential(CANARY_KEY_2.to_string(), CredentialPersistenceMode::Native)
        .await
        .unwrap();
    assert!(after_replace.config_generation > gen1);
    assert_eq!(after_replace.cache_stats.entry_count, 0);
    assert!(after_replace.models.is_empty());
    assert_eq!(after_replace.connection_status, ConnectionStatus::Untested);

    let err = service
        .execute_preparation(
            &state,
            "tab-1",
            &stale_prep.preparation_id,
            &stale_prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::InvalidPreparation);

    // Re-verify, prepare/execute again, then delete credential
    service.test_connection_and_refresh_models().await.unwrap();
    let prep2 = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();
    service
        .execute_preparation(
            &state,
            "tab-1",
            &prep2.preparation_id,
            &prep2.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(service.get_settings().cache_stats.entry_count, 1);

    let after_del = service.delete_credential().await.unwrap();
    assert_eq!(after_del.credential_state, CredentialState::Unconfigured);
    assert_eq!(after_del.credential_source, CredentialSourceKind::None);
    assert_eq!(after_del.cache_stats.entry_count, 0);
    assert_eq!(
        cred_store.get_key().err(),
        Some(CredentialStoreError::NotFound)
    );
}

#[cfg(unix)]
#[test]
fn test_preferences_symlink_and_corrupt_rejection() {
    use std::os::unix::fs::symlink;

    let dir = tempdir().unwrap();

    // 1. Symlinked file
    let target_file = dir.path().join("real.json");
    fs::write(&target_file, r#"{"schema_version":1,"enabled":true}"#).unwrap();
    let symlink_file = dir.path().join("ai_settings.json");
    symlink(&target_file, &symlink_file).unwrap();

    let store = AiPreferencesStore::with_path(Some(symlink_file));
    let (loaded, warn) = store.load();
    assert!(!loaded.enabled);
    assert!(warn.is_some());
    assert!(store.save(&AiPreferences::default()).is_err());

    // 2. Symlinked parent directory
    let real_dir = dir.path().join("real_dir");
    fs::create_dir_all(&real_dir).unwrap();
    let symlink_dir = dir.path().join("link_dir");
    symlink(&real_dir, &symlink_dir).unwrap();
    let store_in_link_dir =
        AiPreferencesStore::with_path(Some(symlink_dir.join("ai_settings.json")));
    assert!(store_in_link_dir.save(&AiPreferences::default()).is_err());

    // 3. Corrupt JSON -> disabled defaults + warning
    let corrupt_file = dir.path().join("corrupt.json");
    fs::write(&corrupt_file, b"{corrupt json!!!").unwrap();
    let corrupt_store = AiPreferencesStore::with_path(Some(corrupt_file));
    let (loaded, warn) = corrupt_store.load();
    assert!(!loaded.enabled);
    assert!(warn.is_some());
}

#[tokio::test]
async fn test_canary_absence_in_settings_errors_and_cache() {
    let dir = tempdir().unwrap();
    let prefs_path = dir.path().join("ai_settings.json");
    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, _) = build_test_ai_service(Some(prefs_path.clone()), transport);
    let state = build_app_state(dir.path(), service.clone());

    setup_enabled_service(&service, CredentialPersistenceMode::Session).await;

    let settings_json = serde_json::to_string(&service.get_settings()).unwrap();
    assert!(!settings_json.contains(CANARY_KEY));

    let prep = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();
    let prep_json = serde_json::to_string(&prep).unwrap();
    assert!(!prep_json.contains(CANARY_KEY));

    let res = service
        .execute_preparation(
            &state,
            "tab-1",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();
    let res_json = serde_json::to_string(&res).unwrap();
    assert!(!res_json.contains(CANARY_KEY));

    if prefs_path.exists() {
        let disk = fs::read_to_string(&prefs_path).unwrap();
        assert!(!disk.contains(CANARY_KEY));
    }
}

// ===========================================================================
// 3. Revision-bound evidence & consent
// ===========================================================================

#[tokio::test]
async fn test_committed_revision_isolation_zero_branch_a_or_dirty_leak() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    git_cmd(root, &["init", "-b", "branch-a"]);
    git_cmd(root, &["config", "user.name", "PreBase Test"]);
    git_cmd(root, &["config", "user.email", "test@prebase.dev"]);

    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"app","version":"1.0.0"}"#,
    )
    .unwrap();
    fs::write(root.join("src/only-a.ts"), "export const onlyA = 'A';\n").unwrap();
    fs::write(
        root.join("src/common.ts"),
        "// BRANCH_A_MARKER\nimport { onlyA } from './only-a';\nexport const v = onlyA;\n",
    )
    .unwrap();
    let _branch_a_commit = commit_all(root, "branch A");

    git_cmd(root, &["checkout", "-b", "branch-b"]);
    fs::remove_file(root.join("src/only-a.ts")).unwrap();
    fs::write(root.join("src/only-b.ts"), "export const onlyB = 'B';\n").unwrap();
    fs::write(
        root.join("src/common.ts"),
        "// BRANCH_B_MARKER\nimport { onlyB } from './only-b';\nexport const v = onlyB;\n",
    )
    .unwrap();
    let branch_b_commit = commit_all(root, "branch B");

    // Checkout branch-a and make working tree dirty
    git_cmd(root, &["checkout", "branch-a"]);
    fs::write(
        root.join("src/common.ts"),
        "// DIRTY_WORKING_TREE_MARKER\nexport const dirty = true;\n",
    )
    .unwrap();
    fs::write(
        root.join("src/dirty-only.ts"),
        "export const dirtyOnly = 1;\n",
    )
    .unwrap();

    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, _) = build_test_ai_service(None, transport);
    let state = build_app_state(root, service.clone());
    setup_enabled_service(&service, CredentialPersistenceMode::Session).await;

    let preview = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Committed {
                commit_id: branch_b_commit,
            },
            Some("src/common.ts".to_string()),
            DiagnosticMode::Evidence,
        )
        .await
        .unwrap();

    let combined = serde_json::to_string(&preview.items).unwrap();
    assert!(
        combined.contains("BRANCH_B_MARKER"),
        "expected BRANCH_B_MARKER in preview items: {combined}"
    );
    assert!(
        combined.contains("src/only-b.ts"),
        "expected src/only-b.ts dependency in preview items: {combined}"
    );
    assert!(!combined.contains("BRANCH_A_MARKER"));
    assert!(!combined.contains("DIRTY_WORKING_TREE_MARKER"));
    assert!(!combined.contains("only-a.ts"));
    assert!(!combined.contains("dirty-only.ts"));
}

#[tokio::test]
async fn test_working_tree_file_edit_between_prepare_and_execute_returns_context_stale() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("src")).unwrap();
    let common_path = root.join("src/common.ts");
    let initial = "export const version = 1;\n";
    fs::write(&common_path, initial).unwrap();

    let snap = GraphSnapshot {
        schema_version: "1.0.0".into(),
        revision: 1,
        repository_id: "repo-ai-test".into(),
        nodes: vec![FileNode {
            id: "src/common.ts".into(),
            relative_path: "src/common.ts".into(),
            filename: "common.ts".into(),
            language: "typescript".into(),
            size_bytes: initial.len() as u64,
            file_kind: FileKind::Source,
            analysis_status: NodeAnalysisStatus::Analyzed,
            direct_dependency_count: 0,
            direct_dependent_count: 0,
        }],
        edges: vec![],
        coverage: AnalysisCoverage::default(),
        issues: vec![],
        insights: None,
    };
    let index = GraphIndex::build(&snap);

    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, _) = build_test_ai_service(None, transport.clone());
    let state = build_app_state(root, service.clone());
    state.publish_network(snap, index, vec![], None).unwrap();
    setup_enabled_service(&service, CredentialPersistenceMode::Session).await;

    let preview = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::WorkingTree {
                published_revision: 1,
            },
            Some("src/common.ts".to_string()),
            DiagnosticMode::Evidence,
        )
        .await
        .unwrap();

    // Mutate file on disk after prepare
    fs::write(&common_path, "export const version = 2;\n").unwrap();

    let err = service
        .execute_preparation(
            &state,
            "tab-1",
            &preview.preparation_id,
            &preview.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::ContextStale);
    assert_eq!(transport.generate_call_count(), 0);
}

#[tokio::test]
async fn test_secret_screening_omits_env_pem_and_token_patterns() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join(".env"), "SECRET=abc\n").unwrap();
    let pem_content = "const key = `-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----`;\n";
    fs::write(root.join("src/pem.ts"), pem_content).unwrap();
    let token_content = format!(
        "export const gh = \"ghp_1234567890abcdef1234\";\nexport const k = \"{CANARY_KEY}\";\n"
    );
    fs::write(root.join("src/token.ts"), &token_content).unwrap();

    let snap = GraphSnapshot {
        schema_version: "1.0.0".into(),
        revision: 1,
        repository_id: "repo-ai-test".into(),
        nodes: vec![
            FileNode {
                id: "src/pem.ts".into(),
                relative_path: "src/pem.ts".into(),
                filename: "pem.ts".into(),
                language: "typescript".into(),
                size_bytes: pem_content.len() as u64,
                file_kind: FileKind::Source,
                analysis_status: NodeAnalysisStatus::Analyzed,
                direct_dependency_count: 0,
                direct_dependent_count: 0,
            },
            FileNode {
                id: "src/token.ts".into(),
                relative_path: "src/token.ts".into(),
                filename: "token.ts".into(),
                language: "typescript".into(),
                size_bytes: token_content.len() as u64,
                file_kind: FileKind::Source,
                analysis_status: NodeAnalysisStatus::Analyzed,
                direct_dependency_count: 0,
                direct_dependent_count: 0,
            },
        ],
        edges: vec![],
        coverage: AnalysisCoverage::default(),
        issues: vec![],
        insights: None,
    };
    let index = GraphIndex::build(&snap);

    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, _) = build_test_ai_service(None, transport);
    let state = build_app_state(root, service.clone());
    state.publish_network(snap, index, vec![], None).unwrap();
    setup_enabled_service(&service, CredentialPersistenceMode::Session).await;

    // 1. Excluded .env target
    let env_err = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::WorkingTree {
                published_revision: 1,
            },
            Some(".env".to_string()),
            DiagnosticMode::Evidence,
        )
        .await
        .unwrap_err();
    assert_eq!(env_err.code, AiErrorCode::NoEligibleEvidence);

    // 2. PEM private key omitted
    let pem_bundle = prepare_diagnostic_bundle(
        &state,
        &AiContextSelector::WorkingTree {
            published_revision: 1,
        },
        Some("src/pem.ts"),
        DiagnosticMode::Evidence,
        8000,
        512,
        Some(CANARY_KEY),
    )
    .await
    .unwrap();
    assert_eq!(pem_bundle.manifest.source_file_count, 0);
    assert!(pem_bundle
        .manifest
        .omissions
        .iter()
        .any(|o| o.reason.contains("secret screening")));

    // 3. Token / canary omitted
    let tok_bundle = prepare_diagnostic_bundle(
        &state,
        &AiContextSelector::WorkingTree {
            published_revision: 1,
        },
        Some("src/token.ts"),
        DiagnosticMode::Evidence,
        8000,
        512,
        Some(CANARY_KEY),
    )
    .await
    .unwrap();
    assert_eq!(tok_bundle.manifest.source_file_count, 0);
    assert!(tok_bundle
        .manifest
        .omissions
        .iter()
        .any(|o| o.reason.contains("secret screening")));
}

#[tokio::test]
async fn test_consent_double_click_replay_and_client_id_ownership() {
    let dir = tempdir().unwrap();
    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, _) = build_test_ai_service(None, transport.clone());
    let state = build_app_state(dir.path(), service.clone());
    setup_enabled_service(&service, CredentialPersistenceMode::Session).await;

    let prep = service
        .prepare_diagnostic(
            &state,
            "tab-owner",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();

    // 1. consent_confirmed=false -> ConsentRequired
    let err = service
        .execute_preparation(
            &state,
            "tab-owner",
            &prep.preparation_id,
            &prep.payload_digest,
            false,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, AiErrorCode::ConsentRequired);
    assert_eq!(transport.generate_call_count(), 0);

    // 2. Valid execute succeeds
    let res = service
        .execute_preparation(
            &state,
            "tab-owner",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();
    assert!(!res.cached);
    assert_eq!(transport.generate_call_count(), 1);

    // 3. Double-click replay -> InvalidPreparation
    let replay_err = service
        .execute_preparation(
            &state,
            "tab-owner",
            &prep.preparation_id,
            &prep.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(replay_err.code, AiErrorCode::InvalidPreparation);
    assert_eq!(transport.generate_call_count(), 1);

    // 4. Wrong client_id ownership rejection
    let prep2 = service
        .prepare_diagnostic(
            &state,
            "tab-A",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();
    let owner_err = service
        .execute_preparation(
            &state,
            "tab-B",
            &prep2.preparation_id,
            &prep2.payload_digest,
            true,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(owner_err.code, AiErrorCode::InvalidPreparation);
    assert_eq!(transport.generate_call_count(), 1);
}

#[tokio::test]
async fn test_cache_hit_and_clear_cache_epoch_guard() {
    let dir = tempdir().unwrap();
    let transport = Arc::new(FakeGeminiTransport::new());
    let (service, _) = build_test_ai_service(None, transport.clone());
    let state = build_app_state(dir.path(), service.clone());
    setup_enabled_service(&service, CredentialPersistenceMode::Session).await;

    // 1. First execute populates cache
    let p1 = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();
    let r1 = service
        .execute_preparation(
            &state,
            "tab-1",
            &p1.preparation_id,
            &p1.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();
    assert!(!r1.cached);
    assert_eq!(transport.generate_call_count(), 1);

    // 2. Second execute hits cache (zero extra transport calls)
    let p2 = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();
    let r2 = service
        .execute_preparation(
            &state,
            "tab-1",
            &p2.preparation_id,
            &p2.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();
    assert!(r2.cached);
    assert_eq!(transport.generate_call_count(), 1);
    assert_eq!(service.get_settings().session_usage.cache_hits, 1);

    // 3. clear_cache() clears entries and forces a fresh transport call
    let cleared = service.clear_cache();
    assert_eq!(cleared.cache_stats.entry_count, 0);

    let p3 = service
        .prepare_diagnostic(
            &state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();
    let r3 = service
        .execute_preparation(
            &state,
            "tab-1",
            &p3.preparation_id,
            &p3.payload_digest,
            true,
            false,
        )
        .await
        .unwrap();
    assert!(!r3.cached);
    assert_eq!(transport.generate_call_count(), 2);

    // 4. Epoch guard: clear_cache() while execute is in flight prevents stale result from being cached
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let blocking_transport = Arc::new(FakeGeminiTransport::with_blocking(
        started.clone(),
        release.clone(),
    ));
    let (epoch_service, _) = build_test_ai_service(None, blocking_transport);
    let epoch_state = build_app_state(dir.path(), epoch_service.clone());
    setup_enabled_service(&epoch_service, CredentialPersistenceMode::Session).await;

    let p4 = epoch_service
        .prepare_diagnostic(
            &epoch_state,
            "tab-1",
            AiContextSelector::Synthetic,
            None,
            DiagnosticMode::Synthetic,
        )
        .await
        .unwrap();

    let svc_bg = epoch_service.clone();
    let st_bg = epoch_state.clone();
    let exec_handle = tokio::spawn(async move {
        svc_bg
            .execute_preparation(
                &st_bg,
                "tab-1",
                &p4.preparation_id,
                &p4.payload_digest,
                true,
                false,
            )
            .await
    });

    started.notified().await;
    epoch_service.clear_cache();
    release.notify_waiters();

    let res = exec_handle.await.unwrap().unwrap();
    assert!(!res.cached);
    assert_eq!(
        epoch_service.get_settings().cache_stats.entry_count,
        0,
        "stale in-flight result after clear_cache() must not be inserted into cache"
    );
}

// ===========================================================================
// 4. HTTP API & CSRF boundaries via create_router
// ===========================================================================

fn host_header() -> String {
    format!("127.0.0.1:{TEST_PORT}")
}

fn session_cookie() -> String {
    format!("prebase_session_{TEST_PORT}={TEST_SESSION_TOKEN}")
}

#[tokio::test]
async fn test_http_ai_auth_csrf_cache_control_and_cancel() {
    let dir = tempdir().unwrap();
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let transport = Arc::new(FakeGeminiTransport::with_blocking(
        started.clone(),
        release.clone(),
    ));
    let (service, _) = build_test_ai_service(None, transport);
    let state = build_app_state(dir.path(), service.clone());
    let app = create_router(state);

    // 1. Unauthenticated -> 401
    let unauth = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/v1/ai/settings")
                .header(header::HOST, host_header())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // 2. Cookie-authenticated POST/DELETE without Origin -> 403 Forbidden
    for (method, uri, body) in [
        (Method::POST, "/api/v1/ai/settings", r#"{"enabled":true}"#),
        (Method::DELETE, "/api/v1/ai/credentials", ""),
        (Method::DELETE, "/api/v1/ai/cache", ""),
        (
            Method::POST,
            "/api/v1/ai/cancel",
            r#"{"client_id":"tab-1","request_id":"req_1"}"#,
        ),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header(header::HOST, host_header())
                    .header(header::COOKIE, session_cookie())
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "cookie mutation to {uri} without Origin must be 403"
        );
    }

    // 3. Origin: null and cross-origin -> 403 Forbidden
    for bad_origin in ["null", "http://evil.example:8080"] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/ai/settings")
                    .header(header::HOST, host_header())
                    .header(header::COOKIE, session_cookie())
                    .header(header::ORIGIN, bad_origin)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"enabled":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    // 4. Cookie-auth with valid same-origin Origin -> 200 OK + Cache-Control: no-store
    let cookie_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/ai/settings")
                .header(header::HOST, host_header())
                .header(header::COOKIE, session_cookie())
                .header(header::ORIGIN, format!("http://127.0.0.1:{TEST_PORT}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"enabled":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cookie_ok.status(), StatusCode::OK);
    assert_eq!(
        cookie_ok.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );

    // 5. X-Prebase-Session header auth works without Origin + Cache-Control: no-store
    let set_cred = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/ai/credentials")
                .header(header::HOST, host_header())
                .header("x-prebase-session", TEST_SESSION_TOKEN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(
                    r#"{{"api_key":"{CANARY_KEY}","persistence":"session"}}"#
                )))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(set_cred.status(), StatusCode::OK);
    assert_eq!(
        set_cred.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );

    let list_models = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/ai/models")
                .header(header::HOST, host_header())
                .header("x-prebase-session", TEST_SESSION_TOKEN)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(list_models.status(), StatusCode::OK);
    assert_eq!(
        list_models.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );

    // 6. /ai/cancel for unknown request_id returns 200 { canceled: false } with no-store
    let cancel_unknown = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/ai/cancel")
                .header(header::HOST, host_header())
                .header("x-prebase-session", TEST_SESSION_TOKEN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"client_id":"tab-1","request_id":"req_unknown"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cancel_unknown.status(), StatusCode::OK);
    assert_eq!(
        cancel_unknown.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
    let cancel_body = axum::body::to_bytes(cancel_unknown.into_body(), 16 * 1024)
        .await
        .unwrap();
    let cancel_json: serde_json::Value = serde_json::from_slice(&cancel_body).unwrap();
    assert_eq!(cancel_json["canceled"], false);

    // 7. In-flight /ai/execute canceled when AI is disabled via /ai/settings
    let prep_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/ai/prepare")
                .header(header::HOST, host_header())
                .header("x-prebase-session", TEST_SESSION_TOKEN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"client_id":"tab-1","context":{"kind":"synthetic"},"mode":"synthetic"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(prep_resp.status(), StatusCode::OK);
    let prep_bytes = axum::body::to_bytes(prep_resp.into_body(), 64 * 1024)
        .await
        .unwrap();
    let prep: PreparedRequestPreview = serde_json::from_slice(&prep_bytes).unwrap();

    let app_bg = app.clone();
    let exec_req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/ai/execute")
        .header(header::HOST, host_header())
        .header("x-prebase-session", TEST_SESSION_TOKEN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({
                "client_id": "tab-1",
                "preparation_id": prep.preparation_id,
                "payload_digest": prep.payload_digest,
                "consent_confirmed": true
            })
            .to_string(),
        ))
        .unwrap();
    let exec_handle = tokio::spawn(async move { app_bg.oneshot(exec_req).await.unwrap() });

    started.notified().await;
    let disable_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/ai/settings")
                .header(header::HOST, host_header())
                .header("x-prebase-session", TEST_SESSION_TOKEN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"enabled":false}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(disable_resp.status(), StatusCode::OK);

    let exec_resp = exec_handle.await.unwrap();
    assert_eq!(exec_resp.status().as_u16(), 499);
    assert_eq!(
        exec_resp.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
    let exec_bytes = axum::body::to_bytes(exec_resp.into_body(), 16 * 1024)
        .await
        .unwrap();
    let err_json: serde_json::Value = serde_json::from_slice(&exec_bytes).unwrap();
    assert_eq!(err_json["code"], "canceled");
    release.notify_waiters();
}
