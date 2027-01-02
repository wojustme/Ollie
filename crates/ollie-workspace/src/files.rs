//! Shared, bounded, descriptor-relative access to local checkout files.
mod text;
pub use text::{
    read_lines_filtered, search_text_filtered, search_text_options, SearchHit, TextSearch,
    MAX_QUERY_BYTES,
};

use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::File,
    io::{self, Read},
    path::Path,
};

const MAX_PREVIEW: usize = 256 * 1024;
const MAX_WORKBENCH_WRITE: usize = 1024 * 1024;
const MAX_ENTRIES: usize = 2_000;
const MAX_DIRECTORIES: usize = 2_000;
const MAX_SEARCH: usize = 30_000;
const MAX_MATCHES: usize = 200;
const MAX_PATH_BYTES: usize = 4_096;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
pub struct Entry {
    pub path: String,
    pub directory: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Default, Serialize)]
pub struct Listing {
    pub entries: Vec<Entry>,
    pub truncated: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
pub struct Preview {
    pub size: u64,
    pub text: Option<String>,
    pub truncated: bool,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "Invalid workspace path")
}

fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && !name.eq_ignore_ascii_case(".git")
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        && !(cfg!(windows) && name.ends_with([' ', '.']))
}

/// Lexical check only. Actual reads must also use the pinned path resolver.
pub fn check_path(path: &str, directory: bool) -> io::Result<()> {
    if (directory && path.is_empty())
        || (path.len() <= MAX_PATH_BYTES && path.split('/').all(valid_name))
    {
        Ok(())
    } else {
        Err(invalid())
    }
}

// Open each component relative to its pinned parent descriptor. Never validate
// a path, then follow it by name to read its bytes.
#[cfg(unix)]
mod local {
    use super::*;
    use rustix::fs::{open, openat, statat, AtFlags, Dir, FileType, Mode, OFlags};

