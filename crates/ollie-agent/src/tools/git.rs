//! A narrow read-only Git view. No model input is ever a revision, pathspec,
//! option or command. Discover changes before filtering, including both sides
//! of renames, and build patches only from permitted blobs and pinned reads.
use super::{allowed, Call, CancellationToken, INVALID, MAX_RESULT, TRUNCATED, UNAVAILABLE};
use ollie_core::{TOOL_GIT_DIFF, TOOL_GIT_STATUS};
use ollie_workspace::files::{check_path, open_filtered, preview_filtered, GENERATED_DIRECTORIES};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const GIT_ERROR: &str = "Cannot read Git data for this worktree.";
const NO_REPO: &str = "The project root is not an available Git worktree.";
const CANCELLED: &str = "Cancelled";
const MAX_FILE: usize = 256 * 1024;
const MAX_STATUS: usize = 4 * 1024 * 1024;
const MAX_PATCHES: usize = 24;
type Result<T> = std::result::Result<T, &'static str>;

pub fn definitions() -> Value {
    json!([
        {"type":"function","function":{
            "name":TOOL_GIT_STATUS,
            "description":"List visible changes in the current Git worktree. XY means staged and unstaged status, ?? means untracked. Sensitive files, links and submodules are omitted.",
            "parameters":{"type":"object","properties":{},"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":TOOL_GIT_DIFF,
            "description":"Show tracked text patches in the current worktree. Defaults to unstaged (index vs disk). Set staged to true for HEAD vs index. Optional path selects one exact project-relative file. Use ollie_tool_read_file for untracked files.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string","minLength":1},"staged":{"type":"boolean"}
            },"additionalProperties":false}
        }}
    ])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Status {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Diff {
    #[serde(default, deserialize_with = "exact_path")]
    path: Option<String>,
    #[serde(default)]
    staged: bool,
}

fn exact_path<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(de).map(Some)
}

pub struct Git(Option<Diff>);

fn allowed_path(path: &str) -> bool {
    check_path(path, false).is_ok() && path.split('/').all(allowed)
}

impl Git {
    pub fn parse(call: &Call) -> Result<Self> {
        if !call.arguments.trim_start().starts_with('{') {
            return Err(INVALID);
        }
        match call.name.as_str() {
            TOOL_GIT_STATUS => serde_json::from_str::<Status>(&call.arguments)
                .map(|_| Self(None))
                .map_err(|_| INVALID),
            TOOL_GIT_DIFF => {
                let args: Diff = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
                if args.path.as_deref().is_some_and(|p| !allowed_path(p)) {
                    return Err(UNAVAILABLE);
                }
                Ok(Self(Some(args)))
            }
            _ => Err(INVALID),
        }
    }

    pub fn summary(&self) -> String {
        match &self.0 {
            None => "Git status".into(),
            Some(args) if args.staged => "Git diff · staged".into(),
            Some(_) => "Git diff · unstaged".into(),
        }
    }

    pub fn execute(
        self,
        root: &Path,
        cancel: &CancellationToken,
    ) -> Result<(String, String)> {
        if cancel.is_cancelled() {
            return Err(CANCELLED);
        }
        let repo = Repo::open(root, cancel)?;
        let raw = repo.status(self.0.is_none())?;
        let mut fields = raw.split(|b| *b == 0);
        let mut count = 0;
        let mut content = String::new();
        let mut truncated = false;
        while let Some(record) = fields.next().filter(|r| !r.is_empty()) {
            repo.check()?;
            let prior = if record.starts_with(b"2 ") {
                Some(fields.next().ok_or(GIT_ERROR)?)
            } else {
                None
            };
            let Some(change) = Change::parse(record, prior) else {
                continue;
            };
            if self.0.as_ref().is_some_and(|args| !change.matches(args)) || !change.visible(root) {
                continue;
            }
            if self.0.is_some() && count == MAX_PATCHES {
                truncated = true;
                break;
            }
            let entry = if let Some(args) = &self.0 {
                repo.patch(&change, args.staged)?
            } else {
                format!("{} {}\n", change.xy, change.label())
            };
            count += 1;
            let available = MAX_RESULT - TRUNCATED.len() - content.len();
            if entry.len() > available {
                content.push_str(&entry[..entry.floor_char_boundary(available)]);
                truncated = true;
                break;
            }
            content.push_str(&entry);
        }
        if content.is_empty() {
            content.push_str("[no visible changes]");
        }
        let mut receipt = format!("{count} entries");
        if truncated {
            content.push_str(TRUNCATED);
            receipt.push_str(" [truncated]");
        }
        Ok((content, receipt))
    }
}

