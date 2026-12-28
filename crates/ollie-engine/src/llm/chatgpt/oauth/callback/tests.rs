use super::*;
use std::collections::HashMap;

#[test]
fn first_sign_in_and_reauthorization_use_distinct_pkce_parameters() {
    let redirect = "http://127.0.0.1:41112/auth/callback";
    let mut seen = std::collections::HashSet::new();
    for (existing, consent) in [
        (None, false),
        (Some("oaiapp_1"), false),
        (Some("oaiapp_1"), true),
    ] {
        let (state, nonce, verifier) = (random().unwrap(), random().unwrap(), random().unwrap());
        for random_value in [&state, &nonce, &verifier] {
            assert!(seen.insert(random_value.clone()));
            assert_eq!(URL_SAFE_NO_PAD.decode(random_value).unwrap().len(), 32);
        }
        let url = authorization_url(
            "urn:uuid:example",
            existing,
            consent,
            redirect,
            &state,
            &nonce,
            &verifier,
        )
        .unwrap();
        assert_eq!(url.origin().ascii_serialization(), ISSUER);
        assert_eq!(url.path(), "/api/accounts/authorize");
        let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(params["client_id"], existing.unwrap_or(NEW_CLIENT));
        assert_eq!(
            params.get("agent_name_hint").map(String::as_str),
            existing.is_none().then_some("Ollie")
        );
        assert_eq!(
            params.get("prompt").map(String::as_str),
            consent.then_some("consent")
        );
        assert_eq!(params["redirect_uri"], redirect);
        assert_eq!(params["ext_agent_host_id"], "urn:uuid:example");
        assert_eq!(params["state"], state);
        assert_eq!(params["nonce"], nonce);
        assert_eq!(params["response_type"], "code");
        assert_eq!(params["resource"], "https://api.openai.com/v1");
        assert_eq!(
            params["scope"],
            "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
        );
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(
            params["code_challenge"],
            URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
        );
        assert!(!url.as_str().contains(&verifier));
        assert!(!url.as_str().contains("token_hint"));
    }
}

#[test]
fn callback_is_bound_to_state_and_selected_registration() {
    let parse = |query, existing| parse_callback(query, "match", existing);
    for query in [
        "code=value",
        "state=other&error=access_denied",
        "state=match&state=other&code=x",
    ] {
        assert!(parse(query, None).is_none());
    }
    for query in [
        "state=match&code=value",
        "state=match&client_id=dynamic_agent_client&code=value",
        "state=match&client_id=new&code=",
        "state=match&client_id=new&code=x&iss=https://other.invalid",
        "state=match&client_id=new&code=x&error=access_denied&error_description=secret",
    ] {
        let err = parse(query, None).unwrap().unwrap_err();
        assert!(!err.to_string().contains("secret"));
    }
    assert!(parse("state=match&client_id=new&code=x", Some("old"))
        .unwrap()
        .is_err());
    for query in ["state=match&code=y", "state=match&code=y&client_id=old"] {
        assert_eq!(
            parse(query, Some("old")).unwrap().unwrap(),
            ("old".into(), "y".into())
        );
    }
}

async fn request(address: &str, host: &str, method: &str, path: &str) -> String {
    let mut socket = TcpStream::connect(address).await.unwrap();
    socket
        .write_all(format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut response = String::new();
    timeout(Duration::from_secs(3), socket.read_to_string(&mut response))
        .await
        .unwrap()
        .unwrap();
    response
}

#[tokio::test]
async fn retained_hint_is_released_once_only_to_the_fixed_authorization_url() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let redirect = format!("http://{address}{CALLBACK}");
    let hint = "test.retained.id";
    let build =
        |id| authorization_url("host", id, false, &redirect, "state", "nonce", "verifier").unwrap();
    assert!(browser_target(build(None), &address, Some(hint)).is_err());
    let url = build(Some("client"));
    let (direct, start) = browser_target(url.clone(), &address, None).unwrap();
    assert!(start.is_none());
    assert_eq!(direct, url.as_str());
    let (launch, start) = browser_target(url, &address, Some(hint)).unwrap();
    let path = launch.strip_prefix(&format!("http://{address}")).unwrap();
    assert!(!launch.contains(hint));
    assert_eq!(
        URL_SAFE_NO_PAD
            .decode(path.strip_prefix("/start/").unwrap())
            .unwrap()
            .len(),
        32
    );
    let host = address.clone();
    let job =
        tokio::spawn(
            async move { receive(&listener, &host, "state", Some("client"), start).await },
        );
    for (host, method, target) in [
        ("other.invalid", "GET", path),
        (address.as_str(), "POST", path),
        (address.as_str(), "GET", "/start/other"),
        (address.as_str(), "GET", &format!("{path}?extra=x")),
    ] {
        let reply = request(&address, host, method, target).await;
        assert!(reply.starts_with("HTTP/1.1 400"));
        assert!(!reply.contains(hint));
    }
    let result = request(&address, &address, "GET", path).await;
    assert!(result.starts_with("HTTP/1.1 302"));
    assert!(result.contains("Cache-Control: no-store"));
    assert!(result.contains("Referrer-Policy: no-referrer"));
    let location = result
        .lines()
        .find_map(|s| s.strip_prefix("Location: "))
        .unwrap();
    let dest = Url::parse(location).unwrap();
    assert_eq!(&dest[..url::Position::AfterPath], AUTHORIZE);
    let fields: HashMap<_, _> = dest.query_pairs().into_owned().collect();
    assert_eq!(fields["id_token_hint"], hint);
    assert_eq!(fields["client_id"], "client");
    assert_eq!(fields["redirect_uri"], redirect);
    let replay = request(&address, &address, "GET", path).await;
    assert!(replay.starts_with("HTTP/1.1 400"));
    assert!(!replay.contains(hint));
    let callback = request(
        &address,
        &address,
        "GET",
        "/auth/callback?state=state&code=ok",
    )
    .await;
    assert!(callback.starts_with("HTTP/1.1 200"));
    assert!(!callback.contains(hint));
    assert_eq!(job.await.unwrap().unwrap(), ("client".into(), "ok".into()));
}

#[tokio::test]
async fn loopback_ignores_unrelated_traffic_and_closes_after_one_matching_grant() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let host = address.clone();
    let job = tokio::spawn(async move { receive(&listener, &host, "good", None, None).await });
    for (path, host, valid) in [
        (
            "/auth/callback?state=good&code=secret&client_id=id",
            "localhost",
            false,
        ),
        (
            "/wrong?state=good&code=secret&client_id=id",
            address.as_str(),
            false,
        ),
        (
            "/auth/callback?state=bad&code=secret&client_id=id",
            address.as_str(),
            false,
        ),
        (
            "/auth/callback?state=good&code=secret%2Bcode&client_id=id",
            address.as_str(),
            true,
        ),
    ] {
        let response = request(&address, host, "GET", path).await;
        assert_eq!(response.starts_with("HTTP/1.1 200"), valid);
        assert!(response.contains("Cache-Control: no-store"));
        assert!(!response.contains("secret"));
    }
    assert_eq!(
        timeout(Duration::from_secs(2), job)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        ("id".into(), "secret+code".into())
    );
}
