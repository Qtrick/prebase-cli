# Campaign 09 — Engineering Decision Record

Date: December 1, 2026  
Baseline: `a0d10410b2c51587e7f07dda33990c5c6456c4b0`

## 1. Research Summary & Ponytail Boundary
- **No external agent framework, vector DB, AI SDK, or Python/sklearn runtime** is introduced. PreBase already owns `GraphIndex`, `AppState::get_or_analyze_revision`, `GitTreeContentSource`, `safe_reader`, `AiService`, `AiPreferencesStore`, `ReqwestGeminiTransport`, and authored React/CSS.
- **External references applied**:
  - *Aider repo-map* (`aider/repomap.py`): Question-conditioned graph-ranked symbol/file selection under a strict token budget rather than stuffing the whole repository into every turn.
  - *Continue* (`core/tools`): Narrow, strongly typed, read-only tool handshake scoped to one captured repository revision.
  - *OpenCode* (`docs/tools`, `docs/api`): Typed, monotonic per-operation activity events (`stage_started`, `tool_started`, `tool_completed`, `provider_first_content`, `validating`, `answer_ready`, `canceled`, `failed`) rather than simulated chain-of-thought.
  - *Zed Agent Panel*: Dedicated conversational workspace (`Chat`) with bottom-anchored multiline composer, removable context chips, stop control, and scroll-to-latest preservation.
  - *Vercel AI SDK (`smooth-stream`)*: Bounded CSS-opacity reveal over validated blocks (`<= 400ms` total, `0ms` under `prefers-reduced-motion: reduce`), keeping full validated text immediately copyable and never simulating unvalidated tokens.
  - *Google Gemini REST (`:streamGenerateContent?alt=sse`, `functionCalling`, `responseSchema`)*: Direct stateless HTTPS only (no remote Interactions API); incremental SSE frame assembly on the server with full schema/citation/canary validation before releasing assistant text to the browser.
  - *OWASP LLM Top 10*: Repository files, branch labels, and user questions are treated as untrusted data; exact-key canary screening runs on outbound envelopes and full assembled responses.
  - *Git + Classical MDS (`rev-list`, `ls-tree`, `ClassicalMDS`)*: Pure-Rust exact symmetric pairwise metrics (`ancestry_jaccard`, `tree_identity_jaccard`, `architecture_edge_jaccard`) and deterministic TypeScript Jacobi eigensolver for 2D Classical MDS with explicit normalized stress disclosure and Reference-Radial fallback.

## 2. Streaming Security & Activity Contract
- **Endpoint**: `POST /api/v1/ai/execute/stream` (authenticated, `Host`/`Origin`/`Sec-Fetch-Site` + `Cache-Control: no-store`, bounded per-request `watch`/channel).
- **Why buffered-then-validated streaming**: Splitting an active API key across two SSE frames would bypass chunk-local regex/canary checks. Therefore, `:streamGenerateContent?alt=sse` is consumed into a bounded server buffer while emitting **safe metadata-only activity events** (`provider_dispatched`, `provider_first_content`, `provider_stream_progress` with byte/chunk counts, `validating`, `answer_ready`). Final structured JSON, citations, and exact-key canary screening execute over the full response before `answer_ready` delivers the validated `AiRequestResult`.

## 3. Repository Chat, Retrieval & Bounded Tool Loop
- **Retention**: In-memory per-client, per-repo `ChatThread` store (`MAX_THREADS_PER_CLIENT = 12`, `MAX_TURNS_PER_THREAD = 24`, `MAX_QUESTION_CHARS = 4000`, `MAX_EVIDENCE_BYTES = 32 KiB`), never persisted to `localStorage` or broadcast on global `/events`.
- **Retrieval**: Deterministic scorer combining explicit context chips, exact path/symbol matches, basename/segment tokens, `GraphIndex` 1–2 hop neighbors, and bounded lexical content search via `safe_reader` / `GitTreeContentSource`.
- **Read-Only Tools**: Fixed enum (`search_repository`, `inspect_file`, `read_source_excerpt`, `trace_dependency`, `inspect_impact`, `inspect_commit`, `get_analysis_coverage`), max `3` provider rounds and `6` local tool calls per turn, deduplicated calls, and deterministic retrieval fallback for models without verified function-calling support.

## 4. Spatial Branch Similarity Contract (`POST /api/v1/git/compare/similarity`)
- **Bounds**: `1..=16` unique commit SHAs (max `120` unordered pairs), grouping local/remote aliases pointing to the same commit.
- **Metrics (`sim-v1`, `[0, 1]`, symmetric, cohort-independent)**:
  - `ancestry_jaccard`: `(a + b) / ((nA + nB - a - b)/2 + a + b)` via `git rev-list --left-right --count` and `--count`; `None` if shallow/incomplete with no common ancestor.
  - `tree_identity_jaccard`: `differing_eligible_regular_paths / union_eligible_paths` via `git ls-tree -r` (path-sensitive, excluding scanner-excluded paths).
  - `architecture_edge_jaccard`: Jaccard distance over canonical `(source_path, target_path, kind, is_type_only)` edges; `None` with explicit reason if both snapshots have zero internal edges or incomplete coverage.
- **Layout**: Client-side 2D Classical MDS (`B = -1/2 J D² J` + Jacobi eigensolver) with normalized stress indicator and Reference-Radial fallback mode (`Only distance from reference is meaningful`).
