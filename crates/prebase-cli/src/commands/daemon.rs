use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const MAX_LOCAL_HTTP_RESPONSE_BYTES: usize = 64 * 1024;

pub const CLI_VERSION: &str = env!("CARGO_PKG_VERSION");

fn deserialize_opt_string_lenient<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    Ok(match val {
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        _ => None,
    })
}

fn deserialize_opt_u32_lenient<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    Ok(match val {
        serde_json::Value::Number(n) => n.as_u64().and_then(|v| u32::try_from(v).ok()),
        _ => None,
    })
}

pub fn is_valid_semver(version: &str) -> bool {
    let core_and_build = version.split('+').next().unwrap_or("");
    let (core, pre) = match core_and_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (core_and_build, None),
    };
    let mut parts = core.split('.');
    let (Some(maj), Some(min), Some(pat), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let valid_num = |s: &str| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && (s == "0" || !s.starts_with('0'))
    };
    if !(valid_num(maj) && valid_num(min) && valid_num(pat)) {
        return false;
    }
    if let Some(p) = pre {
        if p.is_empty()
            || p.split('.').any(|seg| {
                seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return false;
        }
    }
    true
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct DaemonSession {
    pub pid: u32,
    pub port: u16,
    pub root_path: String,
    #[serde(default)]
    pub repo_id: String,
    pub startup_time: u64,
    #[serde(default)]
    pub watch_filesystem: bool,
    #[serde(default)]
    pub session_token: String,
    #[serde(default, deserialize_with = "deserialize_opt_string_lenient")]
    pub binary_version: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_u32_lenient")]
    pub protocol_version: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct LiveDaemonSession {
    pub session: DaemonSession,
    pub server_version: Option<String>,
    pub server_protocol_version: Option<u32>,
}

#[derive(Debug)]
pub enum SessionProbe {
    Active(LiveDaemonSession),
    Unreachable {
        session: DaemonSession,
        reason: String,
    },
    None,
}

#[derive(Deserialize, Debug)]
#[allow(dead_code)]
pub struct NavigateResult {
    pub delivered: bool,
    pub acknowledged: bool,
    pub active_clients: usize,
    pub client_id: Option<String>,
    pub request_id: Option<String>,
}

#[derive(Deserialize, Debug)]
struct MintBootstrapResult {
    bootstrap_token: String,
}

#[derive(Deserialize, Debug)]
#[allow(dead_code)]
struct ServerIdentityResult {
    pid: u32,
    port: u16,
    repository_id: String,
    canonical_root: String,
    #[serde(default, deserialize_with = "deserialize_opt_string_lenient")]
    version: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_u32_lenient")]
    protocol_version: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[allow(dead_code)]
struct ServerShutdownResult {
    shutting_down: bool,
    pid: u32,
}

pub fn get_session_file(repo_root: &Path) -> PathBuf {
    repo_root.join(".prebase").join("server.json")
}

pub fn get_lock_file(repo_root: &Path) -> PathBuf {
    repo_root.join(".prebase").join("server.lock")
}

fn reject_if_symlink(path: &Path) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        #[cfg(windows)]
        let is_reparse = {
            use std::os::windows::fs::MetadataExt;
            meta.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
        };
        #[cfg(not(windows))]
        let is_reparse = false;
        if meta.file_type().is_symlink() || is_reparse {
            return Err(format!("Refusing to follow symlink at '{}'", path.display()).into());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn ensure_prebase_dir_pinned(
    repo_root: &Path,
) -> Result<(PathBuf, fs::File), Box<dyn std::error::Error + Send + Sync>> {
    let prebase_dir = repo_root.join(".prebase");
    reject_if_symlink(&prebase_dir)?;
    fs::create_dir_all(&prebase_dir)?;
    reject_if_symlink(&prebase_dir)?;

    let directory = pin_windows_state_directory(&prebase_dir)?;
    restrict_to_current_user_acl(&prebase_dir)?;

    // Ensure .prebase directory is ignored by git without following symlinks
    let gitignore_file = prebase_dir.join(".gitignore");
    let mut gitignore_opts = OpenOptions::new();
    gitignore_opts.write(true).create_new(true);
    if let Ok(mut file) = gitignore_opts.open(&gitignore_file) {
        let _ = file.write_all(b"*\n");
    }

    Ok((prebase_dir, directory))
}

#[cfg(not(windows))]
pub fn ensure_prebase_dir(
    repo_root: &Path,
) -> Result<PathBuf, Box<dyn std::error::Error + Send + Sync>> {
    let prebase_dir = repo_root.join(".prebase");
    reject_if_symlink(&prebase_dir)?;
    fs::create_dir_all(&prebase_dir)?;
    reject_if_symlink(&prebase_dir)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&prebase_dir, fs::Permissions::from_mode(0o700))?;
    }

    // Ensure .prebase directory is ignored by git without following symlinks
    let gitignore_file = prebase_dir.join(".gitignore");
    let mut gitignore_opts = OpenOptions::new();
    gitignore_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        gitignore_opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    if let Ok(mut file) = gitignore_opts.open(&gitignore_file) {
        let _ = file.write_all(b"*\n");
    }

    Ok(prebase_dir)
}

pub fn open_secure_log_file(
    repo_root: &Path,
) -> Result<(PathBuf, fs::File), Box<dyn std::error::Error + Send + Sync>> {
    #[cfg(windows)]
    let (prebase_dir, _directory) = ensure_prebase_dir_pinned(repo_root)?;
    #[cfg(not(windows))]
    let prebase_dir = ensure_prebase_dir(repo_root)?;
    let log_path = prebase_dir.join("server.log");
    reject_if_symlink(&log_path)?;

    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES, WRITE_DAC,
        };
        opts.access_mode(FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES | WRITE_DAC)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .truncate(false);
    }
    let file = opts.open(&log_path)?;
    #[cfg(windows)]
    {
        reject_windows_reparse_handle(&file)?;
        restrict_handle_to_current_user_acl(&file)?;
        file.set_len(0)?;
    }
    Ok((log_path, file))
}

pub fn save_session(
    repo_root: &Path,
    pid: u32,
    port: u16,
    repo_id: &str,
    watch_filesystem: bool,
    session_token: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    #[cfg(windows)]
    let (prebase_dir, _directory) = ensure_prebase_dir_pinned(repo_root)?;
    #[cfg(not(windows))]
    let prebase_dir = ensure_prebase_dir(repo_root)?;

    let session = DaemonSession {
        pid,
        port,
        root_path: repo_root.display().to_string(),
        repo_id: repo_id.to_string(),
        startup_time: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
        watch_filesystem,
        session_token: session_token.to_string(),
        binary_version: Some(CLI_VERSION.to_string()),
        protocol_version: Some(prebase_server::DAEMON_PROTOCOL_VERSION),
    };

    let session_file = get_session_file(repo_root);
    reject_if_symlink(&session_file)?;
    let json = serde_json::to_string_pretty(&session)?;

    // Atomic 0600 write via unique temporary file + sync_all + rename
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_path = prebase_dir.join(format!("server.json.tmp.{pid}.{nanos}"));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES, WRITE_DAC,
        };
        opts.access_mode(FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES | WRITE_DAC)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }

    let write_res = (|| -> std::io::Result<()> {
        let mut file = opts.open(&tmp_path)?;
        #[cfg(windows)]
        {
            reject_windows_reparse_handle(&file)?;
            // Restrict the unique new file handle before its first secret byte is written.
            restrict_handle_to_current_user_acl(&file).map_err(|e| {
                std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string())
            })?;
        }
        file.write_all(json.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, &session_file)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&session_file, fs::Permissions::from_mode(0o600))?;
    }

    Ok(())
}

