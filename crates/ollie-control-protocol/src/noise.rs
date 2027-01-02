//! Standard Noise Protocol Framework (`Noise_IK_25519_ChaChaPoly_SHA256`) implementation
//! backed by `ring` (ChaCha20-Poly1305 AEAD, HMAC-SHA256, SHA-256, SystemRandom) and
//! `x25519-dalek` (X25519 scalar multiplication with zeroize).

use crate::identity::{derive_sas_code, StaticKeypair};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305};
use ring::digest::{Context, SHA256};
use ring::hmac;
use thiserror::Error;
use x25519_dalek::{PublicKey, StaticSecret};

pub const NOISE_PATTERN: &str = "Noise_IK_25519_ChaChaPoly_SHA256";
pub const NOISE_PROLOGUE: &[u8] = b"ollie-control-v2";

fn chunk_aad(chunk_index: u32, chunk_count: u32) -> [u8; 8] {
    let mut ad = [0u8; 8];
    ad[..4].copy_from_slice(&chunk_index.to_be_bytes());
    ad[4..8].copy_from_slice(&chunk_count.to_be_bytes());
    ad
}

const DH_LEN: usize = 32;
const TAG_LEN: usize = 16;
/// Maximum plaintext per Noise transport chunk (65535 - 16 tag - safety margin).
const NOISE_CHUNK_PLAINTEXT_MAX: usize = 65_000;
/// Hard cap on reassembled plaintext frame (16 MiB, covering image uploads, diffs, and prototypes).
pub const MAX_FRAME_PLAINTEXT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum NoiseError {
    #[error("noise protocol error: {0}")]
    Crypto(String),
    #[error("invalid encrypted frame: {0}")]
    InvalidFrame(String),
    #[error("payload exceeds frame size limit")]
    FrameTooLarge,
    #[error("nonce counter exhausted")]
    NonceOverflow,
}

fn sha256_pair(a: &[u8], b: &[u8]) -> [u8; 32] {
    let mut ctx = Context::new(&SHA256);
    ctx.update(a);
    ctx.update(b);
    let digest = ctx.finish();
    let mut out = [0u8; 32];
    out.copy_from_slice(digest.as_ref());
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mac_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&mac_key, data);
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

/// Noise spec Section 4.3 HKDF(chaining_key, input_key_material, 2).
fn noise_hkdf2(chaining_key: &[u8; 32], ikm: &[u8]) -> ([u8; 32], [u8; 32]) {
    let temp_key = hmac_sha256(chaining_key, ikm);
    let output1 = hmac_sha256(&temp_key, &[0x01]);
    let mut buf2 = [0u8; 33];
    buf2[..32].copy_from_slice(&output1);
    buf2[32] = 0x02;
    let output2 = hmac_sha256(&temp_key, &buf2);
    (output1, output2)
}

fn x25519_dh(priv_bytes: &[u8; 32], pub_bytes: &[u8; 32]) -> Result<[u8; 32], NoiseError> {
    let secret = StaticSecret::from(*priv_bytes);
    let public = PublicKey::from(*pub_bytes);
    let shared = secret.diffie_hellman(&public);
    let bytes = shared.to_bytes();
    // Reject low-order all-zero shared secret per RFC 7748 Section 6.1.
    if bytes.iter().all(|&b| b == 0) {
        return Err(NoiseError::Crypto("rejected low-order DH public key".into()));
    }
    Ok(bytes)
}

struct CipherState {
    key: Option<LessSafeKey>,
    nonce: u64,
}

impl CipherState {
    fn empty() -> Self {
        Self {
            key: None,
            nonce: 0,
        }
    }

    fn init_key(&mut self, key_bytes: [u8; 32]) -> Result<(), NoiseError> {
        let unbound = UnboundKey::new(&CHACHA20_POLY1305, &key_bytes)
            .map_err(|_| NoiseError::Crypto("invalid AEAD key".into()))?;
        self.key = Some(LessSafeKey::new(unbound));
        self.nonce = 0;
        Ok(())
    }