    pub fn open_path(root: &Path, path: &str, directory: bool) -> io::Result<File> {
        check_path(path, directory)?;
        let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        let mut fd = open(root, flags | OFlags::DIRECTORY, Mode::empty())?;
        let mut parts = path.split_terminator('/').peekable();
        while let Some(part) = parts.next() {
            let mut mode = flags;
            if directory || parts.peek().is_some() {
                mode |= OFlags::DIRECTORY;
            } else {
                // Don't trigger device or pipe behavior just to discover the
                // entry type. NOFOLLOW and metadata on the returned handle
                // still protect against a replacement after this lookup.
                let stat = statat(&fd, part, AtFlags::SYMLINK_NOFOLLOW)?;
                if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
                    return Err(invalid());
                }
            }
            fd = openat(&fd, part, mode, Mode::empty())?;
        }
        Ok(fd.into())
    }

    pub fn open_write_existing(
        _root: &Path,
        _path: &str,
        pinned: &PinnedDirectory,
        file_name: &str,
    ) -> io::Result<File> {
        // Check entry type before opening so FIFO/device nodes cannot block or trigger side effects.
        let stat = statat(pinned.handle(), file_name, AtFlags::SYMLINK_NOFOLLOW)?;
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
            return Err(invalid());
        }
        // Open directly relative to the pinned parent directory fd without O_TRUNC so a raced
        // hardlink is never truncated before fstat verification.
        let fd = openat(
            pinned.handle(),
            file_name,
            OFlags::WRONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )?;
        let file: File = fd.into();
        let meta = file.metadata()?;
        if !meta.is_file() || std::os::unix::fs::MetadataExt::nlink(&meta) != 1 {
            return Err(invalid());
        }
        file.set_len(0)?;
        Ok(file)
    }

    pub fn visit(
        root: &Path,
        path: &str,
        mut visit: impl FnMut(&str, bool) -> bool,
    ) -> io::Result<()> {
        let dir = open_path(root, path, true)?;
        for entry in Dir::read_from(&dir)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            let kind = match entry.file_type() {
                FileType::Unknown => {
                    let Ok(stat) = statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW) else {
                        continue;
                    };
                    FileType::from_raw_mode(stat.st_mode)
                }
                kind => kind,
            };
            if matches!(kind, FileType::RegularFile | FileType::Directory)
                && !visit(name, kind == FileType::Directory)
            {
                break;
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
mod local {
    use super::*;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

    const REPARSE_POINT: u32 = 0x400;
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const BACKUP_SEMANTICS: u32 = 0x0200_0000;

    // Keep every directory handle open without FILE_SHARE_DELETE until the
    // operation finishes, and reject junctions as well as ordinary symlinks.
    pub(super) fn pin(root: &Path, path: &str, directory: bool) -> io::Result<Vec<File>> {
        check_path(path, directory)?;
        let mut current = root.to_path_buf();
        let mut handles = Vec::new();
        for part in std::iter::once("").chain(path.split_terminator('/')) {
            if !part.is_empty() {
                current.push(part);
            }
            let file = File::options()
                .read(true)
                .share_mode(3)
                .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
                .open(&current)?;
            if file.metadata()?.file_attributes() & REPARSE_POINT != 0 {
                return Err(invalid());
            }
            handles.push(file);
        }
        Ok(handles)
    }

    pub fn open_path(root: &Path, path: &str, directory: bool) -> io::Result<File> {
        pin(root, path, directory)?.pop().ok_or_else(invalid)
    }

    pub fn open_write_existing(
        root: &Path,
        path: &str,
        _pinned: &PinnedDirectory,
        _file_name: &str,
    ) -> io::Result<File> {
        let mut full = root.to_path_buf();
        full.extend(path.split('/'));
        let file = File::options()
            .write(true)
            .share_mode(3)
            .custom_flags(OPEN_REPARSE_POINT)
            .open(&full)?;
        let meta = file.metadata()?;
        if meta.file_attributes() & REPARSE_POINT != 0 || !meta.is_file() || !single_link(&file)? {
            return Err(invalid());
        }
        file.set_len(0)?;
        Ok(file)
    }

    pub fn single_link(file: &File) -> io::Result<bool> {
        use std::{mem::MaybeUninit, os::windows::io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: the borrowed File keeps the handle live and the API fills
        // the entire output structure on success. Do not reopen by path here.
        unsafe {
            if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(info.assume_init().nNumberOfLinks == 1)
        }
    }

    pub fn visit(
        root: &Path,
        path: &str,
        mut visit: impl FnMut(&str, bool) -> bool,
    ) -> io::Result<()> {
        let _guard = pin(root, path, true)?;
        let mut dir = root.to_owned();
        dir.extend(path.split_terminator('/'));
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let metadata = entry.metadata()?;
            if metadata.file_attributes() & REPARSE_POINT != 0 {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                if !visit(name, metadata.is_dir()) {
                    break;
                }
            }
        }
        Ok(())
    }
}

/// Keep this guard alive until the operation completes. On Unix perform
/// operations relative to the descriptor. Windows pins the directory chain
/// against renames and junctions while callers use the checked path.
pub struct PinnedDirectory {
    #[cfg(unix)]
    dir: File,
    #[cfg(windows)]
    chain: Vec<File>,
}

impl PinnedDirectory {
    pub fn handle(&self) -> &File {
        #[cfg(unix)]
        return &self.dir;
        #[cfg(windows)]
        return self.chain.last().expect("pin always includes the root");
    }
}

pub fn pin_directory(root: &Path, path: &str) -> io::Result<PinnedDirectory> {
    let guard = PinnedDirectory {
        #[cfg(unix)]
        dir: local::open_path(root, path, true)?,
        #[cfg(windows)]
        chain: local::pin(root, path, true)?,
    };
    if !guard.handle().metadata()?.is_dir() {
        return Err(invalid());
    }
    Ok(guard)
}

pub fn list(root: &Path, path: &str, query: &str) -> io::Result<Listing> {
    list_filtered(root, path, query, |_| true, || false)
}

/// Shared with the private Git view so generated trees can be skipped before
/// their untracked entries count against the status output budget.
pub const GENERATED_DIRECTORIES: &[&str] = &[
    "node_modules",
    "target",
    ".venv",
    ".next",
    "dist",
    "build",
    "__pycache__",
];

pub fn generated_directory(name: &str) -> bool {
    GENERATED_DIRECTORIES
        .iter()
        .any(|dir| name.eq_ignore_ascii_case(dir))
}

/// Apply an additional component policy before traversal as well as before listing a name.
pub fn list_filtered(
    root: &Path,
    path: &str,
    query: &str,
    allow: impl Fn(&str) -> bool,
    cancelled: impl Fn() -> bool,
) -> io::Result<Listing> {
    if query.len() > MAX_PATH_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "File search is too long",
        ));
    }
    let query = query.trim().to_lowercase();
    let search = !query.is_empty();
    let limit = if search { MAX_MATCHES } else { MAX_ENTRIES };
    let mut entries = Vec::new();
    let truncated = walk_filtered(root, path, search, allow, cancelled, |child, directory| {
        if search && !child.to_lowercase().contains(&query) {
            return true;
        }
        if entries.len() >= limit {
            return false;
        }
        entries.push(Entry {
            path: child,
            directory,
        });
        true
    })?;
    entries.sort_by_cached_key(|e| (!e.directory, e.path.to_lowercase()));
    Ok(Listing { entries, truncated })
}