pub fn read_session(repo_root: &Path) -> Option<DaemonSession> {
    let prebase_dir = repo_root.join(".prebase");
    if reject_if_symlink(&prebase_dir).is_err() {
        return None;
    }
    #[cfg(windows)]
    let _directory = pin_windows_state_directory(&prebase_dir).ok()?;
    let session_file = get_session_file(repo_root);
    if reject_if_symlink(&session_file).is_err() {
        return None;
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = opts.open(&session_file).ok()?;
    #[cfg(windows)]
    {
        reject_windows_reparse_handle(&file).ok()?;
    }
    let mut content = String::new();
    file.read_to_string(&mut content).ok()?;
    serde_json::from_str(&content).ok()
}

pub fn remove_session(repo_root: &Path) {
    let session_file = get_session_file(repo_root);
    if reject_if_symlink(&session_file).is_ok() {
        let _ = fs::remove_file(session_file);
    }
}

/// Remove `server.json` under startup lock only if it still matches our `(pid, port, session_token)`
/// so a shutting-down instance never deletes a newer instance's session file.
pub fn remove_session_if_owned(repo_root: &Path, pid: u32, port: u16, session_token: &str) {
    let Ok(_lock) = acquire_startup_lock(repo_root) else {
        return;
    };
    if let Some(current) = read_session(repo_root) {
        if current.pid == pid
            && current.port == port
            && !session_token.is_empty()
            && current.session_token == session_token
        {
            remove_session(repo_root);
        }
    }
}

pub struct StartupLockGuard {
    #[cfg(any(unix, windows))]
    file: fs::File,
    #[cfg(windows)]
    _directory: fs::File,
    #[cfg(not(any(unix, windows)))]
    lock_path: PathBuf,
}

impl Drop for StartupLockGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            unsafe {
                libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::HANDLE;
            use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
            use windows_sys::Win32::System::IO::OVERLAPPED;
            let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
            unsafe {
                UnlockFileEx(
                    self.file.as_raw_handle() as HANDLE,
                    0,
                    1,
                    0,
                    &mut overlapped,
                );
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = fs::remove_file(&self.lock_path);
        }
    }
}

/// Acquire a repository-scoped exclusive startup lock (`.prebase/server.lock`)
/// with bounded wait to coordinate concurrent `prebase` invocations.
pub fn acquire_startup_lock(
    repo_root: &Path,
) -> Result<StartupLockGuard, Box<dyn std::error::Error + Send + Sync>> {
    #[cfg(windows)]
    let (_prebase_dir, directory) = ensure_prebase_dir_pinned(repo_root)?;
    #[cfg(not(windows))]
    let _prebase_dir = ensure_prebase_dir(repo_root)?;
    let lock_path = get_lock_file(repo_root);
    let deadline = Instant::now() + Duration::from_secs(10);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;

        reject_if_symlink(&lock_path)?;
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&lock_path)?;

        loop {
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if rc == 0 {
                return Ok(StartupLockGuard { file });
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EWOULDBLOCK)
                && err.raw_os_error() != Some(libc::EAGAIN)
            {
                return Err(err.into());
            }
            if Instant::now() >= deadline {
                return Err("Timed out waiting for PreBase startup lock".into());
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, HANDLE};
        use windows_sys::Win32::Storage::FileSystem::{
            LockFileEx, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
            FILE_SHARE_READ, FILE_SHARE_WRITE, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
            WRITE_DAC,
        };
        use windows_sys::Win32::System::IO::OVERLAPPED;

        reject_if_symlink(&lock_path)?;
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | WRITE_DAC)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&lock_path)?;
        reject_windows_reparse_handle(&file)?;
        restrict_handle_to_current_user_acl(&file)?;

        loop {
            let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
            let ok = unsafe {
                LockFileEx(
                    file.as_raw_handle() as HANDLE,
                    LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                    0,
                    1,
                    0,
                    &mut overlapped,
                )
            };
            if ok != 0 {
                return Ok(StartupLockGuard {
                    file,
                    _directory: directory,
                });
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(ERROR_LOCK_VIOLATION as i32) {
                return Err(err.into());
            }
            if Instant::now() >= deadline {
                return Err("Timed out waiting for PreBase startup lock".into());
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[cfg(not(any(unix, windows)))]
    {
        loop {
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&lock_path)
            {
                Ok(mut f) => {
                    let _ = write!(f, "{}", std::process::id());
                    return Ok(StartupLockGuard { lock_path });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    if let Ok(meta) = fs::metadata(&lock_path) {
                        if let Ok(modified) = meta.modified() {
                            if modified.elapsed().unwrap_or_default() > Duration::from_secs(30) {
                                let _ = fs::remove_file(&lock_path);
                                continue;
                            }
                        }
                    }
                    if Instant::now() >= deadline {
                        return Err("Timed out waiting for PreBase startup lock".into());
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => return Err(e.into()),
            }
        }
    }
}

#[derive(Debug)]
enum LocalHttpError {
    Timeout,
    Io(std::io::Error),
    Protocol(String),
}

impl std::fmt::Display for LocalHttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Timeout => write!(f, "Timed out communicating with local PreBase server"),
            Self::Io(e) => write!(f, "{e}"),
            Self::Protocol(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for LocalHttpError {}

async fn local_http_request_raw(
    port: u16,
    method: &str,
    path: &str,
    session_token: &str,
    body: Option<&str>,
    timeout_dur: Duration,
) -> Result<(u16, String), LocalHttpError> {
    tokio::time::timeout(timeout_dur, async move {
        let addr = format!("127.0.0.1:{port}");
        let mut stream = TcpStream::connect(&addr).await.map_err(LocalHttpError::Io)?;
        let payload = body.unwrap_or("");
        let mut req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Prebase-Session: {session_token}\r\nConnection: close\r\n"
        );
        if body.is_some() {
            req.push_str("Content-Type: application/json\r\n");
            req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
        }
        req.push_str("\r\n");
        if body.is_some() {
            req.push_str(payload);
        }

        stream
            .write_all(req.as_bytes())
            .await
            .map_err(LocalHttpError::Io)?;
        stream.flush().await.map_err(LocalHttpError::Io)?;

        let mut buf = Vec::new();
        stream
            .take(MAX_LOCAL_HTTP_RESPONSE_BYTES as u64)
            .read_to_end(&mut buf)
            .await
            .map_err(LocalHttpError::Io)?;
        let raw = String::from_utf8_lossy(&buf);

        let (head, resp_body) = raw
            .split_once("\r\n\r\n")
            .ok_or_else(|| LocalHttpError::Protocol("Malformed HTTP response from local PreBase server".into()))?;

        let status_line = head
            .lines()
            .next()
            .ok_or_else(|| LocalHttpError::Protocol("Missing HTTP status line".into()))?;
        let status_code: u16 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| LocalHttpError::Protocol("Invalid HTTP status code".into()))?;

        Ok((status_code, resp_body.to_string()))
    })
    .await
    .map_err(|_| LocalHttpError::Timeout)?
}

async fn local_http_request(
    port: u16,
    method: &str,
    path: &str,
    session_token: &str,
    body: Option<&str>,
    timeout_dur: Duration,
) -> Result<(u16, String), Box<dyn std::error::Error + Send + Sync>> {
    local_http_request_raw(port, method, path, session_token, body, timeout_dur)
        .await
        .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)
}

fn sanitize_diagnostic_text(raw: &str, max_len: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_len));
    let mut skipped_esc = false;
    for ch in raw.chars() {
        if skipped_esc {
            if ch.is_ascii_alphabetic() {
                skipped_esc = false;
            }
            continue;
        }
        if ch == '\x1b' {
            skipped_esc = true;
            continue;
        }
        if ch.is_control() {
            out.push(' ');
        } else {
            out.push(ch);
        }
        if out.len() >= max_len {
            break;
        }
    }
    out.trim().to_string()
}

fn quote_cli_arg_safe(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn check_version_compatibility(live: &LiveDaemonSession) -> Result<(), String> {
    match live.server_version.as_deref() {
        None => {
            return Err(format!(
                "running PreBase server version is unknown (legacy or unversioned); installed CLI is {CLI_VERSION}"
            ));
        }
        Some(ver) if !is_valid_semver(ver) => {
            let safe_ver = sanitize_diagnostic_text(ver, 64);
            return Err(format!(
                "running PreBase server reported malformed version '{safe_ver}'; installed CLI is {CLI_VERSION}"
            ));
        }
        Some(ver) if ver != CLI_VERSION => {
            let safe_ver = sanitize_diagnostic_text(ver, 64);
            return Err(format!(
                "running PreBase server version '{safe_ver}' does not match installed CLI version '{CLI_VERSION}'"
            ));
        }
        Some(_) => {}
    }

    match live.server_protocol_version {
        None => Err(format!(
            "running PreBase server did not report a protocol version; installed CLI requires protocol v{}",
            prebase_server::DAEMON_PROTOCOL_VERSION
        )),
        Some(proto) if proto != prebase_server::DAEMON_PROTOCOL_VERSION => Err(format!(
            "running PreBase server protocol v{proto} does not match installed CLI protocol v{}",
            prebase_server::DAEMON_PROTOCOL_VERSION
        )),
        Some(_) => Ok(()),
    }
}

pub fn format_version_mismatch_error(
    live: &LiveDaemonSession,
    canonical_root: &Path,
    reason: &str,
) -> String {
    let running_ver = live
        .server_version
        .as_deref()
        .map(|v| sanitize_diagnostic_text(v, 64))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "unknown".to_string());
    let safe_reason = sanitize_diagnostic_text(reason, 256);
    let safe_root = quote_cli_arg_safe(&canonical_root.display().to_string());
    format!(
        "Cannot reuse running PreBase server for {} (PID {}, port {}): {}.\n  Running server version:   {}\n  Installed CLI version:    {}\n  Stop the old server first, then start the updated version:\n    prebase stop {}\n    prebase map {}",
        safe_root,
        live.session.pid,
        live.session.port,
        safe_reason,
        running_ver,
        CLI_VERSION,
        safe_root,
        safe_root,
    )
}

