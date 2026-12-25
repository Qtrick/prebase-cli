use std::io::Read;
use std::path::{Path, PathBuf};
use thiserror::Error;
use tracing::warn;

use crate::scanner::RepositoryScanner;

/// Storage-independent read-only source access for repository analysis.
/// Allows the same analyzer and config loaders to read from either the
/// physical working tree or an immutable committed Git tree without fallback.
pub trait RepoContentSource: Send + Sync {
    fn read_file_to_string(
        &self,
        relative_path: &str,
        max_bytes: u64,
    ) -> Result<String, SafeReadError>;

    fn file_exists(&self, relative_path: &str) -> bool;
}

pub struct WorkingTreeSource {
    root: PathBuf,
}

impl WorkingTreeSource {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
}

impl RepoContentSource for WorkingTreeSource {
    fn read_file_to_string(
        &self,
        relative_path: &str,
        max_bytes: u64,
    ) -> Result<String, SafeReadError> {
        safe_read_file_to_string(&self.root, relative_path, max_bytes)
    }

    fn file_exists(&self, relative_path: &str) -> bool {
        if !is_safe_relative_path(relative_path)
            || RepositoryScanner::is_excluded_relative_path(relative_path)
        {
            return false;
        }
        self.root.join(relative_path).is_file()
    }
}

#[cfg(target_os = "macos")]
const O_NONBLOCK: i32 = 0x0004;

#[cfg(any(target_os = "linux", target_os = "android"))]
const O_NONBLOCK: i32 = 0o4000;

#[cfg(all(
    unix,
    not(any(target_os = "macos", target_os = "linux", target_os = "android"))
))]
const O_NONBLOCK: i32 = 0x0004;