struct Change<'a> {
    xy: &'a str,
    path: &'a str,
    prior: Option<&'a str>,
    head: &'a str,
    index: &'a str,
    unmerged: bool,
}

impl<'a> Change<'a> {
    fn parse(raw: &'a [u8], prior: Option<&'a [u8]>) -> Option<Self> {
        let line = std::str::from_utf8(raw).ok()?;
        if let Some(path) = line.strip_prefix("? ") {
            return Some(Self {
                xy: "??",
                path,
                prior: None,
                head: "",
                index: "",
                unmerged: false,
            });
        }
        let n = match line.as_bytes().first()? {
            b'1' => 9,
            b'2' => 10,
            b'u' => 11,
            _ => return None,
        };
        let info = line.splitn(n, ' ').collect::<Vec<_>>();
        let modes = if n == 11 { 4 } else { 3 };
        if info.len() != n
            || info[1].len() != 2
            || !info[1].is_ascii()
            || !info[3..3 + modes]
                .iter()
                .all(|m| matches!(*m, "000000" | "100644" | "100755"))
        {
            return None;
        }
        Some(Self {
            xy: info[1],
            path: info[n - 1],
            prior: prior.map(std::str::from_utf8).transpose().ok()?,
            head: if n == 11 { "" } else { info[6] },
            index: if n == 11 { "" } else { info[7] },
            unmerged: n == 11,
        })
    }

    fn matches(&self, args: &Diff) -> bool {
        (self.unmerged
            || (!self.head.is_empty() && self.xy.as_bytes()[usize::from(!args.staged)] != b'.'))
            && args
                .path
                .as_deref()
                .is_none_or(|path| self.path == path || self.prior == Some(path))
    }

    fn visible(&self, root: &Path) -> bool {
        let visible = |path: &str, deleted: bool| {
            allowed_path(path)
                && match open_filtered(root, path, allowed) {
                    Ok(_) => true,
                    Err(e) => deleted && e.kind() == std::io::ErrorKind::NotFound,
                }
        };
        visible(self.path, self.unmerged || self.xy.contains('D'))
            && self.prior.is_none_or(|p| visible(p, true))
    }

    fn label(&self) -> String {
        match self.prior {
            Some(old) => format!("{old} -> {}", self.path),
            None => self.path.into(),
        }
    }
}

struct Repo<'a> {
    root: &'a Path,
    git: PathBuf,
    index: PathBuf,
    common: PathBuf,
    private: tempfile::TempDir,
    cancel: &'a CancellationToken,
    started: Instant,
}

fn valid_oid(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

fn metadata(path: &Path) -> Result<fs::Metadata> {
    let meta = path.symlink_metadata().map_err(|_| NO_REPO)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(NO_REPO);
        }
    }
    if meta.is_symlink() {
        return Err(NO_REPO);
    }
    Ok(meta)
}

fn pointer(path: &Path) -> Result<String> {
    let meta = metadata(path)?;
    if !meta.is_file() || meta.len() > 8192 {
        return Err(NO_REPO);
    }
    fs::read_to_string(path).map_err(|_| NO_REPO)
}

fn dirs(root: &Path) -> Result<(PathBuf, PathBuf)> {
    if !metadata(root)?.is_dir() {
        return Err(NO_REPO);
    }
    let entry = root.join(".git");
    if metadata(&entry)?.is_dir() {
        return Ok((entry.clone(), entry));
    }
    let target = pointer(&entry)?;
    let path = target.trim_end().strip_prefix("gitdir: ").ok_or(NO_REPO)?;
    let dir = root.join(path).canonicalize().map_err(|_| NO_REPO)?;
    let parent = dir
        .parent()
        .filter(|p| p.ends_with("worktrees"))
        .ok_or(NO_REPO)?;
    let common = parent.parent().ok_or(NO_REPO)?;
    let back = pointer(&dir.join("gitdir"))?;
    if dir
        .join(back.trim_end())
        .canonicalize()
        .map_err(|_| NO_REPO)?
        != entry.canonicalize().map_err(|_| NO_REPO)?
    {
        return Err(NO_REPO);
    }
    Ok((dir.clone(), common.to_owned()))
}

