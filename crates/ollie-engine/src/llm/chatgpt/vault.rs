//! Store one authenticated, atomic snapshot of all registrations. The OS vault
//! only needs to hold a 32-byte key, including on Windows where a token set
//! can be larger than a single Credential Manager entry.
use super::Accounts;
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use ollie_core::{OllieError, OllieResult};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

const HEADER: &[u8; 8] = b"OLLIESI1";
const LIMIT: u64 = 16 * 1024 * 1024;

fn unavailable() -> OllieError {
    OllieError::Config("无法安全读写 ChatGPT 凭据，请检查系统钥匙串和数据目录。 / Cannot securely access ChatGPT credentials. Check the OS vault and data directory.".into())
}

fn random<const N: usize>() -> OllieResult<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|_| unavailable())?;
    Ok(bytes)
}

#[cfg(any(not(test), target_os = "macos", windows))]
fn key_entry(dir: &Path) -> OllieResult<keyring::Entry> {
    use sha2::{Digest, Sha256};
    let id = hex::encode(Sha256::digest(dir.as_os_str().as_encoded_bytes()));
    keyring::Entry::new("dev.ollie.desktop.chatgpt", &id).map_err(|_| unavailable())
}

#[cfg(any(not(test), target_os = "macos", windows))]
fn desktop_key(dir: &Path, create: bool) -> OllieResult<Vec<u8>> {
    let entry = key_entry(dir)?;
    match entry.get_secret() {
        Ok(key) => Ok(key),
        Err(keyring::Error::NoEntry) if create => {
            let key = random::<32>()?;
            entry.set_secret(&key).map_err(|_| unavailable())?;
            Ok(key.to_vec())
        }
        _ => Err(unavailable()),
    }
}

#[cfg(not(test))]
use desktop_key as system_key;

// Engine tests use isolated data directories with a stand-in key.
#[cfg(test)]
fn system_key(_: &Path, _: bool) -> OllieResult<Vec<u8>> {
    Ok(vec![42; 32])
}

pub(super) struct Vault {
    lock: File,
    file: PathBuf,
    cipher: Aes256Gcm,
    pub data: Accounts,
}

impl Drop for Vault {
    fn drop(&mut self) {
        // A concurrent fork can briefly inherit the descriptor until exec.
        // Release it explicitly so the next turn can acquire it immediately.
        let _ = self.lock.unlock();
    }
}

impl Vault {
    fn open(dir: PathBuf) -> OllieResult<Self> {
        let dir = dir.canonicalize().map_err(|_| unavailable())?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("chatgpt.lock"))
            .map_err(|_| unavailable())?;
        // Serialize refresh across application instances too. Fail closed rather
        // than redeeming the same rotating refresh token twice.
        lock.try_lock().map_err(|_| OllieError::Config(
            "ChatGPT 账户正在使用中，请稍后重试。 / ChatGPT account is busy. Try again shortly.".into()
        ))?;
        let file = dir.join("chatgpt.bin");
        let exists = file.try_exists().map_err(|_| unavailable())?;
        let key = system_key(&dir, !exists)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| unavailable())?;
        let data = if exists {
            let meta = fs::symlink_metadata(&file).map_err(|_| unavailable())?;
            if !meta.is_file() || meta.len() > LIMIT {
                return Err(unavailable());
            }
            let raw = fs::read(&file).map_err(|_| unavailable())?;
            let body = raw.strip_prefix(HEADER).ok_or_else(unavailable)?;
            let (nonce, ciphertext) = body.split_first_chunk::<12>().ok_or_else(unavailable)?;
            let bytes = cipher
                .decrypt(&Nonce::from(*nonce), ciphertext)
                .map_err(|_| unavailable())?;
            serde_json::from_slice(&bytes).map_err(|_| unavailable())?
        } else {
            Accounts::default()
        };
        let vault = Self {
            lock,
            file,
            cipher,
            data,
        };
        if !exists {
            vault.write()?;
        }
        Ok(vault)
    }

    fn write(&self) -> OllieResult<()> {
        let plaintext = serde_json::to_vec(&self.data).map_err(|_| unavailable())?;
        let nonce = random::<12>()?;
        let ciphertext = self
            .cipher
            .encrypt(&Nonce::from(nonce), plaintext.as_slice())
            .map_err(|_| unavailable())?;
        if ciphertext.len() as u64 + 20 > LIMIT {
            return Err(unavailable());
        }
        let dir = self.file.parent().ok_or_else(unavailable)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| unavailable())?;
        temp.write_all(HEADER)
            .and_then(|_| temp.write_all(&nonce))
            .and_then(|_| temp.write_all(&ciphertext))
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| unavailable())?;
        temp.persist(&self.file).map_err(|_| unavailable())?;
        Ok(())
    }

    pub(super) async fn load(dir: PathBuf) -> OllieResult<Self> {
        tokio::task::spawn_blocking(move || Self::open(dir))
            .await
            .map_err(|_| unavailable())?
    }

    pub(super) async fn save(self) -> OllieResult<Self> {
        tokio::task::spawn_blocking(move || {
            self.write()?;
            Ok(self)
        })
        .await
        .map_err(|_| unavailable())?
    }
}

#[cfg(all(test, any(target_os = "macos", windows)))]
#[test]
#[ignore = "requires an unlocked desktop credential store"]
fn chatgpt_desktop_credential_roundtrip() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    assert!(desktop_key(dir, false).is_err());
    let key = desktop_key(dir, true).unwrap();
    let stored = desktop_key(dir, false);
    key_entry(dir).unwrap().delete_credential().unwrap();
    assert!(key.len() == 32 && stored.unwrap() == key);
    assert!(desktop_key(dir, false).is_err());
}
