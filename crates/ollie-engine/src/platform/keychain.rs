//! Keychain access for BYOS accounts, model API keys and ChatGPT credentials.
//!
//! BYOS account operations are best effort. Model callers handle errors explicitly.

use std::collections::BTreeMap;
use tracing::{debug, warn};

/// Keychain service identifier shared across macOS Keychain and Windows Credential Manager.
pub const KEYCHAIN_SERVICE: &str = "dev.ollie.desktop";

/// Dedicated keychain service identifier for external MCP server environment secrets.
pub const MCP_KEYCHAIN_SERVICE: &str = "dev.ollie.desktop.mcp";

#[cfg(not(test))]
pub(crate) use keyring::Entry;

#[cfg(not(test))]
pub(crate) fn entry(service: &'static str, account: &str) -> keyring::Result<Entry> {
    Entry::new(service, account)
}

#[cfg(test)]
pub(crate) type Entry = std::sync::Arc<keyring::Entry>;

// MockCredential keeps its value on the entry itself. Share it by service and
// account so a later lookup (including on a blocking worker) sees the same key.
#[cfg(test)]
pub(crate) fn entry(service: &'static str, account: &str) -> keyring::Result<Entry> {
    use keyring::mock::MockCredential;
    use parking_lot::Mutex;
    use std::{
        collections::HashMap,
        sync::{Arc, LazyLock},
    };

    type Entries = HashMap<(&'static str, String), Entry>;
    static ENTRIES: LazyLock<Mutex<Entries>> = LazyLock::new(Mutex::default);
    let mut entries = ENTRIES.lock();
    let value = entries
        .entry((service, account.to_owned()))
        .or_insert_with(|| {
            let mock = Box::<MockCredential>::default();
            Arc::new(keyring::Entry::new_with_credential(mock))
        });
    Ok(value.clone())
}

/// Store an optional API key secret for `account_id` in the OS keychain.
/// Returns `true` if persisted successfully, or `false` if skipped / unavailable.
pub fn store_account_secret(account_id: &str, secret: &str) -> bool {
    let trimmed = secret.trim();
    if account_id.trim().is_empty() || trimmed.is_empty() {
        return false;
    }

    match entry(KEYCHAIN_SERVICE, account_id) {
        Ok(entry) => match entry.set_password(trimmed) {
            Ok(()) => {
                debug!(account_id, "stored BYOS account secret in OS keychain");
                true
            }
            Err(err) => {
                warn!(
                    account_id,
                    error = %err,
                    "OS keychain unavailable when storing account secret; continuing without keychain"
                );
                false
            }
        },
        Err(err) => {
            warn!(
                account_id,
                error = %err,
                "failed to initialize OS keychain entry; continuing without keychain"
            );
            false
        }
    }
}

/// Load a previously stored API key secret for `account_id` from the OS keychain.
/// Returns `None` if no entry exists or if the OS keychain is unavailable.
pub fn load_account_secret(account_id: &str) -> Option<String> {
    if account_id.trim().is_empty() {
        return None;
    }

    let entry = match entry(KEYCHAIN_SERVICE, account_id) {
        Ok(e) => e,
        Err(err) => {
            debug!(account_id, error = %err, "OS keychain unavailable on load");
            return None;
        }
    };

    match entry.get_password() {
        Ok(secret) => {
            let trimmed = secret.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }
        Err(keyring::Error::NoEntry) => None,
        Err(err) => {
            debug!(account_id, error = %err, "failed to read BYOS account secret from OS keychain");
            None
        }
    }
}

/// Best-effort deletion of a BYOS account secret from the OS keychain.
pub fn delete_account_secret(account_id: &str) {
    if account_id.trim().is_empty() {
        return;
    }

    let entry = match entry(KEYCHAIN_SERVICE, account_id) {
        Ok(e) => e,
        Err(err) => {
            debug!(account_id, error = %err, "OS keychain unavailable on delete");
            return;
        }
    };

    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(err) => {
            warn!(account_id, error = %err, "failed to delete BYOS account secret from OS keychain");
        }
    }
}

