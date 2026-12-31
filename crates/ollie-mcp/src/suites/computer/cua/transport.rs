//! One private, persistent stdio transport per active Ollie thread. No TCP listener,
//! shared global Cua daemon, user-provided executable path or arbitrary MCP passthrough.
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

const LIMIT: u64 = 16 * 1024 * 1024;
const IO_ERROR: &str = "Cua Driver disconnected. Observe again before attempting another action.";
const BAD_REPLY: &str = "Invalid Cua Driver response. Observe again before acting.";
type Result<T> = std::result::Result<T, String>;

pub(super) struct Client {
    _child: Child,
    #[cfg(target_os = "macos")]
    _host: (Child, tempfile::TempDir),
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    id: u64,
    pub(super) healthy: bool,
    pub(super) code: Option<String>,
    pub(super) refused: bool,
}

impl Client {
    fn command(path: &Path) -> Result<Command> {
        let mut command = Command::new(path);
        command
            .env("DO_NOT_TRACK", "1")
            .current_dir(path.parent().ok_or(IO_ERROR)?)
            .env("CUA_DRIVER_EMBEDDED", "1")
            .env("CUA_DRIVER_HOST_BUNDLE_ID", "dev.ollie.desktop")
            .env("CUA_DRIVER_PERMISSION_MODE", "standard")
            .env_remove("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS")
            .env("CUA_DRIVER_DISABLE_SCREENCAPTURE", "1")
            .env_remove("CUA_DRIVER_ALLOW_BRIEF_FOREGROUND")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        Ok(command)
    }

    pub(super) async fn start(path: &Path) -> Result<Self> {
        let mut command = Self::command(path)?;
        command.args([
            "mcp",
            "--embedded",
            "--legacy-mcp",
            "--host-bundle-id",
            "dev.ollie.desktop",
        ]);
        #[cfg(target_os = "macos")]
        let host = {
            use std::os::unix::fs::PermissionsExt;
            // The AppKit cursor needs an app-hosted service on macOS. Keep the
            // socket path short and the parent-liveness pipe open until drop.
            let dir = tempfile::Builder::new()
                .prefix("ollie-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in("/tmp")
                .map_err(|_| IO_ERROR)?;
            let socket = dir.path().join("driver.sock");
            let mut service = Self::command(path)?
                .args(["serve", "--embedded", "--parent-liveness-stdio", "--socket"])
                .arg(&socket)
                .stdout(Stdio::null())
                .spawn()
                .map_err(|e| format!("Cannot start embedded Cua service: {e}"))?;
            while tokio::net::UnixStream::connect(&socket).await.is_err() {
                if service.try_wait().map_err(|_| IO_ERROR)?.is_some() {
                    return Err("Embedded Cua service exited during startup. Check installation and permissions.".into());
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
            command.arg("--socket").arg(socket);
            (service, dir)
        };
        #[cfg(not(target_os = "macos"))]
        command.arg("--direct");
        let mut child = command.spawn().map_err(|e| format!("Cannot start bundled Cua Driver ({e}). Check installation or select Native in settings."))?;
        let mut client = Self {
            input: child.stdin.take().ok_or(IO_ERROR)?,
            output: BufReader::new(child.stdout.take().ok_or(IO_ERROR)?),
            _child: child,
            id: 0,
            healthy: true,
            code: None,
            refused: false,
            #[cfg(target_os = "macos")]
            _host: host,
        };
        let init = client
            .rpc(
                "initialize",
                json!({
                    "protocolVersion":"2025-06-18", "capabilities":{},
                    "clientInfo":{"name":"ollie","version":env!("CARGO_PKG_VERSION")}
                }),
            )
            .await?;
        if !init["protocolVersion"].is_string() {
            return Err(BAD_REPLY.into());
        }
        client
            .write(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .await?;
        Ok(client)
    }

    async fn write(&mut self, message: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&message).map_err(|_| BAD_REPLY)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes).await.map_err(|_| IO_ERROR)?;
        self.input.flush().await.map_err(|_| IO_ERROR.into())
    }

    async fn rpc(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        self.write(json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}))
            .await?;
        loop {
            let mut line = Vec::new();
            let n = (&mut self.output)
                .take(LIMIT)
                .read_until(b'\n', &mut line)
                .await
                .map_err(|_| IO_ERROR)?;
            if n == 0 {
                return Err(IO_ERROR.into());
            }
            if line.last() != Some(&b'\n') {
                return Err(BAD_REPLY.into());
            }
            let mut msg: Value = serde_json::from_slice(&line).map_err(|_| BAD_REPLY)?;
            if msg.get("id").is_none() && msg["method"].is_string() {
                continue;
            }
            if msg["jsonrpc"] != "2.0" || msg["id"] != self.id {
                return Err(BAD_REPLY.into());
            }
            if msg["error"].is_object() && msg.get("result").is_none() {
                self.healthy = true;
                self.code = Some("rpc_error".into());
                return Err("Cua RPC failed. Verify the action before continuing.".into());
            }
            if !msg["result"].is_object() || !msg["error"].is_null() {
                return Err(BAD_REPLY.into());
            }
            return Ok(msg["result"].take());
        }
    }

