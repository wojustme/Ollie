//! Spawn exactly the configured command with a small environment. Use a
//! process group or a job object so stopping a turn cleans up helpers too.
use super::{ResolvedMcpServer, Result, UNAVAILABLE};
use std::{env, path::Path, process::Stdio};
use tokio::process::{Child, Command};

pub(super) fn spawn(server: &ResolvedMcpServer, cwd: &Path) -> Result<(Child, Group)> {
    let path = ollie_agents::enrich_path(env::var("PATH").ok().as_deref());
    let paths = server.env.get("PATH").unwrap_or(&path);
    let absolute = env::join_paths(env::split_paths(paths).filter(|p| p.is_absolute()))
        .map_err(|_| UNAVAILABLE)?;
    // An empty search path can mean "look in the working directory".
    if absolute.is_empty() {
        return Err(UNAVAILABLE);
    }
    let program =
        which::which_in(&server.command, Some(&absolute), cwd).map_err(|_| UNAVAILABLE)?;
    let mut command = Command::new(program);
    command
        .current_dir(cwd)
        .args(&server.args)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_clear();
    for key in [
        "HOME",
        "USER",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "PATHEXT",
        "ProgramFiles",
    ] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    command.envs(&server.env).env("PATH", absolute);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let child = command.spawn().map_err(|_| UNAVAILABLE)?;
    let group = guard(&child)?;
    Ok((child, group))
}

#[cfg(unix)]
pub(super) struct Group(rustix::process::Pid);

#[cfg(unix)]
fn guard(child: &Child) -> Result<Group> {
    let pid = child
        .id()
        .filter(|id| *id > 1)
        .and_then(|id| rustix::process::Pid::from_raw(id as i32))
        .ok_or(UNAVAILABLE)?;
    Ok(Group(pid))
}

#[cfg(unix)]
impl Drop for Group {
    fn drop(&mut self) {
        let _ = rustix::process::kill_process_group(self.0, rustix::process::Signal::KILL);
    }
}

#[cfg(windows)]
type Group = std::os::windows::io::OwnedHandle;

#[cfg(windows)]
fn guard(child: &Child) -> Result<Group> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    let process = child.raw_handle().ok_or(UNAVAILABLE)?;
    // SAFETY: own each unnamed job handle once. The structures passed to
    // SetInformationJobObject are initialized, with the corresponding sizes.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(UNAVAILABLE);
        }
        let job = Group::from_raw_handle(raw);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), process) == 0
        {
            return Err(UNAVAILABLE);
        }
        Ok(job)
    }
}