/// Store an external MCP server's environment variables map in the OS keychain.
pub fn store_mcp_env_secret(
    secret_id: &str,
    env: &BTreeMap<String, String>,
) -> Result<(), String> {
    if secret_id.trim().is_empty() {
        return Err("empty MCP secret identifier".to_string());
    }
    let payload =
        serde_json::to_string(env).map_err(|err| format!("failed to serialize MCP env: {err}"))?;
    let item = entry(MCP_KEYCHAIN_SERVICE, secret_id)
        .map_err(|err| format!("failed to initialize OS keychain entry: {err}"))?;
    item.set_password(&payload)
        .map_err(|err| format!("failed to store MCP env secret in OS keychain: {err}"))?;
    debug!(secret_id, count = env.len(), "stored MCP env secret in OS keychain");
    Ok(())
}

/// Load a previously stored external MCP server's environment variables map from the OS keychain.
pub fn load_mcp_env_secret(secret_id: &str) -> Result<Option<BTreeMap<String, String>>, String> {
    if secret_id.trim().is_empty() {
        return Ok(None);
    }
    let item = entry(MCP_KEYCHAIN_SERVICE, secret_id)
        .map_err(|err| format!("failed to initialize OS keychain entry: {err}"))?;
    match item.get_password() {
        Ok(raw) => serde_json::from_str::<BTreeMap<String, String>>(&raw)
            .map(Some)
            .map_err(|err| format!("corrupt MCP env secret in OS keychain: {err}")),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!("failed to read MCP env secret from OS keychain: {err}")),
    }
}

/// Best-effort deletion of an external MCP server's environment secret from the OS keychain.
pub fn delete_mcp_env_secret(secret_id: &str) {
    if secret_id.trim().is_empty() {
        return;
    }
    let item = match entry(MCP_KEYCHAIN_SERVICE, secret_id) {
        Ok(e) => e,
        Err(err) => {
            debug!(secret_id, error = %err, "OS keychain unavailable on MCP secret delete");
            return;
        }
    };
    match item.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(err) => {
            warn!(secret_id, error = %err, "failed to delete MCP env secret from OS keychain");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_secrets_use_the_in_memory_keyring() {
        let id = uuid::Uuid::new_v4().to_string();
        let item = entry(KEYCHAIN_SERVICE, &id).unwrap();
        assert!(item.get_credential().is::<keyring::mock::MockCredential>());
        assert!(store_account_secret(&id, " fixture-only "));
        assert_eq!(load_account_secret(&id).as_deref(), Some("fixture-only"));
        assert!(matches!(
            entry("dev.ollie.desktop.llm", &id).unwrap().get_password(),
            Err(keyring::Error::NoEntry)
        ));
        delete_account_secret(&id);
        assert!(load_account_secret(&id).is_none());
    }

    #[test]
    fn mcp_env_secrets_roundtrip_and_stay_isolated_in_memory() {
        let id = uuid::Uuid::new_v4().to_string();
        let env = BTreeMap::from([
            ("API_KEY".to_string(), "fixture-secret-1".to_string()),
            ("LOG_LEVEL".to_string(), "debug".to_string()),
        ]);
        store_mcp_env_secret(&id, &env).unwrap();
        assert_eq!(load_mcp_env_secret(&id).unwrap(), Some(env));
        assert!(load_account_secret(&id).is_none());
        delete_mcp_env_secret(&id);
        assert_eq!(load_mcp_env_secret(&id).unwrap(), None);
    }

    #[test]
    fn empty_account_id_and_secret_are_noop() {
        assert!(!store_account_secret("", "secret"));
        assert!(!store_account_secret("acc_1", "   "));
        assert!(load_account_secret("").is_none());
        delete_account_secret("");
    }
}