    pub(super) async fn call(&mut self, name: &str, args: Value) -> Result<Value> {
        // Incomplete frames, timeouts and broken pipes make the stream unusable.
        // A well-formed refusal is an ordinary reply on the same connection.
        self.healthy = false;
        self.refused = false;
        self.code = None;
        let result = self.request(name, args).await;
        if let Err(message) = &result {
            if self.code.is_none() {
                self.code = Some(
                    match message.as_str() {
                        IO_ERROR => "disconnected",
                        BAD_REPLY => "invalid_response",
                        _ => "timeout",
                    }
                    .into(),
                );
            }
        }
        result
    }

    async fn request(&mut self, name: &str, args: Value) -> Result<Value> {
        let mut response = timeout(
            Duration::from_secs(15),
            self.rpc(
                "tools/call",
                json!({
                    "name":name, "arguments":args
                }),
            ),
        )
        .await
        .map_err(|_| "Cua Driver timed out. The action may have run. Do not replay it.")??;
        let mut data = response["structuredContent"].take();
        if response["isError"] == true && !data.is_object() {
            self.healthy = true;
            self.code = Some("driver_error".into());
            return Err("Cua action failed. Inspect the window before any further input.".into());
        }
        if !data.is_object() {
            data = response["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|block| block["text"].as_str())
                .find_map(|s| {
                    serde_json::from_str::<Value>(s)
                        .ok()
                        .filter(Value::is_object)
                })
                .ok_or(BAD_REPLY)?;
        }
        if response["isError"] == true
            || data["effect"] == "refused"
            || data["status"] == "refused"
            || data["refusal"].is_object()
            || data["success"] == false
            || data["ok"] == false
            || !data["error"].is_null()
        {
            let code = data["code"]
                .as_str()
                .or_else(|| data["error"]["code"].as_str())
                .or_else(|| data["refusal"]["code"].as_str())
                .filter(|s| {
                    s.len() < 100 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                })
                .unwrap_or("refused");
            self.healthy = true;
            self.code = Some(code.to_owned());
            self.refused = data["effect"] == "refused"
                && (data["status"].is_null() || data["status"] == "refused")
                && data["execution_state"].is_null()
                && (data["executed"].is_null() || data["executed"] == false)
                && data["committed"].is_null()
                && (data["delivery"]["delivered_count"].is_null()
                    || data["delivery"]["delivered_count"] == 0)
                && data["delivery"]["mode"] != "foreground"
                && data["route"] != "global_input"
                && (data["pid"].is_null() || data["pid"] == args["target"]["pid"])
                && (data["window_id"].is_null()
                    || data["window_id"] == args["target"]["window_id"]);
            return Err(format!(
                "Cua Driver {name}: {code}. Inspect the window before further input."
            ));
        }
        if !matches!(name, "get_window_state" | "list_apps" | "launch_app")
            && !matches!(
                data["effect"].as_str(),
                Some("confirmed" | "unverifiable" | "partial" | "suspected_noop")
            )
        {
            return Err(BAD_REPLY.into());
        }
        if data["delivery"]["mode"] == "foreground" || data["route"] == "global_input" {
            self.code = Some("unexpected_foreground".into());
            return Err("Unexpected foreground delivery. Inspect the window before continuing. Do not replay.".into());
        }
        if let Some(image) = response["content"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .find(|b| {
                b["type"] == "image"
                    && matches!(b["mimeType"].as_str(), Some("image/png" | "image/jpeg"))
            })
        {
            data["_image"] = image.take();
        }
        self.healthy = true;
        Ok(data)
    }
}