pub fn format_unreachable_session_error(session: &DaemonSession, reason: &str) -> String {
    let safe_reason = sanitize_diagnostic_text(reason, 256);
    format!(
        "Existing PreBase server (PID {}, port {}) is temporarily unreachable: {}.\n  Refusing to discard session or spawn a duplicate server.\n  Wait and retry 'prebase status', or stop it via 'prebase stop' (or Ctrl+C if running in foreground).",
        session.pid, session.port, safe_reason
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProcessLiveness {
    Alive,
    Dead,
    PermissionDenied,
    #[cfg(windows)]
    Indeterminate,
}

/// Probe stored session against OS process liveness and the running server's
/// authenticated `/api/v1/server/identity` endpoint. Never trusts persisted
/// `binary_version` over the authenticated HTTP response, and never removes a
/// session file on temporary HTTP timeout or indeterminate liveness.
pub async fn probe_live_session_with_timeout(
    repo_root: &Path,
    expected_repo_id: &str,
    http_timeout: Duration,
) -> SessionProbe {
    let Some(session) = read_session(repo_root) else {
        return SessionProbe::None;
    };

    let expected_root = repo_root.display().to_string();
    if session.session_token.is_empty()
        || session.session_token.contains(['\r', '\n'])
        || session.repo_id != expected_repo_id
        || session.root_path != expected_root
        || !is_valid_pid(session.pid)
    {
        remove_session(repo_root);
        return SessionProbe::None;
    }

    let liveness = probe_process_liveness(session.pid);
    if liveness == ProcessLiveness::Dead {
        remove_session(repo_root);
        return SessionProbe::None;
    }
    if liveness == ProcessLiveness::Alive && is_definitely_unrelated_process(session.pid) {
        remove_session(repo_root);
        return SessionProbe::None;
    }

    match local_http_request_raw(
        session.port,
        "GET",
        "/api/v1/server/identity",
        &session.session_token,
        None,
        http_timeout,
    )
    .await
    {
        Ok((200, body)) => {
            if let Ok(id) = serde_json::from_str::<ServerIdentityResult>(&body) {
                if id.repository_id == expected_repo_id
                    && id.canonical_root == expected_root
                    && id.pid == session.pid
                    && id.port == session.port
                {
                    return SessionProbe::Active(LiveDaemonSession {
                        session,
                        server_version: id.version,
                        server_protocol_version: id.protocol_version,
                    });
                }
                // Authenticated response explicitly identifies a different server/repo/pid/port.
                remove_session(repo_root);
                return SessionProbe::None;
            }
            // Malformed HTTP 200 payload from an endpoint that did not reject our token:
            // preserve server.json and fail closed rather than risking duplicate startup.
            SessionProbe::Unreachable {
                reason: "PreBase server returned malformed HTTP 200 identity payload".to_string(),
                session,
            }
        }
        Ok((401 | 403, _)) => {
            remove_session(repo_root);
            SessionProbe::None
        }
        Ok((status, _)) => SessionProbe::Unreachable {
            reason: format!(
                "PreBase server on port {} returned unexpected status HTTP {status}",
                session.port
            ),
            session,
        },
        Err(LocalHttpError::Timeout) => SessionProbe::Unreachable {
            reason: format!(
                "Timed out querying authenticated server identity on port {}",
                session.port
            ),
            session,
        },
        Err(LocalHttpError::Io(io_err)) => {
            let post_liveness = probe_process_liveness(session.pid);
            if post_liveness == ProcessLiveness::Dead {
                remove_session(repo_root);
                SessionProbe::None
            } else {
                SessionProbe::Unreachable {
                    reason: format!(
                        "Could not reach PreBase server on port {} ({})",
                        session.port, io_err
                    ),
                    session,
                }
            }
        }
        Err(LocalHttpError::Protocol(msg)) => {
            if probe_process_liveness(session.pid) == ProcessLiveness::Dead {
                remove_session(repo_root);
                SessionProbe::None
            } else {
                SessionProbe::Unreachable {
                    reason: msg,
                    session,
                }
            }
        }
    }
}

pub async fn probe_live_session(repo_root: &Path, expected_repo_id: &str) -> SessionProbe {
    probe_live_session_with_timeout(repo_root, expected_repo_id, Duration::from_millis(1200)).await
}

/// Compatibility helper returning the live `DaemonSession` only when an authenticated
/// server is active (regardless of version; compatibility is checked separately).
#[cfg(test)]
pub async fn validate_live_session(
    repo_root: &Path,
    expected_repo_id: &str,
) -> Option<DaemonSession> {
    match probe_live_session(repo_root, expected_repo_id).await {
        SessionProbe::Active(live) => Some(live.session),
        SessionProbe::Unreachable { .. } | SessionProbe::None => None,
    }
}

pub async fn navigate_existing_workspace(
    session: &DaemonSession,
    view: &str,
    focus: Option<&str>,
) -> Result<NavigateResult, Box<dyn std::error::Error + Send + Sync>> {
    let body = serde_json::json!({
        "view": view,
        "focus": focus,
        "timeout_ms": 1500,
    })
    .to_string();

    let (status, resp_body) = local_http_request(
        session.port,
        "POST",
        "/api/v1/workspace/navigate",
        &session.session_token,
        Some(&body),
        Duration::from_millis(4500),
    )
    .await?;

    if status != 200 {
        return Err(format!("Workspace navigation failed (HTTP {status}): {resp_body}").into());
    }

    Ok(serde_json::from_str(&resp_body)?)
}

pub async fn mint_bootstrap_token(
    session: &DaemonSession,
    mark_launch_pending: bool,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let body = serde_json::json!({
        "mark_launch_pending": mark_launch_pending,
    })
    .to_string();
    let (status, resp_body) = local_http_request(
        session.port,
        "POST",
        "/api/v1/auth/bootstrap",
        &session.session_token,
        Some(&body),
        Duration::from_millis(1000),
    )
    .await?;

    if status != 200 {
        return Err(format!("Failed to mint bootstrap token (HTTP {status}): {resp_body}").into());
    }

    let parsed: MintBootstrapResult = serde_json::from_str(&resp_body)?;
    Ok(parsed.bootstrap_token)
}

async fn request_authenticated_shutdown(
    session: &DaemonSession,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let (status, resp_body) = local_http_request(
        session.port,
        "POST",
        "/api/v1/server/shutdown",
        &session.session_token,
        Some("{}"),
        Duration::from_millis(1500),
    )
    .await?;

    if status != 200 {
        return Err(format!("Server shutdown failed (HTTP {status}): {resp_body}").into());
    }

    let parsed: ServerShutdownResult = serde_json::from_str(&resp_body)?;
    Ok(parsed.shutting_down)
}

fn is_valid_pid(pid: u32) -> bool {
    pid > 0 && pid <= i32::MAX as u32
}

#[cfg(unix)]
fn is_prebase_comm(comm: &str) -> bool {
    let trimmed = comm.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Some(base) = Path::new(trimmed).file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if base == "prebase" {
        return true;
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_name) = exe.file_name().and_then(|n| n.to_str()) {
            if base == exe_name || (base.len() == 15 && exe_name.starts_with(base)) {
                return true;
            }
        }
    }
    false
}

#[cfg(unix)]
fn probe_process_liveness(pid: u32) -> ProcessLiveness {
    if !is_valid_pid(pid) {
        return ProcessLiveness::Dead;
    }
    let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if res == 0 {
        if has_process_exited(pid) {
            ProcessLiveness::Dead
        } else {
            ProcessLiveness::Alive
        }
    } else {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EPERM) {
            ProcessLiveness::PermissionDenied
        } else {
            ProcessLiveness::Dead
        }
    }
}

#[cfg(all(unix, test))]
pub fn is_process_running(pid: u32) -> bool {
    probe_process_liveness(pid) == ProcessLiveness::Alive
}

