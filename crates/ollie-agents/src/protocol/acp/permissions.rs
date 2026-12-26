//! Process-local policies for built-in ACP clients. The protocol's mode alone
//! cannot distinguish automatic edits from automatic sandboxed commands.
use super::{AgentError, AgentExecutionMode, AgentManifest};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io, path::PathBuf};
use tempfile::TempDir;

pub(super) fn gemini_dir(env: &BTreeMap<String, String>) -> Result<PathBuf, AgentError> {
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    ["GEMINI_CLI_HOME", home]
        .into_iter()
        .filter_map(|key| env.get(key).map(PathBuf::from))
        .find(|path| path.is_absolute())
        .or_else(dirs::home_dir)
        .map(|path| path.join(".gemini"))
        .ok_or_else(|| AgentError::Protocol("missing Antigravity home directory".into()))
}

pub(super) enum LaunchPolicy {
    Default,
    Antigravity {
        gemini_dir: PathBuf,
        settings: Vec<u8>,
    },
    Dsh,
}

impl LaunchPolicy {
    pub fn for_turn(
        manifest: &AgentManifest,
        mode: AgentExecutionMode,
        env: &mut BTreeMap<String, String>,
    ) -> Result<Self, AgentError> {
        if manifest.custom {
            return Ok(Self::Default);
        }
        match manifest.dialect_id.as_deref() {
            Some("antigravity") => {
                let gemini_dir = gemini_dir(env)?;
                let path = gemini_dir.join("antigravity-cli/settings.json");
                let mut settings = match fs::read(path) {
                    Ok(bytes) => serde_json::from_slice::<serde_json::Map<String, Value>>(&bytes)
                        .map_err(|e| {
                        AgentError::Protocol(format!("invalid Antigravity settings.json: {e}"))
                    })?,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => Default::default(),
                    Err(e) => return Err(e.into()),
                };
                // Native auto can authorize writes outside the project. The ACP
                // session still uses accept-edits and delegates elevated actions.
                settings.remove("agentMode");
                settings.insert("enableTerminalSandbox".into(), true.into());
                settings.insert("allowNonWorkspaceAccess".into(), false.into());
                if settings.get("toolPermission").and_then(Value::as_str) != Some("strict") {
                    let policy = if mode == AgentExecutionMode::Auto {
                        "proceed-in-sandbox"
                    } else {
                        "request-review"
                    };
                    settings.insert("toolPermission".into(), policy.into());
                }
                // A global allow rule may authorize unsandboxed commands, extra
                // mounts or outbound domains. Keep explicit ask and deny rules.
                if let Some(rules) = settings
                    .get_mut("permissions")
                    .and_then(Value::as_object_mut)
                {
                    rules.remove("allow");
                }
                settings.remove("sandboxProxy");
                Ok(Self::Antigravity {
                    gemini_dir,
                    settings: serde_json::to_vec(&settings).map_err(io::Error::other)?,
                })
            }
            Some("dsh") => {
                let sandbox = match mode {
                    AgentExecutionMode::Plan | AgentExecutionMode::Supervised => "read-only",
                    AgentExecutionMode::AcceptEdits | AgentExecutionMode::Auto => "workspace-write",
                };
                env.insert("DSH_PERMISSION_MODE".into(), sandbox.into());
                env.insert("OLLIE_EXECUTION_MODE".into(), mode.as_str().into());
                Ok(Self::Dsh)
            }
            _ => Ok(Self::Default),
        }
    }

    // Hash the effective settings, never log them or put their contents on argv.
    // DSH's policy is included in the existing environment fingerprint.
    pub fn signature(&self) -> String {
        match self {
            Self::Antigravity { settings, .. } => hex::encode(Sha256::digest(settings)),
            _ => String::new(),
        }
    }

    pub fn configure(&self, args: &mut Vec<String>) -> Result<Option<TempDir>, AgentError> {
        let mut builder = tempfile::Builder::new();
        builder.prefix("ollie-acp-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let dir = match self {
            Self::Default => return Ok(None),
            Self::Antigravity {
                gemini_dir,
                settings,
            } => {
                // --settings is a root CLI option ignored by agy acp. A CLI
                // subdirectory changes settings while retaining session storage.
                let base = gemini_dir.join("antigravity-cli");
                fs::create_dir_all(&base)?;
                let dir = builder.tempdir_in(base)?;
                let mut file = fs::OpenOptions::new();
                file.create_new(true).write(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    file.mode(0o600);
                }
                use io::Write;
                file.open(dir.path().join("settings.json"))?
                    .write_all(settings)?;
                args.push(format!(
                    "--cli_dir_name={}",
                    dir.path().file_name().unwrap().to_string_lossy()
                ));
                dir
            }
            Self::Dsh => {
                let dir = builder.tempdir()?;
                let path = dir.path().join("permissions.yml");
                let plugin = format!(
                    "data:text/javascript;base64,{}",
                    STANDARD.encode(include_bytes!("dsh-permissions.mjs"))
                );
                let patch = json!([
                    {"insert":[{"id":"ollie-permissions","name":plugin,"isolate":{"sandbox":"ollieBash"}}]},
                    {"id":"bash-sandbox","isolate":{"sandbox":"ollieBash"}},
                    {"id":"acp","inject":["acpAppStartup","ollieGate"]}
                ]);
                fs::write(&path, patch.to_string())?;
                args.extend(["--patch".into(), path.to_string_lossy().into_owned()]);
                dir
            }
        };
        Ok(Some(dir))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dsh_overlay_gates_commands_and_reapplies_the_preset() {
        let Ok(node) = which::which("node") else {
            return;
        };
        let manifest = crate::builtin_manifest("dsh").unwrap();
        for mode in [
            AgentExecutionMode::AcceptEdits,
            AgentExecutionMode::Auto,
            AgentExecutionMode::Supervised,
        ] {
            let mut env = BTreeMap::new();
            let policy = LaunchPolicy::for_turn(&manifest, mode, &mut env).unwrap();
            let mut args = Vec::new();
            let dir = policy.configure(&mut args).unwrap().unwrap();
            let test = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/dsh_permissions.mjs");
            let result = std::process::Command::new(&node)
                .current_dir(dir.path())
                .envs(env)
                .arg(test)
                .arg(&args[1])
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{mode:?}: {}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
    }
}