    fn next_nonce(&mut self) -> Result<Nonce, NoiseError> {
        if self.nonce == u64::MAX {
            return Err(NoiseError::NonceOverflow);
        }
        let mut raw = [0u8; 12];
        raw[4..12].copy_from_slice(&self.nonce.to_le_bytes());
        self.nonce += 1;
        Ok(Nonce::assume_unique_for_key(raw))
    }

    fn encrypt_with_ad(&mut self, ad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if self.key.is_none() {
            return Ok(plaintext.to_vec());
        }
        let nonce = self.next_nonce()?;
        let key = self.key.as_ref().expect("checked key");
        let mut buf = Vec::with_capacity(plaintext.len() + TAG_LEN);
        buf.extend_from_slice(plaintext);
        key.seal_in_place_append_tag(nonce, Aad::from(ad), &mut buf)
            .map_err(|_| NoiseError::Crypto("AEAD seal failed".into()))?;
        Ok(buf)
    }

    fn decrypt_with_ad(&mut self, ad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if self.key.is_none() {
            return Ok(ciphertext.to_vec());
        }
        if ciphertext.len() < TAG_LEN {
            return Err(NoiseError::Crypto("ciphertext shorter than AEAD tag".into()));
        }
        let nonce = self.next_nonce()?;
        let key = self.key.as_ref().expect("checked key");
        let mut buf = ciphertext.to_vec();
        let plain = key
            .open_in_place(nonce, Aad::from(ad), &mut buf)
            .map_err(|_| NoiseError::Crypto("AEAD authentication failed".into()))?;
        Ok(plain.to_vec())
    }
}

struct SymmetricState {
    cipher: CipherState,
    ck: [u8; 32],
    h: [u8; 32],
}

impl SymmetricState {
    fn initialize_ik(prologue: &[u8], responder_static_pub: &[u8; 32]) -> Self {
        // `Noise_IK_25519_ChaChaPoly_SHA256` is exactly 32 bytes (== HASHLEN).
        let mut h = [0u8; 32];
        let name = NOISE_PATTERN.as_bytes();
        debug_assert_eq!(name.len(), 32);
        h[..name.len()].copy_from_slice(name);
        let mut st = Self {
            cipher: CipherState::empty(),
            ck: h,
            h,
        };
        st.mix_hash(prologue);
        // Pre-message `<- s`: mix responder static public key into transcript hash.
        st.mix_hash(responder_static_pub);
        st
    }

    fn mix_hash(&mut self, data: &[u8]) {
        self.h = sha256_pair(&self.h, data);
    }

    fn mix_key(&mut self, ikm: &[u8]) -> Result<(), NoiseError> {
        let (ck, temp_k) = noise_hkdf2(&self.ck, ikm);
        self.ck = ck;
        self.cipher.init_key(temp_k)
    }

    fn encrypt_and_hash(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let ct = self.cipher.encrypt_with_ad(&self.h, plaintext)?;
        self.mix_hash(&ct);
        Ok(ct)
    }

    fn decrypt_and_hash(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let pt = self.cipher.decrypt_with_ad(&self.h, ciphertext)?;
        self.mix_hash(ciphertext);
        Ok(pt)
    }

    fn split(self) -> Result<(CipherState, CipherState, [u8; 32]), NoiseError> {
        let (k1, k2) = noise_hkdf2(&self.ck, &[]);
        let mut c1 = CipherState::empty();
        let mut c2 = CipherState::empty();
        c1.init_key(k1)?;
        c2.init_key(k2)?;
        Ok((c1, c2, self.h))
    }
}

/// Completed Noise IK transport session with independent send/receive directional keys
/// and transparent chunked AEAD framing for payloads up to 16 MiB.
pub struct NoiseTransport {
    send_cipher: CipherState,
    recv_cipher: CipherState,
    sas_code: String,
    handshake_hash: [u8; 32],
    remote_static_pubkey: [u8; 32],
}

