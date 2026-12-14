use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use prebase_core::model::WatcherHealth;
use prebase_core::RepositoryScanner;
use prebase_parser::RepositoryAnalyzer;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, error, info, warn};

use crate::state::AppState;

pub struct RepoWatcherHandle {
    pub shutdown_tx: oneshot::Sender<()>,
    pub task_handle: tokio::task::JoinHandle<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WatcherEventKind {
    Create,
    ModifyDataOrName,
    ModifyMetadata,
    Remove,
    Other,
}

#[derive(Debug, Clone)]
struct WatcherEvent {
    kind: WatcherEventKind,
    path: PathBuf,
    is_rescan: bool,
}

fn classify_notify_kind(kind: &EventKind) -> Option<WatcherEventKind> {
    match kind {
        EventKind::Access(_) => None,
        EventKind::Create(_) => Some(WatcherEventKind::Create),
        EventKind::Modify(notify::event::ModifyKind::Metadata(_)) => {
            Some(WatcherEventKind::ModifyMetadata)
        }
        EventKind::Modify(_) => Some(WatcherEventKind::ModifyDataOrName),
        EventKind::Remove(_) => Some(WatcherEventKind::Remove),
        EventKind::Any | EventKind::Other => Some(WatcherEventKind::Other),
    }
}

/// Returns `true` when an event should be treated as non-semantic directory/metadata churn
/// rather than a repository content or tree change.
fn is_non_semantic_dir_or_metadata_event(
    kind: WatcherEventKind,
    abs_path: &Path,
    rel_path: &Path,
) -> bool {
    if kind == WatcherEventKind::ModifyMetadata {
        return true;
    }
    if rel_path.as_os_str().is_empty() {
        return true;
    }
    if abs_path.is_dir() && kind == WatcherEventKind::ModifyDataOrName {
        return true;
    }
    false
}

pub fn start_repo_watcher(state: Arc<AppState>) -> Result<RepoWatcherHandle, notify::Error> {
    let root_path = state.root_path.clone();
    let (tx, mut rx) = mpsc::channel::<WatcherEvent>(1024);

    let overflow_flag = Arc::new(AtomicBool::new(false));
    let overflow_cb = overflow_flag.clone();
    let state_cb = state.clone();

    let tx_clone = tx.clone();
    let mut watcher = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| match res {
            Ok(event) => {
                let Some(kind) = classify_notify_kind(&event.kind) else {
                    return;
                };
                if event.paths.is_empty() {
                    overflow_cb.store(true, Ordering::SeqCst);
                    let _ = tx_clone.try_send(WatcherEvent {
                        kind,
                        path: PathBuf::new(),
                        is_rescan: true,
                    });
                } else {
                    for path in event.paths {
                        if let Err(mpsc::error::TrySendError::Full(_)) =
                            tx_clone.try_send(WatcherEvent {
                                kind,
                                path,
                                is_rescan: false,
                            })
                        {
                            warn!(
                                "Filesystem watcher channel full, setting overflow flag for rescan"
                            );
                            overflow_cb.store(true, Ordering::SeqCst);
                        }
                    }
                }
            }
            Err(e) => {
                warn!("Filesystem watcher event error: {e}");
                overflow_cb.store(true, Ordering::SeqCst);
                state_cb.set_watcher_health(WatcherHealth::Degraded);
                let _ = tx_clone.try_send(WatcherEvent {
                    kind: WatcherEventKind::Other,
                    path: PathBuf::new(),
                    is_rescan: true,
                });
            }
        },
        notify::Config::default(),
    )?;

    watcher.watch(&root_path, RecursiveMode::Recursive)?;

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

