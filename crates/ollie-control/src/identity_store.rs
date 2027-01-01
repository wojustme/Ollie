//! Pluggable storage for the Desktop host's stable Curve25519 static identity keypair.
//! Unit tests inject `MemoryHostIdentityStore` so they never touch disk or OS keychains.

use ollie_control_protocol::StaticKeypair;
use ollie_core::{OllieError, OllieResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

pub trait HostIdentityStore: Send + Sync {
    fn load_or_create(&self) -> OllieResult<StaticKeypair>;
}

#[derive(Default)]
pub struct MemoryHostIdentityStore {
    keypair: Mutex<Option<StaticKeypair>>,
}

impl MemoryHostIdentityStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl HostIdentityStore for MemoryHostIdentityStore {
    fn load_or_create(&self) -> OllieResult<StaticKeypair> {
        let mut guard = self.keypair.lock();
        if let Some(ref kp) = *guard {
            return Ok(kp.clone());
        }
        let generated = StaticKeypair::generate()
            .map_err(|e| OllieError::Config(format!("host keygen failed: {e}")))?;
        *guard = Some(generated.clone());
        Ok(generated)
    }
}

#[derive(Serialize, Deserialize)]
struct PersistedHostKey {
    private_key_b64: String,
    public_key_b64: String,
}

/// Persists the Desktop host's static keypair under `OlliePaths::state_dir()` with 0600 permissions.
pub struct FileHostIdentityStore {
    path: PathBuf,
}

impl FileHostIdentityStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl HostIdentityStore for FileHostIdentityStore {
    fn load_or_create(&self) -> OllieResult<StaticKeypair> {
        if self.path.is_file() {
            let raw = fs::read_to_string(&self.path)?;
            let parsed: PersistedHostKey = serde_json::from_str(&raw)?;
            return StaticKeypair::from_b64(&parsed.private_key_b64, &parsed.public_key_b64)
                .map_err(|e| OllieError::Config(format!("invalid host identity file: {e}")));
        }

        let kp = StaticKeypair::generate()
            .map_err(|e| OllieError::Config(format!("host keygen failed: {e}")))?;
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(&PersistedHostKey {
            private_key_b64: kp.private_key_b64(),
            public_key_b64: kp.public_key_b64(),
        })?;
        fs::write(&self.path, json)?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o600));
        }

        Ok(kp)
    }
}