#[cfg(unix)]
fn has_process_exited(pid: u32) -> bool {
    if !is_valid_pid(pid) {
        return true;
    }
    let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if res != 0 {
        let err = std::io::Error::last_os_error();
        return err.raw_os_error() != Some(libc::EPERM);
    }
    // On macOS/Unix, kill(pid, 0) returns 0 for zombie ('Z') processes that have already
    // terminated and released all resources while awaiting parent/init reaping.
    if let Ok(output) = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "stat="])
        .output()
    {
        if !output.status.success() {
            return true;
        }
        let stat = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return stat.is_empty() || stat.starts_with('Z');
    }
    false
}

#[cfg(unix)]
fn is_definitely_unrelated_process(pid: u32) -> bool {
    if let Ok(output) = std::process::Command::new("ps")
        .env("LC_ALL", "C")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
    {
        if output.status.success() {
            let comm = String::from_utf8_lossy(&output.stdout);
            let trimmed = comm.trim();
            if !trimmed.is_empty() {
                return !is_prebase_comm(trimmed);
            }
        }
    }
    false
}

#[cfg(windows)]
fn reject_windows_reparse_handle(file: &fs::File) -> std::io::Result<()> {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Refusing reparse-point state handle",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn open_windows_acl_handle(path: &Path) -> std::io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, READ_CONTROL, WRITE_DAC,
    };
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    reject_windows_reparse_handle(&file)?;
    Ok(file)
}

#[cfg(windows)]
fn pin_windows_state_directory(
    path: &Path,
) -> Result<fs::File, Box<dyn std::error::Error + Send + Sync>> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    // FILE_LIST_DIRECTORY sets ReadAccess in NT's SHARE_ACCESS tracker so omitting
    // FILE_SHARE_DELETE blocks directory rename/delete while allowing concurrent
    // read_dir, pinning, and child-file I/O.
    let file = OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    reject_windows_reparse_handle(&file)?;
    if !file.metadata()?.is_dir() {
        return Err("PreBase state path is not a directory".into());
    }
    Ok(file)
}

#[cfg(windows)]
fn restrict_to_current_user_acl(
    path: &Path,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let file = open_windows_acl_handle(path)?;
    restrict_handle_to_current_user_acl(&file)
}

#[cfg(windows)]
fn restrict_handle_to_current_user_acl(
    file: &fs::File,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE, HLOCAL};
    use windows_sys::Win32::Security::Authorization::{
        SetEntriesInAclW, SetSecurityInfo, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE,
        SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, ACL, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION,
        OBJECT_INHERIT_ACE, PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err("Failed to open current process token for ACL hardening".into());
        }
        let mut needed: u32 = 0;
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
        if needed == 0 {
            CloseHandle(token);
            return Err("Failed to query current user token size".into());
        }
        let mut buf = vec![0u64; (needed as usize).div_ceil(8)];
        if GetTokenInformation(
            token,
            TokenUser,
            buf.as_mut_ptr() as *mut _,
            needed,
            &mut needed,
        ) == 0
        {
            CloseHandle(token);
            return Err("Failed to read current user SID".into());
        }
        let token_user = &*(buf.as_ptr() as *const TOKEN_USER);
        let user_sid = token_user.User.Sid;

        let ea = EXPLICIT_ACCESS_W {
            grfAccessPermissions: FILE_ALL_ACCESS,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_USER,
                ptstrName: user_sid as *mut u16,
            },
        };

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let acl_res = SetEntriesInAclW(1, &ea, std::ptr::null_mut(), &mut new_dacl);
        CloseHandle(token);
        if acl_res != ERROR_SUCCESS {
            return Err(format!("SetEntriesInAclW failed with code {acl_res}").into());
        }

        let set_res = SetSecurityInfo(
            file.as_raw_handle() as HANDLE,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            new_dacl,
            std::ptr::null_mut(),
        );
        if !new_dacl.is_null() {
            LocalFree(new_dacl as HLOCAL);
        }
        if set_res != ERROR_SUCCESS {
            return Err(format!("SetSecurityInfo failed with code {set_res}").into());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn is_prebase_image_path(full_path: &str) -> bool {
    let p = Path::new(full_path);
    if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
        if name.eq_ignore_ascii_case("prebase.exe") {
            return true;
        }
    }
    if let Ok(expected) = std::env::current_exe() {
        return p
            .to_string_lossy()
            .eq_ignore_ascii_case(&expected.to_string_lossy());
    }
    false
}

#[cfg(windows)]
struct OwnedProcessHandle(isize);

#[cfg(windows)]
impl OwnedProcessHandle {
    fn open_verified(pid: u32) -> Result<Option<Self>, String> {
        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0,
            WAIT_TIMEOUT,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        };
        if !is_valid_pid(pid) {
            return Ok(None);
        }
        unsafe {
            let handle = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            );
            if handle.is_null() {
                let err = GetLastError();
                if err == ERROR_ACCESS_DENIED {
                    return Err("Access denied opening PreBase server process handle".into());
                }
                if err == ERROR_INVALID_PARAMETER {
                    return Ok(None);
                }
                return Err(format!(
                    "Failed to open PreBase server process handle for PID {pid} (Windows error {err})"
                ));
            }
            let wait = WaitForSingleObject(handle, 0);
            if wait == WAIT_OBJECT_0 {
                CloseHandle(handle);
                return Ok(None);
            }
            if wait != WAIT_TIMEOUT {
                CloseHandle(handle);
                return Err(format!(
                    "Unexpected WaitForSingleObject status {wait} on PID {pid}"
                ));
            }
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
            if ok == 0 || len == 0 {
                CloseHandle(handle);
                return Err(format!(
                    "Could not verify executable path for PreBase PID {pid}"
                ));
            }
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            if !is_prebase_image_path(&full) {
                CloseHandle(handle);
                return Err(format!(
                    "Refusing to stop PID {pid}: executable '{full}' is not PreBase"
                ));
            }
            Ok(Some(Self(handle as isize)))
        }
    }

    fn wait_for_exit(&self, timeout: Duration) -> bool {
        use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::WaitForSingleObject;
        let ms = timeout.as_millis().min(u32::MAX as u128 - 1) as u32;
        unsafe { WaitForSingleObject(self.0 as HANDLE, ms) == WAIT_OBJECT_0 }
    }
}

#[cfg(windows)]
impl Drop for OwnedProcessHandle {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        if self.0 != 0 {
            unsafe {
                CloseHandle(self.0 as HANDLE);
            }
        }
    }
}

#[cfg(windows)]
fn probe_process_liveness(pid: u32) -> ProcessLiveness {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };
    if !is_valid_pid(pid) {
        return ProcessLiveness::Dead;
    }
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if handle.is_null() {
            let err = GetLastError();
            if err == ERROR_ACCESS_DENIED {
                return ProcessLiveness::PermissionDenied;
            }
            if err == ERROR_INVALID_PARAMETER {
                return ProcessLiveness::Dead;
            }
            return ProcessLiveness::Indeterminate;
        }
        let wait = WaitForSingleObject(handle, 0);
        CloseHandle(handle);
        if wait == WAIT_TIMEOUT {
            ProcessLiveness::Alive
        } else if wait == WAIT_OBJECT_0 {
            ProcessLiveness::Dead
        } else {
            ProcessLiveness::Indeterminate
        }
    }
}

#[cfg(windows)]
fn is_definitely_unrelated_process(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };
    if !is_valid_pid(pid) {
        return true;
    }
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if handle.is_null() {
            return false;
        }
        if WaitForSingleObject(handle, 0) != WAIT_TIMEOUT {
            CloseHandle(handle);
            return false;
        }
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(handle);
        if ok == 0 || len == 0 {
            return false;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        !is_prebase_image_path(&full)
    }
}

#[cfg(all(windows, test))]
pub fn is_process_running(pid: u32) -> bool {
    probe_process_liveness(pid) == ProcessLiveness::Alive
}

#[cfg(all(windows, test))]
pub fn is_prebase_process(pid: u32) -> bool {
    if probe_process_liveness(pid) != ProcessLiveness::Alive {
        return false;
    }
    !is_definitely_unrelated_process(pid)
}

#[cfg(not(any(unix, windows)))]
fn probe_process_liveness(pid: u32) -> ProcessLiveness {
    if is_valid_pid(pid) {
        ProcessLiveness::Alive
    } else {
        ProcessLiveness::Dead
    }
}

#[cfg(not(any(unix, windows)))]
fn is_definitely_unrelated_process(_pid: u32) -> bool {
    false
}