/// Recursive consumers receive only files. Returning false stops the walk,
/// including any pending sibling directories, and marks results incomplete.
fn walk_filtered(
    root: &Path,
    path: &str,
    recursive: bool,
    allow: impl Fn(&str) -> bool,
    cancelled: impl Fn() -> bool,
    mut visit: impl FnMut(String, bool) -> bool,
) -> io::Result<bool> {
    check_path(path, true)?;
    if !path.is_empty() && !path.split('/').all(&allow) {
        return Err(invalid());
    }
    let mut queue = VecDeque::from([path.to_owned()]);
    let mut truncated = false;
    let mut stopped = false;
    let mut scanned = 0;
    let mut visited = 0;
    while let Some(dir) = queue.pop_front() {
        if cancelled() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        visited += 1;
        let read = local::visit(root, &dir, |name, directory| {
            if cancelled() {
                return false;
            }
            if !valid_name(name) {
                return true;
            }
            scanned += 1;
            if scanned > MAX_SEARCH {
                stopped = true;
                return false;
            }
            if !allow(name) {
                return true;
            }
            let child = if dir.is_empty() {
                name.into()
            } else {
                format!("{dir}/{name}")
            };
            if child.len() > MAX_PATH_BYTES {
                truncated = true;
                return true;
            }
            if recursive && directory {
                if !generated_directory(name) {
                    if visited + queue.len() < MAX_DIRECTORIES {
                        queue.push_back(child);
                    } else {
                        truncated = true;
                    }
                }
                return true;
            }
            stopped = !visit(child, directory);
            !stopped
        });
        if let Err(error) = read {
            if dir == path {
                return Err(error);
            }
            // A subdirectory might have disappeared during a search.
            truncated = true;
        }
        if stopped {
            break;
        }
    }
    if cancelled() {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(truncated || stopped)
}

pub fn preview(root: &Path, path: &str) -> io::Result<Preview> {
    preview_file(local::open_path(root, path, false)?)
}

/// Safely overwrite an existing UTF-8 text file inside `root` after pinning its parent directory
/// and rejecting symlinks, hardlinks, special files, NUL bytes, and payloads over 1 MiB.
pub fn write_text_file(root: &Path, path: &str, content: &str) -> io::Result<u64> {
    use std::io::Write;
    check_path(path, false)?;
    if content.len() > MAX_WORKBENCH_WRITE || content.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "File content exceeds 1 MiB limit or contains NUL bytes",
        ));
    }
    let (parent_rel, file_name) = match path.rsplit_once('/') {
        Some((p, f)) => (p, f),
        None => ("", path),
    };
    // Pin parent directory without following symlinks, then open the target directly relative to
    // the pinned handle (Unix openat) without any path-based reopen TOCTOU window.
    let pinned = pin_directory(root, parent_rel)?;
    let mut file = local::open_write_existing(root, path, &pinned, file_name)?;
    file.write_all(content.as_bytes())?;
    file.flush()?;
    Ok(content.len() as u64)
}

