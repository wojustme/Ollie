use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use x25519_dalek::{PublicKey, StaticSecret};

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Error)]
pub enum IdentityError {
    #[error("key generation failed: {0}")]
    Keygen(String),
    #[error("invalid key encoding: {0}")]
    InvalidKey(String),
    #[error("invalid pairing URI: {0}")]
    InvalidUri(String),
}

/// Static Curve25519 keypair used by Desktop host or Mobile device for Noise IK.
#[derive(Clone)]
pub struct StaticKeypair {
    pub private_key: [u8; 32],
    pub public_key: [u8; 32],
}

impl std::fmt::Debug for StaticKeypair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StaticKeypair")
            .field("fingerprint", &self.fingerprint())
            .field("private_key", &"[REDACTED]")
            .finish()
    }
}

impl StaticKeypair {
    pub fn generate() -> Result<Self, IdentityError> {
        let mut raw = [0u8; 32];
        SystemRandom::new()
            .fill(&mut raw)
            .map_err(|_| IdentityError::Keygen("CSPRNG failure".into()))?;
        Ok(Self::from_private_bytes(raw))
    }

    pub fn from_private_bytes(raw: [u8; 32]) -> Self {
        let secret = StaticSecret::from(raw);
        let public = PublicKey::from(&secret);
        Self {
            private_key: secret.to_bytes(),
            public_key: public.to_bytes(),
        }
    }

    pub fn from_bytes(private_key: [u8; 32], public_key: [u8; 32]) -> Self {
        Self {
            private_key,
            public_key,
        }
    }

    pub fn public_key_b64(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.public_key)
    }

    pub fn private_key_b64(&self) -> String {
        STANDARD.encode(self.private_key)
    }

    pub fn from_b64(private_b64: &str, public_b64: &str) -> Result<Self, IdentityError> {
        let priv_vec = STANDARD
            .decode(private_b64.trim())
            .map_err(|e| IdentityError::InvalidKey(e.to_string()))?;
        let pub_bytes = decode_pubkey_b64(public_b64)?;
        let private_key: [u8; 32] = priv_vec
            .try_into()
            .map_err(|_| IdentityError::InvalidKey("private key must be 32 bytes".into()))?;
        let derived = Self::from_private_bytes(private_key);
        if derived.public_key != pub_bytes {
            return Err(IdentityError::InvalidKey(
                "public key does not match private key".into(),
            ));
        }
        Ok(derived)
    }

    pub fn fingerprint(&self) -> String {
        pubkey_fingerprint(&self.public_key)
    }
}

/// Generate a cryptographically random URL-safe secret (e.g. 128-bit = 16 bytes) or 6-digit PIN.
pub fn random_secret_b64(byte_len: usize) -> Result<String, IdentityError> {
    let mut buf = vec![0u8; byte_len];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| IdentityError::Keygen("CSPRNG failure".into()))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

pub fn random_pin_6() -> Result<String, IdentityError> {
    let mut buf = [0u8; 4];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| IdentityError::Keygen("CSPRNG failure".into()))?;
    let val = u32::from_be_bytes(buf) % 1_000_000;
    Ok(format!("{:06}", val))
}

pub fn decode_pubkey_b64(encoded: &str) -> Result<[u8; 32], IdentityError> {
    let trimmed = encoded.trim();
    let bytes = URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| STANDARD.decode(trimmed))
        .map_err(|e| IdentityError::InvalidKey(e.to_string()))?;
    bytes
        .try_into()
        .map_err(|_| IdentityError::InvalidKey("public key must be 32 bytes".into()))
}

/// Stable human-verifiable fingerprint (`ollie:7F3A:91B0:44E2:9C12`).
pub fn pubkey_fingerprint(pubkey: &[u8; 32]) -> String {
    let digest = Sha256::digest(pubkey);
    format!(
        "ollie:{:02X}{:02X}:{:02X}{:02X}:{:02X}{:02X}:{:02X}{:02X}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7]
    )
}

/// Short 8-hex-char tag suitable for mDNS TXT records without exposing sensitive metadata.
pub fn pubkey_short_tag(pubkey: &[u8; 32]) -> String {
    let digest = Sha256::digest(pubkey);
    hex::encode(&digest[..4])
}

/// Derive a 6-digit Short Authentication String (`"842 · 917"`) from the Noise handshake hash.
pub fn derive_sas_code(handshake_hash: &[u8]) -> String {
    let digest = Sha256::digest(handshake_hash);
    let num = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    format!("{:03} · {:03}", num / 1000, num % 1000)
}

/// Pinned desktop identity. IP addresses or display names never define host trust.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllieHostRef {
    pub host_pubkey_b64: String,
    pub fingerprint: String,
    pub display_name: String,
}

/// Reachable LAN or future relay route candidates for an `OllieHostRef`.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RouteHint {
    pub lan_endpoints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mdns_instance: Option<String>,
}

/// One-time pairing invitation displayed as a QR code and 6-digit dynamic PIN on Desktop.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInvite {
    pub protocol_version: u32,
    pub invite_id: String,
    pub host_pubkey_b64: String,
    pub host_fingerprint: String,
    pub host_name: String,
    pub lan_endpoints: Vec<String>,
    pub qr_uri: String,
    pub dynamic_pin: String,
    pub expires_at: String,
}