pub fn format_status_json(probe: &SessionProbe) -> serde_json::Value {
    match probe {
        SessionProbe::Active(live) => {
            let compat = check_version_compatibility(live);
            let s = &live.session;
            serde_json::json!({
                "active": true,
                "compatible": compat.is_ok(),
                "compatibility_reason": compat.err(),
                "client_version": CLI_VERSION,
                "server_version": live.server_version,
                "client_protocol_version": prebase_server::DAEMON_PROTOCOL_VERSION,
                "server_protocol_version": live.server_protocol_version,
                "session": {
                    "pid": s.pid,
                    "port": s.port,
                    "root_path": s.root_path,
                    "repo_id": s.repo_id,
                    "startup_time": s.startup_time,
                    "watch_filesystem": s.watch_filesystem,
                    "binary_version": live.server_version,
                    "protocol_version": live.server_protocol_version,
                },
            })
        }
        SessionProbe::Unreachable { session, reason } => {
            serde_json::json!({
                "active": false,
                "unreachable": true,
                "reason": reason,
                "client_version": CLI_VERSION,
                "client_protocol_version": prebase_server::DAEMON_PROTOCOL_VERSION,
                "session": {
                    "pid": session.pid,
                    "port": session.port,
                    "root_path": session.root_path,
                    "repo_id": session.repo_id,
                    "startup_time": session.startup_time,
                    "watch_filesystem": session.watch_filesystem,
                },
            })
        }
        SessionProbe::None => {
            serde_json::json!({
                "active": false,
                "client_version": CLI_VERSION,
                "client_protocol_version": prebase_server::DAEMON_PROTOCOL_VERSION,
                "session": serde_json::Value::Null,
            })
        }
    }
}

pub async fn run_status(
    canonical_root: &Path,
    repo_id: &str,
    json: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let _lock = acquire_startup_lock(canonical_root)?;
    let probe = probe_live_session(canonical_root, repo_id).await;

    if json {
        let out = format_status_json(&probe);
        println!("{}", serde_json::to_string_pretty(&out)?);
        if let SessionProbe::Unreachable { session, reason } = probe {
            return Err(format_unreachable_session_error(&session, &reason).into());
        }
        return Ok(());
    }

    match &probe {
        SessionProbe::Active(live) => {
            let s = &live.session;
            let server_ver = live.server_version.as_deref().unwrap_or("unknown");
            let compat = check_version_compatibility(live);
            if compat.is_ok() {
                println!("PreBase background server is ACTIVE.");
            } else {
                println!("PreBase background server is ACTIVE (version/protocol mismatch).");
            }
            println!("  PID:               {}", s.pid);
            println!("  Port:              {}", s.port);
            println!("  Root:              {}", s.root_path);
            println!("  Installed CLI:     {}", CLI_VERSION);
            println!("  Running server:    {}", server_ver);
            if let Err(reason) = compat {
                println!("  Compatibility:     incompatible ({})", reason);
                println!(
                    "  Action:            Run 'prebase stop \"{}\"' before 'prebase map \"{}\"'",
                    canonical_root.display(),
                    canonical_root.display()
                );
            } else {
                println!("  Compatibility:     compatible");
            }
        }
        SessionProbe::Unreachable { session, reason } => {
            eprintln!("{}", format_unreachable_session_error(session, reason));
            return Err(format_unreachable_session_error(session, reason).into());
        }
        SessionProbe::None => {
            println!(
                "No active PreBase background server for '{}' (installed CLI {}).",
                canonical_root.display(),
                CLI_VERSION
            );
        }
    }

    Ok(())
}