pub fn preview_filtered(
    root: &Path,
    path: &str,
    allow: impl Fn(&str) -> bool,
) -> io::Result<Preview> {
    preview_file(open_filtered(root, path, allow)?)
}

/// Return the very handle checked for type and link count. Model-facing
/// consumers apply their own content and size limits to this handle.
pub fn open_filtered(root: &Path, path: &str, allow: impl Fn(&str) -> bool) -> io::Result<File> {
    check_path(path, false)?;
    if !path.split('/').all(allow) {
        return Err(invalid());
    }
    let file = local::open_path(root, path, false)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(invalid());
    }
    // A second directory entry can hide the name of a blocked credential.
    #[cfg(unix)]
    let single_link = std::os::unix::fs::MetadataExt::nlink(&metadata) == 1;
    #[cfg(windows)]
    let single_link = local::single_link(&file)?;
    if !single_link {
        return Err(invalid());
    }
    Ok(file)
}

fn preview_file(file: File) -> io::Result<Preview> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(MAX_PREVIEW as u64 + 1).read_to_end(&mut bytes)?;
    let truncated = bytes.len() > MAX_PREVIEW;
    bytes.truncate(MAX_PREVIEW);
    let text = if bytes.contains(&0) {
        None
    } else {
        match String::from_utf8(bytes) {
            Ok(text) => Some(text),
            Err(e) if truncated && e.utf8_error().error_len().is_none() => Some(
                String::from_utf8_lossy(&e.as_bytes()[..e.utf8_error().valid_up_to()]).into_owned(),
            ),
            Err(_) => None,
        }
    };
    Ok(Preview {
        size: meta.len(),
        text,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn lists_directories_and_searches_paths_in_a_bounded_scope() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in [".git", "src", "node_modules"] {
            fs::create_dir(root.join(name)).unwrap();
            fs::write(root.join(name).join("index.ts"), "hello").unwrap();
        }
        fs::write(root.join("README.md"), "readme").unwrap();
        let tree = list(root, "", "").unwrap();
        assert_eq!(tree.entries.len(), 3);
        assert!(tree.entries[0].directory && !tree.entries[2].directory);
        let found = list(root, "", "INDEX").unwrap();
        assert_eq!(found.entries.len(), 1);
        assert_eq!(found.entries[0].path, "src/index.ts");
        assert_eq!(
            preview(root, "src/index.ts").unwrap().text.as_deref(),
            Some("hello")
        );
        assert_eq!(list(root, "node_modules", "").unwrap().entries.len(), 1);
        for i in 0..=MAX_MATCHES {
            fs::write(root.join(format!("{i}.ts")), "").unwrap();
        }
        let matches = list(root, "", ".ts").unwrap();
        assert_eq!(matches.entries.len(), MAX_MATCHES);
        assert!(matches.truncated);
    }

    #[test]
    fn rejects_unsafe_names_and_bounds_binary_and_utf8_previews() {
        let root = tempfile::tempdir().unwrap();
        for name in [
            "../etc",
            "/dev/null",
            "C:/file",
            "x\\y",
            ".git/HEAD",
            "src/.GiT/config",
            "src/\u{202e}md.txt",
            "src/line\nbreak",
            "a//b",
            "a/./b",
            "x:stream",
            "foo/",
        ] {
            assert!(check_path(name, true).is_err(), "{name}");
        }
        assert!(preview(root.path(), "").is_err());
        assert!(list(root.path(), "../", "test").is_err());
        assert!(list(root.path(), "", &"x".repeat(MAX_PATH_BYTES + 1)).is_err());
        fs::write(root.path().join("empty"), "").unwrap();
        assert_eq!(
            preview(root.path(), "empty").unwrap().text.as_deref(),
            Some("")
        );
        fs::write(root.path().join("bin"), b"ABC\0xyz").unwrap();
        assert!(preview(root.path(), "bin").unwrap().text.is_none());
        let mut text = "A".repeat(MAX_PREVIEW - 1);
        text.push('文');
        fs::write(root.path().join("large"), text).unwrap();
        let result = preview(root.path(), "large").unwrap();
        assert!(result.truncated);
        assert_eq!(result.text.unwrap().len(), MAX_PREVIEW - 1);
    }

    #[test]
    fn searches_only_inside_the_requested_directory_and_reads_regular_files() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("目录 A")).unwrap();
        fs::write(root.path().join("package.json"), "{}").unwrap();
        fs::write(root.path().join("目录 A/package.json"), "{\"scripts\":{}}").unwrap();
        let found = list(root.path(), "目录 A", "PACKAGE").unwrap();
        assert_eq!(found.entries.len(), 1);
        assert_eq!(found.entries[0].path, "目录 A/package.json");
        assert!(preview(root.path(), "目录 A").is_err());
        let file = preview(root.path(), &found.entries[0].path).unwrap();
        assert_eq!(file.text.as_deref(), Some("{\"scripts\":{}}"));
        assert!(!file.truncated);
        assert!(preview(root.path(), "目录 A/../package.json").is_err());
    }

    #[test]
    #[cfg(unix)]
    fn links_never_cross_the_checkout_boundary() {
        use std::os::unix::{fs::symlink, net::UnixListener};
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("private"), "no").unwrap();
        symlink(outside.path(), root.path().join("linked")).unwrap();
        symlink(outside.path().join("private"), root.path().join("file")).unwrap();
        symlink(
            outside.path().join("private"),
            root.path().join("package.json"),
        )
        .unwrap();
        let _socket = UnixListener::bind(root.path().join("ipc.sock")).unwrap();
        assert!(list(root.path(), "linked", "").is_err());
        assert!(list(root.path(), "", "").unwrap().entries.is_empty());
        assert!(list(root.path(), "", "private").unwrap().entries.is_empty());
        assert!(preview(root.path(), "package.json").is_err());
        assert!(preview(root.path(), "ipc.sock").is_err());
        assert!(preview(root.path(), "file").is_err());
        assert!(preview(root.path(), "linked/private").is_err());
    }

    #[test]
    fn write_text_file_overwrites_regular_files_and_rejects_links() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("src")).unwrap();
        fs::write(root.path().join("src/app.ts"), "old content").unwrap();

        let written = write_text_file(root.path(), "src/app.ts", "new content").unwrap();
        assert_eq!(written, "new content".len() as u64);
        assert_eq!(
            fs::read_to_string(root.path().join("src/app.ts")).unwrap(),
            "new content"
        );

        // Non-existent file, NUL bytes, and oversized writes are rejected.
        assert!(write_text_file(root.path(), "src/missing.ts", "hi").is_err());
        assert!(write_text_file(root.path(), "src/app.ts", "a\0b").is_err());
        assert!(write_text_file(root.path(), "src/app.ts", &"x".repeat(MAX_WORKBENCH_WRITE + 1)).is_err());

        // Hardlink to an outside file must be rejected without truncating the target.
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, "keep-me-intact").unwrap();
        let hardlinked = root.path().join("hard.txt");
        fs::hard_link(&secret, &hardlinked).unwrap();
        assert!(write_text_file(root.path(), "hard.txt", "overwrite").is_err());
        assert_eq!(fs::read_to_string(&secret).unwrap(), "keep-me-intact");

        // Symlink file and symlinked parent directory must be rejected without modifying target.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(&secret, root.path().join("sym.txt")).unwrap();
            symlink(outside.path(), root.path().join("linked_dir")).unwrap();
            assert!(write_text_file(root.path(), "sym.txt", "overwrite").is_err());
            assert!(write_text_file(root.path(), "linked_dir/secret.txt", "overwrite").is_err());
            assert_eq!(fs::read_to_string(&secret).unwrap(), "keep-me-intact");
        }
    }
}
