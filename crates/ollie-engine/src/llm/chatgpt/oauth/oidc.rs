//! Check an OpenID Connect ID token against the issuer's fixed JWKS. The
//! access token is opaque and is never used as a substitute for identity.
use super::ISSUER;
use jsonwebtoken::{
    decode, decode_header,
    jwk::{AlgorithmParameters, JwkSet, KeyAlgorithm, KeyOperations, PublicKeyUse},
    Algorithm, DecodingKey, Validation,
};
use serde::Deserialize;

#[derive(Deserialize)]
pub(super) struct Identity {
    pub(super) sub: String,
    pub(super) email: Option<String>,
    iss: String,
    aud: serde_json::Value,
    azp: Option<String>,
    exp: i64,
    nonce: Option<String>,
}

pub(super) fn verify(
    jwt: &str,
    keys: &JwkSet,
    client_id: &str,
    nonce: Option<&str>,
) -> Option<Identity> {
    let header = decode_header(jwt).ok()?;
    if header.alg != Algorithm::RS256 || header.crit.is_some() {
        return None;
    }
    let kid = header.kid.filter(|s| !s.is_empty())?;
    let jwk = keys.find(&kid)?;
    let meta = &jwk.common;
    if !matches!(jwk.algorithm, AlgorithmParameters::RSA(_))
        || meta
            .public_key_use
            .as_ref()
            .is_some_and(|u| *u != PublicKeyUse::Signature)
        || meta.key_algorithm.is_some_and(|a| a != KeyAlgorithm::RS256)
        || meta
            .key_operations
            .as_ref()
            .is_some_and(|ops| !ops.contains(&KeyOperations::Verify))
    {
        return None;
    }
    let key = DecodingKey::from_jwk(jwk).ok()?;
    let mut policy = Validation::new(Algorithm::RS256);
    policy.set_issuer(&[ISSUER]);
    policy.set_audience(&[client_id]);
    policy.set_required_spec_claims(&["exp", "iss", "sub", "aud"]);
    policy.validate_nbf = true;
    policy.leeway = 0;
    let claims = decode::<Identity>(jwt, &key, &policy).ok()?.claims;
    let multiple = claims.aud.as_array().is_some_and(|a| a.len() > 1);
    if claims.iss != ISSUER
        || claims.exp <= chrono::Utc::now().timestamp()
        || claims.sub.trim().is_empty()
        || claims.sub.chars().any(char::is_control)
        || (multiple && claims.azp.is_none())
        || claims.azp.as_deref().is_some_and(|p| p != client_id)
        || nonce.is_some_and(|n| claims.nonce.as_deref() != Some(n))
    {
        return None;
    }
    Some(claims)
}
