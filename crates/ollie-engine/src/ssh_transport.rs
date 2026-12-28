//! System OpenSSH transport. Only the preflight, installer and helper entrypoint
//! run through the remote shell. Project fields travel over the helper protocol.
use ollie_core::{OllieError, OllieResult, SshProbe, SshTarget};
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
const EXPECTED: &str = "OLLIE_SSH_EXPECTED_IDENTITY";
const RECEIPT: &str = "OLLIE_SSH_RECEIPT";
const CONFIRM: &str = "OLLIE_SSH_CONFIRM_FINGERPRINT";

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
    bytes: Cow<'static, [u8]>,
    hash: String,
}

#[cfg(not(ollie_bundled_helper))]
fn local_artifact() -> Option<PathBuf> {
    if let Some(path) = env::var_os("OLLIE_LINUX_HELPER") {
        return Some(PathBuf::from(path));
    }
    // In a development checkout, use only the build output of this crate's
    // own workspace. Never look for an executable in the selected project.
    #[cfg(all(debug_assertions, not(test)))]
    {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()?
            .parent()?
            .join("target/x86_64-unknown-linux-musl/release/ollie-remote");
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

fn local_helper() -> OllieResult<Option<&'static Helper>> {
    static BINARY: OnceLock<Helper> = OnceLock::new();
    if let Some(v) = BINARY.get() {
        return Ok(Some(v));
    }
    #[cfg(ollie_bundled_helper)]
    let bytes: Cow<'static, [u8]> =
        Cow::Borrowed(include_bytes!(env!("OLLIE_BUNDLE_LINUX_HELPER")));
    #[cfg(not(ollie_bundled_helper))]
    let bytes: Cow<'static, [u8]> = {
        let Some(path) = local_artifact() else {
            return Ok(None);
        };
        if !path.is_absolute() || !path.is_file() || fs::metadata(&path)?.len() > 128 * 1024 * 1024
        {
            return Err(config_err(
                "OLLIE_LINUX_HELPER must be an absolute path to the Linux x64 executable",
            ));
        }
        Cow::Owned(fs::read(path)?)
    };
    if !bytes.starts_with(b"\x7fELF\x02\x01") || bytes.get(18..20) != Some(&[62, 0]) {
        return Err(config_err(
            "Invalid Ollie helper. Expected a Linux x86_64 ELF executable",
        ));
    }
    let hash = hex::encode(Sha256::digest(&bytes));
    Ok(Some(BINARY.get_or_init(|| Helper { bytes, hash })))
}

enum Operation {
    Probe,
    Install,
    Start,
}

// No hostname, path, project, user or key input is interpolated here. The version
// comes from Cargo, the digest from the trusted local artifact.
fn remote_command(op: Operation, hash: Option<&str>) -> String {
    let check = hash
        .map(|h| format!(r#"test "$(sha256sum "$bin" | cut -d " " -f 1)" = "{h}""#))
        .unwrap_or_else(|| "true".into());
    let body = match op {
        Operation::Probe => format!(
            r#"if test -x "$bin" && {check}; then echo ready; else echo install_required; fi"#
        ),
        Operation::Install => format!(
            r#"
umask 077
mkdir -p "$dir"
tmp=$(mktemp "$dir/.install.XXXXXXXX")
trap "rm -f -- \"\$tmp\"" EXIT
cat > "$tmp"
test "$(sha256sum "$tmp" | cut -d " " -f 1)" = "{}" || exit 43
chmod 700 "$tmp"
mv -fT "$tmp" "$bin"
echo ready"#,
            hash.expect("installer always has a checksum")
        ),
        Operation::Start => format!(
            r#"{check} || exit 43
exec "$bin" stdio"#
        ),
    };
    format!(
        r#"exec sh -c 'set -eu
test "$(uname -s)" = Linux && test "$(uname -m)" = x86_64 || exit 42
dir="$HOME/.ollie/remote/{VERSION}"
bin="$dir/ollie-remote"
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
        Some(43) => "Remote helper checksum mismatch. Reinstall the matching helper.",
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
    let helper = local_helper()?;
    let mut cmd = ssh_command(target, expected_identity, fingerprint, Some(receipt.path()))?;
    cmd.arg(remote_command(
        Operation::Probe,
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
    match out.stdout.trim_ascii() {
        b"ready" => return Ok(probe),
        b"install_required" => {}
        _ => {
            return Err(config_err(
                "Unexpected SSH output. Disable shell banners for non-interactive commands.",
            ))
        }
    }
    if !install {
        probe.state = "install_required".into();
        probe.message = format!("Install ollie-remote in ~/.ollie/remote/{VERSION}/");
        return Ok(probe);
    }
    let helper = helper.ok_or_else(|| {
        config_err("No bundled Linux helper. Set OLLIE_LINUX_HELPER to the absolute path of the Linux x64 ollie-remote executable before starting Ollie.")
    })?;
    let mut install_cmd = ssh_command(target, Some(id), None, None)?;
    install_cmd.arg(remote_command(Operation::Install, Some(&helper.hash)));
    let out = exchange(install_cmd, Some(&helper.bytes)).await?;
    if !out.status.success() || out.stdout.trim_ascii() != b"ready" {
        return Err(failure(&out));
    }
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
    let command = remote_command(Operation::Start, local_helper()?.map(|h| h.hash.as_str()));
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
    let mut cmd = ssh_command(target, Some(identity), None, None)?;
    cmd.arg(remote_command(
        Operation::Start,
        local_helper()?.map(|h| h.hash.as_str()),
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

    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    #[tokio::test]
    async fn never_replace_a_valid_helper_after_an_incomplete_upload() {
        let tmp = tempfile::tempdir().unwrap();
        let content = b"#!/bin/sh\necho ok";
        let digest = hex::encode(Sha256::digest(content));
        let upload = || {
            let mut cmd = Command::new("/bin/sh");
            cmd.env("HOME", tmp.path())
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .arg("-c")
                .arg(remote_command(Operation::Install, Some(&digest)));
            cmd
        };
        assert!(exchange(upload(), Some(content))
            .await
            .unwrap()
            .status
            .success());
        let bad = exchange(upload(), Some(&content[..3])).await.unwrap();
        assert_eq!(bad.status.code(), Some(43));
        let dir = tmp.path().join(".ollie/remote").join(VERSION);
        assert_eq!(fs::read(dir.join("ollie-remote")).unwrap(), content);
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }
}
