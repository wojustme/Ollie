//! Fast parallel CLI agent diagnostics (`Doctor`).
//!
//! Probes executable resolution and `--version` for all builtin and custom agents
//! simultaneously via `tokio::task::JoinSet` with a bounded 3-second timeout per binary
//! and `CREATE_NO_WINDOW` on Windows.

use ollie_core::{AgentDoctorItem, AgentOverrideConfig, CustomAgentConfig};
use std::collections::BTreeMap;
use std::time::Duration;
use tokio::task::JoinSet;

use crate::manifest::{
    build_sanitized_env, builtin_manifests, current_host_env, manifest_from_custom, AgentManifest,
};
use crate::process::{resolve_executable, spawn_probe_process};

/// Default per-binary `--version` probe timeout (3 seconds).
pub const DEFAULT_DOCTOR_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Probes all 4 builtin CLI agents plus any enabled custom agents in parallel.
///
/// Results are returned in deterministic order: builtins in `BUILTIN_AGENT_IDS` order,
/// followed by custom agents in their input order.
pub async fn run_doctor(custom_agents: &[CustomAgentConfig]) -> Vec<AgentDoctorItem> {
    run_doctor_with_overrides(custom_agents, &BTreeMap::new()).await
}

/// Probes all builtin + enabled custom agents in parallel after applying per-agent overrides.
pub async fn run_doctor_with_overrides(
    custom_agents: &[CustomAgentConfig],
    overrides: &BTreeMap<String, AgentOverrideConfig>,
) -> Vec<AgentDoctorItem> {
    let mut manifests = builtin_manifests();
    for cfg in custom_agents {
        if cfg.enabled {
            manifests.push(manifest_from_custom(cfg));
        }
    }
    manifests.retain(|m| overrides.get(&m.id).is_none_or(|o| o.enabled));
    for manifest in &mut manifests {
        if let Some(ov) = overrides.get(&manifest.id) {
            manifest.apply_override(ov);
        }
    }
    let base_env = current_host_env();
    run_doctor_for_manifests(manifests, &base_env, DEFAULT_DOCTOR_PROBE_TIMEOUT).await
}

/// Parallel doctor runner over an explicit manifest list and environment (testable & deterministic).
pub async fn run_doctor_for_manifests(
    manifests: Vec<AgentManifest>,
    base_env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Vec<AgentDoctorItem> {
    let total = manifests.len();
    let mut join_set: JoinSet<(usize, AgentDoctorItem)> = JoinSet::new();

    for (idx, manifest) in manifests.into_iter().enumerate() {
        let env_clone = base_env.clone();
        join_set.spawn(async move {
            let item = probe_manifest(&manifest, &env_clone, timeout).await;
            (idx, item)
        });
    }

    let mut ordered: Vec<Option<AgentDoctorItem>> = vec![None; total];
    while let Some(res) = join_set.join_next().await {
        if let Ok((idx, item)) = res {
            if idx < ordered.len() {
                ordered[idx] = Some(item);
            }
        }
    }

    ordered.into_iter().flatten().collect()
}

/// Probes a single [`AgentManifest`] for binary presence and `--version` output.
pub async fn probe_manifest(
    manifest: &AgentManifest,
    base_env: &BTreeMap<String, String>,
    timeout: Duration,
) -> AgentDoctorItem {
    let env = build_sanitized_env(manifest, base_env, None, None, None);
    let Some(binary) = manifest.binary() else {
        return AgentDoctorItem {
            agent_id: manifest.id.clone(),
            display_name: manifest.display_name.clone(),
            protocol: manifest.protocol,
            custom: manifest.custom,
            installed: false,
            binary_path: None,
            version: None,
            models: manifest.fallback_models.clone(),
            models_live: false,
            supported_efforts: manifest.supported_efforts.clone(),
            supported_speeds: manifest.supported_speeds.clone(),
            error: Some("Empty command configured".to_string()),
        };
    };

    let resolved = match resolve_executable(binary, &env, None) {
        Ok(p) => p,
        Err(err) => {
            return AgentDoctorItem {
                agent_id: manifest.id.clone(),
                display_name: manifest.display_name.clone(),
                protocol: manifest.protocol,
                custom: manifest.custom,
                installed: false,
                binary_path: None,
                version: None,
                models: manifest.fallback_models.clone(),
                models_live: false,
                supported_efforts: manifest.supported_efforts.clone(),
                supported_speeds: manifest.supported_speeds.clone(),
                error: Some(err.to_string()),
            };
        }
    };

    let binary_path_str = resolved.to_string_lossy().into_owned();
    let (version, probe_error) = match spawn_probe_process(&resolved, &["--version"], &env) {
        Ok(child) => match tokio::time::timeout(timeout, child.wait_with_output()).await {
            Ok(Ok(output)) => {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                let ver = first_non_empty_line(&stdout).or_else(|| first_non_empty_line(&stderr));
                if output.status.success() {
                    (ver, None)
                } else {
                    (
                        ver,
                        Some(format!("--version exited with {}", output.status)),
                    )
                }
            }
            Ok(Err(io_err)) => (None, Some(format!("failed reading version: {io_err}"))),
            Err(_) => {
                // wait_with_output dropped child (with kill_on_drop(true)), so it is terminated.
                (
                    None,
                    Some(format!(
                        "--version timed out after {}ms",
                        timeout.as_millis()
                    )),
                )
            }
        },
        Err(err) => (None, Some(err.to_string())),
    };

    AgentDoctorItem {
        agent_id: manifest.id.clone(),
        display_name: manifest.display_name.clone(),
        protocol: manifest.protocol,
        custom: manifest.custom,
        installed: probe_error.is_none(),
        binary_path: Some(binary_path_str),
        version,
        models: manifest.fallback_models.clone(),
        models_live: false,
        supported_efforts: manifest.supported_efforts.clone(),
        supported_speeds: manifest.supported_speeds.clone(),
        error: probe_error,
    }
}

fn first_non_empty_line(raw: &str) -> Option<String> {
    raw.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| {
            let truncated: String = line.chars().take(120).collect();
            truncated
        })
}