impl NoiseTransport {
    pub fn sas_code(&self) -> &str {
        &self.sas_code
    }

    pub fn handshake_hash(&self) -> &[u8; 32] {
        &self.handshake_hash
    }

    pub fn remote_static_pubkey(&self) -> [u8; 32] {
        self.remote_static_pubkey
    }

    pub fn encrypt_frame(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if plaintext.len() > MAX_FRAME_PLAINTEXT_BYTES {
            return Err(NoiseError::FrameTooLarge);
        }
        let chunks: Vec<&[u8]> = if plaintext.is_empty() {
            vec![&[]]
        } else {
            plaintext.chunks(NOISE_CHUNK_PLAINTEXT_MAX).collect()
        };
        let chunk_count = u32::try_from(chunks.len()).map_err(|_| NoiseError::FrameTooLarge)?;
        let mut out = Vec::with_capacity(4 + plaintext.len() + chunks.len() * (TAG_LEN + 2));
        out.extend_from_slice(&chunk_count.to_be_bytes());

        for (idx, chunk) in chunks.into_iter().enumerate() {
            let chunk_index = u32::try_from(idx).map_err(|_| NoiseError::FrameTooLarge)?;
            let ad = chunk_aad(chunk_index, chunk_count);
            let ct = self.send_cipher.encrypt_with_ad(&ad, chunk)?;
            let len_u16 = u16::try_from(ct.len())
                .map_err(|_| NoiseError::InvalidFrame("noise chunk exceeded u16".into()))?;
            out.extend_from_slice(&len_u16.to_be_bytes());
            out.extend_from_slice(&ct);
        }
        Ok(out)
    }

    pub fn decrypt_frame(&mut self, frame: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if frame.len() < 4 {
            return Err(NoiseError::InvalidFrame("frame shorter than header".into()));
        }
        let chunk_count_u32 = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]);
        let chunk_count = chunk_count_u32 as usize;
        if chunk_count == 0
            || chunk_count > (MAX_FRAME_PLAINTEXT_BYTES / NOISE_CHUNK_PLAINTEXT_MAX) + 2
        {
            return Err(NoiseError::InvalidFrame("invalid chunk count".into()));
        }

        let mut offset = 4usize;
        let mut out = Vec::new();

        for idx in 0..chunk_count {
            if offset + 2 > frame.len() {
                return Err(NoiseError::InvalidFrame("truncated chunk length".into()));
            }
            let chunk_len = u16::from_be_bytes([frame[offset], frame[offset + 1]]) as usize;
            offset += 2;
            if offset + chunk_len > frame.len() {
                return Err(NoiseError::InvalidFrame("truncated chunk body".into()));
            }
            let ad = chunk_aad(idx as u32, chunk_count_u32);
            let pt = self
                .recv_cipher
                .decrypt_with_ad(&ad, &frame[offset..offset + chunk_len])?;
            offset += chunk_len;
            if out.len() + pt.len() > MAX_FRAME_PLAINTEXT_BYTES {
                return Err(NoiseError::FrameTooLarge);
            }
            out.extend_from_slice(&pt);
        }

        if offset != frame.len() {
            return Err(NoiseError::InvalidFrame(
                "trailing unauthenticated bytes".into(),
            ));
        }
        Ok(out)
    }
}

/// Mobile-side Noise IK initiator (knows Desktop's pinned static public key).
pub struct NoiseInitiator {
    symmetric: SymmetricState,
    local_static: StaticKeypair,
    ephemeral: Option<StaticKeypair>,
    host_pubkey: [u8; 32],
}

