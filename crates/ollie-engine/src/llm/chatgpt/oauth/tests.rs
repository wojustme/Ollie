use super::*;
use serde_json::json;

#[test]
fn only_explicit_renewal_failures_end_the_session() {
    for code in [
        "invalid_grant",
        "invalid_refresh_token",
        "token_expired",
        "refresh_token_expired",
        "refresh_token_invalidated",
        "refresh_token_reused",
    ] {
        assert!(terminal_refresh_error(
            json!({"error":code}).to_string().as_bytes()
        ));
        assert!(terminal_refresh_error(
            json!({"error":{"code":code}}).to_string().as_bytes()
        ));
    }
    for code in ["invalid_client", "server_error", "unavailable"] {
        assert!(!terminal_refresh_error(
            json!({"error":code}).to_string().as_bytes()
        ));
    }
}

use jsonwebtoken::{encode, jwk::Jwk, Algorithm, EncodingKey, Header};
use rsa::{pkcs1::EncodeRsaPrivateKey, PrivateKey};
use serde_json::Value;
use std::{collections::HashMap, sync::LazyLock};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    task::JoinHandle,
    time::timeout,
};

const CLIENT: &str = "oaiapp_test";
const REDIRECT: &str = "http://127.0.0.1:41001/auth/callback";

// Per-process signing fixture, unrelated to any installed CLI or user key.
static SIGNER: LazyLock<(EncodingKey, JwkSet)> = LazyLock::new(|| {
    let private = PrivateKey::new(&mut getrandom::SysRng, 2048).unwrap();
    let key = EncodingKey::from_rsa_der(private.to_pkcs1_der().unwrap().as_bytes());
    let mut jwk = Jwk::from_encoding_key(&key, Algorithm::RS256).unwrap();
    jwk.common.key_id = Some("test".into());
    (key, JwkSet { keys: vec![jwk] })
});

fn signed(overrides: Value) -> String {
    let mut claims = json!({"iss":ISSUER, "sub":"id1","email":"user@example.invalid",
        "exp":chrono::Utc::now().timestamp()+3600, "aud":CLIENT, "nonce":"challenge"});
    claims
        .as_object_mut()
        .unwrap()
        .extend(overrides.as_object().unwrap().clone());
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some("test".into());
    encode(&header, &claims, &SIGNER.0).unwrap()
}

#[test]
fn id_token_requires_signature_issuer_audience_expiry_subject_and_nonce() {
    let check = |jwt: &str| oidc::verify(jwt, &SIGNER.1, CLIENT, Some("challenge")).is_some();
    let jwt = signed(json!({}));
    assert!(check(&jwt));
    assert!(!check(&format!(
        "{}.broken",
        jwt.rsplit_once('.').unwrap().0
    )));
    for overrides in [
        json!({"iss":"https://other.invalid"}),
        json!({"aud":"another-client"}),
        json!({"azp":"another-client"}),
        json!({"exp":chrono::Utc::now().timestamp()-1}),
        json!({"nonce":null}),
        json!({"nonce":"stale"}),
        json!({"sub":""}),
    ] {
        assert!(!check(&signed(overrides)));
    }
}

fn response() -> Value {
    json!({"access_token":"access-2", "refresh_token":"refresh-2","token_type":"Bearer",
           "expires_in":3600,"earliest_refresh_at":"2030-01-01T00:00:00Z"})
}

#[test]
fn missing_permissions_never_enable_inference_and_refresh_cannot_change_identity() {
    let initial = |response: Value| {
        serde_json::from_value::<TokenResponse>(response)
            .unwrap()
            .validate(&SIGNER.1, CLIENT, Flow::Login { nonce: "challenge" })
    };
    let mut data = response();
    assert!(initial(data.clone()).is_none());
    data["id_token"] = json!(signed(json!({})));
    let old = initial(data.clone()).unwrap();
    assert!(!old.sharing());
    let renew = |value| {
        serde_json::from_value::<TokenResponse>(value)
            .unwrap()
            .validate(&SIGNER.1, CLIENT, Flow::Refresh { old: &old })
    };
    assert!(renew(data.clone()).is_none());
    data["refresh_token"] = json!("replacement");
    data["id_token"] = json!(signed(json!({"sub":"id2"})));
    assert!(renew(data.clone()).is_none());
    data["id_token"] = json!(signed(json!({"nonce":null})));
    data["scope"] = json!("openid chatgpt.tokens.use.direct.invalid");
    let updated = renew(data.clone()).unwrap();
    assert!(!updated.sharing());
    assert_eq!(updated.id_token, data["id_token"]);
    data["refresh_token"] = Value::Null;
    assert!(renew(data).is_none());
}

type Form = HashMap<String, String>;

