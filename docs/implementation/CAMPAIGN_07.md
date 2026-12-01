# Campaign 07 implementation and verification record

Status: implementation and integrated verification in progress. This record distinguishes observed results from pending platform and provider checks. All work remains uncommitted.

## Scope and source identity

The authoritative checkout began on `main`, commit `741b6fe394b0cb3e2560bd461d01d5756a46d1d8`, remote `https://github.com/Qtrick/prebase-cli.git`. Existing user changes were present in `frontend/src/app/App.tsx` (lazy imports/Suspense) and `frontend/vite.config.ts` (vendor chunks). Those edits are retained. The two historical ZIP archives named in the brief were not available in Downloads; the external report's 31 modified/four added archive counts have not been independently verified. Read-only `git show HEAD:<path>` supplied exact baseline source for the parser investigation.

Governance, CLAUDE pointer, Cursor governance/Ponytail rules, session-close rule, specialist definitions, roadmap, graph contract and technical decisions were read. No staging, commit, push, merge, rebase, tag, PR or remote workflow rerun is authorized or performed. Git mutations in browser/integration tests are limited to newly created disposable repositories.

## Live CI audit

`gh run list --repo Qtrick/prebase-cli --limit 30` succeeded after sandbox network escalation. Latest run [46583691312](https://github.com/Qtrick/prebase-cli/actions/runs/46583691312), push on `main` at baseline commit, failed. Actual failed logs were retrieved with `gh run view 46583691312 --repo Qtrick/prebase-cli --log-failed`.

Observed Windows environment: Windows Server 2025, runner image `windows-2025-vs2026` version `20261123.321.1`, Git `2.56.1.windows.1`. The failing command was `cargo clippy --workspace --all-targets --locked -- -D warnings`:

- `crates/prebase-core/src/safe_reader.rs:345`: unused Windows `physical_path` binding.
- `crates/prebase-core/src/safe_reader.rs:57`: unused non-Unix fallback `O_NONBLOCK` constant.

The Windows containment validation now runs as a block rather than binding an unused result. The fallback constant is compiled only on applicable Unix systems. Security checks were retained. No blanket warning suppression was added. Native tests, release build and smoke steps after Clippy did not run in that failed job. Earlier failed runs in the retrieved 30-run history are historical, not evidence that these uncommitted corrections have passed remote CI. macOS and Ubuntu baseline successes shown by the supplied screenshot remain separate from local results.

## Decisions and upstream research

No external source code was copied, no `.reference` code packaged and no dependency added. Existing authored CSS, Lucide, graph algorithms, snapshot caches and native APIs remain the foundation. UI/UX Pro Max was not installed in the available skill catalog/search. Installed UI ensemble, design-taste and pen-design instructions were read; no pen canvas was needed to repair the established running interface. Documentation guidance was consulted for this task-oriented record.

| Subsystem | Evidence and chosen approach | Rejected approach and verification |
| --- | --- | --- |
| AI lifetime | Revision-keyed effect aborted requests and erased transient panel state. A bounded workspace session owns operations; captured request identity remains immutable. [React state identity](https://react.dev/learn/preserving-and-resetting-state). | Dropping request provenance or increasing timeouts would not repair component lifetime. Delayed promises, navigation/remounts and real browser fixture are separate checks. |
| Settings | Existing backend AI settings remain authoritative; a workspace destination navigates AI/privacy, appearance, graph and Analysis/help. [VS Code scopes](https://code.visualstudio.com/docs/configure/settings), [Zed settings design](https://zed.dev/blog/settings-ui). | No settings registry, router, duplicate backend preferences or new modal framework. Existing browser theme/label preferences are preserved. |
| Diagnostics | Existing detailed coverage/issues moved from duplicate inspector blocks to one Analysis destination, dynamically categorized. | Hiding indicators changes presentation only. It does not suppress parser facts or authorize data transmission. |
| Path controls | Authored scoped theme styles plus combobox keyboard behavior, identity clearing and async guards. [ARIA combobox](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/). | CSS selector existence alone is insufficient; computed styles, overflow and actual path/evidence interactions are checked in Chromium. |
| Parser | Exact compiler/grammar comparison identified raw JSX ampersands accepted by TypeScript but rejected by the pinned TSX grammar. Escape this project's JSX text and report recovery coordinates truthfully for other sources. [Upstream grammar](https://github.com/tree-sitter/tree-sitter-typescript). | No error suppression, false full-analysis status, regex parser or second production compiler. Minimal escaped/raw fixtures retain identical imports. |
| Structural delta | Pure comparison over two canonical analyzed graphs and validated Git rename correspondence; SCCs computed independently per side. [Git diff](https://git-scm.com/docs/git-diff), [dependency-cruiser rules](https://github.com/sverweij/dependency-cruiser/blob/main/doc/rules-reference.md), [CodeCharta views](https://codecharta.com/docs/visualization/user-controls/change-maps/). | Never derive architecture/cycles from the display union. No runtime risk score, semantic rename inference or graph database. |
| Windows | Exact cfg/lint failures fixed; protected native state I/O and authenticated shutdown reviewed. [Microsoft process handles](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-getprocesstimes). | A basename/PID is not shutdown authority. Cross-compilation and source review do not establish native runtime support. |
| Provider | Existing fixed HTTPS endpoint, bounded transport and validation retained. [Gemini troubleshooting](https://ai.google.dev/gemini-api/docs/troubleshooting), [terms](https://ai.google.dev/gemini-api/terms), [logging](https://ai.google.dev/gemini-api/docs/logs-policy). | Metadata access does not prove inference access. No user's real key is extracted or inference sent by automated research. |

OpenCode's requested settings-source path returned 404 during upstream research; no implementation claim rests on that unavailable path. All designs are independent adaptations of documented principles.

## AI reliability and safety

Confirmed source mechanism: `AiTaskPanel`'s effect depended on `taskKey`, whose working-tree keys include publication revision. A new publication ran cleanup, incremented the generation, aborted the controller and cleared preview/result/error. Subsequent resolution returned silently on the generation guard. This establishes a reproducible code path for disappearing output; it does not identify what happened to the user's particular Gemini request.

The operation controller separates logical task identity from captured revision evidence, bounds retained operations, validates returned task/provenance against preparation and preserves terminal states. Review-mode refresh preserves force-regeneration intent through confirmation. Duplicate prepare/execute calls are guarded. Preparation cancellation revokes its server record, and execution cancellation invalidates late client responses with honest billing uncertainty. Server preparation consumption registers cancellation before credential lookup awaits.

The server's native-vault/session-only key boundary, write-only key API, exact-key screening, digest/owner/fingerprint/config checks, fixed Gemini destination, cache and request limits remain authoritative. Responses stay in browser memory; browser preferences store only display settings. No full payload/provider response/key trace is persisted by this campaign. The transport's existing bounded generation timeout was not raised as a substitute for fixing lifecycle. Synthetic and live-provider results must be reported separately.

## UI implementation and audit inventory

The full Settings destination preserves mounted workspace context instead of replacing graph state. The existing AI configuration editor is embedded as the single settings authority. Analysis offers canonical Base/Target sides, coverage, dynamic issue categories, search, bounded issue paging and revision-specific inspection. Network-only help is dismissible. Appearance/help preferences remain browser-local and have no security meaning.

The repository overview removes duplicate diagnostics/coverage/issue/help blocks. Unsupported files are described as represented without dependency analysis, rather than excluded. Start-here and area rows retain exploration with reduced padding and one readable area column. Path Explorer uses scoped controls, dropdowns, direction toggles, status/evidence rows and current-request guards. Query edits clear selected identity; stale canceled responses cannot replace current results.

| Surface | Entry and meaningful checks | Evidence location / pending review |
| --- | --- | --- |
| Shell/search/branch picker | Existing navigation, branch isolation, graph controls, status and focus | Existing navigation/revision suites plus final matrix |
| Settings | Gear/nav/AI deep link, category navigation, theme/graph/help persistence, Escape/back | `test-results/ai-infrastructure-screenshots/` |
| Analysis | Nav even when count hidden; actual/unknown issue categories and correct side; empty vs unavailable | Workspace destination tests and infra browser suite |
| Repository overview | Essential metrics/actions retained, duplicate issue/help blocks absent | Infra browser suite; same-fixture scroll-height measurement recorded separately |
| File/area/folder/edge/cycle | Existing deterministic facts/evidence, source/history actions and shared AI | Existing area/navigation/behavioral suites; successful fixture AI separate |
| Path Explorer | Keyboard endpoint selection, found/no path/same file, swap, evidence, styles and no horizontal text overflow | `path-evidence-dark.png`, `path-evidence-light.png` |
| History/commit | Existing DAG/filter/pagination; explicit parent architecture action | Temporal/revision suites and commit integration |
| Comparison | Files plus Relationships/Areas/Cycles lenses, removed edges, side-specific evidence, pinned pair and root | `test-results/architecture-comparison-screenshots/` |
| AI review/result/error | Real response visibility and captured provenance, consent/cancel/regenerate | Lifecycle unit suite and test-provider browser harness |

Light Settings and both-theme Path Explorer images were actually opened for visual inspection. Additional final screenshots and limitations are recorded after integrated verification; the existence of screenshot files alone is not a visual approval.

## Parser investigation

The four exact HEAD files produce zero TypeScript 5.9.3 parse diagnostics. Pinned tree-sitter TSX recovery spans (one-based start/end coordinates) were:

| Baseline file | Error spans | Cause |
| --- | --- | --- |
| AiSettingsModal.tsx | 836:35–836:51; 913:87–914:26 | Raw ampersands in Confirm/Official Links JSX text |
| AiTaskPanel.tsx | 431:27–431:43; 497:71–497:79 | Raw ampersands in Confirm/Capabilities JSX text |
| CommitInspector.tsx | 388:41–388:56 | Raw ampersand in loading message |
| Inspector.tsx | 1037:89–1037:102; 1304:30–1304:52 | Raw ampersands in cycle/issue headings |

Escaping those project's JSX text ampersands as `&amp;` preserves rendered text and resolves the four named files' grammar errors. The surviving issue-heading text was removed with the duplicate diagnostics block. The parser itself still truthfully reports unsupported/raw syntax; diagnostics now identify the first recovery span and distinguish parser recovery from compiler invalidity. `tsx_diagnostics` reports coordinates without source contents. Regression checks prove raw ampersands still report recovery, escaped equivalents preserve imports and symbols, and genuinely malformed code stays partial. Language tests remain necessary after parser integration changes.

## Architecture contract and extension points

Authenticated local endpoint: `GET /api/v1/git/compare/architecture`.

- Branch pair: `base=<full SHA>&target=<full SHA>&mode=tip|base_divergence|target_divergence`, optional pinned `merge_base`.
- Commit: `commit=<full SHA>&parent=<zero-based index>`. A root commit has a known empty base, not the original branch snapshot. Conflicting parameter families are rejected.
- Response identifies repository, exact effective base/target commits, semantics, selected parent, computation time and analysis policy `canonical-static-v1`.
- `delta.files` supplies validated correspondence IDs and old/new paths. Exact paths and one-to-one Git rename mapping govern continuity; copies/basenames/fuzzy matches do not.
- `delta.relationships` preserves direction and actual per-side edge IDs. Added/removed/changed/unchanged are mutually exclusive. Kind/type/evidence/location/rename flags are independent; uncertain is a subset. Line-only movement is not architectural churn. Evidence multiplicity is respected.
- `delta.areas` reports canonical side metrics and entered/left correspondence IDs. Directional `couplings` report contributing relationship IDs, including equal-count composition changes and membership reclassification.
- `delta.cycles` compares per-side SCC membership/connectivity/classification with introduced/resolved/changed/split/merged/restructured/retained states. No union SCC or fabricated runtime-quality score.
- Existing snapshot analysis cache/concurrency is reused; structural cache has eight entries. Detail scope rejects inputs over 50k nodes or 100k edges per side with explicit unavailability instead of false complete/truncated totals.
- `ArchitectureComparison` and `buildArchitecturePresentation` expose UI lens/selection callbacks and display-only overlays. Synthetic IDs never belong in source/path/AI APIs. Ordinary 2D comparison relationships use an explicit canonical Base or Target side.
- Mode/swap use pinned original endpoint IDs; explicit refresh may resolve branch refs again. Selected commit/parent refresh remains in commit mode.

Campaign 08 can consume these facts with effective pair/side/coverage identity. It remains AI branch intelligence and multi-branch analysis; this campaign does not implement that feature.

## Windows behavior and limits

PowerShell dev builds inspect the actual embedded asset directory and source/config timestamps rather than reusing any existing `frontend/dist`. Dev invocation preserves caller directory. Multiline Windows npm commands in CI now check each native exit code. Windows CI additionally installs Chromium and runs portable workspace/architecture browser fixtures against `prebase.exe`. Native state security corrections and test results are recorded by the security review below. Native Windows execution remains pending an actual Windows environment; local macOS success cannot resolve that gap.

## Verification matrix

The final matrix is generated from actual command results after final source changes. Commands, durations, pass/fail details and omitted platform checks are listed in the accompanying verification record. A partial or interrupted run is never promoted to pass. No remote run exists for this uncommitted work.

## Specialist record

- `code-reviewer-editor` (`lifecycle`): reproduced/repaired request lifecycle, reviewed response and cancellation boundaries, added behavioral tests; final integrated review pending.
- `test-runner` (`baseline`): read governance/workflow; sandbox GitHub connection failed and escalation was interrupted after 718 seconds. It executed no baseline tests and made no changes. Root separately retrieved actual CI logs. This is explicitly not a successful independent baseline.
- `security-reviewer` (`security`): reviewed integrated AI/architecture boundaries and patches Windows state I/O/ACL/reparse defects; final findings/tests pending.
- `test-writer` (`coverage`): independently enumerated UI state/coverage gaps, added workspace tests and extends real browser verification; final results pending.
- `worker` (`architecture`): implemented canonical delta and tested core/real Git API/frontend semantics. Its unexecuted initial browser script revealed test URL/fixture-count errors during root execution, which were corrected; browser evidence is separately rerun.

## Acceptance gates and remaining evidence

Every gate receives an explicit final PASS/PARTIAL/FAIL/BLOCKED assessment after integrated runs. Native Windows runtime and user's live Gemini inference cannot be represented by macOS synthetic tests. Historical archive comparison and exhaustive production-browser task types remain explicit evidence limits unless independently executed.

## Git handoff

Changes remain in the working tree, including the pre-existing user edits. Final status, diff statistics and whitespace check are recorded at handoff. Suggested Conventional Commit subject will reflect the delivered scope; it is plain text only and is not permission to stage or commit.
