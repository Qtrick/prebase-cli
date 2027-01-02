use std::io::Read;
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::TempDir;

fn free_loopback_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback port");
    listener.local_addr().unwrap().port()
}

fn configure_isolated_git(cmd: &mut Command, hooks_dir: &Path) {
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_AUTHOR_NAME", "Detached Tester")
        .env("GIT_AUTHOR_EMAIL", "detached@prebase.dev")
        .env("GIT_COMMITTER_NAME", "Detached Tester")
        .env("GIT_COMMITTER_EMAIL", "detached@prebase.dev")
        .env(
            "GIT_CONFIG_PARAMETERS",
            format!(
                "'core.hooksPath={}' 'commit.gpgsign=false' 'tag.gpgsign=false'",
                hooks_dir.to_string_lossy().replace('\\', "/")
            ),
        );
}

fn apply_isolated_home(cmd: &mut Command, home_dir: &Path) {
    cmd.env("HOME", home_dir)
        .env("USERPROFILE", home_dir)
        .env("XDG_CONFIG_HOME", home_dir.join(".config"))
        .env("XDG_DATA_HOME", home_dir.join(".local/share"))
        .env("XDG_STATE_HOME", home_dir.join(".local/state"))
        .env("APPDATA", home_dir.join("AppData/Roaming"))
        .env("LOCALAPPDATA", home_dir.join("AppData/Local"));
}

fn init_fixture_repo(repo_dir: &Path, hooks_dir: &Path) {
    let run_git = |args: &[&str]| {
        let mut cmd = Command::new("git");
        cmd.args(args).current_dir(repo_dir);
        configure_isolated_git(&mut cmd, hooks_dir);
        let status = cmd.status().expect("execute git");
        assert!(status.success(), "git {args:?} failed with {status}");
    };
    run_git(&["init"]);
    run_git(&["config", "user.name", "Detached Tester"]);
    run_git(&["config", "user.email", "detached@prebase.dev"]);
    run_git(&["config", "commit.gpgsign", "false"]);
    std::fs::write(
        repo_dir.join("lib.rs"),
        "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
    )
    .unwrap();
    run_git(&["add", "lib.rs"]);
    run_git(&["commit", "-m", "initial commit"]);
}

struct DetachedStopGuard {
    bin: &'static str,
    repo_dir: std::path::PathBuf,
    home_dir: std::path::PathBuf,
}

