//! System OpenSSH transport. Only the preflight, installer and helper entrypoint
//! run through the remote shell. Project fields travel over the helper protocol.
use ollie_core::{OllieError, OllieResult, RemoteAgentSync, SshProbe, SshTarget};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::OnceLock,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    time::timeout,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const PROTOCOL_VERSION: u32 = ollie_remote::PROTOCOL_VERSION;
const EXPECTED: &str = "OLLIE_SSH_EXPECTED_IDENTITY";
const RECEIPT: &str = "OLLIE_SSH_RECEIPT";
const CONFIRM: &str = "OLLIE_SSH_CONFIRM_FINGERPRINT";

/// Target architecture slots for remote Linux agent binaries.
/// v1 packages Linux x86_64 while keeping arch lookup extensible for future ARM64 builds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
enum RemoteArch {
    LinuxX86_64,
    LinuxAarch64,
}

impl RemoteArch {
    const fn uname_m(self) -> &'static str {
        match self {
            Self::LinuxX86_64 => "x86_64",
            Self::LinuxAarch64 => "aarch64",
        }
    }

    const fn elf_machine(self) -> [u8; 2] {
        match self {
            Self::LinuxX86_64 => [62, 0],   // EM_X86_64
            Self::LinuxAarch64 => [183, 0], // EM_AARCH64
        }
    }
}

fn config_err(msg: &str) -> OllieError {
    OllieError::Config(msg.to_owned())
}

fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 253
        && !s.starts_with(['-', '.'])
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn valid_host(s: &str) -> bool {
    valid_name(s) || s.parse::<std::net::Ipv6Addr>().is_ok()
}

fn validate_target(target: &SshTarget) -> OllieResult<()> {
    if !valid_host(&target.host)
        || target.user.as_deref().is_some_and(|s| !valid_name(s))
        || target.port == Some(0)
    {
        return Err(OllieError::InvalidInput(
            "Invalid SSH hostname, username or port".into(),
        ));
    }
    Ok(())
}

// Do not run ssh -G on every alias. Local configuration can contain Match exec.
fn aliases(config: &str) -> Vec<String> {
    let mut hosts = BTreeSet::new();
    for line in config.lines() {
        let line = line.split('#').next().unwrap_or("").trim();
        if let Some((key, values)) = line.split_once([' ', '\t', '=']) {
            if key.eq_ignore_ascii_case("Host") {
                for v in values
                    .trim_start()
                    .trim_start_matches('=')
                    .split_ascii_whitespace()
                {
                    let v = v.trim_matches('"');
                    if valid_host(v) {
                        hosts.insert(v.to_owned());
                    }
                }
            }
        }
    }
    hosts.into_iter().collect()
}

pub async fn list_hosts() -> OllieResult<Vec<String>> {
    let file = dirs::home_dir()
        .ok_or_else(|| config_err("Cannot find the SSH configuration directory"))?
        .join(".ssh/config");
    match tokio::fs::read_to_string(file).await {
        Ok(text) => Ok(aliases(&text)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}

fn valid_fingerprint(value: &str) -> bool {
    value.strip_prefix("SHA256:").is_some_and(|key| {
        key.len() == 43
            && key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/".contains(&b))
    })
}

fn identity(user: &str, host: &str, port: &str, fingerprint: &str) -> Option<String> {
    if !valid_name(user) || !valid_host(host) || !valid_fingerprint(fingerprint) {
        return None;
    }
    let port = port.parse::<u16>().ok().filter(|p| *p > 0)?;
    let host = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    Some(format!("{user}@{host}:{port}#{fingerprint}"))
}

// OpenSSH supplies the actual resolved host, user, port and key before login.
// Exit nonzero on *any* mismatch. Never supply any keys on stdout: OpenSSH
// still checks the user's known_hosts, system trust and revocation records.
fn check_key(args: &[String], expected: Option<&str>, receipt: Option<&Path>) -> Option<()> {
    let [reason, key, algorithm, host, port, user] = args else {
        return None;
    };
    if reason == "ORDER" {
        return Some(());
    }
    if !matches!(reason.as_str(), "HOSTNAME" | "ADDRESS")
        || algorithm.len() > 100
        || !algorithm
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"@.-_".contains(&b))
    {
        return None;
    }
    let actual = identity(user, host, port, key)?;
    if let Some(path) = receipt {
        // This is a fresh per-probe NamedTempFile created by the desktop.
        let mut file = fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(path)
            .ok()?;
        write!(file, "{actual} {algorithm}").ok()?;
    }
    if expected.is_some_and(|e| e != actual) || (expected.is_none() && receipt.is_none()) {
        return None;
    }
    Some(())
}

/// Called before Tauri starts. The same signed executable is OpenSSH's
/// KnownHostsCommand, and (only on explicit confirmation) its SSH_ASKPASS.
/// OpenSSH compares the returned fingerprint itself. Never answer "yes",
/// authorize a changed key, or attempt to answer a password/passphrase prompt.
pub fn ssh_auth_main() -> Option<i32> {
    env::var_os("OLLIE_SSH_CALLBACK")?;
    let args: Vec<_> = env::args_os()
        .skip(1)
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    if args.first().is_some_and(|s| s == "--ollie-ssh-check-host") {
        let ok = check_key(
            &args[1..],
            env::var(EXPECTED).ok().as_deref(),
            env::var_os(RECEIPT).as_deref().map(Path::new),
        )
        .is_some();
        return Some(if ok { 0 } else { 1 });
    }
    if let ([prompt], Ok(fingerprint)) = (args.as_slice(), env::var(CONFIRM)) {
        if valid_fingerprint(&fingerprint)
            && prompt.contains("authenticity of host")
            && prompt.contains("key fingerprint")
            && prompt.contains(&fingerprint)
        {
            println!("{fingerprint}");
            return Some(0);
        }
    }
    Some(1)
}

fn ssh_binary() -> PathBuf {
    #[cfg(debug_assertions)]
    if let Some(p) = env::var_os("OLLIE_SSH_BIN")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        return p;
    }
    #[cfg(windows)]
    {
        PathBuf::from(env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
            .join("System32/OpenSSH/ssh.exe")
    }
    #[cfg(not(windows))]
    {
        "/usr/bin/ssh".into()
    }
}

fn callback_binary() -> io::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(p) = env::var_os("OLLIE_SSH_AUTH_BIN")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        return Ok(p);
    }
    env::current_exe()
}