#[derive(Error, Debug)]
pub enum SafeReadError {
    #[error("Path is invalid, empty, or attempts directory traversal")]
    InvalidPath,
    #[error("File not found: {0}")]
    NotFound(String),
    #[error("Path escapes repository root: {0}")]
    EscapesRoot(String),
    #[error("Access to excluded or sensitive file is forbidden: {0}")]
    Forbidden(String),
    #[error("Target is not a regular file: {0}")]
    NotARegularFile(String),
    #[error("File exceeds maximum allowed size ({actual} bytes > {max} bytes)")]
    ExceedsLimit { actual: u64, max: u64 },
    #[error("File contains invalid UTF-8")]
    InvalidUtf8,
    #[error("Containment verification failed: {0}")]
    ContainmentFailed(String),
    #[error("Filesystem IO error: {0}")]
    Io(#[from] std::io::Error),
}

/// Validates that a path is a safe relative path within the repository root:
/// - Rejects empty paths.
/// - Rejects absolute paths (starting with `/`, `\`, or Windows drive prefixes).
/// - Rejects path traversal (`..` components).
/// - Rejects null bytes (`\0`).
/// - Normalizes separators (`\` to `/`).
/// - Permits legitimate filenames containing adjacent periods, e.g. `src/component..ts`.
pub fn is_safe_relative_path(path_str: &str) -> bool {
    let trimmed_start = path_str.trim_start();
    if path_str.trim().is_empty()
        || trimmed_start.starts_with('/')
        || trimmed_start.starts_with('\\')
        || path_str.contains('\0')
    {
        return false;
    }
    // Check for Windows drive prefix uniformly across all operating systems (e.g. "C:", "d:/", etc.)
    if trimmed_start.len() >= 2
        && trimmed_start.as_bytes()[0].is_ascii_alphabetic()
        && trimmed_start.as_bytes()[1] == b':'
    {
        return false;
    }
    // Normalize backslashes to forward slashes for cross-platform component parsing
    let normalized = path_str.replace('\\', "/");
    let path = std::path::Path::new(&normalized);
    if path.is_absolute() {
        return false;
    }
    for component in path.components() {
        match component {
            std::path::Component::Normal(seg) => {
                if let Some(s) = seg.to_str() {
                    let stem = s.split('.').next().unwrap_or(s);
                    let upper = stem.to_ascii_uppercase();
                    if matches!(
                        upper.as_str(),
                        "CON"
                            | "PRN"
                            | "AUX"
                            | "NUL"
                            | "COM1"
                            | "COM2"
                            | "COM3"
                            | "COM4"
                            | "COM5"
                            | "COM6"
                            | "COM7"
                            | "COM8"
                            | "COM9"
                            | "LPT1"
                            | "LPT2"
                            | "LPT3"
                            | "LPT4"
                            | "LPT5"
                            | "LPT6"
                            | "LPT7"
                            | "LPT8"
                            | "LPT9"
                    ) {
                        return false;
                    }
                }
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => return false,
        }
    }
    true
}

#[cfg(target_os = "macos")]
fn get_fd_path(fd: std::os::unix::io::RawFd) -> Option<PathBuf> {
    extern "C" {
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }
    const F_GETPATH: i32 = 50;
    let mut buf = vec![0u8; 1024];
    let res = unsafe { fcntl(fd, F_GETPATH, buf.as_mut_ptr()) };
    if res != -1 {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let s = std::str::from_utf8(&buf[..len]).ok()?;
        Some(PathBuf::from(s))
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn get_fd_path(fd: std::os::unix::io::RawFd) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/self/fd/{fd}")).ok()
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn get_fd_path(_fd: std::os::unix::io::RawFd) -> Option<PathBuf> {
    None
}

#[cfg(unix)]
pub fn validate_descriptor_identity(
    file: &std::fs::File,
    path: &Path,
) -> Result<(), SafeReadError> {
    use std::os::unix::fs::MetadataExt;
    let file_meta = file.metadata().map_err(SafeReadError::Io)?;
    let path_meta = std::fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            SafeReadError::NotFound(path.to_string_lossy().to_string())
        } else {
            SafeReadError::Io(e)
        }
    })?;

    if path_meta.file_type().is_symlink() {
        return Err(SafeReadError::EscapesRoot(
            path.to_string_lossy().to_string(),
        ));
    }

    if file_meta.dev() != path_meta.dev() || file_meta.ino() != path_meta.ino() {
        return Err(SafeReadError::ContainmentFailed(format!(
            "Descriptor identity mismatch: descriptor (dev={}, ino={}) != disk (dev={}, ino={})",
            file_meta.dev(),
            file_meta.ino(),
            path_meta.dev(),
            path_meta.ino()
        )));
    }

    Ok(())
}

/// Safely opens and reads a repository-scoped file with strict TOCTOU race mitigation,
/// bounded resource usage, non-blocking rejection of FIFOs/special files, and sensitive path enforcement.
pub fn safe_read_file_to_string(
    root: &Path,
    rel_path: &str,
    max_bytes: u64,
) -> Result<String, SafeReadError> {
    if !is_safe_relative_path(rel_path) {
        return Err(SafeReadError::InvalidPath);
    }

    // 1. Initial exclusion check on requested relative path
    if RepositoryScanner::is_excluded_relative_path(rel_path) {
        warn!("Blocked access to excluded sensitive path: {rel_path}");
        return Err(SafeReadError::Forbidden(rel_path.to_string()));
    }

    let canonical_root = root
        .canonicalize()
        .map_err(|e| SafeReadError::NotFound(format!("Failed to resolve repository root: {e}")))?;

    #[cfg(unix)]
    let root_initial_meta = {
        use std::os::unix::fs::MetadataExt;
        let m = std::fs::metadata(&canonical_root)
            .map_err(|e| SafeReadError::NotFound(format!("Repository root is invalid: {e}")))?;
        if !m.is_dir() {
            return Err(SafeReadError::NotFound(
                "Repository root is not a directory".into(),
            ));
        }
        (m.dev(), m.ino())
    };

    let target = canonical_root.join(rel_path);

    // Reject Windows Alternate Data Streams and reparse points before opening the handle.
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

        if rel_path.contains(':') {
            return Err(SafeReadError::Forbidden(format!(
                "NTFS alternate data stream path is forbidden: {rel_path}"
            )));
        }
        let normalized_rel = rel_path.replace('\\', "/");
        let mut cur = canonical_root.clone();
        let mut last_meta: Option<std::fs::Metadata> = None;
        for comp in std::path::Path::new(&normalized_rel).components() {
            if let std::path::Component::Normal(seg) = comp {
                cur.push(seg);
                let meta = std::fs::symlink_metadata(&cur).map_err(|e| {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        SafeReadError::NotFound(rel_path.to_string())
                    } else {
                        SafeReadError::Io(e)
                    }
                })?;
                if meta.file_type().is_symlink()
                    || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                {
                    return Err(SafeReadError::ContainmentFailed(format!(
                        "Refusing reparse point or symlink component in {rel_path}"
                    )));
                }
                last_meta = Some(meta);
            }
        }
        if let Some(final_meta) = last_meta {
            if !final_meta.file_type().is_file() {
                return Err(SafeReadError::NotARegularFile(rel_path.to_string()));
            }
        }
    }

    // 2. Open handle with O_NONBLOCK on Unix to prevent indefinite hangs on FIFOs or named pipes
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(O_NONBLOCK)
            .open(&target)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    SafeReadError::NotFound(rel_path.to_string())
                } else {
                    SafeReadError::Io(e)
                }
            })?
    };

    #[cfg(not(unix))]
    let file = std::fs::File::open(&target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            SafeReadError::NotFound(rel_path.to_string())
        } else {
            SafeReadError::Io(e)
        }
    })?;

    // 3. Inspect metadata from the open file handle (avoids symlink race against directory or FIFO)
    let metadata = file
        .metadata()
        .map_err(|e| SafeReadError::NotFound(format!("Failed to read metadata: {e}")))?;

    if !metadata.file_type().is_file() {
        return Err(SafeReadError::NotARegularFile(rel_path.to_string()));
    }

    if metadata.len() > max_bytes {
        return Err(SafeReadError::ExceedsLimit {
            actual: metadata.len(),
            max: max_bytes,
        });
    }

    // 4. Inspect physical path and cross-check descriptor metadata against disk (prevents TOCTOU swap)
    #[cfg(unix)]
    let physical_path = {
        use std::os::unix::fs::MetadataExt;
        use std::os::unix::io::AsRawFd;

        let fd = file.as_raw_fd();
        let fd_path = get_fd_path(fd).ok_or_else(|| {
            SafeReadError::ContainmentFailed(format!(
                "Failed to resolve descriptor path for {rel_path}"
            ))
        })?;

        // Fail closed if file was unlinked on Linux (kernel appends " (deleted)")
        // or if hard link count is zero (unlinked on any Unix platform)
        if fd_path.to_string_lossy().ends_with(" (deleted)") || metadata.nlink() == 0 {
            return Err(SafeReadError::NotFound(format!(
                "File {rel_path} has been unlinked"
            )));
        }

        // Verify root directory itself is intact and has not been replaced (device & inode pinning)
        let root_meta = std::fs::metadata(&canonical_root)
            .map_err(|e| SafeReadError::NotFound(format!("Repository root is invalid: {e}")))?;
        if !root_meta.is_dir() {
            return Err(SafeReadError::NotFound(
                "Repository root is not a directory".into(),
            ));
        }
        if root_meta.dev() != root_initial_meta.0 || root_meta.ino() != root_initial_meta.1 {
            return Err(SafeReadError::ContainmentFailed(
                "Repository root inode identity changed during read operation".into(),
            ));
        }

        // Verify physical path starts with canonical root WITHOUT user-space re-canonicalization
        if !fd_path.starts_with(&canonical_root) {
            warn!(
                "Blocked escape: {rel_path} physical path resolves outside repo root to {}",
                fd_path.display()
            );
            return Err(SafeReadError::EscapesRoot(rel_path.to_string()));
        }

        // Cross-check kernel descriptor (fstat) against filesystem entry (lstat)
        validate_descriptor_identity(&file, &fd_path)?;

        fd_path
    };

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileType, GetFinalPathNameByHandleW, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_NAME_NORMALIZED, FILE_TYPE_DISK, VOLUME_NAME_DOS,
        };

        fn final_path_from_handle(handle: HANDLE) -> Result<PathBuf, SafeReadError> {
            let needed = unsafe {
                GetFinalPathNameByHandleW(
                    handle,
                    std::ptr::null_mut(),
                    0,
                    FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
                )
            };
            if needed == 0 {
                return Err(SafeReadError::ContainmentFailed(
                    "GetFinalPathNameByHandleW failed".into(),
                ));
            }
            let mut buf = vec![0u16; needed as usize];
            let written = unsafe {
                GetFinalPathNameByHandleW(
                    handle,
                    buf.as_mut_ptr(),
                    needed,
                    FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
                )
            };
            if written == 0 || written >= needed {
                return Err(SafeReadError::ContainmentFailed(
                    "GetFinalPathNameByHandleW returned truncated path".into(),
                ));
            }
            let s = String::from_utf16_lossy(&buf[..written as usize]);
            Ok(PathBuf::from(s))
        }

        let root_dir = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&canonical_root)
            .map_err(|e| SafeReadError::NotFound(format!("Repository root is invalid: {e}")))?;
        let root_final = final_path_from_handle(root_dir.as_raw_handle() as HANDLE)?;

        let handle_raw = file.as_raw_handle() as HANDLE;
        let file_type = unsafe { GetFileType(handle_raw) };
        if file_type != FILE_TYPE_DISK {
            return Err(SafeReadError::Forbidden(format!(
                "Non-disk file handle rejected for {rel_path}"
            )));
        }

        let file_final = final_path_from_handle(handle_raw)?;
        let root_str = root_final.to_string_lossy().to_ascii_lowercase();
        let file_str = file_final.to_string_lossy().to_ascii_lowercase();
        let prefix = if root_str.ends_with('\\') || root_str.ends_with('/') {
            root_str.clone()
        } else {
            format!("{root_str}\\")
        };
        if !file_str.starts_with(&prefix) {
            warn!(
                "Blocked escape: {rel_path} resolves outside repo root to {}",
                file_final.display()
            );
            return Err(SafeReadError::EscapesRoot(rel_path.to_string()));
        }

        // Verify exclusion using the actual resolved relative path (case-insensitive).
        let file_str_orig = file_final.to_string_lossy();
        let opened_rel_str = file_str_orig[prefix.len()..].replace('\\', "/");
        if RepositoryScanner::is_excluded_relative_path(&opened_rel_str) {
            warn!("Blocked resolved path to sensitive file: {opened_rel_str}");
            return Err(SafeReadError::Forbidden(opened_rel_str));
        }
    }

    #[cfg(not(any(unix, windows)))]
    let physical_path = target
        .canonicalize()
        .map_err(|e| SafeReadError::NotFound(format!("Failed to resolve path: {e}")))?;

    #[cfg(not(windows))]
    if !physical_path.starts_with(&canonical_root) {
        warn!(
            "Blocked escape: {rel_path} resolves outside repo root to {}",
            physical_path.display()
        );
        return Err(SafeReadError::EscapesRoot(rel_path.to_string()));
    }

    #[cfg(not(windows))]
    if let Ok(opened_rel) = physical_path.strip_prefix(&canonical_root) {
        let opened_rel_str = opened_rel.to_string_lossy().replace('\\', "/");
        if RepositoryScanner::is_excluded_relative_path(&opened_rel_str) {
            warn!("Blocked symlink to sensitive file: {opened_rel_str}");
            return Err(SafeReadError::Forbidden(opened_rel_str));
        }
    }

    // 5. Read bounded contents strictly up to max_bytes + 1
    let mut buffer = Vec::with_capacity(std::cmp::min(metadata.len(), max_bytes) as usize);
    let bytes_read = file
        .take(max_bytes + 1)
        .read_to_end(&mut buffer)
        .map_err(SafeReadError::Io)?;

    if bytes_read as u64 > max_bytes {
        return Err(SafeReadError::ExceedsLimit {
            actual: bytes_read as u64,
            max: max_bytes,
        });
    }

    // 6. Enforce valid UTF-8
    String::from_utf8(buffer).map_err(|_| SafeReadError::InvalidUtf8)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn test_is_safe_relative_path_boundaries() {
        assert!(is_safe_relative_path("src/main.ts"));
        assert!(is_safe_relative_path("src/component..ts"));
        assert!(is_safe_relative_path("src/path with spaces/file.tsx"));
        assert!(is_safe_relative_path("src/🚀/unicode.ts"));

        assert!(!is_safe_relative_path(""));
        assert!(!is_safe_relative_path("   "));
        assert!(!is_safe_relative_path("/etc/passwd"));
        assert!(!is_safe_relative_path("\\windows\\system32"));
        assert!(!is_safe_relative_path("C:/Users/file.ts"));
        assert!(!is_safe_relative_path("c:\\Users\\file.ts"));
        assert!(!is_safe_relative_path("../outside.ts"));
        assert!(!is_safe_relative_path("src/../../outside.ts"));
        assert!(!is_safe_relative_path("src/file\0.ts"));
    }

    #[test]
    fn test_safe_read_normal_file() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("hello.ts");
        fs::write(&file_path, "export const msg = 'hello';").unwrap();

        let content = safe_read_file_to_string(dir.path(), "hello.ts", 1024).unwrap();
        assert_eq!(content, "export const msg = 'hello';");
    }

    #[test]
    fn test_safe_read_file_with_spaces() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join(" spaced file .ts");
        fs::write(&file_path, "content with spaces").unwrap();

        let content = safe_read_file_to_string(dir.path(), " spaced file .ts", 1024).unwrap();
        assert_eq!(content, "content with spaces");
    }

    #[test]
    fn test_safe_read_rejects_excluded_files() {
        let dir = tempdir().unwrap();
        let env_path = dir.path().join(".env");
        fs::write(&env_path, "SECRET=xyz").unwrap();

        let err = safe_read_file_to_string(dir.path(), ".env", 1024).unwrap_err();
        assert!(matches!(err, SafeReadError::Forbidden(_)));
    }

    #[test]
    fn test_safe_read_enforces_size_limit() {
        let dir = tempdir().unwrap();
        let large_path = dir.path().join("large.ts");
        let data = "x".repeat(2000);
        fs::write(&large_path, data).unwrap();

        let err = safe_read_file_to_string(dir.path(), "large.ts", 1000).unwrap_err();
        assert!(
            matches!(err, SafeReadError::ExceedsLimit { actual, max } if actual >= 1000 && max == 1000)
        );
    }

    #[test]
    fn test_safe_read_rejects_directory() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("subdir")).unwrap();

        let err = safe_read_file_to_string(dir.path(), "subdir", 1024).unwrap_err();
        assert!(matches!(err, SafeReadError::NotARegularFile(_)));
    }

    #[test]
    fn test_safe_read_rejects_invalid_utf8() {
        let dir = tempdir().unwrap();
        let bin_path = dir.path().join("binary.dat");
        fs::write(&bin_path, vec![0xFF, 0xFE, 0xFD]).unwrap();

        let err = safe_read_file_to_string(dir.path(), "binary.dat", 1024).unwrap_err();
        assert!(matches!(err, SafeReadError::InvalidUtf8));
    }

    #[cfg(unix)]
    #[test]
    fn test_safe_read_rejects_external_symlink() {
        let dir = tempdir().unwrap();
        let outside_dir = tempdir().unwrap();
        let outside_file = outside_dir.path().join("outside.ts");
        fs::write(&outside_file, "external secret").unwrap();

        let symlink_path = dir.path().join("escape_link.ts");
        std::os::unix::fs::symlink(&outside_file, &symlink_path).unwrap();

        let err = safe_read_file_to_string(dir.path(), "escape_link.ts", 1024).unwrap_err();
        assert!(matches!(err, SafeReadError::EscapesRoot(_)));
    }

    #[cfg(unix)]
    #[test]
    fn test_safe_read_rejects_fifo_nonblocking() {
        let dir = tempdir().unwrap();
        let fifo_path = dir.path().join("stream.fifo");

        extern "C" {
            fn mkfifo(path: *const std::os::raw::c_char, mode: u32) -> i32;
        }

        use std::ffi::CString;
        let c_path = CString::new(fifo_path.to_str().unwrap()).unwrap();
        let res = unsafe { mkfifo(c_path.as_ptr(), 0o600) };
        if res == 0 {
            let start = std::time::Instant::now();
            let err = safe_read_file_to_string(dir.path(), "stream.fifo", 1024).unwrap_err();
            // Opening FIFO non-blocking must return promptly without hanging
            assert!(start.elapsed() < std::time::Duration::from_millis(500));
            assert!(matches!(err, SafeReadError::NotARegularFile(_)));
        }
    }
}