    let task_handle = tokio::spawn(async move {
        // Keep watcher alive in this async task
        let _watcher = watcher;

        let mut changed_sources: HashSet<String> = HashSet::new();
        let mut git_ref_changed = false;
        let mut full_rescan_needed = false;

        // Single-flight analysis coordinator state
        let mut is_analyzing = false;
        let (completion_tx, mut completion_rx) = mpsc::channel::<()>(1);
        let mut active_task: Option<tokio::task::JoinHandle<()>> = None;
        let mut last_reanalysis_finished = tokio::time::Instant::now();
        const MIN_REANALYSIS_COOLDOWN: Duration = Duration::from_millis(300);

        loop {
            if overflow_flag.swap(false, Ordering::SeqCst) {
                full_rescan_needed = true;
            }

            tokio::select! {
                _ = &mut shutdown_rx => {
                    info!("Filesystem watcher received shutdown signal");
                    state.set_shutting_down();
                    if let Some(mut handle) = active_task.take() {
                        handle.abort();
                        let _ = tokio::time::timeout(Duration::from_millis(500), &mut handle).await;
                    }
                    break;
                }
                _ = completion_rx.recv() => {
                    is_analyzing = false;
                    state.set_analyzing(false);
                    last_reanalysis_finished = tokio::time::Instant::now();
                    if let Some(handle) = active_task.take() {
                        let _ = handle.await;
                    }
                    debug!("Background repository reanalysis finished");

                    // Notify subscribers of git dirty-state / ref changes
                    git_ref_changed = false;
                    state.notify_git_updated();

                    // ponytail: Do not immediately spawn reanalysis with 0ms delay.
                    // Leaving is_analyzing=false allows the 200ms debounce sleep branch
                    // to coalesce any modifications that arrived during or immediately after analysis,
                    // preventing runaway reanalysis feedback loops.
                }
                msg_opt = rx.recv() => {
                    if overflow_flag.swap(false, Ordering::SeqCst) {
                        full_rescan_needed = true;
                    }

                    match msg_opt {
                        Some(ev) => {
                            if ev.is_rescan || ev.path.as_os_str().is_empty() {
                                continue;
                            }
                            if let Some(rel) = extract_relative_path(
                                &ev.path,
                                &state.root_path,
                                &state.canonical_root,
                            ) {
                                if is_git_ref_path(&rel) {
                                    git_ref_changed = true;
                                    continue;
                                }

                                if should_ignore_path(&rel, Some(&state)) {
                                    continue;
                                }

                                if is_non_semantic_dir_or_metadata_event(ev.kind, &ev.path, &rel) {
                                    continue;
                                }

                                if is_supported_source_file(&ev.path) {
                                    changed_sources.insert(rel.to_string_lossy().replace('\\', "/"));
                                } else {
                                    // Any other non-ignored filesystem change (e.g. README.md, styles.css, directory create/remove)
                                    // requires a full rescan to maintain truthful discovered file counts, coverage, and metadata.
                                    full_rescan_needed = true;
                                }
                            }
                        }
                        None => {
                            debug!("Watcher channel closed");
                            break;
                        }
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(200)), if !is_analyzing && !state.is_analyzing() && (!changed_sources.is_empty() || git_ref_changed || full_rescan_needed || overflow_flag.load(Ordering::SeqCst)) => {
                    if overflow_flag.swap(false, Ordering::SeqCst) {
                        full_rescan_needed = true;
                    }

                    // Enforce cooldown if previous reanalysis finished very recently
                    let elapsed = last_reanalysis_finished.elapsed();
                    if elapsed < MIN_REANALYSIS_COOLDOWN {
                        tokio::time::sleep(MIN_REANALYSIS_COOLDOWN - elapsed).await;
                    }

                    // Debounce window elapsed with pending changes
                    if git_ref_changed {
                        git_ref_changed = false;
                        debug!("Git ref change detected; notifying subscribers");
                        state.notify_git_updated();
                    }

                    if full_rescan_needed || !changed_sources.is_empty() {
                        let files_to_report =
                            drain_pending_changes(&mut full_rescan_needed, &mut changed_sources);

                        info!(
                            "Reanalyzing repository following filesystem changes in {} file(s)...",
                            files_to_report.len()
                        );

                        is_analyzing = true;
                        state.set_analyzing(true);
                        let generation = state.get_next_generation();
                        active_task = Some(spawn_reanalysis(
                            state.clone(),
                            files_to_report,
                            generation,
                            completion_tx.clone(),
                        ));
                    }
                }
            }
        }
    });

    Ok(RepoWatcherHandle {
        shutdown_tx,
        task_handle,
    })
}

/// Consume the coalesced change set into the file list reported to subscribers.
/// A full rescan is reported as the wildcard entry.
fn drain_pending_changes(
    full_rescan_needed: &mut bool,
    changed_sources: &mut HashSet<String>,
) -> Vec<String> {
    if *full_rescan_needed {
        *full_rescan_needed = false;
        changed_sources.clear();
        vec!["*".to_string()]
    } else {
        changed_sources.drain().collect()
    }
}

/// Start one blocking reanalysis. The completion signal flips `is_analyzing`
/// so the coordinator can run exactly one analysis at a time.
fn spawn_reanalysis(
    state: Arc<AppState>,
    files_to_report: Vec<String>,
    generation: u64,
    completion_tx: mpsc::Sender<()>,
) -> tokio::task::JoinHandle<()> {
    tokio::task::spawn_blocking(move || {
        if state.is_shutting_down() {
            state.set_analyzing(false);
            let _ = completion_tx.try_send(());
            return;
        }
        let start = std::time::Instant::now();
        let state_cancel = state.clone();
        let analyzer = RepositoryAnalyzer::with_extraction_cache(
            Default::default(),
            state.extraction_cache.clone(),
        );
        match analyzer
            .analyze_path_cancellable(&state.root_path, move || state_cancel.is_shutting_down())
        {
            Ok(result) => {
                if state.is_shutting_down() {
                    state.set_analyzing(false);
                    let _ = completion_tx.try_send(());
                    return;
                }
                let duration = start.elapsed().as_millis() as u64;
                match state.publish_network(
                    result.snapshot,
                    result.index,
                    files_to_report,
                    Some(generation),
                ) {
                    Ok(_rev) => {
                        // Only record duration when this generation was accepted and published.
                        state.set_analysis_duration(duration);
                        if state.get_watcher_health() == WatcherHealth::Degraded {
                            state.set_watcher_health(WatcherHealth::Active);
                        }
                    }
                    Err(err) => {
                        debug!("Rejected stale reanalysis generation {generation}: {err}");
                    }
                }
            }
            Err(err) => {
                if !state.is_shutting_down() {
                    error!("Reanalysis failed on filesystem change: {err}");
                    state.set_watcher_health(WatcherHealth::Degraded);
                }
            }
        }
        state.set_analyzing(false);
        let _ = completion_tx.try_send(());
    })
}

/// Robustly extracts the relative path of an event target within the repository root,
/// accounting for macOS `/private/var` vs `/var` symlink aliasing, path canonicalization,
/// and parent canonicalization for deleted files.
pub fn extract_relative_path(
    path: &Path,
    root_path: &Path,
    canonical_root: &Path,
) -> Option<PathBuf> {
    if let Ok(rel) = path.strip_prefix(root_path) {
        return Some(rel.to_path_buf());
    }
    if let Ok(rel) = path.strip_prefix(canonical_root) {
        return Some(rel.to_path_buf());
    }

    // Helper to normalize macOS `/private/...` to `/...` while preserving absolute path
    let unprivate = |p: &Path| -> PathBuf {
        if let Ok(rel) = p.strip_prefix("/private") {
            Path::new("/").join(rel)
        } else {
            p.to_path_buf()
        }
    };

    let path_norm = unprivate(path);
    let root_norm = unprivate(root_path);
    let canon_norm = unprivate(canonical_root);

    if let Ok(rel) = path_norm.strip_prefix(&root_norm) {
        return Some(rel.to_path_buf());
    }
    if let Ok(rel) = path_norm.strip_prefix(&canon_norm) {
        return Some(rel.to_path_buf());
    }

    // Attempt canonicalization for existing path
    if let Ok(canonical_path) = path.canonicalize() {
        if let Ok(rel) = canonical_path.strip_prefix(canonical_root) {
            return Some(rel.to_path_buf());
        }
        if let Ok(rel) = canonical_path.strip_prefix(root_path) {
            return Some(rel.to_path_buf());
        }
    } else if let Some(parent) = path.parent() {
        // For deleted or newly unlinked files, canonicalize existing parent directory
        if let Ok(canonical_parent) = parent.canonicalize() {
            if let Some(file_name) = path.file_name() {
                let canonical_target = canonical_parent.join(file_name);
                if let Ok(rel) = canonical_target.strip_prefix(canonical_root) {
                    return Some(rel.to_path_buf());
                }
                if let Ok(rel) = canonical_target.strip_prefix(root_path) {
                    return Some(rel.to_path_buf());
                }
            }
        }
    }
    None
}

fn is_git_ref_path(rel_path: &Path) -> bool {
    let mut comps = rel_path.components();
    match comps.next() {
        Some(std::path::Component::Normal(first)) if first.to_string_lossy() == ".git" => {}
        _ => return false,
    }
    match comps.next() {
        Some(std::path::Component::Normal(second)) => {
            let s = second.to_string_lossy();
            s == "HEAD" || s == "refs" || s == "packed-refs"
        }
        _ => false,
    }
}

fn should_ignore_path(rel_path: &Path, state: Option<&AppState>) -> bool {
    let rel_str = rel_path.to_string_lossy();
    if RepositoryScanner::is_excluded_relative_path(&rel_str) {
        return true;
    }

    if let Some(file_name) = rel_path.file_name().and_then(|n| n.to_str()) {
        if file_name == ".DS_Store" || file_name.ends_with('~') || file_name.ends_with(".tmp") {
            return true;
        }
        // ponytail: Ignore PreBase's own default runtime log filenames (prebase.log, prebase_server.log, prebase_*.log)
        // to prevent self-observation loops when default PreBase output is written to the repository root.
        // Legitimate user files such as server.log, build.log, app.log remain discoverable and monitored.
        if file_name == "prebase.log"
            || file_name == "prebase_server.log"
            || (file_name.starts_with("prebase_") && file_name.ends_with(".log"))
        {
            return true;
        }
    }

    // Ignore exact paths registered or detected as active process output destinations
    if let Some(st) = state {
        if st.is_process_output_path(rel_path) {
            return true;
        }
    }

    false
}

fn is_supported_source_file(path: &Path) -> bool {
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if file_name == "tsconfig.json"
        || file_name == "jsconfig.json"
        || file_name == "package.json"
        || file_name == "Cargo.toml"
        || file_name == "Cargo.lock"
        || file_name == "pyproject.toml"
        || file_name == "setup.py"
        || file_name == "setup.cfg"
    {
        return true;
    }
    matches!(
        path.extension().and_then(|ext| ext.to_str()),
        Some(
            "js" | "jsx"
                | "ts"
                | "tsx"
                | "mjs"
                | "cjs"
                | "mts"
                | "cts"
                | "rs"
                | "py"
                | "json"
                | "toml"
        )
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_drain_pending_changes_coalesces_and_resets_state() {
        let mut full_rescan = false;
        let mut changed: HashSet<String> = ["src/a.ts".to_string(), "src/b.ts".to_string()]
            .into_iter()
            .collect();

        let mut files = drain_pending_changes(&mut full_rescan, &mut changed);
        files.sort();
        assert_eq!(files, vec!["src/a.ts".to_string(), "src/b.ts".to_string()]);
        assert!(changed.is_empty());
        assert!(!full_rescan);

        // A pending full rescan wins over individual paths and clears them.
        let mut full_rescan = true;
        let mut changed: HashSet<String> = ["src/a.ts".to_string()].into_iter().collect();
        let files = drain_pending_changes(&mut full_rescan, &mut changed);
        assert_eq!(files, vec!["*".to_string()]);
        assert!(!full_rescan);
        assert!(changed.is_empty());
    }

    #[test]
    fn test_component_aware_filesystem_filtering() {
        // Files containing 'dist' or 'target' as substrings must NOT be ignored
        assert!(!should_ignore_path(Path::new("src/distribution.ts"), None));
        assert!(!should_ignore_path(Path::new("src/distance.tsx"), None));
        assert!(!should_ignore_path(
            Path::new("src/targeting/index.ts"),
            None
        ));
        assert!(!should_ignore_path(Path::new("target_file.js"), None));

        // Exact folder components MUST be ignored
        assert!(should_ignore_path(Path::new("dist/index.js"), None));
        assert!(should_ignore_path(Path::new("target/debug/prebase"), None));
        assert!(should_ignore_path(
            Path::new("node_modules/pkg/index.js"),
            None
        ));
        assert!(should_ignore_path(Path::new(".next/server/page.js"), None));
        assert!(should_ignore_path(
            Path::new("build/static/bundle.js"),
            None
        ));
        assert!(should_ignore_path(Path::new("coverage/lcov.info"), None));
        assert!(should_ignore_path(Path::new(".git/config"), None));
        assert!(should_ignore_path(Path::new("src/.DS_Store"), None));
        assert!(should_ignore_path(Path::new("src/temp.tmp"), None));

        // Sensitive and case-insensitive folders match scanner boundaries
        assert!(should_ignore_path(Path::new(".ssh/id_rsa"), None));
        assert!(should_ignore_path(Path::new(".aws/credentials"), None));
        assert!(should_ignore_path(Path::new(".gnupg/secring.gpg"), None));
        assert!(should_ignore_path(
            Path::new("NODE_MODULES/package.json"),
            None
        ));
        assert!(should_ignore_path(Path::new(".env"), None));
        assert!(should_ignore_path(Path::new("secrets.key"), None));
    }

    #[test]
    fn test_watcher_policy_for_unsupported_non_ignored_files() {
        // Non-source files that are NOT ignored (e.g. README.md, styles.css, notes.txt, build.log)
        assert!(!should_ignore_path(Path::new("README.md"), None));
        assert!(!is_supported_source_file(Path::new("README.md")));

        assert!(!should_ignore_path(Path::new("styles.css"), None));
        assert!(!is_supported_source_file(Path::new("styles.css")));

        assert!(!should_ignore_path(
            Path::new("docs/architecture.txt"),
            None
        ));
        assert!(!is_supported_source_file(Path::new(
            "docs/architecture.txt"
        )));

        assert!(!should_ignore_path(Path::new("build.log"), None));
        assert!(!is_supported_source_file(Path::new("build.log")));

        // Legitimate user server.log is NOT ignored by default:
        assert!(!should_ignore_path(Path::new("server.log"), None));

        // PreBase runtime logs are ignored in watcher to prevent self-observation loops
        assert!(should_ignore_path(Path::new("prebase.log"), None));
        assert!(should_ignore_path(Path::new("prebase_server.log"), None));
        assert!(should_ignore_path(Path::new("prebase_2d.log"), None));

        // Process-owned log path registered on AppState is ignored:
        let test_state = Arc::new(AppState::new(
            PathBuf::from("/test"),
            "test".to_string(),
            "test".to_string(),
            "token".to_string(),
            None,
            3000,
            false,
        ));
        test_state.register_process_log_path(Path::new("server.log"));
        assert!(should_ignore_path(
            Path::new("server.log"),
            Some(&test_state)
        ));

        // Ignored files MUST remain ignored
        assert!(should_ignore_path(Path::new(".DS_Store"), None));
        assert!(should_ignore_path(Path::new("nested/.DS_Store"), None));
        assert!(should_ignore_path(Path::new(".git/config"), None));
        assert!(should_ignore_path(
            Path::new("node_modules/pkg/index.js"),
            None
        ));
        assert!(should_ignore_path(Path::new(".env"), None));
        assert!(should_ignore_path(Path::new("backup.tmp"), None));
    }

    #[test]
    fn test_git_ref_path_detection() {
        assert!(is_git_ref_path(Path::new(".git/HEAD")));
        assert!(is_git_ref_path(Path::new(".git/refs/heads/main")));
        assert!(is_git_ref_path(Path::new(".git/packed-refs")));

        // Non-ref git files must return false
        assert!(!is_git_ref_path(Path::new(".git/config")));
        assert!(!is_git_ref_path(Path::new(".git/index")));
        assert!(!is_git_ref_path(Path::new(".git/objects/12/3456")));
        assert!(!is_git_ref_path(Path::new("src/HEAD")));
    }

    #[test]
    fn test_supported_source_file_extensions() {
        assert!(is_supported_source_file(Path::new("index.ts")));
        assert!(is_supported_source_file(Path::new("component.tsx")));
        assert!(is_supported_source_file(Path::new("server.js")));
        assert!(is_supported_source_file(Path::new("module.mjs")));
        assert!(is_supported_source_file(Path::new("common.cjs")));
        assert!(is_supported_source_file(Path::new("types.mts")));
        assert!(is_supported_source_file(Path::new("package.json")));
        assert!(is_supported_source_file(Path::new("tsconfig.json")));
        assert!(is_supported_source_file(Path::new("lib.rs")));
        assert!(is_supported_source_file(Path::new("main.py")));
        assert!(is_supported_source_file(Path::new("Cargo.toml")));
        assert!(is_supported_source_file(Path::new("pyproject.toml")));

        assert!(!is_supported_source_file(Path::new("image.png")));
        assert!(!is_supported_source_file(Path::new("binary.exe")));
    }

    #[test]
    fn test_extract_relative_path_canonical_and_private_aliasing() {
        let root = Path::new("/var/folders/3d/project");
        let canonical_root = Path::new("/private/var/folders/3d/project");

        // Case 1: Exact root prefix
        assert_eq!(
            extract_relative_path(
                Path::new("/var/folders/3d/project/src/app.ts"),
                root,
                canonical_root
            ),
            Some(PathBuf::from("src/app.ts"))
        );

        // Case 2: Canonical root prefix
        assert_eq!(
            extract_relative_path(
                Path::new("/private/var/folders/3d/project/src/app.ts"),
                root,
                canonical_root
            ),
            Some(PathBuf::from("src/app.ts"))
        );

        // Case 3: Root is non-canonical, path is canonical
        assert_eq!(
            extract_relative_path(
                Path::new("/private/var/folders/3d/project/src/live.ts"),
                root,
                root
            ),
            Some(PathBuf::from("src/live.ts"))
        );

        // Case 4: Root is canonical, path is non-canonical
        assert_eq!(
            extract_relative_path(
                Path::new("/var/folders/3d/project/src/live.ts"),
                canonical_root,
                canonical_root
            ),
            Some(PathBuf::from("src/live.ts"))
        );

        // Case 5: Path outside root
        assert_eq!(
            extract_relative_path(Path::new("/etc/passwd"), root, canonical_root),
            None
        );
    }

    #[test]
    fn test_classify_and_filter_non_semantic_dir_and_metadata_events() {
        use notify::event::{CreateKind, MetadataKind, ModifyKind, RemoveKind};

        assert_eq!(
            classify_notify_kind(&EventKind::Access(notify::event::AccessKind::Any)),
            None
        );
        assert_eq!(
            classify_notify_kind(&EventKind::Create(CreateKind::File)),
            Some(WatcherEventKind::Create)
        );
        assert_eq!(
            classify_notify_kind(&EventKind::Modify(ModifyKind::Metadata(
                MetadataKind::WriteTime
            ))),
            Some(WatcherEventKind::ModifyMetadata)
        );
        assert_eq!(
            classify_notify_kind(&EventKind::Modify(ModifyKind::Data(
                notify::event::DataChange::Content
            ))),
            Some(WatcherEventKind::ModifyDataOrName)
        );
        assert_eq!(
            classify_notify_kind(&EventKind::Remove(RemoveKind::File)),
            Some(WatcherEventKind::Remove)
        );

        let temp = tempfile::tempdir().expect("tempdir");
        let dir_path = temp.path().join("src");
        let file_path = dir_path.join("notes.txt");
        std::fs::create_dir_all(&dir_path).unwrap();
        std::fs::write(&file_path, "hello").unwrap();

        // Root directory notifications (empty relative path) are non-semantic churn
        assert!(is_non_semantic_dir_or_metadata_event(
            WatcherEventKind::ModifyDataOrName,
            temp.path(),
            Path::new("")
        ));
        // Metadata-only modifications on files or directories are non-semantic
        assert!(is_non_semantic_dir_or_metadata_event(
            WatcherEventKind::ModifyMetadata,
            &file_path,
            Path::new("src/notes.txt")
        ));
        // Directory modify (mtime/children) is non-semantic, whereas Create/Remove on a subdir is semantic
        assert!(is_non_semantic_dir_or_metadata_event(
            WatcherEventKind::ModifyDataOrName,
            &dir_path,
            Path::new("src")
        ));
        assert!(!is_non_semantic_dir_or_metadata_event(
            WatcherEventKind::Create,
            &dir_path,
            Path::new("src")
        ));
        assert!(!is_non_semantic_dir_or_metadata_event(
            WatcherEventKind::ModifyDataOrName,
            &file_path,
            Path::new("src/notes.txt")
        ));
    }
}