fn ssh_command(
    target: &SshTarget,
    expected: Option<&str>,
    confirm: Option<&str>,
    receipt: Option<&Path>,
) -> OllieResult<Command> {
    ssh_with_forward(target, expected, confirm, receipt, None)
}

fn ssh_with_forward(
    target: &SshTarget,
    expected: Option<&str>,
    confirm: Option<&str>,
    receipt: Option<&Path>,
    forward: Option<(u16, bool)>,
) -> OllieResult<Command> {
    validate_target(target)?;
    if let Some(key) = confirm {
        if !valid_fingerprint(key)
            || expected.and_then(|e| e.split_once('#')).map(|x| x.1) != Some(key)
        {
            return Err(OllieError::PermissionDenied(
                "SSH confirmation does not match the selected host".into(),
            ));
        }
    }
    let callback = callback_binary()?;
    let path = callback
        .to_str()
        .filter(|p| !p.contains(['"', '\n', '\r']))
        .ok_or_else(|| config_err("Unsupported path for the SSH identity check"))?;
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    let hook = format!(r#"KnownHostsCommand="{path}" --ollie-ssh-check-host %I %f %t %h %p %r"#);
    let mut cmd = Command::new(ssh_binary());
    // Neither SendEnv * nor a subprocess may inherit local API credentials.
    cmd.env_clear();
    for name in [
        "HOME",
        "PATH",
        "USER",
        "LOGNAME",
        "SHELL",
        "SSH_AUTH_SOCK",
        "KRB5CCNAME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "USERNAME",
        "HOMEDRIVE",
        "HOMEPATH",
        "SystemRoot",
        "WINDIR",
        "PATHEXT",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "COMSPEC",
    ] {
        if let Some(value) = env::var_os(name) {
            cmd.env(name, value);
        }
    }
    cmd.env("LC_ALL", "C").env("OLLIE_SSH_CALLBACK", "1");
    if let Some(e) = expected {
        cmd.env(EXPECTED, e);
    }
    if let Some(file) = receipt {
        cmd.env(RECEIPT, file);
    }
    if let Some(fp) = confirm {
        cmd.env("SSH_ASKPASS_REQUIRE", "force")
            .env("SSH_ASKPASS", callback)
            .env(CONFIRM, fp)
            .args(["-oStrictHostKeyChecking=ask", "-oBatchMode=no"]);
    } else {
        cmd.env("SSH_ASKPASS_REQUIRE", "never")
            .args(["-oStrictHostKeyChecking=yes", "-oBatchMode=yes"]);
    }
    cmd.args([
        "-T",
        "-o",
        &hook,
        "-oFingerprintHash=sha256",
        "-oVerifyHostKeyDNS=no",
        "-oNoHostAuthenticationForLocalhost=no",
        "-oUpdateHostKeys=no",
        "-oControlMaster=no",
        "-oControlPath=none",
        // Keep stdio and the reverse listener bound to this child process.
        // Older OpenSSH versions predate these config keywords.
        "-oIgnoreUnknown=ForkAfterAuthentication,StdinNull,SessionType",
        "-oForkAfterAuthentication=no",
        "-oStdinNull=no",
        "-oSessionType=default",
        // Respect the host's configured GSSAPIAuthentication setting. Never
        // delegate the local Kerberos ticket to a remote workspace.
        "-oPreferredAuthentications=gssapi-with-mic,publickey",
        "-oGSSAPIDelegateCredentials=no",
        "-oPasswordAuthentication=no",
        "-oKbdInteractiveAuthentication=no",
        "-oForwardAgent=no",
        "-oForwardX11=no",
        "-oTunnel=no",
        "-oPermitLocalCommand=no",
        "-oRemoteCommand=none",
        "-oConnectTimeout=10",
        "-oConnectionAttempts=1",
        "-oServerAliveInterval=10",
        "-oServerAliveCountMax=3",
    ]);
    if let Some((local, inspect)) = forward {
        if inspect {
            cmd.arg("-G");
        }
        cmd.args([
            "-oLogLevel=INFO",
            "-oExitOnForwardFailure=yes",
            "-R",
            &format!("127.0.0.1:0:127.0.0.1:{local}"),
        ]);
    } else {
        cmd.args(["-oClearAllForwardings=yes", "-oLogLevel=ERROR"]);
    }
    if let Some(user) = &target.user {
        cmd.args(["-l", user]);
    }
    if let Some(port) = target.port {
        cmd.args(["-p", &port.to_string()]);
    }
    cmd.arg("--")
        .arg(&target.host)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    Ok(cmd)
}

struct Helper {
    arch: RemoteArch,
    bytes: Cow<'static, [u8]>,
    hash: String,
}

#[cfg(not(ollie_bundled_helper))]
fn local_artifact(arch: RemoteArch) -> Option<PathBuf> {
    if arch != RemoteArch::LinuxX86_64 {
        return None;
    }
    if let Some(path) = env::var_os("OLLIE_LINUX_X64_AGENT")
        .or_else(|| env::var_os("OLLIE_LINUX_HELPER"))
    {
        return Some(PathBuf::from(path));
    }
    // In a development checkout, use only the build output of this crate's
    // own workspace. Never look for an executable in the selected project.
    #[cfg(all(debug_assertions, not(test)))]
    {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent()?.parent()?;
        for name in ["ollie-agent", "ollie-remote"] {
            let path = root
                .join("target/x86_64-unknown-linux-musl/release")
                .join(name);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn local_helper(arch: RemoteArch) -> OllieResult<Option<&'static Helper>> {
    if arch != RemoteArch::LinuxX86_64 {
        return Ok(None);
    }
    static BINARY: OnceLock<Helper> = OnceLock::new();
    if let Some(v) = BINARY.get() {
        return Ok(Some(v));
    }
    #[cfg(ollie_bundled_helper)]
    let bytes: Cow<'static, [u8]> =
        Cow::Borrowed(include_bytes!(env!("OLLIE_BUNDLED_LINUX_X64_AGENT_PATH")));
    #[cfg(not(ollie_bundled_helper))]
    let bytes: Cow<'static, [u8]> = {
        let Some(path) = local_artifact(arch) else {
            return Ok(None);
        };
        if !path.is_absolute() || !path.is_file() || fs::metadata(&path)?.len() > 128 * 1024 * 1024
        {
            return Err(config_err(
                "OLLIE_LINUX_X64_AGENT / OLLIE_LINUX_HELPER must be an absolute path to the Linux x64 executable",
            ));
        }
        Cow::Owned(fs::read(path)?)
    };
    if !bytes.starts_with(b"\x7fELF\x02\x01") || bytes.get(18..20) != Some(&arch.elf_machine()) {
        return Err(config_err(
            "Invalid Ollie remote agent. Expected a Linux x86_64 ELF executable",
        ));
    }
    let hash = hex::encode(Sha256::digest(&bytes));
    Ok(Some(BINARY.get_or_init(|| Helper { arch, bytes, hash })))
}

enum Operation {
    Probe,
    Install,
    Start,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProbeReply {
    Ready,
    InstallRequired {
        reason: String,
        remote_version: Option<String>,
    },
}

fn valid_semver_label(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
}

fn parse_probe_reply(stdout: &[u8]) -> Option<ProbeReply> {
    let text = std::str::from_utf8(stdout).ok()?.trim();
    if text == "ready" {
        return Some(ProbeReply::Ready);
    }
    if text == "install_required" {
        return Some(ProbeReply::InstallRequired {
            reason: "missing".into(),
            remote_version: None,
        });
    }
    let rest = text.strip_prefix("install_required:")?;
    let (reason, version) = match rest.split_once(':') {
        Some((r, v)) if valid_semver_label(v) => (r, Some(v.to_owned())),
        Some((r, _)) => (r, None),
        None => (rest, None),
    };
    if !matches!(reason, "missing" | "version_mismatch" | "checksum_mismatch") {
        return None;
    }
    Some(ProbeReply::InstallRequired {
        reason: reason.to_owned(),
        remote_version: version,
    })
}

// No hostname, path, project, user or key input is interpolated here. The version
// and protocol come from Cargo, the digest from the trusted local artifact.
// IMPORTANT: Never embed literal single quotes inside `{body}` because the outer
// shell command is wrapped in `exec sh -c '...'`.
fn remote_command(op: Operation, arch: RemoteArch, hash: Option<&str>) -> String {
    let uname_m = arch.uname_m();
    let check_hash = hash
        .map(|h| format!(r#"test "$(sha256sum "$agent" | cut -d " " -f 1)" = "{h}""#))
        .unwrap_or_else(|| "true".into());
    let ver_helpers = format!(
        r#"extract_ver() {{
  printf "%s" "$1" | sed -n "s/.*\"version\":\"\([^\"]*\)\".*/\1/p"
}}
ver_ok() {{
  out=$("$1" --version --json 2>/dev/null) || return 1
  case "$out" in
    *"\"version\":\"{VERSION}\""*"\"protocolVersion\":{PROTOCOL_VERSION}"*|*"\"protocolVersion\":{PROTOCOL_VERSION}"*"\"version\":\"{VERSION}\""*) return 0 ;;
    *) return 1 ;;
  esac
}}
ver_ge() {{
  a_core=${{1%%-*}}; b_core=${{2%%-*}}
  a1=${{a_core%%.*}}; rest=${{a_core#*.}}; a2=${{rest%%.*}}; a3=${{rest#*.}}
  b1=${{b_core%%.*}}; rest=${{b_core#*.}}; b2=${{rest%%.*}}; b3=${{rest#*.}}
  case "$a1$a2$a3$b1$b2$b3" in *[!0-9]*) return 0 ;; esac
  if [ "$a1" -ne "$b1" ]; then [ "$a1" -gt "$b1" ]; return; fi
  if [ "$a2" -ne "$b2" ]; then [ "$a2" -gt "$b2" ]; return; fi
  [ "$a3" -ge "$b3" ]
}}"#
    );
    let body = match op {
        Operation::Probe => format!(
            r#"{ver_helpers}
if test -x "$agent" && test -x "$helper" && {check_hash} && ver_ok "$agent"; then
  echo ready
elif test -e "$agent" || test -e "$helper"; then
  cur=""
  if test -x "$agent"; then
    cur=$(extract_ver "$("$agent" --version --json 2>/dev/null || true)")
  fi
  if [ -n "$cur" ] && [ "$cur" != "{VERSION}" ]; then
    echo "install_required:version_mismatch:$cur"
  else
    echo "install_required:checksum_mismatch:{VERSION}"
  fi
else
  cur=""
  if test -x "$bin_link"; then
    cur=$(extract_ver "$("$bin_link" --version --json 2>/dev/null || true)")
  fi
  if [ -z "$cur" ] && [ -d "$base" ]; then
    for d in $(ls -1dt "$base"/[0-9]* 2>/dev/null || true); do
      if [ -d "$d" ]; then
        cur=$(basename "$d")
        break
      fi
    done
  fi
  if [ -n "$cur" ] && [ "$cur" != "{VERSION}" ]; then
    echo "install_required:version_mismatch:$cur"
  else
    echo "install_required:missing"
  fi
fi"#
        ),
        Operation::Install => {
            let digest = hash.expect("installer always has a checksum");
            format!(
                r#"{ver_helpers}
umask 077
mkdir -p "$dir" "$bin_dir"
tmp=$(mktemp "$dir/.install.XXXXXXXX")
tmp_link=""
trap "rm -f -- \"\$tmp\" \"\$tmp_link\"" EXIT
cat > "$tmp"
test "$(sha256sum "$tmp" | cut -d " " -f 1)" = "{digest}" || exit 43
chmod 700 "$tmp"
ver_ok "$tmp" || exit 44
mv -fT "$tmp" "$agent" 2>/dev/null || (test ! -d "$agent" && mv -f "$tmp" "$agent")
ln -f "$agent" "$helper"
printf "{{\"version\":\"{VERSION}\",\"protocolVersion\":{PROTOCOL_VERSION},\"arch\":\"{uname_m}\",\"sha256\":\"{digest}\"}}\n" > "$dir/manifest.json"
chmod 600 "$dir/manifest.json"
update_link=1
if [ -L "$bin_link" ] || [ -e "$bin_link" ]; then
  cur_ver=""
  if test -x "$bin_link"; then
    cur_ver=$(extract_ver "$("$bin_link" --version --json 2>/dev/null || true)")
  fi
  if [ -n "$cur_ver" ] && [ "$cur_ver" != "{VERSION}" ]; then
    if ! ver_ge "{VERSION}" "$cur_ver"; then
      update_link=0
    fi
  fi
fi
if [ "$update_link" = 1 ]; then
  tmp_link=$(mktemp "$bin_dir/.ollie-agent.link.XXXXXXXX")
  rm -f -- "$tmp_link"
  ln -s "../remote/{VERSION}/ollie-agent" "$tmp_link"
  mv -fT "$tmp_link" "$bin_link" 2>/dev/null || (test ! -d "$bin_link" && mv -f "$tmp_link" "$bin_link")
  tmp_link=""
fi
kept=0
for old in $(ls -1dt "$base"/[0-9]* 2>/dev/null || true); do
  [ -d "$old" ] || continue
  name=$(basename "$old")
  [ "$name" = "{VERSION}" ] && continue
  kept=$((kept + 1))
  if [ "$kept" -le 2 ]; then
    continue
  fi
  busy=0
  for exe in /proc/[0-9]*/exe; do
    [ -L "$exe" ] || continue
    target=$(readlink "$exe" 2>/dev/null || true)
    case "$target" in
      "$old"/*) busy=1; break ;;
    esac
  done
  if [ "$busy" = 0 ]; then
    rm -rf -- "$old" 2>/dev/null || true
  fi
done
echo ready"#
            )
        }
        Operation::Start => format!(
            r#"{ver_helpers}
test -x "$agent" || exit 43
{check_hash} || exit 43
ver_ok "$agent" || exit 44
exec "$agent" remote-stdio"#
        ),
    };
    debug_assert!(!body.contains('\''), "remote_command body must not contain single quotes");
    format!(
        r#"exec sh -c 'set -eu
test "$(uname -s)" = Linux && test "$(uname -m)" = {uname_m} || exit 42
base="$HOME/.ollie/remote"
dir="$base/{VERSION}"
agent="$dir/ollie-agent"
helper="$dir/ollie-remote"
bin_dir="$HOME/.ollie/bin"
bin_link="$bin_dir/ollie-agent"
{body}'"#
    )
}

fn launch(cmd: &mut Command) -> OllieResult<Child> {
    cmd.spawn().map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            config_err("OpenSSH client missing. Install OpenSSH 8.5 or newer.")
        } else {
            e.into()
        }
    })
}

async fn bounded(mut pipe: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    (&mut pipe).take(16 * 1024).read_to_end(&mut bytes).await?;
    tokio::io::copy(&mut pipe, &mut tokio::io::sink()).await?;
    Ok(bytes)
}

struct Output {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

async fn exchange(mut cmd: Command, payload: Option<&[u8]>) -> OllieResult<Output> {
    let mut child = launch(&mut cmd)?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let transfer = async move {
        if let Some(bytes) = payload {
            stdin.write_all(bytes).await?;
        }
        drop(stdin);
        Ok::<(), io::Error>(())
    };
    timeout(
        Duration::from_secs(if payload.is_some() { 120 } else { 30 }),
        async {
            let (status, write, stdout, stderr) =
                tokio::join!(child.wait(), transfer, bounded(stdout), bounded(stderr));
            let status = status?;
            if status.success() {
                write?;
            }
            Ok(Output {
                status,
                stdout: stdout?,
                stderr: stderr?,
            })
        },
    )
    .await
    .map_err(|_| config_err("SSH operation timed out"))?
}

fn failure(output: &Output) -> OllieError {
    let log = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    // Never copy banners, command lines or arbitrary remote stderr into the UI.
    let message = match output.status.code() {
        Some(42) => "The remote host must run Linux x86_64.",
        Some(43) => "Remote ollie-agent checksum or version mismatch. Reconnect to sync the matching version.",
        Some(44) => "Remote ollie-agent failed self-check. Verify that the remote home directory allows executing binaries (not mounted noexec) and matches the desktop version.",
        _ if log.contains("identification has changed") || log.contains("revoked host key") => {
            "SSH host key changed or revoked. Check with the server administrator before updating known_hosts."
        }
        _ if log.contains("host key verification failed") => {
            "SSH host verification failed. Verify this host with system SSH first."
        }
        _ if log.contains("knownhostscommand") || log.contains("bad configuration option") => {
            "SSH host identity check failed. Verify the destination and use OpenSSH 8.5 or newer."
        }
        _ if log.contains("permission denied (") => {
            "SSH authentication failed. Check the user, SSH key or configured Kerberos login."
        }
        _ if log.contains("could not resolve hostname") => {
            "SSH could not resolve the host. Check its hostname or SSH config alias."
        }
        _ if log.contains("connection refused") => "SSH connection refused. Check the SSH port and server.",
        _ if log.contains("timed out") => "SSH connection timed out.",
        _ => "SSH connection or helper setup failed. Check access from system SSH and remote directory permissions.",
    };
    config_err(message)
}

pub async fn probe(
    target: &SshTarget,
    fingerprint: Option<&str>,
    install: bool,
    expected_identity: Option<&str>,
) -> OllieResult<SshProbe> {
    if install && (expected_identity.is_none() || fingerprint.is_some()) {
        return Err(OllieError::PermissionDenied(
            "Confirm the SSH host before installing the helper".into(),
        ));
    }
    let receipt = tempfile::NamedTempFile::new()?;
    let arch = RemoteArch::LinuxX86_64;
    let helper = local_helper(arch)?;
    let mut cmd = ssh_command(target, expected_identity, fingerprint, Some(receipt.path()))?;
    cmd.arg(remote_command(
        Operation::Probe,
        arch,
        helper.map(|h| h.hash.as_str()),
    ));
    let out = exchange(cmd, None).await?;
    let record = fs::read_to_string(receipt.path())?;
    let Some((id, algorithm)) = record.split_once(' ') else {
        return Err(failure(&out));
    };
    let (address, key) = id
        .split_once('#')
        .ok_or_else(|| config_err("No SSH identity returned"))?;
    if expected_identity.is_some_and(|e| e != id) {
        return Err(OllieError::PermissionDenied(
            "SSH destination, login or host key changed. Check the remote host before continuing."
                .into(),
        ));
    }
    let mut probe = SshProbe {
        agents: vec![],
        target: target.clone(),
        address: address.into(),
        identity: id.into(),
        state: "ready".into(),
        message: String::new(),
        fingerprint: None,
        home: None,
        ollie_agent_version: None,
        agent_sync: None,
    };
    if !out.status.success() {
        let log = String::from_utf8_lossy(&out.stderr);
        if expected_identity.is_none()
            && log.contains("host key is known for")
            && log.contains("requested strict checking")
            && !log.contains("IDENTIFICATION HAS CHANGED")
        {
            probe.state = "untrusted".into();
            probe.message = format!(
                "Verify the {algorithm} key through a trusted channel before adding it to known_hosts."
            );
            probe.fingerprint = Some(key.into());
            return Ok(probe);
        }
        return Err(failure(&out));
    }
    let (reason, remote_version) = match parse_probe_reply(&out.stdout) {
        Some(ProbeReply::Ready) => {
            probe.ollie_agent_version = Some(VERSION.into());
            probe.agent_sync = Some(RemoteAgentSync {
                reason: "up_to_date".into(),
                remote_version: Some(VERSION.into()),
                desktop_version: VERSION.into(),
                auto_updated: false,
            });
            return Ok(probe);
        }
        Some(ProbeReply::InstallRequired {
            reason,
            remote_version,
        }) => (reason, remote_version),
        None => {
            return Err(config_err(
                "Unexpected SSH output. Disable shell banners for non-interactive commands.",
            ))
        }
    };
    // Trusted reconnects for existing bound projects auto-sync ollie-agent when a
    // matching local artifact is available. First-time connections still confirm.
    let auto_sync = !install && expected_identity.is_some() && fingerprint.is_none() && helper.is_some();
    if !install && !auto_sync {
        probe.state = "install_required".into();
        probe.message = match (reason.as_str(), remote_version.as_deref()) {
            ("version_mismatch", Some(old)) => format!(
                "Remote ollie-agent is v{old}; install v{VERSION} in ~/.ollie/remote/{VERSION}/"
            ),
            ("checksum_mismatch", _) => format!(
                "Remote ollie-agent v{VERSION} does not match this desktop build; reinstall in ~/.ollie/remote/{VERSION}/"
            ),
            _ => format!("Install ollie-agent v{VERSION} in ~/.ollie/remote/{VERSION}/"),
        };
        probe.agent_sync = Some(RemoteAgentSync {
            reason,
            remote_version,
            desktop_version: VERSION.into(),
            auto_updated: false,
        });
        return Ok(probe);
    }
    let helper = helper.ok_or_else(|| {
        config_err("No bundled Linux ollie-agent. Set OLLIE_LINUX_X64_AGENT (or OLLIE_LINUX_HELPER) to the absolute path of the Linux x64 ollie-agent executable before starting Ollie.")
    })?;
    let mut install_cmd = ssh_command(target, Some(id), None, None)?;
    install_cmd.arg(remote_command(
        Operation::Install,
        helper.arch,
        Some(&helper.hash),
    ));
    let out = exchange(install_cmd, Some(&helper.bytes)).await?;
    if !out.status.success() || out.stdout.trim_ascii() != b"ready" {
        return Err(failure(&out));
    }
    probe.ollie_agent_version = Some(VERSION.into());
    probe.agent_sync = Some(RemoteAgentSync {
        reason,
        remote_version,
        desktop_version: VERSION.into(),
        auto_updated: auto_sync,
    });
    Ok(probe)
}

/// ClearAllForwardings also removes explicit -R options. When a project opts
/// in, inspect the effective SSH config and require the exact single forward
/// for this turn. In particular, never activate unrelated user-configured
/// LocalForward, DynamicForward or RemoteForward rules.
fn check_forward_config(config: &str, local: u16) -> OllieResult<()> {
    let mut count = 0;
    let destination = format!("[127.0.0.1]:{local}");
    for line in config.lines() {
        let mut words = line.split_ascii_whitespace();
        match words.next() {
            Some("remoteforward") if words.next() == Some("[127.0.0.1]:0")
                && words.next() == Some(&destination) && words.next().is_none() => count += 1,
            Some("remoteforward" | "localforward" | "dynamicforward") => {
                return Err(config_err("This SSH host has additional forwarding rules. Use a dedicated SSH alias without other forwards for the Codex proxy."))
            }
            _ => {}
        }
    }
    if count != 1 {
        return Err(config_err("OpenSSH did not accept the isolated Codex reverse forward. Check the SSH host configuration."));
    }
    Ok(())
}

fn allocated_port(line: &str, local: u16) -> Option<u16> {
    let port = line
        .trim_end()
        .strip_prefix("Allocated port ")?
        .strip_suffix(&format!(" for remote forward to 127.0.0.1:{local}"))?;
    port.parse::<u16>().ok().filter(|port| *port != 0)
}

pub(super) async fn spawn_forwarded(
    target: &SshTarget,
    identity: &str,
    local: u16,
) -> OllieResult<(Child, u16)> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let arch = RemoteArch::LinuxX86_64;
    let command = remote_command(
        Operation::Start,
        arch,
        local_helper(arch)?.map(|h| h.hash.as_str()),
    );
    let build = |inspect| {
        let mut cmd = ssh_with_forward(target, Some(identity), None, None, Some((local, inspect)))?;
        cmd.arg(&command);
        Ok::<_, OllieError>(cmd)
    };
    let cfg = exchange(build(true)?, None).await?;
    if !cfg.status.success() || cfg.stdout.len() >= 16 * 1024 {
        return Err(config_err(
            "Could not verify SSH forwarding configuration for the Codex proxy.",
        ));
    }
    check_forward_config(&String::from_utf8_lossy(&cfg.stdout), local)?;
    let mut child = launch(&mut build(false)?)?;
    let mut log = BufReader::new(
        child
            .stderr
            .take()
            .ok_or_else(|| config_err("Missing SSH proxy status pipe"))?,
    );
    // OpenSSH emits this allocation at INFO on stderr before starting the
    // helper. Bound the diagnostic input and never expose banners or auth logs.
    let mut line = Vec::new();
    let mut budget = 16 * 1024;
    while budget > 0 {
        line.clear();
        let n = (&mut log).take(budget).read_until(b'\n', &mut line).await?;
        if n == 0 {
            break;
        }
        budget -= n as u64;
        if let Some(port) = allocated_port(&String::from_utf8_lossy(&line), local) {
            tokio::spawn(async move {
                let _ = tokio::io::copy(&mut log, &mut tokio::io::sink()).await;
            });
            return Ok((child, port));
        }
    }
    Err(config_err("Cannot establish the SSH reverse port. Check remote TCP forwarding permissions and SSH authentication."))
}

pub async fn spawn(target: &SshTarget, identity: &str) -> OllieResult<Child> {
    let arch = RemoteArch::LinuxX86_64;
    let mut cmd = ssh_command(target, Some(identity), None, None)?;
    cmd.arg(remote_command(
        Operation::Start,
        arch,
        local_helper(arch)?.map(|h| h.hash.as_str()),
    ));
    launch(&mut cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "SHA256:W6NdBQ8X2EZYhG95Loq9szNp3aUVp4ifnVwpByRCe9c";

    fn endpoint() -> SshTarget {
        SshTarget {
            host: "dev-box".into(),
            user: Some("lin".into()),
            port: Some(2222),
        }
    }

    #[test]
    fn list_only_explicit_aliases_without_running_configuration() {
        assert_eq!(
            aliases(
                r#"
                 Host dev-box !old *.cluster qa? # comment
                 HostName hidden-address
                 Include ~/.ssh/unread
                 MATCH exec "untrusted"
                 host = "gpu-lab" dev-box
                 HOST=staging
                 Host * !bad -oHostKeyAlias=bad
            "#
            ),
            ["dev-box", "gpu-lab", "staging"]
        );
    }

    #[test]
    fn reject_inline_options_and_command_syntax() {
        for value in [
            "",
            "-V",
            "user@host",
            "ssh://dev",
            "host:22",
            "foo bar",
            "a;b",
            "x\nProxyCommand",
            "$(id)",
        ] {
            let mut bad = endpoint();
            bad.host = value.into();
            assert!(validate_target(&bad).is_err());
            bad = endpoint();
            bad.user = Some(value.into());
            assert!(validate_target(&bad).is_err());
        }
        let mut bad = endpoint();
        bad.port = Some(0);
        assert!(validate_target(&bad).is_err());
        assert_eq!(
            identity("lin", "2001:db8::1", "22", KEY).unwrap(),
            format!("lin@[2001:db8::1]:22#{KEY}")
        );
    }

    #[test]
    fn callback_pins_the_resolved_login_host_port_and_key() {
        let args = [
            "HOSTNAME",
            KEY,
            "ssh-ed25519",
            "dev.example.com",
            "2222",
            "lin",
        ]
        .map(str::to_string);
        let pin = format!("lin@dev.example.com:2222#{KEY}");
        let file = tempfile::NamedTempFile::new().unwrap();
        assert_eq!(check_key(&args, None, Some(file.path())), Some(()));
        assert_eq!(
            fs::read_to_string(file.path()).unwrap(),
            format!("{pin} ssh-ed25519")
        );
        assert_eq!(check_key(&args, Some(&pin), None), Some(()));
        assert_eq!(check_key(&args, None, None), None);
        for (index, replacement) in [
            (1, KEY.replace('W', "X")),
            (3, "elsewhere".into()),
            (4, "22".into()),
            (5, "another".into()),
        ] {
            let mut changed = args.clone();
            changed[index] = replacement;
            assert_eq!(check_key(&changed, Some(&pin), None), None);
        }
    }

    #[test]
    fn never_confirm_a_mismatched_key_or_reuse_a_control_socket() {
        let pin = format!("lin@dev.example.com:2222#{KEY}");
        assert!(ssh_command(&endpoint(), None, Some(KEY), None).is_err());
        assert!(ssh_command(&endpoint(), Some(&pin), Some("yes"), None).is_err());
        assert!(ssh_command(&endpoint(), Some(&pin), Some(&KEY.replace('W', "Z")), None).is_err());
        let cmd = ssh_command(&endpoint(), Some(&pin), None, None).unwrap();
        let args = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_str().unwrap())
            .collect::<Vec<_>>();
        for required in [
            "-oStrictHostKeyChecking=yes",
            "-oPreferredAuthentications=gssapi-with-mic,publickey",
            "-oGSSAPIDelegateCredentials=no",
            "-oPasswordAuthentication=no",
            "-oKbdInteractiveAuthentication=no",
            "-oForwardAgent=no",
            "-oControlPath=none",
            "-oForkAfterAuthentication=no",
            "-oStdinNull=no",
            "-oSessionType=default",
            "-oClearAllForwardings=yes",
            "-oPermitLocalCommand=no",
            "-oBatchMode=yes",
            "-T",
        ] {
            assert!(args.contains(&required));
        }
        assert!(args.ends_with(&["-l", "lin", "-p", "2222", "--", "dev-box"]));
    }

    #[test]
    fn only_accept_the_requested_reverse_forward() {
        let correct = "remoteforward [127.0.0.1]:0 [127.0.0.1]:50001";
        check_forward_config(correct, 50001).unwrap();
        assert!(check_forward_config(correct, 40123).is_err());
        for extra in [
            "localforward 1234 something:80",
            "dynamicforward 8080",
            "remoteforward *:1002 localhost:80",
            correct,
        ] {
            assert!(check_forward_config(&format!("{correct}\n{extra}"), 50001).is_err());
        }
        let allocation = "Allocated port 12345 for remote forward to 127.0.0.1:50001\r\n";
        assert_eq!(allocated_port(allocation, 50001), Some(12345));
        assert_eq!(allocated_port(allocation, 50123), None);
        assert_eq!(
            allocated_port(
                "Allocated port 0 for remote forward to 127.0.0.1:50001",
                50001
            ),
            None
        );
    }

    #[test]
    fn parses_probe_replies_for_missing_version_and_checksum_states() {
        assert_eq!(parse_probe_reply(b"ready\n"), Some(ProbeReply::Ready));
        assert_eq!(
            parse_probe_reply(b"install_required:missing\n"),
            Some(ProbeReply::InstallRequired {
                reason: "missing".into(),
                remote_version: None,
            })
        );
        assert_eq!(
            parse_probe_reply(b"install_required:version_mismatch:1.6.0\n"),
            Some(ProbeReply::InstallRequired {
                reason: "version_mismatch".into(),
                remote_version: Some("1.6.0".into()),
            })
        );
        assert_eq!(
            parse_probe_reply(b"install_required:checksum_mismatch:1.7.0\n"),
            Some(ProbeReply::InstallRequired {
                reason: "checksum_mismatch".into(),
                remote_version: Some("1.7.0".into()),
            })
        );
        assert_eq!(parse_probe_reply(b"welcome banner\nready\n"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_script_handles_install_version_check_forward_symlink_and_gc() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let shims = tmp.path().join("shims");
        fs::create_dir_all(&shims).unwrap();
        // Stub uname (Linux x86_64) and sha256sum (delegating to shasum -a 256 on macOS).
        let write_shim = |name: &str, body: &str| {
            let path = shims.join(name);
            fs::write(&path, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        };
        write_shim(
            "uname",
            r#"case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) exit 1 ;; esac"#,
        );
        write_shim(
            "sha256sum",
            r#"if command -v /usr/bin/sha256sum >/dev/null 2>&1; then exec /usr/bin/sha256sum "$@"; else exec shasum -a 256 "$@"; fi"#,
        );
        let path_env = format!(
            "{}:/usr/bin:/bin",
            shims.display()
        );
        let run_sh = |op: Operation, hash: Option<&str>, payload: Option<&[u8]>| {
            let mut cmd = Command::new("/bin/sh");
            cmd.env_clear()
                .env("HOME", tmp.path())
                .env("PATH", &path_env)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .arg("-c")
                .arg(remote_command(op, RemoteArch::LinuxX86_64, hash));
            let data = payload.map(|b| b.to_vec());
            async move { exchange(cmd, data.as_deref()).await.unwrap() }
        };

        let valid_agent = format!(
            "#!/bin/sh\nif [ \"${{1:-}}\" = \"--version\" ]; then printf '{{\"name\":\"ollie-agent\",\"version\":\"{VERSION}\",\"protocolVersion\":{PROTOCOL_VERSION}}}\\n'; exit 0; fi\necho started\n"
        );
        let valid_bytes = valid_agent.as_bytes();
        let digest = hex::encode(Sha256::digest(valid_bytes));

        // 1. Fresh host -> install_required:missing
        let out = run_sh(Operation::Probe, Some(&digest), None).await;
        assert!(out.status.success(), "{:?}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(
            parse_probe_reply(&out.stdout),
            Some(ProbeReply::InstallRequired {
                reason: "missing".into(),
                remote_version: None,
            })
        );

        // 2. Seed 4 older versions so GC keeps newest 2 + current (3 total)
        let remote_base = tmp.path().join(".ollie/remote");
        for (idx, old_ver) in ["1.1.0", "1.2.0", "1.3.0", "1.4.0"].iter().enumerate() {
            let d = remote_base.join(old_ver);
            fs::create_dir_all(&d).unwrap();
            let p = d.join("ollie-agent");
            fs::write(
                &p,
                format!("#!/bin/sh\nprintf '{{\"version\":\"{old_ver}\",\"protocolVersion\":3}}\\n'\n"),
            )
            .unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(0o700)).unwrap();
            // Touch monotonically increasing mtimes
            let stamp = format!("2025010{}0000", idx + 1);
            let _ = std::process::Command::new("touch")
                .args(["-t", &stamp])
                .arg(&d)
                .status();
        }
        let out = run_sh(Operation::Probe, Some(&digest), None).await;
        assert_eq!(
            parse_probe_reply(&out.stdout),
            Some(ProbeReply::InstallRequired {
                reason: "version_mismatch".into(),
                remote_version: Some("1.4.0".into()),
            })
        );

        // 3. Broken binary fails self-check with exit 44 before replacing anything
        let bad_agent = b"#!/bin/sh\necho wrong\nexit 1\n";
        let bad_digest = hex::encode(Sha256::digest(bad_agent));
        let out = run_sh(Operation::Install, Some(&bad_digest), Some(bad_agent)).await;
        assert_eq!(out.status.code(), Some(44));

        // 4. Valid install succeeds, creates hardlinked ollie-remote, symlink, manifest, and GCs oldest 2
        let out = run_sh(Operation::Install, Some(&digest), Some(valid_bytes)).await;
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(out.stdout.trim_ascii(), b"ready");
        let dir = remote_base.join(VERSION);
        assert!(dir.join("ollie-agent").is_file());
        assert!(dir.join("ollie-remote").is_file());
        assert!(dir.join("manifest.json").is_file());
        assert_eq!(
            fs::read_link(tmp.path().join(".ollie/bin/ollie-agent")).unwrap(),
            PathBuf::from(format!("../remote/{VERSION}/ollie-agent"))
        );
        assert!(!remote_base.join("1.1.0").exists());
        assert!(!remote_base.join("1.2.0").exists());
        assert!(remote_base.join("1.3.0").exists());
        assert!(remote_base.join("1.4.0").exists());

        // 5. Probe now reports ready
        let out = run_sh(Operation::Probe, Some(&digest), None).await;
        assert_eq!(parse_probe_reply(&out.stdout), Some(ProbeReply::Ready));

        // 6. Truncated re-upload fails with exit 43 and preserves existing valid binary
        let out = run_sh(Operation::Install, Some(&digest), Some(&valid_bytes[..5])).await;
        assert_eq!(out.status.code(), Some(43));
        assert_eq!(fs::read(dir.join("ollie-agent")).unwrap(), valid_bytes);

        // 7. Forward-only symlink: when bin/ollie-agent points to a newer version (99.0.0),
        // reinstalling VERSION must NOT downgrade bin/ollie-agent.
        let future_dir = remote_base.join("99.0.0");
        fs::create_dir_all(&future_dir).unwrap();
        let future_bin = future_dir.join("ollie-agent");
        fs::write(
            &future_bin,
            format!("#!/bin/sh\nprintf '{{\"version\":\"99.0.0\",\"protocolVersion\":{PROTOCOL_VERSION}}}\\n'\n"),
        )
        .unwrap();
        fs::set_permissions(&future_bin, fs::Permissions::from_mode(0o700)).unwrap();
        let bin_link = tmp.path().join(".ollie/bin/ollie-agent");
        fs::remove_file(&bin_link).unwrap();
        std::os::unix::fs::symlink("../remote/99.0.0/ollie-agent", &bin_link).unwrap();
        let out = run_sh(Operation::Install, Some(&digest), Some(valid_bytes)).await;
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(
            fs::read_link(&bin_link).unwrap(),
            PathBuf::from("../remote/99.0.0/ollie-agent")
        );
    }
}