impl NoiseInitiator {
    pub fn new(device_keypair: &StaticKeypair, host_pubkey: [u8; 32]) -> Result<Self, NoiseError> {
        Ok(Self {
            symmetric: SymmetricState::initialize_ik(NOISE_PROLOGUE, &host_pubkey),
            local_static: device_keypair.clone(),
            ephemeral: None,
            host_pubkey,
        })
    }

    /// Generate Noise IK message 1: `-> e, es, s, ss` + encrypted payload.
    pub fn write_initial(&mut self, payload: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if self.ephemeral.is_some() {
            return Err(NoiseError::Crypto("handshake message 1 already written".into()));
        }
        let e = StaticKeypair::generate().map_err(|err| NoiseError::Crypto(err.to_string()))?;
        let mut msg = Vec::with_capacity(DH_LEN + DH_LEN + TAG_LEN + payload.len() + TAG_LEN);

        // e
        msg.extend_from_slice(&e.public_key);
        self.symmetric.mix_hash(&e.public_key);

        // es = DH(e, rs)
        let es = x25519_dh(&e.private_key, &self.host_pubkey)?;
        self.symmetric.mix_key(&es)?;

        // s (encrypted under es)
        let enc_s = self.symmetric.encrypt_and_hash(&self.local_static.public_key)?;
        msg.extend_from_slice(&enc_s);

        // ss = DH(s, rs)
        let ss = x25519_dh(&self.local_static.private_key, &self.host_pubkey)?;
        self.symmetric.mix_key(&ss)?;

        // payload
        let enc_payload = self.symmetric.encrypt_and_hash(payload)?;
        msg.extend_from_slice(&enc_payload);

        self.ephemeral = Some(e);
        Ok(msg)
    }

    /// Verify Desktop reply (`<- e, ee, se`) and enter bidirectional transport mode.
    pub fn finish(mut self, reply: &[u8]) -> Result<(NoiseTransport, Vec<u8>), NoiseError> {
        let e = self
            .ephemeral
            .take()
            .ok_or_else(|| NoiseError::Crypto("write_initial must be called first".into()))?;
        if reply.len() < DH_LEN + TAG_LEN {
            return Err(NoiseError::Crypto("handshake reply too short".into()));
        }
        let mut re = [0u8; DH_LEN];
        re.copy_from_slice(&reply[..DH_LEN]);
        self.symmetric.mix_hash(&re);

        // ee = DH(e, re)
        let ee = x25519_dh(&e.private_key, &re)?;
        self.symmetric.mix_key(&ee)?;

        // se = DH(s, re)
        let se = x25519_dh(&self.local_static.private_key, &re)?;
        self.symmetric.mix_key(&se)?;

        let payload = self.symmetric.decrypt_and_hash(&reply[DH_LEN..])?;
        let (c1, c2, handshake_hash) = self.symmetric.split()?;
        let sas_code = derive_sas_code(&handshake_hash);

        Ok((
            NoiseTransport {
                send_cipher: c1,
                recv_cipher: c2,
                sas_code,
                handshake_hash,
                remote_static_pubkey: self.host_pubkey,
            },
            payload,
        ))
    }
}

/// Result of a successful Desktop Noise IK responder handshake.
pub struct ResponderAccept {
    pub transport: NoiseTransport,
    pub remote_static_pubkey: [u8; 32],
    pub client_payload: Vec<u8>,
    pub reply_msg: Vec<u8>,
}

/// Desktop-side Noise IK responder.
pub struct NoiseResponder {
    symmetric: SymmetricState,
    local_static: StaticKeypair,
}

impl NoiseResponder {
    pub fn new(host_keypair: &StaticKeypair) -> Result<Self, NoiseError> {
        Ok(Self {
            symmetric: SymmetricState::initialize_ik(NOISE_PROLOGUE, &host_keypair.public_key),
            local_static: host_keypair.clone(),
        })
    }