impl Drop for DetachedStopGuard {
    fn drop(&mut self) {
        let mut cmd = Command::new(self.bin);
        cmd.args(["stop"])
            .arg(&self.repo_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        apply_isolated_home(&mut cmd, &self.home_dir);
        let _ = cmd.status();
    }
}

/// Regression test for Windows CI #98 `release-binary-smoke` pipe-handle inheritance hang:
/// When the parent invokes `prebase --no-open --port <port> map --detach <repo>` with piped
/// stdout/stderr (matching Python `subprocess.run(..., capture_output=True)`), the parent must
/// exit and close both pipes within seconds while the detached server remains alive until `stop`.
#[tokio::test]
async fn test_detached_server_closes_parent_piped_stdio_and_survives_parent_exit() {
    let bin = env!("CARGO_BIN_EXE_prebase");
    let scratch = TempDir::new().expect("create scratch dir");
    let hooks_dir = scratch.path().join("empty_hooks");
    let home_dir = scratch.path().join("isolated_home");
    let repo_dir = scratch.path().join("repo fixture");
    std::fs::create_dir_all(&hooks_dir).unwrap();
    std::fs::create_dir_all(&home_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();
    init_fixture_repo(&repo_dir, &hooks_dir);

    let port = free_loopback_port();
    let _stop_guard = DetachedStopGuard {
        bin,
        repo_dir: repo_dir.clone(),
        home_dir: home_dir.clone(),
    };

    let mut spawn_cmd = Command::new(bin);
    spawn_cmd
        .args(["--no-open", "--port", &port.to_string(), "map", "--detach"])
        .arg(&repo_dir)
        .current_dir(scratch.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_isolated_home(&mut spawn_cmd, &home_dir);

    let mut child = spawn_cmd.spawn().expect("spawn prebase map --detach");
    let mut stdout_pipe = child.stdout.take().expect("piped stdout");
    let mut stderr_pipe = child.stderr.take().expect("piped stderr");

    // Read both pipes asynchronously from dedicated threads so EOF must arrive once parent exits
    // even while the detached child server remains alive in the background.
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = String::new();
        stdout_pipe.read_to_string(&mut buf).expect("read stdout");
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = String::new();
        stderr_pipe.read_to_string(&mut buf).expect("read stderr");
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(15);
    let status = loop {
        if let Some(status) = child.try_wait().expect("try_wait parent") {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            panic!("parent `map --detach` did not exit within 15s");
        }
        std::thread::sleep(Duration::from_millis(50));
    };

    let pipe_deadline = Instant::now() + Duration::from_secs(5);
    while (!stdout_handle.is_finished() || !stderr_handle.is_finished())
        && Instant::now() < pipe_deadline
    {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(
        stdout_handle.is_finished() && stderr_handle.is_finished(),
        "detached daemon kept parent stdout/stderr pipes open after parent exited!"
    );

    let stdout_text = stdout_handle.join().unwrap();
    let stderr_text = stderr_handle.join().unwrap();
    assert!(
        status.success(),
        "parent `map --detach` failed ({status}): stdout={stdout_text} stderr={stderr_text}"
    );
    assert!(
        stdout_text.contains("PreBase background server started"),
        "missing expected startup output: {stdout_text}"
    );

    // Confirm detached server is actually live and serving /api/v1/health.
    let health_url = format!("http://127.0.0.1:{port}/api/v1/health");
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("build loopback HTTP client");
    let health_resp = client
        .get(&health_url)
        .send()
        .await
        .expect("detached server health endpoint unreachable");
    assert_eq!(health_resp.status(), 200);

    // Confirm `prebase --json status` reports the matching active session and PID.
    let mut status_cmd = Command::new(bin);
    status_cmd
        .args(["--json", "status"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut status_cmd, &home_dir);
    let status_out = status_cmd.output().expect("run prebase status");
    assert!(status_out.status.success(), "prebase status failed");
    let status_json: serde_json::Value =
        serde_json::from_slice(&status_out.stdout).expect("parse status JSON");
    assert_eq!(status_json["active"], serde_json::json!(true));
    assert_eq!(status_json["compatible"], serde_json::json!(true));
    assert_eq!(
        status_json["client_version"],
        serde_json::json!(env!("CARGO_PKG_VERSION"))
    );
    assert_eq!(
        status_json["server_version"],
        serde_json::json!(env!("CARGO_PKG_VERSION"))
    );
    assert!(status_json["session"].get("session_token").is_none());
    assert_eq!(status_json["session"]["port"], serde_json::json!(port));
    assert!(status_json["session"]["pid"].as_u64().unwrap_or(0) > 0);

    // Launch a second isolated repo to prove multi-repo sessions stay isolated across stop.
    let repo_dir_2 = scratch.path().join("repo fixture two");
    std::fs::create_dir_all(&repo_dir_2).unwrap();
    init_fixture_repo(&repo_dir_2, &hooks_dir);
    let port_2 = free_loopback_port();
    let _stop_guard_2 = DetachedStopGuard {
        bin,
        repo_dir: repo_dir_2.clone(),
        home_dir: home_dir.clone(),
    };
    let mut spawn_2 = Command::new(bin);
    spawn_2
        .args([
            "--no-open",
            "--port",
            &port_2.to_string(),
            "map",
            "--detach",
        ])
        .arg(&repo_dir_2)
        .current_dir(scratch.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    apply_isolated_home(&mut spawn_2, &home_dir);
    assert!(spawn_2
        .status()
        .expect("start second detached repo")
        .success());

    // Stop repo 1 cleanly and confirm inactive status and port release while repo 2 stays live.
    let mut stop_cmd = Command::new(bin);
    stop_cmd
        .args(["--json", "stop"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut stop_cmd, &home_dir);
    let stop_out = stop_cmd.output().expect("run prebase stop");
    assert!(stop_out.status.success(), "prebase stop failed");
    let stop_json: serde_json::Value =
        serde_json::from_slice(&stop_out.stdout).expect("parse stop JSON");
    assert_eq!(stop_json["stopped"], serde_json::json!(true));
    assert_eq!(
        stop_json["server_version"],
        serde_json::json!(env!("CARGO_PKG_VERSION"))
    );

    // Idempotent second stop reports stopped=false with exit 0.
    let mut stop_again_cmd = Command::new(bin);
    stop_again_cmd
        .args(["--json", "stop"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut stop_again_cmd, &home_dir);
    let stop_again_out = stop_again_cmd.output().expect("run second prebase stop");
    assert!(stop_again_out.status.success(), "idempotent stop failed");
    let stop_again_json: serde_json::Value =
        serde_json::from_slice(&stop_again_out.stdout).expect("parse second stop JSON");
    assert_eq!(stop_again_json["stopped"], serde_json::json!(false));

    // Confirm repo 2 is still active and unaffected.
    let mut status_2_cmd = Command::new(bin);
    status_2_cmd
        .args(["--json", "status"])
        .arg(&repo_dir_2)
        .current_dir(scratch.path());
    apply_isolated_home(&mut status_2_cmd, &home_dir);
    let status_2_out = status_2_cmd.output().expect("status repo 2");
    assert!(status_2_out.status.success());
    let status_2_json: serde_json::Value =
        serde_json::from_slice(&status_2_out.stdout).expect("parse repo 2 status JSON");
    assert_eq!(status_2_json["active"], serde_json::json!(true));
    assert_eq!(status_2_json["session"]["port"], serde_json::json!(port_2));

    let mut stop_2_cmd = Command::new(bin);
    stop_2_cmd
        .args(["stop"])
        .arg(&repo_dir_2)
        .current_dir(scratch.path());
    apply_isolated_home(&mut stop_2_cmd, &home_dir);
    assert!(stop_2_cmd.status().expect("stop repo 2").success());

    let mut released = false;
    for _ in 0..30 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
            released = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        released,
        "loopback port {port} stayed open after prebase stop"
    );

    let mut post_status_cmd = Command::new(bin);
    post_status_cmd
        .args(["--json", "status"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut post_status_cmd, &home_dir);
    let post_status_out = post_status_cmd
        .output()
        .expect("run prebase status after stop");
    assert!(post_status_out.status.success());
    let post_status_json: serde_json::Value =
        serde_json::from_slice(&post_status_out.stdout).expect("parse post-stop status JSON");
    assert_eq!(post_status_json["active"], serde_json::json!(false));
}

struct RestoreSessionGuard {
    session_file: std::path::PathBuf,
    original_bytes: Vec<u8>,
    active: bool,
}

impl Drop for RestoreSessionGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = std::fs::write(&self.session_file, &self.original_bytes);
        }
    }
}

#[derive(Clone)]
enum MockIdentityMode {
    VersionMismatch(&'static str),
    ProtocolMismatch(u32),
    HoldTimeout,
}

/// Real-binary regression test for Campaign 43 daemon compatibility & unreachable guards:
/// Verifies that the compiled `prebase` binary refuses option mismatches (`--no-watch`, `--port`),
/// refuses authenticated version/protocol mismatches even when `server.json` is forged,
/// and preserves `server.json` without spawning duplicates when an existing daemon is unreachable.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_real_binary_refuses_mismatch_and_unreachable_daemon() {
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let bin = env!("CARGO_BIN_EXE_prebase");
    let scratch = TempDir::new().expect("create scratch dir");
    let hooks_dir = scratch.path().join("empty_hooks");
    let home_dir = scratch.path().join("isolated_home");
    let repo_dir = scratch.path().join("repo mismatch");
    std::fs::create_dir_all(&hooks_dir).unwrap();
    std::fs::create_dir_all(&home_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();
    init_fixture_repo(&repo_dir, &hooks_dir);

    let port_real = free_loopback_port();
    let _stop_guard = DetachedStopGuard {
        bin,
        repo_dir: repo_dir.clone(),
        home_dir: home_dir.clone(),
    };

    let mut start_cmd = Command::new(bin);
    start_cmd
        .args([
            "--no-open",
            "--port",
            &port_real.to_string(),
            "map",
            "--detach",
        ])
        .arg(&repo_dir)
        .current_dir(scratch.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_isolated_home(&mut start_cmd, &home_dir);
    let start_out = start_cmd.output().expect("start detached daemon");
    assert!(
        start_out.status.success(),
        "failed to start real daemon: {}",
        String::from_utf8_lossy(&start_out.stderr)
    );

    // 1. Option mismatches (--no-watch and different --port) must fail nonzero and keep real daemon live.
    for extra_args in [
        vec!["--no-open", "--no-watch", "map"],
        vec!["--no-open", "--port", "65432", "map"],
    ] {
        let mut mm_cmd = Command::new(bin);
        mm_cmd
            .args(&extra_args)
            .arg(&repo_dir)
            .current_dir(scratch.path())
            .stdin(Stdio::null());
        apply_isolated_home(&mut mm_cmd, &home_dir);
        let mm_out = mm_cmd.output().expect("run mismatched option map");
        assert!(
            !mm_out.status.success(),
            "expected {extra_args:?} to fail against running server"
        );
        let combined = format!(
            "{}{}",
            String::from_utf8_lossy(&mm_out.stdout),
            String::from_utf8_lossy(&mm_out.stderr)
        );
        assert!(
            combined.contains("prebase stop"),
            "missing stop guidance for {extra_args:?}: {combined}"
        );
    }

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let health = client
        .get(format!("http://127.0.0.1:{port_real}/api/v1/health"))
        .send()
        .await
        .expect("real server still alive after option mismatch");
    assert_eq!(health.status(), 200);

    // 2. Stand up mock identity server on port_mock using real daemon PID & repo metadata.
    let canonical_repo = repo_dir.canonicalize().unwrap();
    let session_file = canonical_repo.join(".prebase").join("server.json");
    let orig_session_bytes = std::fs::read(&session_file).expect("read server.json");
    let orig_session: serde_json::Value =
        serde_json::from_slice(&orig_session_bytes).expect("parse server.json");
    let real_pid = orig_session["pid"].as_u64().unwrap() as u32;
    let repo_id = orig_session["repo_id"].as_str().unwrap().to_string();
    let root_path = orig_session["root_path"].as_str().unwrap().to_string();
    let session_token = orig_session["session_token"].as_str().unwrap().to_string();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_mock = listener.local_addr().unwrap().port();
    let mode = Arc::new(Mutex::new(MockIdentityMode::VersionMismatch("0.0.9")));
    let mode_srv = mode.clone();
    let (stop_mock_tx, mut stop_mock_rx) = tokio::sync::oneshot::channel::<()>();
    let mock_task = tokio::spawn(async move {
        let mut held_streams = Vec::new();
        loop {
            tokio::select! {
                _ = &mut stop_mock_rx => break,
                accept_res = listener.accept() => {
                    let Ok((mut stream, _)) = accept_res else { break; };
                    let cur_mode = mode_srv.lock().unwrap().clone();
                    match cur_mode {
                        MockIdentityMode::HoldTimeout => {
                            held_streams.push(stream);
                        }
                        MockIdentityMode::VersionMismatch(ver) => {
                            let mut buf = [0u8; 2048];
                            let _ = stream.read(&mut buf).await;
                            let body = serde_json::json!({
                                "pid": real_pid,
                                "port": port_mock,
                                "repository_id": repo_id,
                                "canonical_root": root_path,
                                "version": ver,
                                "protocol_version": 1,
                            }).to_string();
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(), body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.shutdown().await;
                        }
                        MockIdentityMode::ProtocolMismatch(proto) => {
                            let mut buf = [0u8; 2048];
                            let _ = stream.read(&mut buf).await;
                            let body = serde_json::json!({
                                "pid": real_pid,
                                "port": port_mock,
                                "repository_id": repo_id,
                                "canonical_root": root_path,
                                "version": env!("CARGO_PKG_VERSION"),
                                "protocol_version": proto,
                            }).to_string();
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(), body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.shutdown().await;
                        }
                    }
                }
            }
        }
    });

    // Forge matching binary_version in server.json while routing port to port_mock.
    let mut restore_guard = RestoreSessionGuard {
        session_file: session_file.clone(),
        original_bytes: orig_session_bytes.clone(),
        active: true,
    };
    let mut forged = orig_session.clone();
    forged["port"] = serde_json::json!(port_mock);
    forged["binary_version"] = serde_json::json!(env!("CARGO_PKG_VERSION"));
    forged["protocol_version"] = serde_json::json!(1);
    std::fs::write(&session_file, serde_json::to_vec_pretty(&forged).unwrap()).unwrap();

    // 2a. `prebase --json status` reports active=true, compatible=false, server_version="0.0.9"
    let mut st_cmd = Command::new(bin);
    st_cmd
        .args(["--json", "status"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut st_cmd, &home_dir);
    let st_out = st_cmd.output().expect("run status on version mismatch");
    assert!(
        st_out.status.success(),
        "status --json should exit 0 on active mismatch"
    );
    let st_stdout = String::from_utf8_lossy(&st_out.stdout);
    assert!(
        !st_stdout.contains(&session_token),
        "status leaked session_token"
    );
    let st_json: serde_json::Value = serde_json::from_str(&st_stdout).unwrap();
    assert_eq!(st_json["active"], serde_json::json!(true));
    assert_eq!(st_json["compatible"], serde_json::json!(false));
    assert_eq!(st_json["server_version"], serde_json::json!("0.0.9"));
    assert_eq!(
        st_json["client_version"],
        serde_json::json!(env!("CARGO_PKG_VERSION"))
    );

    // 2b. Both `map` and `map --detach` refuse version mismatch nonzero without leaking token or overwriting server.json
    for map_args in [
        vec!["--no-open", "map"],
        vec!["--no-open", "map", "--detach"],
    ] {
        let mut ref_cmd = Command::new(bin);
        ref_cmd
            .args(&map_args)
            .arg(&repo_dir)
            .current_dir(scratch.path())
            .stdin(Stdio::null());
        apply_isolated_home(&mut ref_cmd, &home_dir);
        let ref_out = ref_cmd.output().expect("run map on version mismatch");
        assert!(
            !ref_out.status.success(),
            "expected {map_args:?} to refuse version mismatch"
        );
        let combined = format!(
            "{}{}",
            String::from_utf8_lossy(&ref_out.stdout),
            String::from_utf8_lossy(&ref_out.stderr)
        );
        assert!(combined.contains("0.0.9"), "missing 0.0.9 in {combined}");
        assert!(
            combined.contains(env!("CARGO_PKG_VERSION")),
            "missing CLI version in {combined}"
        );
        assert!(
            combined.contains("prebase stop"),
            "missing stop guidance in {combined}"
        );
        assert!(
            !combined.contains(&session_token),
            "map leaked session_token"
        );
        let cur_session: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&session_file).unwrap()).unwrap();
        assert_eq!(cur_session["port"], serde_json::json!(port_mock));
    }

    // 2c. Protocol mismatch is also refused by real binary
    *mode.lock().unwrap() = MockIdentityMode::ProtocolMismatch(99);
    let mut proto_cmd = Command::new(bin);
    proto_cmd
        .args(["--no-open", "map"])
        .arg(&repo_dir)
        .current_dir(scratch.path())
        .stdin(Stdio::null());
    apply_isolated_home(&mut proto_cmd, &home_dir);
    let proto_out = proto_cmd.output().expect("run map on protocol mismatch");
    assert!(!proto_out.status.success());
    let proto_combined = format!(
        "{}{}",
        String::from_utf8_lossy(&proto_out.stdout),
        String::from_utf8_lossy(&proto_out.stderr)
    );
    assert!(
        proto_combined.contains("protocol v99"),
        "missing protocol v99 in {proto_combined}"
    );

    // 3. Unreachable timeout: status, map, and stop all exit nonzero and preserve server.json
    *mode.lock().unwrap() = MockIdentityMode::HoldTimeout;
    let mut unreach_st = Command::new(bin);
    unreach_st
        .args(["--json", "status"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut unreach_st, &home_dir);
    let unreach_st_out = unreach_st.output().expect("run status on unreachable");
    assert!(!unreach_st_out.status.success());
    let ust_json: serde_json::Value = serde_json::from_slice(&unreach_st_out.stdout).unwrap();
    assert_eq!(ust_json["active"], serde_json::json!(false));
    assert_eq!(ust_json["unreachable"], serde_json::json!(true));
    assert!(session_file.exists());

    let mut unreach_map = Command::new(bin);
    unreach_map
        .args(["--no-open", "map"])
        .arg(&repo_dir)
        .current_dir(scratch.path())
        .stdin(Stdio::null());
    apply_isolated_home(&mut unreach_map, &home_dir);
    let unreach_map_out = unreach_map.output().expect("run map on unreachable");
    assert!(!unreach_map_out.status.success());
    assert!(session_file.exists());

    let mut unreach_stop = Command::new(bin);
    unreach_stop
        .args(["--json", "stop"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut unreach_stop, &home_dir);
    let unreach_stop_out = unreach_stop.output().expect("run stop on unreachable");
    assert!(!unreach_stop_out.status.success());
    let ustop_json: serde_json::Value = serde_json::from_slice(&unreach_stop_out.stdout).unwrap();
    assert_eq!(ustop_json["stopped"], serde_json::json!(false));
    assert_eq!(ustop_json["unreachable"], serde_json::json!(true));
    assert!(session_file.exists());

    // 4. Restore original server.json and stop the real daemon cleanly.
    std::fs::write(&session_file, &orig_session_bytes).unwrap();
    restore_guard.active = false;
    let _ = stop_mock_tx.send(());
    let _ = mock_task.await;

    let mut real_stop = Command::new(bin);
    real_stop
        .args(["--json", "stop"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut real_stop, &home_dir);
    let real_stop_out = real_stop.output().expect("stop real daemon");
    assert!(
        real_stop_out.status.success(),
        "failed to stop real daemon: {}",
        String::from_utf8_lossy(&real_stop_out.stderr)
    );
    let real_stop_json: serde_json::Value = serde_json::from_slice(&real_stop_out.stdout).unwrap();
    assert_eq!(real_stop_json["stopped"], serde_json::json!(true));
}
