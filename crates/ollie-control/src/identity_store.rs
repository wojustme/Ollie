//! Pluggable storage for the Desktop host's stable Curve25519 static identity keypair.
//! Unit tests inject `MemoryHostIdentityStore` so they never touch disk or OS keychains.

use ollie_control_protocol::StaticKeypair;
use ollie_core::{OllieError, OllieResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use tracing::warn;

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

    fn harden_permissions(&self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(err) = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o600)) {
                warn!(path = %self.path.display(), error = %err, "failed to enforce 0600 permissions on host identity file");
            }
        }
    }

    fn load_existing(&self) -> OllieResult<StaticKeypair> {
        self.harden_permissions();
        let raw = fs::read_to_string(&self.path)?;
        let parsed: PersistedHostKey = serde_json::from_str(&raw)?;
        StaticKeypair::from_b64(&parsed.private_key_b64, &parsed.public_key_b64)
            .map_err(|e| OllieError::Config(format!("invalid host identity file: {e}")))
    }
}

impl HostIdentityStore for FileHostIdentityStore {
    fn load_or_create(&self) -> OllieResult<StaticKeypair> {
        if self.path.is_file() {
            return self.load_existing();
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

        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        match opts.open(&self.path) {
            Ok(mut file) => {
                file.write_all(json.as_bytes())?;
                file.sync_all()?;
                self.harden_permissions();
                Ok(kp)
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => self.load_existing(),
            Err(err) => Err(err.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn file_host_identity_store_creates_0600_and_tightens_existing_permissions() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("host_identity.json");
        let store = FileHostIdentityStore::new(path.clone());
        let kp1 = store.load_or_create().unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            // Relax permissions and verify subsequent load tightens back to 0600.
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        }

        let kp2 = store.load_or_create().unwrap();
        assert_eq!(kp1.public_key, kp2.public_key);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }
}