    /// Process mobile's `-> e, es, s, ss`, emit `<- e, ee, se`, and enter transport mode.
    pub fn accept(
        mut self,
        initial_msg: &[u8],
        reply_payload: &[u8],
    ) -> Result<ResponderAccept, NoiseError> {
        let min_len = DH_LEN + (DH_LEN + TAG_LEN) + TAG_LEN;
        if initial_msg.len() < min_len {
            return Err(NoiseError::Crypto("handshake message 1 too short".into()));
        }

        // e
        let mut re = [0u8; DH_LEN];
        re.copy_from_slice(&initial_msg[..DH_LEN]);
        self.symmetric.mix_hash(&re);

        // es = DH(s, re)
        let es = x25519_dh(&self.local_static.private_key, &re)?;
        self.symmetric.mix_key(&es)?;

        // s
        let enc_s_end = DH_LEN + DH_LEN + TAG_LEN;
        let rs_vec = self.symmetric.decrypt_and_hash(&initial_msg[DH_LEN..enc_s_end])?;
        let remote_static_pubkey: [u8; DH_LEN] = rs_vec
            .try_into()
            .map_err(|_| NoiseError::Crypto("invalid decrypted remote static key".into()))?;

        // ss = DH(s, rs)
        let ss = x25519_dh(&self.local_static.private_key, &remote_static_pubkey)?;
        self.symmetric.mix_key(&ss)?;

        // client payload
        let client_payload = self.symmetric.decrypt_and_hash(&initial_msg[enc_s_end..])?;

        // Reply: <- e, ee, se
        let e = StaticKeypair::generate().map_err(|err| NoiseError::Crypto(err.to_string()))?;
        let mut reply = Vec::with_capacity(DH_LEN + reply_payload.len() + TAG_LEN);
        reply.extend_from_slice(&e.public_key);
        self.symmetric.mix_hash(&e.public_key);

        // ee = DH(e, re)
        let ee = x25519_dh(&e.private_key, &re)?;
        self.symmetric.mix_key(&ee)?;

        // se = DH(e, rs)
        let se = x25519_dh(&e.private_key, &remote_static_pubkey)?;
        self.symmetric.mix_key(&se)?;

        let enc_reply = self.symmetric.encrypt_and_hash(reply_payload)?;
        reply.extend_from_slice(&enc_reply);

        let (c1, c2, handshake_hash) = self.symmetric.split()?;
        let sas_code = derive_sas_code(&handshake_hash);

        Ok(ResponderAccept {
            transport: NoiseTransport {
                send_cipher: c2,
                recv_cipher: c1,
                sas_code,
                handshake_hash,
                remote_static_pubkey,
            },
            remote_static_pubkey,
            client_payload,
            reply_msg: reply,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise_ik_handshake_matches_sas_and_handles_large_chunked_payloads() {
        let host = StaticKeypair::generate().unwrap();
        let phone = StaticKeypair::generate().unwrap();

        let mut initiator = NoiseInitiator::new(&phone, host.public_key).unwrap();
        let msg1 = initiator.write_initial(b"hello-from-phone").unwrap();

        let responder = NoiseResponder::new(&host).unwrap();
        let accepted = responder.accept(&msg1, b"hello-from-desktop").unwrap();
        let mut server_tx = accepted.transport;
        assert_eq!(accepted.remote_static_pubkey, phone.public_key);
        assert_eq!(accepted.client_payload, b"hello-from-phone");

        let (mut client_tx, rep_payload) = initiator.finish(&accepted.reply_msg).unwrap();
        assert_eq!(rep_payload, b"hello-from-desktop");
        assert_eq!(server_tx.sas_code(), client_tx.sas_code());
        assert_eq!(server_tx.handshake_hash(), client_tx.handshake_hash());

        // Test multi-chunk payload (> 65KB, e.g. image upload or big Git diff)
        let big_payload: Vec<u8> = (0..180_000).map(|i| (i % 251) as u8).collect();
        let encrypted = client_tx.encrypt_frame(&big_payload).unwrap();
        let decrypted = server_tx.decrypt_frame(&encrypted).unwrap();
        assert_eq!(decrypted, big_payload);

        // Tampering with ciphertext must fail authentication
        let mut tampered = server_tx.encrypt_frame(b"approve AP-412").unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xFF;
        assert!(client_tx.decrypt_frame(&tampered).is_err());

        // Replaying an earlier frame must fail due to monotonic nonce
        let frame1 = client_tx.encrypt_frame(b"msg-1").unwrap();
        assert_eq!(server_tx.decrypt_frame(&frame1).unwrap(), b"msg-1");
        assert!(server_tx.decrypt_frame(&frame1).is_err());
    }

    #[test]
    fn wrong_pinned_host_pubkey_is_rejected() {
        let real_host = StaticKeypair::generate().unwrap();
        let imposter_host = StaticKeypair::generate().unwrap();
        let phone = StaticKeypair::generate().unwrap();

        let mut initiator = NoiseInitiator::new(&phone, real_host.public_key).unwrap();
        let msg1 = initiator.write_initial(b"pair").unwrap();

        let imposter = NoiseResponder::new(&imposter_host).unwrap();
        assert!(imposter.accept(&msg1, b"fake").is_err());
    }

    #[test]
    fn chunk_splitting_tamper_is_rejected_by_aead_ad_binding() {
        let host = StaticKeypair::generate().unwrap();
        let phone = StaticKeypair::generate().unwrap();

        let mut initiator = NoiseInitiator::new(&phone, host.public_key).unwrap();
        let msg1 = initiator.write_initial(b"hi").unwrap();
        let accepted = NoiseResponder::new(&host).unwrap().accept(&msg1, b"ok").unwrap();
        let mut server_tx = accepted.transport;
        let (mut client_tx, _) = initiator.finish(&accepted.reply_msg).unwrap();

        // Encrypt a 2-chunk payload (> NOISE_CHUNK_PLAINTEXT_MAX).
        let payload = vec![0x42u8; NOISE_CHUNK_PLAINTEXT_MAX + 64];
        let frame = client_tx.encrypt_frame(&payload).unwrap();
        let chunk_count = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]);
        assert_eq!(chunk_count, 2);

        // Extract the first encrypted chunk and forge a 1-chunk frame header for it.
        let chunk0_len = u16::from_be_bytes([frame[4], frame[5]]) as usize;
        let mut forged_first = Vec::with_capacity(4 + 2 + chunk0_len);
        forged_first.extend_from_slice(&1u32.to_be_bytes());
        forged_first.extend_from_slice(&frame[4..6 + chunk0_len]);

        // Must fail AEAD authentication because chunk_count (1 != 2) is bound as AD!
        assert!(server_tx.decrypt_frame(&forged_first).is_err());
    }

    #[test]
    fn v1_prologue_client_cannot_handshake_with_v2_responder() {
        let host = StaticKeypair::generate().unwrap();
        let phone = StaticKeypair::generate().unwrap();

        // Manually craft a Noise IK msg1 with legacy v1 prologue.
        let mut sym = SymmetricState::initialize_ik(b"ollie-control-v1", &host.public_key);
        let e = StaticKeypair::generate().unwrap();
        let mut msg1 = Vec::new();
        msg1.extend_from_slice(&e.public_key);
        sym.mix_hash(&e.public_key);
        let es = x25519_dh(&e.private_key, &host.public_key).unwrap();
        sym.mix_key(&es).unwrap();
        msg1.extend_from_slice(&sym.encrypt_and_hash(&phone.public_key).unwrap());
        let ss = x25519_dh(&phone.private_key, &host.public_key).unwrap();
        sym.mix_key(&ss).unwrap();
        msg1.extend_from_slice(&sym.encrypt_and_hash(b"legacy").unwrap());

        assert!(NoiseResponder::new(&host).unwrap().accept(&msg1, b"ok").is_err());
    }
}