/// Parsed fields extracted from a scanned `ollie://pair?...#s=...` QR URI.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPairingQr {
    pub protocol_version: u32,
    pub invite_id: String,
    pub host_pubkey_b64: String,
    pub host_fingerprint: String,
    pub host_name: String,
    pub lan_endpoints: Vec<String>,
    pub secret_b64: String,
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b':' | b',') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn percent_decode_component(input: &str) -> Result<String, IdentityError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(IdentityError::InvalidUri("truncated percent escape".into()));
            }
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .ok_or_else(|| IdentityError::InvalidUri("invalid hex escape".into()))?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .ok_or_else(|| IdentityError::InvalidUri("invalid hex escape".into()))?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| IdentityError::InvalidUri(e.to_string()))
}

/// Build the `ollie://pair` QR URI with the one-time secret strictly placed in `#s=` fragment.
pub fn build_pairing_qr_uri(
    invite_id: &str,
    host_pubkey_b64: &str,
    host_name: &str,
    lan_endpoints: &[String],
    secret_b64: &str,
) -> String {
    let eps = lan_endpoints.join(",");
    format!(
        "ollie://pair?v={}&id={}&pk={}&host={}&ep={}#s={}",
        PROTOCOL_VERSION,
        percent_encode_component(invite_id),
        percent_encode_component(host_pubkey_b64),
        percent_encode_component(host_name),
        percent_encode_component(&eps),
        percent_encode_component(secret_b64),
    )
}

/// Parse and validate an `ollie://pair` QR URI scanned on iOS/Android.
pub fn parse_pairing_qr_uri(uri: &str) -> Result<ParsedPairingQr, IdentityError> {
    let trimmed = uri.trim();
    let rest = trimmed
        .strip_prefix("ollie://pair?")
        .ok_or_else(|| IdentityError::InvalidUri("URI must start with ollie://pair?".into()))?;
    let (query, fragment) = rest
        .split_once('#')
        .ok_or_else(|| IdentityError::InvalidUri("missing #s= invite secret fragment".into()))?;

    let mut protocol_version: Option<u32> = None;
    let mut invite_id: Option<String> = None;
    let mut host_pubkey_b64: Option<String> = None;
    let mut host_name: Option<String> = None;
    let mut lan_endpoints: Vec<String> = Vec::new();

    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            let val = percent_decode_component(v)?;
            match k {
                "v" => {
                    protocol_version = Some(
                        val.parse::<u32>()
                            .map_err(|_| IdentityError::InvalidUri("invalid protocol version".into()))?,
                    );
                }
                "id" => invite_id = Some(val),
                "pk" => host_pubkey_b64 = Some(val),
                "host" => host_name = Some(val),
                "ep" => {
                    lan_endpoints = val
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .collect();
                }
                _ => {}
            }
        }
    }

    let mut secret_b64: Option<String> = None;
    for pair in fragment.split('&') {
        if let Some(("s", v)) = pair.split_once('=') {
            secret_b64 = Some(percent_decode_component(v)?);
        }
    }

    let host_pubkey_b64 =
        host_pubkey_b64.ok_or_else(|| IdentityError::InvalidUri("missing pk".into()))?;
    let pubkey_bytes = decode_pubkey_b64(&host_pubkey_b64)?;
    let secret_b64 =
        secret_b64.ok_or_else(|| IdentityError::InvalidUri("missing #s= secret".into()))?;
    if secret_b64.len() < 16 {
        return Err(IdentityError::InvalidUri("invite secret too short".into()));
    }

    Ok(ParsedPairingQr {
        protocol_version: protocol_version.unwrap_or(0),
        invite_id: invite_id.ok_or_else(|| IdentityError::InvalidUri("missing id".into()))?,
        host_fingerprint: pubkey_fingerprint(&pubkey_bytes),
        host_pubkey_b64,
        host_name: host_name.unwrap_or_else(|| "Ollie Desktop".into()),
        lan_endpoints,
        secret_b64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qr_uri_round_trips_with_secret_in_fragment() {
        let kp = StaticKeypair::generate().unwrap();
        let uri = build_pairing_qr_uri(
            "inv-42",
            &kp.public_key_b64(),
            "MacBook Pro (工作)",
            &["192.168.31.42:51820".into(), "10.0.1.8:51820".into()],
            "secret_128bit_token_value",
        );
        assert!(uri.contains("#s=secret_128bit_token_value"));
        let query_part = uri.split('#').next().unwrap();
        assert!(!query_part.contains("secret_128bit_token_value"));

        let parsed = parse_pairing_qr_uri(&uri).unwrap();
        assert_eq!(parsed.protocol_version, PROTOCOL_VERSION);
        assert_eq!(parsed.invite_id, "inv-42");
        assert_eq!(parsed.host_name, "MacBook Pro (工作)");
        assert_eq!(parsed.host_pubkey_b64, kp.public_key_b64());
        assert_eq!(parsed.host_fingerprint, kp.fingerprint());
        assert_eq!(parsed.lan_endpoints.len(), 2);
        assert_eq!(parsed.secret_b64, "secret_128bit_token_value");
    }
}
