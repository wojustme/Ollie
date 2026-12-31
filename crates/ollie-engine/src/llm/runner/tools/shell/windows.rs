//! PowerShell receives no user code until it belongs to a kill-on-close job.
//! A rejected job assignment therefore fails closed even on restricted hosts.
use super::{command, Child, PinnedDirectory, Shell};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::PathBuf,
    process::Stdio,
};
use tokio::io::AsyncWriteExt;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

const HOST: &str = r#"
$line = @($input)[0]
if (!$line) { exit 125 }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
$global:LASTEXITCODE = 0
& ([scriptblock]::Create($code))
if (!$? -and !$LASTEXITCODE) { exit 1 }
exit $LASTEXITCODE
"#;

pub(super) fn spawn(shell: &Shell, _pin: PinnedDirectory) -> Result<(Child, OwnedHandle), String> {
    let system = std::env::var_os("SystemRoot").ok_or("Missing Windows system path.")?;
    let executable = PathBuf::from(system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let child = command(&executable)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .current_dir(shell.root.join(&shell.args.cwd))
        .stdin(Stdio::piped())
        // Use PowerShell's redirected input pipeline, not Console.ReadLine:
        // the non-interactive host owns stdin and can otherwise contend with
        // the script's console reader. Only the fixed host runs before submit.
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-InputFormat",
            "Text",
            "-OutputFormat",
            "Text",
            "-Command",
            HOST,
        ])
        .spawn()
        .map_err(|_| "Could not start Windows PowerShell.")?;
    let process = child
        .raw_handle()
        .ok_or("PowerShell exited before startup.")?;
    let error = "Could not isolate the command process tree.";
    // SAFETY: the unnamed job is owned by a single non-inheritable handle,
    // the input structure is initialized for the advertised class and size,
    // and child owns the borrowed process handle throughout assignment.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(error.into());
        }
        let job = OwnedHandle::from_raw_handle(raw);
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
            return Err(error.into());
        }
        Ok((child, job))
    }
}

pub(super) async fn submit(child: &mut Child, script: &str) -> io::Result<()> {
    let mut input = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("Missing stdin."))?;
    // Framing as one ASCII line preserves Unicode, quotes and newlines across
    // the system code page without reparsing user input as host arguments.
    let line = format!("{}\n", STANDARD.encode(script));
    input.write_all(line.as_bytes()).await?;
    // Windows pipe writes are buffered by Tokio. Flush and close explicitly
    // so PowerShell sees the complete payload and EOF before we wait for it.
    input.shutdown().await
}
