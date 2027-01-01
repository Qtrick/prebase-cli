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
    assert_eq!(status_json["session"]["port"], serde_json::json!(port));
    assert!(status_json["session"]["pid"].as_u64().unwrap_or(0) > 0);

    // Stop cleanly and confirm inactive status and port release.
    let mut stop_cmd = Command::new(bin);
    stop_cmd
        .args(["stop"])
        .arg(&repo_dir)
        .current_dir(scratch.path());
    apply_isolated_home(&mut stop_cmd, &home_dir);
    let stop_out = stop_cmd.output().expect("run prebase stop");
    assert!(stop_out.status.success(), "prebase stop failed");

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