impl<'a> Repo<'a> {
    fn open(root: &'a Path, cancel: &'a CancellationToken) -> Result<Self> {
        let (dir, common) = dirs(root)?;
        let mut builder = tempfile::Builder::new();
        builder.prefix("ollie-git-view-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let repo = Self {
            root,
            git: which::which("git").map_err(|_| "Git is not installed or unavailable.")?,
            index: dir.join("index"),
            common,
            private: builder.tempdir().map_err(|_| GIT_ERROR)?,
            cancel,
            started: Instant::now(),
        };
        if !metadata(&repo.common.join("objects"))?.is_dir()
            || !metadata(&dir.join("HEAD"))?.is_file()
            || (repo.index.symlink_metadata().is_ok() && !metadata(&repo.index)?.is_file())
        {
            return Err(NO_REPO);
        }
        let mut cmd = repo.command();
        cmd.env("GIT_DIR", &dir).args([
            "rev-parse",
            "--show-object-format",
            "--verify",
            "-q",
            "HEAD",
        ]);
        let meta = repo.run(cmd, 128, true)?;
        let mut lines = std::str::from_utf8(&meta).map_err(|_| NO_REPO)?.lines();
        let view = repo.private.path();
        fs::create_dir(view.join("refs")).map_err(|_| GIT_ERROR)?;
        match lines.next() {
            Some("sha1") => {}
            Some("sha256") => fs::write(
                view.join("config"),
                "[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n",
            )
            .map_err(|_| GIT_ERROR)?,
            _ => return Err(NO_REPO),
        }
        let head = match lines.next() {
            Some(oid) if valid_oid(oid) => oid,
            None => "ref: refs/heads/unborn",
            _ => return Err(NO_REPO),
        };
        fs::write(view.join("HEAD"), format!("{head}\n")).map_err(|_| GIT_ERROR)?;
        Ok(repo)
    }

