//! Read-only workbench browser. The webview supplies identifiers and relative
//! names only. Resolve the binding again for each request, including refreshes.
use crate::engine::OllieEngine;
use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{State, WebviewWindow};

const MAX_PREVIEW: usize = 256 * 1024;
const MAX_ENTRIES: usize = 2_000;
const MAX_DIRECTORIES: usize = 2_000;
const MAX_SEARCH: usize = 30_000;
const MAX_MATCHES: usize = 200;
const MAX_PATH_BYTES: usize = 4_096;

#[derive(Debug, Serialize)]
struct Entry {
    path: String,
    directory: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct Listing {
    entries: Vec<Entry>,
    truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct Preview {
    size: u64,
    text: Option<String>,
    truncated: bool,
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

fn check_path(path: &str, directory: bool) -> io::Result<()> {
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
    fn pin(root: &Path, path: &str, directory: bool) -> io::Result<Vec<File>> {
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

fn list(root: &Path, path: &str, query: &str) -> io::Result<Listing> {
    check_path(path, true)?;
    if query.len() > MAX_PATH_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "File search is too long",
        ));
    }
    let mut result = Listing::default();
    let query = query.trim().to_lowercase();
    let search = !query.is_empty();
    let mut queue = VecDeque::from([path.to_owned()]);
    let limit = if search { MAX_MATCHES } else { MAX_ENTRIES };
    let mut scanned = 0;
    let mut visited = 0;
    while let Some(dir) = queue.pop_front() {
        visited += 1;
        let read = local::visit(root, &dir, |name, directory| {
            if !valid_name(name) {
                return true;
            }
            scanned += 1;
            if scanned > MAX_SEARCH {
                result.truncated = true;
                return false;
            }
            let child = if dir.is_empty() {
                name.into()
            } else {
                format!("{dir}/{name}")
            };
            if child.len() > MAX_PATH_BYTES {
                result.truncated = true;
                return true;
            }
            if search {
                if directory {
                    if !matches!(
                        name,
                        "node_modules"
                            | "target"
                            | ".venv"
                            | ".next"
                            | "dist"
                            | "build"
                            | "__pycache__"
                    ) {
                        if visited + queue.len() < MAX_DIRECTORIES {
                            queue.push_back(child);
                        } else {
                            result.truncated = true;
                        }
                    }
                    return true;
                }
                if !child.to_lowercase().contains(&query) {
                    return true;
                }
            }
            if result.entries.len() >= limit {
                result.truncated = true;
                return false;
            }
            result.entries.push(Entry {
                path: child,
                directory,
            });
            true
        });
        if let Err(error) = read {
            if dir == path {
                return Err(error);
            }
            // A subdirectory might have disappeared during a search.
            result.truncated = true;
        }
        if scanned > MAX_SEARCH || result.entries.len() >= limit {
            if !queue.is_empty() {
                result.truncated = true;
            }
            break;
        }
    }
    result
        .entries
        .sort_by_cached_key(|e| (!e.directory, e.path.to_lowercase()));
    Ok(result)
}

fn preview(root: &Path, path: &str) -> io::Result<Preview> {
    let file = local::open_path(root, path, false)?;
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

async fn checkout(
    window: &WebviewWindow,
    engine: &OllieEngine,
    thread_id: Option<&str>,
    project_id: &str,
) -> Result<PathBuf, String> {
    if window.label() != "main" {
        return Err("Files are only available in the main window".into());
    }
    engine
        .workbench_root(thread_id, Some(project_id))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_workbench_files(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    path: String,
    query: Option<String>,
) -> Result<Listing, String> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    tokio::task::spawn_blocking(move || list(&root, &path, query.as_deref().unwrap_or("")))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_workbench_file(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
    path: String,
) -> Result<Preview, String> {
    let _lease = super::WORKBENCH_LIFECYCLE.read().await;
    let root = checkout(&window, &engine, thread_id.as_deref(), &project_id).await?;
    tokio::task::spawn_blocking(move || preview(&root, &path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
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
}
