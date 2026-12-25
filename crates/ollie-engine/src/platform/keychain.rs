//! OS native keychain storage for BYOS account API keys (`service = "dev.ollie.desktop"`).
//!
//! All operations degrade gracefully if the OS keychain is unavailable (e.g. headless CI).

use keyring::Entry;
use tracing::{debug, warn};

/// Keychain service identifier shared across macOS Keychain and Windows Credential Manager.
pub const KEYCHAIN_SERVICE: &str = "dev.ollie.desktop";

/// Store an optional API key secret for `account_id` in the OS keychain.
/// Returns `true` if persisted successfully, or `false` if skipped / unavailable.
pub fn store_account_secret(account_id: &str, secret: &str) -> bool {
    let trimmed = secret.trim();
    if account_id.trim().is_empty() || trimmed.is_empty() {
        return false;
    }

    match Entry::new(KEYCHAIN_SERVICE, account_id) {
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

    let entry = match Entry::new(KEYCHAIN_SERVICE, account_id) {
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

    let entry = match Entry::new(KEYCHAIN_SERVICE, account_id) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_account_id_and_secret_are_noop() {
        assert!(!store_account_secret("", "secret"));
        assert!(!store_account_secret("acc_1", "   "));
        assert!(load_account_secret("").is_none());
        delete_account_secret("");
    }
}