pub async fn run_stop(
    canonical_root: &Path,
    repo_id: &str,
    json: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let lock = acquire_startup_lock(canonical_root)?;
    let probe = probe_live_session(canonical_root, repo_id).await;

    match probe {
        SessionProbe::Active(live) => {
            let s = live.session;

            #[cfg(windows)]
            let win_handle = match OwnedProcessHandle::open_verified(s.pid) {
                Ok(h) => h,
                Err(reason) => {
                    drop(lock);
                    if json {
                        println!(
                            "{}",
                            serde_json::json!({ "stopped": false, "pid": s.pid, "reason": reason })
                        );
                    } else {
                        eprintln!(
                            "Error: Failed to verify PreBase server (PID {}): {}",
                            s.pid, reason
                        );
                    }
                    return Err(reason.into());
                }
            };

            // Release startup lock before waiting for the server process to exit so
            // the server's own `remove_session_if_owned()` cannot deadlock on `server.lock`.
            drop(lock);

            let shutdown_ok = matches!(request_authenticated_shutdown(&s).await, Ok(true));

            #[cfg(unix)]
            let stopped = {
                let mut exited = false;
                if shutdown_ok {
                    // Authenticated HTTP shutdown only; never fall back to kill-by-PID (TOCTOU).
                    for _ in 0..50 {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        if has_process_exited(s.pid) {
                            exited = true;
                            break;
                        }
                    }
                }
                exited
            };

            #[cfg(windows)]
            let stopped = {
                if !shutdown_ok {
                    false
                } else {
                    match win_handle {
                        None => probe_process_liveness(s.pid) == ProcessLiveness::Dead,
                        Some(handle) => tokio::task::spawn_blocking(move || {
                            handle.wait_for_exit(Duration::from_secs(10))
                        })
                        .await
                        .unwrap_or(false),
                    }
                }
            };

            #[cfg(not(any(unix, windows)))]
            let stopped = false;

            if !stopped {
                let reason = if !shutdown_ok {
                    "Authenticated shutdown request was not acknowledged"
                } else {
                    "Server process did not exit within timeout"
                };
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "stopped": false, "pid": s.pid, "reason": reason })
                    );
                } else {
                    eprintln!(
                        "Error: Failed to stop PreBase server (PID {}): {}.",
                        s.pid, reason
                    );
                }
                return Err(
                    format!("PreBase server (PID {}) did not exit: {}", s.pid, reason).into(),
                );
            }

            remove_session_if_owned(canonical_root, s.pid, s.port, &s.session_token);
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "stopped": true,
                        "pid": s.pid,
                        "server_version": live.server_version,
                    })
                );
            } else {
                println!("Stopped PreBase server (PID {}).", s.pid);
            }
        }
        SessionProbe::Unreachable { session, reason } => {
            drop(lock);
            let msg = format_unreachable_session_error(&session, &reason);
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "stopped": false,
                        "pid": session.pid,
                        "port": session.port,
                        "unreachable": true,
                        "reason": reason,
                    })
                );
            } else {
                eprintln!("Error: {msg}");
            }
            return Err(msg.into());
        }
        SessionProbe::None => {
            drop(lock);
            if json {
                println!(
                    "{}",
                    serde_json::json!({ "stopped": false, "reason": "No active session" })
                );
            } else {
                println!(
                    "No active PreBase session found for '{}'.",
                    canonical_root.display()
                );
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use prebase_server::start_server;

    #[test]
    fn test_save_session_atomic_0600_and_lock() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();

        let guard = acquire_startup_lock(&root).unwrap();
        save_session(&root, 12345, 8888, "repo-1", true, "secret-tok").unwrap();
        drop(guard);

        let session_file = get_session_file(&root);
        assert!(session_file.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&session_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "server.json must have 0600 permissions");
            let dir_mode = fs::metadata(root.join(".prebase"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700, ".prebase dir must have 0700 permissions");
        }

        let loaded = read_session(&root).unwrap();
        assert_eq!(loaded.pid, 12345);
        assert_eq!(loaded.port, 8888);
        assert_eq!(loaded.repo_id, "repo-1");
        assert_eq!(loaded.session_token, "secret-tok");
        assert!(loaded.watch_filesystem);

        // remove_session_if_owned requires matching pid, port, and session_token
        remove_session_if_owned(&root, 99999, 8888, "secret-tok");
        assert!(get_session_file(&root).exists());
        remove_session_if_owned(&root, 12345, 8888, "wrong-tok");
        assert!(get_session_file(&root).exists());
        remove_session_if_owned(&root, 12345, 8888, "secret-tok");
        assert!(!get_session_file(&root).exists());
    }

    #[tokio::test]
    async fn test_validate_live_session_and_multi_repo_isolation() {
        let temp_a = tempfile::tempdir().unwrap();
        let temp_b = tempfile::tempdir().unwrap();
        let root_a = temp_a.path().canonicalize().unwrap();
        let root_b = temp_b.path().canonicalize().unwrap();

        let server_a = start_server(
            root_a.clone(),
            "repo-a".into(),
            "repo-id-a".into(),
            None,
            false,
        )
        .await
        .unwrap();

        // Save stale session (dead PID) -> validate_live_session cleans it up
        save_session(
            &root_a,
            999_999_999,
            server_a.port,
            "repo-id-a",
            false,
            &server_a.session_token,
        )
        .unwrap();
        assert!(validate_live_session(&root_a, "repo-id-a").await.is_none());
        assert!(!get_session_file(&root_a).exists());

        // Multi-repo isolation: repo-b pointing at repo-a must reject and clean up!
        save_session(
            &root_b,
            std::process::id(),
            server_a.port,
            "repo-id-a",
            false,
            &server_a.session_token,
        )
        .unwrap();
        assert!(validate_live_session(&root_b, "repo-id-b").await.is_none());
        assert!(!get_session_file(&root_b).exists());

        // Test mint_bootstrap_token and navigate_existing_workspace against live server_a
        let session = DaemonSession {
            pid: std::process::id(),
            port: server_a.port,
            root_path: root_a.display().to_string(),
            repo_id: "repo-id-a".into(),
            startup_time: 0,
            watch_filesystem: false,
            session_token: server_a.session_token.clone(),
            binary_version: Some(CLI_VERSION.to_string()),
            protocol_version: Some(prebase_server::DAEMON_PROTOCOL_VERSION),
        };
        let boot = mint_bootstrap_token(&session, false).await.unwrap();
        assert!(!boot.is_empty());

        let nav = navigate_existing_workspace(&session, "2d", Some("src/main.rs"))
            .await
            .unwrap();
        assert!(!nav.acknowledged);
        assert_eq!(nav.active_clients, 0);

        let _ = server_a.shutdown_tx.send(());
    }

    #[test]
    fn test_legacy_and_malformed_session_backward_decoding() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let prebase_dir = root.join(".prebase");
        fs::create_dir_all(&prebase_dir).unwrap();

        // Legacy session JSON without binary_version or protocol_version
        let legacy_json = serde_json::json!({
            "pid": 4242,
            "port": 9001,
            "root_path": root.display().to_string(),
            "repo_id": "repo-legacy",
            "startup_time": 123456,
            "watch_filesystem": true,
            "session_token": "tok-legacy"
        });
        fs::write(
            get_session_file(&root),
            serde_json::to_string(&legacy_json).unwrap(),
        )
        .unwrap();
        let decoded = read_session(&root).expect("legacy session must decode");
        assert_eq!(decoded.pid, 4242);
        assert_eq!(decoded.binary_version, None);
        assert_eq!(decoded.protocol_version, None);

        // Malformed binary_version/protocol_version types degrade cleanly to None
        let malformed_json = serde_json::json!({
            "pid": 4242,
            "port": 9001,
            "root_path": root.display().to_string(),
            "repo_id": "repo-legacy",
            "startup_time": 123456,
            "watch_filesystem": false,
            "session_token": "tok-malformed",
            "binary_version": 12345,
            "protocol_version": "bad-proto"
        });
        fs::write(
            get_session_file(&root),
            serde_json::to_string(&malformed_json).unwrap(),
        )
        .unwrap();
        let decoded_bad = read_session(&root).expect("malformed optional fields must decode");
        assert_eq!(decoded_bad.binary_version, None);
        assert_eq!(decoded_bad.protocol_version, None);
    }

    async fn spawn_mock_identity_server(
        response_status: &str,
        response_body: String,
    ) -> (u16, tokio::sync::oneshot::Sender<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let status_owned = response_status.to_string();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        let Ok((mut stream, _)) = accept_res else { break; };
                        let mut req_buf = [0u8; 2048];
                        let _ = stream.read(&mut req_buf).await;
                        let resp = format!(
                            "HTTP/1.1 {status_owned}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            response_body.len(),
                            response_body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                    }
                }
            }
        });
        (port, stop_tx)
    }

    #[tokio::test]
    async fn test_server_identity_version_authority_and_compatibility_matrix() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let pid = std::process::id();

        // 1. Forged server.json matching CLI_VERSION MUST NOT override running server's 0.0.9 identity
        let mismatch_body = serde_json::json!({
            "pid": pid,
            "port": 0, // overwritten below
            "repository_id": "repo-auth",
            "canonical_root": root.display().to_string(),
            "version": "0.0.9",
            "protocol_version": 1
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let mut body_val = mismatch_body.clone();
        body_val["port"] = serde_json::json!(port);

        // Bind exact port via helper using manual listener so port matches response
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .unwrap();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let body_str = body_val.to_string();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        let Ok((mut stream, _)) = accept_res else { break; };
                        let mut req_buf = [0u8; 2048];
                        let _ = stream.read(&mut req_buf).await;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body_str.len(),
                            body_str
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                    }
                }
            }
        });

        save_session(&root, pid, port, "repo-auth", true, "secret-tok-xyz").unwrap();
        let probe = probe_live_session(&root, "repo-auth").await;
        let SessionProbe::Active(live) = probe else {
            panic!("Expected authenticated mismatch to remain Active, got {probe:?}");
        };
        assert_eq!(live.server_version.as_deref(), Some("0.0.9"));
        let compat = check_version_compatibility(&live);
        assert!(compat.is_err());
        let status_json = format_status_json(&SessionProbe::Active(live.clone()));
        assert_eq!(status_json["active"], serde_json::json!(true));
        assert_eq!(status_json["compatible"], serde_json::json!(false));
        assert_eq!(
            status_json["client_version"],
            serde_json::json!(CLI_VERSION)
        );
        assert_eq!(status_json["server_version"], serde_json::json!("0.0.9"));
        assert!(!status_json.to_string().contains("secret-tok-xyz"));
        let mismatch_err = format_version_mismatch_error(&live, &root, &compat.unwrap_err());
        assert!(mismatch_err.contains("0.0.9"));
        assert!(mismatch_err.contains(CLI_VERSION));
        assert!(mismatch_err.contains("prebase stop"));
        assert!(!mismatch_err.contains("secret-tok-xyz"));
        let _ = stop_tx.send(());

        // 2. Legacy unversioned / malformed identity response stays Active (so stop works) but refuses reuse
        for bad_ver in [
            serde_json::Value::Null,
            serde_json::json!(123),
            serde_json::json!("not-semver"),
        ] {
            let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port2 = listener2.local_addr().unwrap().port();
            let (stop2_tx, mut stop2_rx) = tokio::sync::oneshot::channel::<()>();
            let b = serde_json::json!({
                "pid": pid,
                "port": port2,
                "repository_id": "repo-auth",
                "canonical_root": root.display().to_string(),
                "version": bad_ver,
                "protocol_version": 1
            })
            .to_string();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = &mut stop2_rx => break,
                        accept_res = listener2.accept() => {
                            let Ok((mut stream, _)) = accept_res else { break; };
                            let mut req_buf = [0u8; 2048];
                            let _ = stream.read(&mut req_buf).await;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                b.len(), b
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.shutdown().await;
                        }
                    }
                }
            });
            save_session(&root, pid, port2, "repo-auth", true, "secret-tok-xyz").unwrap();
            let SessionProbe::Active(live2) = probe_live_session(&root, "repo-auth").await else {
                panic!("Expected Active for legacy/malformed server");
            };
            assert!(check_version_compatibility(&live2).is_err());
            let _ = stop2_tx.send(());
        }

        // 3. Stale server.json binary_version is ignored when live server responds with matching version
        let live_server = start_server(
            root.clone(),
            "repo-auth".into(),
            "repo-auth".into(),
            None,
            false,
        )
        .await
        .unwrap();
        let stale_json = serde_json::json!({
            "pid": pid,
            "port": live_server.port,
            "root_path": root.display().to_string(),
            "repo_id": "repo-auth",
            "startup_time": 123,
            "watch_filesystem": false,
            "session_token": live_server.session_token,
            "binary_version": "0.0.1-stale",
            "protocol_version": 99
        });
        fs::write(get_session_file(&root), stale_json.to_string()).unwrap();
        let SessionProbe::Active(live3) = probe_live_session(&root, "repo-auth").await else {
            panic!("Expected Active against real server");
        };
        assert_eq!(live3.server_version.as_deref(), Some(CLI_VERSION));
        assert!(check_version_compatibility(&live3).is_ok());
        let _ = live_server.shutdown_tx.send(());

        // 4. Unauthorized (401) response clears stale session
        let (unauth_port, unauth_stop) =
            spawn_mock_identity_server("401 Unauthorized", "{}".into()).await;
        save_session(&root, pid, unauth_port, "repo-auth", false, "wrong-tok").unwrap();
        let probe_unauth = probe_live_session(&root, "repo-auth").await;
        assert!(matches!(probe_unauth, SessionProbe::None));
        assert!(!get_session_file(&root).exists());
        let _ = unauth_stop.send(());
    }

    #[tokio::test]
    async fn test_http_timeout_returns_unreachable_without_deleting_session() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let pid = std::process::id();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let mut held_streams = Vec::new();
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        if let Ok((stream, _)) = accept_res {
                            held_streams.push(stream);
                        }
                    }
                }
            }
        });

        save_session(&root, pid, port, "repo-timeout", false, "tok-keep").unwrap();
        let probe =
            probe_live_session_with_timeout(&root, "repo-timeout", Duration::from_millis(80)).await;
        match &probe {
            SessionProbe::Unreachable { session, reason } => {
                assert_eq!(session.pid, pid);
                assert_eq!(session.port, port);
                assert!(reason.contains("Timed out"));
            }
            other => panic!("Expected Unreachable on timeout, got {other:?}"),
        }
        assert!(
            get_session_file(&root).exists(),
            "HTTP timeout must NOT delete live session file"
        );
        let sj = format_status_json(&probe);
        assert_eq!(sj["active"], serde_json::json!(false));
        assert_eq!(sj["unreachable"], serde_json::json!(true));
        assert!(!sj.to_string().contains("tok-keep"));
        let _ = stop_tx.send(());
    }

    #[cfg(unix)]
    #[test]
    fn test_unix_exact_comm_rejects_unrelated_prebase_substring() {
        assert!(is_prebase_comm("prebase"));
        assert!(is_prebase_comm("/usr/local/bin/prebase"));
        assert!(!is_prebase_comm("prebase-helper"));
        assert!(!is_prebase_comm("/tmp/not-prebase"));
        assert!(!is_prebase_comm("sleep"));
    }

    #[cfg(windows)]
    #[test]
    fn test_windows_exact_image_rejects_unrelated_prebase_substring() {
        assert!(is_prebase_image_path(
            r"C:\Users\dev\AppData\Roaming\npm\node_modules\@prebase\cli-win32-x64\bin\prebase.exe"
        ));
        assert!(!is_prebase_image_path(r"C:\Temp\prebase-helper.exe"));
        assert!(!is_prebase_image_path(r"C:\Windows\System32\notepad.exe"));
    }

    #[cfg(unix)]
    #[test]
    fn test_symlink_protection_and_pid_guard() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let target = temp.path().join("outside");
        fs::create_dir_all(&target).unwrap();

        // Symlinked .prebase directory must be rejected
        std::os::unix::fs::symlink(&target, root.join(".prebase")).unwrap();
        assert!(ensure_prebase_dir(&root).is_err());
        assert!(read_session(&root).is_none());

        // PID sign/group guard
        assert!(!is_process_running(0));
        assert!(!is_process_running(u32::MAX));
    }

    #[cfg(windows)]
    #[test]
    fn windows_session_replace_is_atomic_and_state_handles_pin_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        save_session(
            &root,
            std::process::id(),
            12345,
            "fixture",
            false,
            "synthetic-first",
        )
        .unwrap();
        save_session(
            &root,
            std::process::id(),
            12346,
            "fixture",
            false,
            "synthetic-second",
        )
        .unwrap();
        let session = read_session(&root).unwrap();
        assert_eq!(session.port, 12346);
        assert_eq!(session.session_token, "synthetic-second");
        let directory = root.join(".prebase");
        let pin = pin_windows_state_directory(&directory).unwrap();
        let rename_err = fs::rename(&directory, root.join("moved-state"))
            .expect_err("Expected directory rename to fail while pin handle is live");
        assert!(directory.exists());
        assert!(!root.join("moved-state").exists());
        let _ = rename_err;
        assert!(fs::remove_dir(&directory).is_err());

        // Concurrent legitimate directory read/pin/session/log operations succeed under the pin.
        let second_pin = pin_windows_state_directory(&directory).unwrap();
        assert!(directory.read_dir().is_ok());
        save_session(
            &root,
            std::process::id(),
            12347,
            "fixture",
            false,
            "synthetic-third",
        )
        .unwrap();
        assert_eq!(read_session(&root).unwrap().port, 12347);
        let (_log_path, _log_file) = open_secure_log_file(&root).unwrap();
        drop(second_pin);
        drop(_log_file);
        drop(pin);
        fs::rename(&directory, root.join("moved-state")).unwrap();
        assert!(!root
            .join("moved-state")
            .read_dir()
            .unwrap()
            .any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".tmp.")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_startup_lock_pins_directory_and_allows_session_io() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let lock = acquire_startup_lock(&root).unwrap();
        let directory = root.join(".prebase");
        assert!(fs::rename(&directory, root.join("moved-locked")).is_err());
        assert!(directory.exists());
        save_session(
            &root,
            std::process::id(),
            12350,
            "fixture",
            false,
            "synthetic-locked",
        )
        .unwrap();
        assert_eq!(read_session(&root).unwrap().port, 12350);
        drop(lock);
        fs::rename(&directory, root.join("moved-locked")).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_junction_state_directory_is_rejected_without_touching_target() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let outside = root.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("marker"), "unchanged").unwrap();
        let junction = root.join(".prebase");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&outside)
            .output()
            .unwrap();
        assert!(status.status.success(), "Junction fixture creation failed");
        assert!(ensure_prebase_dir_pinned(&root).is_err());
        assert!(pin_windows_state_directory(&junction).is_err());
        assert!(read_session(&root).is_none());
        assert!(save_session(
            &root,
            std::process::id(),
            12345,
            "fixture",
            false,
            "synthetic"
        )
        .is_err());
        assert_eq!(
            fs::read_to_string(outside.join("marker")).unwrap(),
            "unchanged"
        );
        assert!(!outside.join("server.json").exists());
        fs::remove_dir(&junction).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_current_executable_identity_and_invalid_pid_guards() {
        assert!(is_prebase_process(std::process::id()));
        assert!(!is_prebase_process(0));
        assert!(!is_prebase_process(u32::MAX));
        assert!(!is_process_running(0));
        assert!(!is_process_running(u32::MAX));
    }

    #[cfg(windows)]
    #[test]
    fn windows_owned_process_handle_verification_and_rejection() {
        match OwnedProcessHandle::open_verified(0) {
            Ok(None) => {}
            Ok(Some(_)) => panic!("Expected Ok(None) for PID 0"),
            Err(e) => panic!("Unexpected error for PID 0: {e}"),
        }
        match OwnedProcessHandle::open_verified(u32::MAX) {
            Ok(None) => {}
            Ok(Some(_)) => panic!("Expected Ok(None) for u32::MAX"),
            Err(e) => panic!("Unexpected error for u32::MAX: {e}"),
        }

        let current_handle = match OwnedProcessHandle::open_verified(std::process::id()) {
            Ok(Some(h)) => h,
            Ok(None) => panic!("Expected current test process to be verifiable"),
            Err(e) => panic!("Unexpected error opening current process: {e}"),
        };
        assert!(!current_handle.wait_for_exit(Duration::from_millis(10)));

        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 6 127.0.0.1 >NUL"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn non-prebase cmd child");
        let child_pid = child.id();
        let res = OwnedProcessHandle::open_verified(child_pid);
        let _ = child.kill();
        let _ = child.wait();
        match res {
            Err(err) => assert!(err.contains("is not PreBase"), "unexpected error: {err}"),
            Ok(_) => panic!("Expected non-PreBase executable PID {child_pid} to be rejected"),
        }
    }

    #[test]
    fn test_protocol_version_and_semver_compatibility_edges() {
        assert!(is_valid_semver("0.1.0"));
        assert!(is_valid_semver("1.2.3"));
        assert!(is_valid_semver("0.1.0-alpha.1"));
        assert!(is_valid_semver("0.1.0+build.1"));
        assert!(!is_valid_semver(""));
        assert!(!is_valid_semver("01.0.0"));
        assert!(!is_valid_semver("0.01.0"));
        assert!(!is_valid_semver("0.1"));
        assert!(!is_valid_semver("0.1.0-"));
        assert!(!is_valid_semver("0.1.0-a..b"));

        let base_session = DaemonSession {
            pid: std::process::id(),
            port: 9000,
            root_path: "/tmp/repo".into(),
            repo_id: "repo-compat".into(),
            startup_time: 1,
            watch_filesystem: true,
            session_token: "tok".into(),
            binary_version: Some(CLI_VERSION.to_string()),
            protocol_version: Some(prebase_server::DAEMON_PROTOCOL_VERSION),
        };

        let ok_live = LiveDaemonSession {
            session: base_session.clone(),
            server_version: Some(CLI_VERSION.to_string()),
            server_protocol_version: Some(prebase_server::DAEMON_PROTOCOL_VERSION),
        };
        assert!(check_version_compatibility(&ok_live).is_ok());

        let missing_proto = LiveDaemonSession {
            session: base_session.clone(),
            server_version: Some(CLI_VERSION.to_string()),
            server_protocol_version: None,
        };
        let err_missing = check_version_compatibility(&missing_proto).unwrap_err();
        assert!(err_missing.contains("did not report a protocol version"));

        let wrong_proto = LiveDaemonSession {
            session: base_session.clone(),
            server_version: Some(CLI_VERSION.to_string()),
            server_protocol_version: Some(prebase_server::DAEMON_PROTOCOL_VERSION + 1),
        };
        let err_proto = check_version_compatibility(&wrong_proto).unwrap_err();
        assert!(err_proto.contains("protocol v"));

        let prerelease_ver = LiveDaemonSession {
            session: base_session,
            server_version: Some("0.1.0-alpha.1".to_string()),
            server_protocol_version: Some(prebase_server::DAEMON_PROTOCOL_VERSION),
        };
        let err_pre = check_version_compatibility(&prerelease_ver).unwrap_err();
        assert!(err_pre.contains("0.1.0-alpha.1"));
    }

    #[tokio::test]
    async fn test_unreachable_and_identity_edge_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let pid = std::process::id();

        // 1. 503 Service Unavailable with live PID -> Unreachable, session preserved
        let (port_503, stop_503) =
            spawn_mock_identity_server("503 Service Unavailable", "busy".into()).await;
        save_session(&root, pid, port_503, "repo-edge", false, "tok-503").unwrap();
        let probe_503 = probe_live_session(&root, "repo-edge").await;
        assert!(matches!(
            probe_503,
            SessionProbe::Unreachable { ref reason, .. } if reason.contains("HTTP 503")
        ));
        assert!(get_session_file(&root).exists());
        let _ = stop_503.send(());

        // 2. Malformed non-HTTP response with live PID -> Unreachable (Protocol), session preserved
        let listener_bad = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port_bad = listener_bad.local_addr().unwrap().port();
        let (stop_bad, mut rx_bad) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx_bad => break,
                    accept_res = listener_bad.accept() => {
                        if let Ok((mut stream, _)) = accept_res {
                            let mut buf = [0u8; 512];
                            let _ = stream.read(&mut buf).await;
                            let _ = stream.write_all(b"GARBAGE_NON_HTTP\r\n").await;
                            let _ = stream.shutdown().await;
                        }
                    }
                }
            }
        });
        save_session(&root, pid, port_bad, "repo-edge", false, "tok-bad").unwrap();
        let probe_bad = probe_live_session(&root, "repo-edge").await;
        assert!(matches!(
            probe_bad,
            SessionProbe::Unreachable { ref reason, .. } if reason.contains("Malformed HTTP")
        ));
        assert!(get_session_file(&root).exists());
        let _ = stop_bad.send(());

        // 3. Connection refused while PID is alive -> Unreachable (Io), session preserved
        let ephemeral = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = ephemeral.local_addr().unwrap().port();
        drop(ephemeral);
        save_session(&root, pid, closed_port, "repo-edge", false, "tok-io").unwrap();
        let probe_io = probe_live_session(&root, "repo-edge").await;
        assert!(matches!(
            probe_io,
            SessionProbe::Unreachable { ref reason, .. } if reason.contains("Could not reach PreBase server")
        ));
        assert!(get_session_file(&root).exists());

        // 4. 403 Forbidden -> clears session and returns None
        let (port_403, stop_403) = spawn_mock_identity_server("403 Forbidden", "{}".into()).await;
        save_session(&root, pid, port_403, "repo-edge", false, "tok-403").unwrap();
        assert!(matches!(
            probe_live_session(&root, "repo-edge").await,
            SessionProbe::None
        ));
        assert!(!get_session_file(&root).exists());
        let _ = stop_403.send(());

        // 5. Identity response with mismatched PID -> clears session and returns None
        let listener_mismatch = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port_mm = listener_mismatch.local_addr().unwrap().port();
        let body_mm = serde_json::json!({
            "pid": pid + 1,
            "port": port_mm,
            "repository_id": "repo-edge",
            "canonical_root": root.display().to_string(),
            "version": CLI_VERSION,
            "protocol_version": prebase_server::DAEMON_PROTOCOL_VERSION,
        })
        .to_string();
        let (stop_mm, mut rx_mm) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx_mm => break,
                    accept_res = listener_mismatch.accept() => {
                        if let Ok((mut stream, _)) = accept_res {
                            let mut buf = [0u8; 1024];
                            let _ = stream.read(&mut buf).await;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body_mm.len(),
                                body_mm
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.shutdown().await;
                        }
                    }
                }
            }
        });
        save_session(&root, pid, port_mm, "repo-edge", false, "tok-mm").unwrap();
        assert!(matches!(
            probe_live_session(&root, "repo-edge").await,
            SessionProbe::None
        ));
        assert!(!get_session_file(&root).exists());
        let _ = stop_mm.send(());
    }

    #[tokio::test]
    async fn test_run_status_and_run_stop_unreachable_and_failed_shutdown_preserve_session() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let pid = std::process::id();

        // No session -> both status and stop succeed idempotently
        run_status(&root, "repo-cmd", true).await.unwrap();
        run_status(&root, "repo-cmd", false).await.unwrap();
        run_stop(&root, "repo-cmd", true).await.unwrap();
        run_stop(&root, "repo-cmd", false).await.unwrap();

        // Unreachable session (connection refused with live PID) -> run_status & run_stop err without deleting server.json
        let ephemeral = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = ephemeral.local_addr().unwrap().port();
        drop(ephemeral);
        save_session(&root, pid, closed_port, "repo-cmd", false, "tok-keep").unwrap();

        assert!(run_status(&root, "repo-cmd", true).await.is_err());
        assert!(get_session_file(&root).exists());
        assert!(run_status(&root, "repo-cmd", false).await.is_err());
        assert!(get_session_file(&root).exists());
        assert!(run_stop(&root, "repo-cmd", true).await.is_err());
        assert!(get_session_file(&root).exists());
        assert!(run_stop(&root, "repo-cmd", false).await.is_err());
        assert!(get_session_file(&root).exists());

        // Active mock server whose /api/v1/server/shutdown returns shutting_down: false -> run_stop errors & preserves session
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let id_body = serde_json::json!({
            "pid": pid,
            "port": port,
            "repository_id": "repo-cmd",
            "canonical_root": root.display().to_string(),
            "version": "0.0.9",
            "protocol_version": 1
        })
        .to_string();
        let shut_body = serde_json::json!({ "shutting_down": false, "pid": pid }).to_string();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        if let Ok((mut stream, _)) = accept_res {
                            let mut buf = [0u8; 2048];
                            let n = stream.read(&mut buf).await.unwrap_or(0);
                            let req = String::from_utf8_lossy(&buf[..n]);
                            let body = if req.contains("/api/v1/server/shutdown") {
                                &shut_body
                            } else {
                                &id_body
                            };
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.shutdown().await;
                        }
                    }
                }
            }
        });

        save_session(&root, pid, port, "repo-cmd", false, "tok-keep").unwrap();
        let stop_err = run_stop(&root, "repo-cmd", true).await.unwrap_err();
        assert!(stop_err.to_string().contains("not acknowledged"));
        assert!(get_session_file(&root).exists());
        let _ = stop_tx.send(());
    }

    #[test]
    fn test_diagnostic_sanitization_and_safe_quoting() {
        let dirty = "\x1b[31m0.1.0\r\nFAKE\x07";
        let clean = sanitize_diagnostic_text(dirty, 64);
        assert!(!clean.contains('\x1b'));
        assert!(!clean.contains('\r'));
        assert!(!clean.contains('\n'));
        assert!(!clean.contains('\x07'));
        assert!(clean.contains("0.1.0"));
        assert_eq!(sanitize_diagnostic_text(&"a".repeat(200), 64).len(), 64);
        assert_eq!(quote_cli_arg_safe("/tmp/a'b $(id)"), "'/tmp/a'\\''b $(id)'");
    }

    #[tokio::test]
    async fn test_probe_preserves_session_on_authenticated_malformed_200_json() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let pid = std::process::id();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        if let Ok((mut stream, _)) = accept_res {
                            let mut buf = [0u8; 2048];
                            let _ = stream.read(&mut buf).await;
                            let body = "{not-valid-json";
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.shutdown().await;
                        }
                    }
                }
            }
        });

        save_session(&root, pid, port, "repo-mal", false, "tok-mal").unwrap();
        let probe = probe_live_session(&root, "repo-mal").await;
        assert!(
            matches!(probe, SessionProbe::Unreachable { .. }),
            "Expected malformed HTTP 200 to fail closed as Unreachable, got {probe:?}"
        );
        assert!(
            get_session_file(&root).exists(),
            "server.json must be preserved on malformed authenticated HTTP 200"
        );
        let _ = stop_tx.send(());
    }
}