async fn mock(replies: Vec<(u16, String)>) -> (String, JoinHandle<Vec<Form>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let endpoint = url.clone();
    let job = tokio::spawn(async move {
        let mut requests = vec![];
        for (status, payload) in replies {
            let (socket, _) = timeout(Duration::from_secs(5), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let mut reader = BufReader::new(socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).await.unwrap() > 0);
            }
            let headers = headers.to_ascii_lowercase();
            assert!(!headers.contains("authorization:"));
            if headers.starts_with("post / http/1.1") {
                assert!(headers.contains("content-type: application/x-www-form-urlencoded"));
                let size = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                let mut body = vec![0; size];
                reader.read_exact(&mut body).await.unwrap();
                requests.push(url::form_urlencoded::parse(&body).into_owned().collect());
            } else {
                assert!(headers.starts_with("get / http/1.1"));
            }
            let body = payload.replace("MOCK_ENDPOINT", &endpoint);
            let output=format!("HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len());
            reader
                .into_inner()
                .write_all(output.as_bytes())
                .await
                .unwrap();
        }
        requests
    });
    (url, job)
}

fn service(url: &str) -> Service<'_> {
    Service {
        http: wire::client().unwrap(),
        token: url,
        jwks: url,
        discovery: url,
        revocation: url,
    }
}

fn grant() -> Grant {
    Grant {
        client_id: CLIENT.into(),
        code: "code/+&".into(),
        redirect_uri: REDIRECT.into(),
        verifier: "challenge-verifier".into(),
        nonce: "challenge".into(),
    }
}

#[tokio::test]
async fn code_exchange_uses_exact_redirect_and_refresh_rotates_only_once() {
    let keys = serde_json::to_string(&SIGNER.1).unwrap();
    let mut login = response();
    login["id_token"] = json!(signed(json!({})));
    login["scope"] = json!("openid chatgpt.tokens.use.direct offline_access");
    login["refresh_token"] = json!("refresh+1");
    let (url, server) = mock(vec![
        (200, keys.clone()),
        (200, login.to_string()),
        (200, keys.clone()),
        (200, response().to_string()),
        (200, keys.clone()),
        (503, r#"{"error":"invalid_grant"}"#.into()),
        (200, keys),
        (400, r#"{"error":"invalid_grant"}"#.into()),
    ])
    .await;
    let api = service(&url);
    let login = api.exchange(grant()).await.unwrap();
    assert_eq!(login.subject, "id1");
    assert_eq!(login.email.as_deref(), Some("user@example.invalid"));
    assert_eq!(login.earliest_refresh_at, Some(1893456000));
    assert!(login.expires_at > chrono::Utc::now().timestamp());
    assert!(login.sharing());
    let renewed = api.refresh(CLIENT, &login).await.ok().unwrap();
    assert_eq!(renewed.scopes, login.scopes);
    assert_eq!(renewed.id_token, login.id_token);
    assert_eq!(renewed.refresh_token.as_deref(), Some("refresh-2"));
    assert!(matches!(
        api.refresh(CLIENT, &renewed).await,
        Err(RefreshError::RetryLater)
    ));
    assert!(matches!(
        api.refresh(CLIENT, &renewed).await,
        Err(RefreshError::Terminal)
    ));
    let forms = server.await.unwrap();
    assert_eq!(forms.len(), 4);
    assert_eq!(forms[0]["redirect_uri"], REDIRECT);
    assert_eq!(forms[0]["code"], "code/+&");
    assert_eq!(forms[0]["code_verifier"], "challenge-verifier");
    assert_eq!(forms[0]["grant_type"], "authorization_code");
    assert_eq!(forms[1]["grant_type"], "refresh_token");
    assert_eq!(forms[1]["refresh_token"], "refresh+1");
    assert_eq!(forms[2]["refresh_token"], "refresh-2");
    for form in forms {
        assert_eq!(form["client_id"], CLIENT);
        assert_eq!(form["resource"], RESOURCE);
        assert!(!form.contains_key("scope") && !form.contains_key("client_secret"));
    }
    // A first-registration placeholder is never usable for a token endpoint.
    assert!(matches!(
        refresh("dynamic_agent_client", &renewed).await,
        Err(RefreshError::RetryLater)
    ));
}

#[tokio::test]
async fn revocation_requires_trusted_discovery_and_retries_only_transient_errors() {
    let doc = |url| json!({"issuer":ISSUER,"revocation_endpoint":url}).to_string();
    let (url, server) = mock(vec![(200, doc("https://other.invalid/revoke"))]).await;
    assert!(!service(&url).revoke(CLIENT, "token").await);
    assert!(server.await.unwrap().is_empty());
    let (url, server) = mock(vec![
        (200, doc("MOCK_ENDPOINT")),
        (200, "<html>Access denied</html>".into()),
    ])
    .await;
    assert!(!service(&url).revoke(CLIENT, "token").await);
    assert_eq!(server.await.unwrap().len(), 1);
    let (url, server) = mock(vec![
        (200, doc("MOCK_ENDPOINT")),
        (502, String::new()),
        (200, String::new()),
    ])
    .await;
    assert!(service(&url).revoke(CLIENT, "token").await);
    let forms = server.await.unwrap();
    assert_eq!(forms.len(), 2);
    assert_eq!(forms[0], forms[1]);
    assert_eq!(forms[0]["token"], "token");
    assert_eq!(forms[0]["client_id"], CLIENT);
    assert_eq!(forms[0]["token_type_hint"], "refresh_token");
    assert!(!revoke("dynamic_agent_client", "token").await);
}