    fn prepare_excludes(&self) -> Result<()> {
        let mut rules = Vec::new();
        match open_filtered(&self.common, "info/exclude", allowed) {
            Ok(file) => {
                file.take(MAX_FILE as u64 + 1)
                    .read_to_end(&mut rules)
                    .map_err(|_| GIT_ERROR)?;
                if rules.len() > MAX_FILE || rules.contains(&0) {
                    return Err(GIT_ERROR);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(GIT_ERROR),
        }
        rules.push(b'\n');
        for name in GENERATED_DIRECTORIES {
            rules.extend_from_slice(name.as_bytes());
            rules.extend_from_slice(b"/\n");
        }
        let info = self.private.path().join("info");
        fs::create_dir_all(&info).map_err(|_| GIT_ERROR)?;
        fs::write(info.join("exclude"), rules).map_err(|_| GIT_ERROR)
    }

    fn status(&self, untracked: bool) -> Result<Vec<u8>> {
        if untracked {
            self.prepare_excludes()?;
        }
        let mut cmd = self.command();
        cmd.env("GIT_INDEX_FILE", &self.index).args([
            "status",
            "--porcelain=v2",
            "-z",
            if untracked {
                "--untracked-files=all"
            } else {
                "--untracked-files=no"
            },
            "--ignore-submodules=all",
            "--find-renames",
        ]);
        let raw = self.run(cmd, MAX_STATUS, false)?;
        if raw.len() > MAX_STATUS {
            return Err("Too many Git changes to inspect safely.");
        }
        Ok(raw)
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.git);
        cmd.current_dir(self.root)
            .env_clear()
            .env("LC_ALL", "C")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                self.private.path().join("no-global-config"),
            )
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_DIR", self.private.path())
            .env("GIT_WORK_TREE", self.root)
            .env("GIT_OBJECT_DIRECTORY", self.common.join("objects"))
            .args([
                "--no-pager",
                "--no-optional-locks",
                "--no-replace-objects",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "submodule.recurse=false",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
            if let Some(system) = std::env::var_os("SystemRoot") {
                cmd.env("SystemRoot", system);
            }
        }
        cmd
    }

    fn check(&self) -> Result<()> {
        if self.cancel.is_cancelled() {
            return Err(CANCELLED);
        }
        if self.started.elapsed() > Duration::from_secs(10) {
            return Err("Git inspection timed out.");
        }
        Ok(())
    }

    fn run(&self, mut command: Command, max: usize, allow_one: bool) -> Result<Vec<u8>> {
        self.check()?;
        let mut child = command.spawn().map_err(|_| GIT_ERROR)?;
        let stdout = child.stdout.take().expect("piped Git stdout");
        std::thread::scope(|scope| {
            let reader = scope.spawn(move || {
                let mut data = Vec::new();
                stdout
                    .take(max as u64 + 1)
                    .read_to_end(&mut data)
                    .map(|_| data)
            });
            let status = loop {
                let poll = self
                    .check()
                    .and_then(|_| child.try_wait().map_err(|_| GIT_ERROR));
                match poll {
                    Ok(Some(status)) => break status,
                    Ok(None) => std::thread::sleep(Duration::from_millis(5)),
                    Err(err) => {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(err);
                    }
                }
            };
            let data = reader
                .join()
                .map_err(|_| GIT_ERROR)?
                .map_err(|_| GIT_ERROR)?;
            if data.len() > max || status.success() || (allow_one && status.code() == Some(1)) {
                Ok(data)
            } else {
                Err(GIT_ERROR)
            }
        })
    }

    fn blob(&self, oid: &str) -> Result<Option<String>> {
        if !valid_oid(oid) {
            return Err(GIT_ERROR);
        }
        if oid.bytes().all(|b| b == b'0') {
            return Ok(Some(String::new()));
        }
        let mut cmd = self.command();
        cmd.args(["cat-file", "blob", oid]);
        let bytes = self.run(cmd, MAX_FILE, false)?;
        if bytes.len() > MAX_FILE || bytes.contains(&0) {
            return Ok(None);
        }
        Ok(String::from_utf8(bytes).ok())
    }

    fn patch(&self, change: &Change<'_>, staged: bool) -> Result<String> {
        let label = change.label();
        if change.unmerged {
            return Ok(format!(
                "{} {label} [unmerged; inspect the worktree with ollie_tool_read_file if present]\n",
                change.xy
            ));
        }
        let before = self.blob(if staged { change.head } else { change.index })?;
        let after = if staged {
            self.blob(change.index)?
        } else if change.xy.ends_with('D') {
            Some(String::new())
        } else {
            let file =
                preview_filtered(self.root, change.path, allowed).map_err(|_| UNAVAILABLE)?;
            if file.truncated {
                None
            } else {
                file.text
            }
        };
        let (Some(before), Some(after)) = (before, after) else {
            return Ok(format!("{label} [binary or large file omitted]\n"));
        };
        let mut result = format!("{} {label}\n", change.xy);
        if before == after {
            return Ok(result);
        }
        let view = self.private.path();
        let snapshot = |data: &str| -> Result<tempfile::NamedTempFile> {
            let mut file = tempfile::NamedTempFile::new_in(view).map_err(|_| GIT_ERROR)?;
            file.write_all(data.as_bytes()).map_err(|_| GIT_ERROR)?;
            Ok(file)
        };
        let a = snapshot(&before)?;
        let b = snapshot(&after)?;
        let mut cmd = self.command();
        cmd.current_dir(view)
            .env("GIT_WORK_TREE", view)
            .args([
                "diff",
                "--no-index",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--",
            ])
            .arg(a.path().file_name().ok_or(GIT_ERROR)?)
            .arg(b.path().file_name().ok_or(GIT_ERROR)?);
        let patch = self.run(cmd, MAX_RESULT + 1024, true)?;
        let raw = String::from_utf8_lossy(&patch);
        let (_, hunks) = raw.split_once("\n@@ ").ok_or(GIT_ERROR)?;
        result.push_str("@@ ");
        result.push_str(hunks);
        Ok(result)
    }
}
