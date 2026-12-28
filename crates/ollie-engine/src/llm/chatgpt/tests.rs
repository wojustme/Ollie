use super::*;
use crate::tests::make_test_engine;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[derive(Default)]
pub(super) struct Service {
    pub(super) calls: AtomicUsize,
    busy: AtomicBool,
    expired: AtomicBool,
    pub(super) offline: AtomicBool,
    no_scope: AtomicBool,
}

impl Service {
    pub(super) fn models(&self, provider: &LlmProvider, token: &str) -> OllieResult<Vec<LlmModel>> {
        assert_eq!(provider.url, OPENAI_BASE_URL);
        assert_eq!(provider.protocol, LlmProtocol::OpenaiResponses);
        assert!(token.starts_with("access-"));
        if self.offline.load(Ordering::SeqCst) {
            return Err(invalid("offline"));
        }
        Ok(vec![LlmModel {
            id: "chat-test".into(),
            name: "Chat test".into(),
            context: 8192,
            enabled: true,
            tools: true,
            vision: true,
            efforts: vec!["low".into()],
        }])
    }

    pub(super) fn revoke(&self, client: &str, refresh: &str) -> bool {
        assert!(client.starts_with("client-") && refresh.starts_with("refresh-"));
        !self.offline.load(Ordering::SeqCst)
    }

    pub(super) fn refresh(&self, client: &str, old: &Tokens) -> Result<Tokens, RefreshError> {
        assert!(client.starts_with("client-"));
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.busy.load(Ordering::SeqCst) {
            return Err(RefreshError::RetryLater);
        }
        if self.expired.load(Ordering::SeqCst) {
            return Err(RefreshError::Terminal);
        }
        let mut next = tokens(&old.subject);
        next.access_token = "access-rotated".into();
        next.refresh_token = Some("refresh-rotated".into());
        if self.no_scope.load(Ordering::SeqCst) {
            next.scopes.clear();
        }
        Ok(next)
    }
}

fn tokens(sub: &str) -> Tokens {
    Tokens {
        subject: sub.into(),
        email: Some("test@example.org".into()),
        access_token: format!("access-{sub}"),
        refresh_token: Some(format!("refresh-{sub}")),
        id_token: "private-id-token".into(),
        expires_at: chrono::Utc::now().timestamp() + 3600,
        earliest_refresh_at: None,
        scopes: vec!["chatgpt.tokens.use.direct".into()],
    }
}

async fn sign_in(engine: &OllieEngine, client: &str, tokens: Tokens) -> ChatgptResult {
    let mut vault = Vault::load(engine.paths.state_dir()).await.unwrap();
    let profile = vault.data.register(None, client).unwrap();
    engine
        .accept_login(vault, profile, tokens, &CancellationToken::new())
        .await
        .unwrap()
}

fn model_key(result: &ChatgptResult) -> String {
    let p = result
        .config
        .providers
        .iter()
        .find(|p| p.id == CHATGPT_PROVIDER_ID)
        .unwrap();
    p.model_key(&p.models[0])
}

#[tokio::test]
async fn same_email_registrations_are_distinct_and_turns_never_move_between_accounts() {
    let (_tmp, engine, _) = make_test_engine();
    let first = sign_in(&engine, "client-1", tokens("one")).await;
    assert!(first.welcome && first.warning.is_none());
    let first_id = first.config.chatgpt.active_id.unwrap();
    let key = first.config.primary;
    let original = engine.llm_target(key.clone(), true).await.unwrap();
    assert!(original.chatgpt && original.allow_read);
    assert_eq!(original.api_key, "access-one");
    assert_eq!(original.url, OPENAI_BASE_URL);
    let second = sign_in(&engine, "client-2", tokens("two")).await;
    assert!(!second.welcome && second.config.primary.is_empty());
    let accounts = &second.config.chatgpt.accounts;
    assert_eq!(accounts.len(), 2);
    assert_ne!(accounts[0].label, accounts[1].label);
    assert_ne!(accounts[0].id, accounts[1].id);
    assert!(original.chatgpt_session.unwrap().is_cancelled());
    assert!(engine.llm_target(key.clone(), false).await.is_err());
    let other = engine.llm_target(model_key(&second), false).await.unwrap();
    assert_eq!(other.api_key, "access-two");
    let selected = engine.chatgpt_select(first_id.clone()).await.unwrap();
    assert_ne!(key, model_key(&selected));
    assert!(other.chatgpt_session.unwrap().is_cancelled());
    let active = engine
        .llm_target(model_key(&selected), false)
        .await
        .unwrap();
    let session = active.chatgpt_session.unwrap();
    assert_eq!(active.api_key, "access-one");
    engine
        .chatgpt_sign_out(accounts[1].id.clone())
        .await
        .unwrap();
    assert!(!session.is_cancelled());
    engine
        .sessions()
        .service
        .offline
        .store(true, Ordering::SeqCst);
    let out = engine.chatgpt_sign_out(first_id.clone()).await.unwrap();
    assert!(out.warning.is_some() && session.is_cancelled());
    assert!(out.config.chatgpt.active_id.is_none());
    assert!(out
        .config
        .chatgpt
        .accounts
        .iter()
        .all(|p| !p.signed_in && !p.sharing));
    assert!(engine
        .llm_target(model_key(&selected), false)
        .await
        .is_err());
    let mut vault = Vault::load(engine.paths.state_dir()).await.unwrap();
    assert!(vault.data.profiles.iter().all(|p| p.tokens.is_none()));
    assert!(vault.data.register(None, "client-1").is_err());
    assert!(vault.data.register(None, "dynamic_agent_client").is_err());
    assert!(vault.data.register(Some(&first_id), "client-2").is_err());
    let i = vault.data.register(Some(&first_id), "client-1").unwrap();
    assert!(engine
        .accept_login(vault, i, tokens("other"), &CancellationToken::new())
        .await
        .is_err());
}

#[tokio::test]
async fn identity_without_plan_permission_and_discovery_failure_can_recover() {
    let (_tmp, engine, _) = make_test_engine();
    let mut identity = tokens("one");
    identity.scopes.clear();
    let first = sign_in(&engine, "client-1", identity).await;
    let account = &first.config.chatgpt.accounts[0];
    assert!(account.signed_in && !account.sharing && !first.welcome);
    assert_eq!(first.warning.as_deref(), Some(PERMISSION));
    assert!(first.config.primary.is_empty());
    let mut vault = Vault::load(engine.paths.state_dir()).await.unwrap();
    let i = vault.data.register(Some(&account.id), "client-1").unwrap();
    engine
        .sessions()
        .service
        .offline
        .store(true, Ordering::SeqCst);
    let offline = engine
        .accept_login(vault, i, tokens("one"), &CancellationToken::new())
        .await
        .unwrap();
    assert!(offline.welcome && offline.warning.is_some());
    assert!(offline.config.primary.is_empty());
    engine
        .sessions()
        .service
        .offline
        .store(false, Ordering::SeqCst);
    let ready = engine.chatgpt_refresh_models().await.unwrap();
    assert!(!ready.welcome && ready.warning.is_none());
    assert_eq!(ready.config.primary, model_key(&ready));
    assert!(engine.llm_target(model_key(&ready), false).await.is_ok());
}

#[tokio::test]
async fn transient_refresh_failures_preserve_grants_and_concurrent_sends_rotate_once() {
    let (_tmp, engine, _) = make_test_engine();
    let mut expired = tokens("one");
    expired.expires_at = 0;
    let key = sign_in(&engine, "client-1", expired).await.config.primary;
    let service = &engine.sessions().service;
    service.busy.store(true, Ordering::SeqCst);
    assert!(engine.llm_target(key.clone(), false).await.is_err());
    assert!(engine.get_llm_config().unwrap().chatgpt.accounts[0].signed_in);
    service.busy.store(false, Ordering::SeqCst);
    let (a, b) = tokio::join!(
        engine.llm_target(key.clone(), false),
        engine.llm_target(key, false)
    );
    assert_eq!(a.unwrap().api_key, "access-rotated");
    assert_eq!(b.unwrap().api_key, "access-rotated");
    assert_eq!(service.calls.load(Ordering::SeqCst), 2);
    let vault = Vault::load(engine.paths.state_dir()).await.unwrap();
    let new = vault.data.profiles[0].tokens.as_ref().unwrap();
    assert_eq!(new.refresh_token.as_deref(), Some("refresh-rotated"));
}

#[tokio::test]
async fn revoked_scope_or_terminal_refresh_invalidates_models_without_fallback() {
    for lost_scope in [false, true] {
        let (_tmp, engine, _) = make_test_engine();
        let mut expired = tokens("one");
        expired.expires_at = 0;
        let key = sign_in(&engine, "client-1", expired).await.config.primary;
        let session = engine.sessions().running.lock().clone();
        let service = &engine.sessions().service;
        service.no_scope.store(lost_scope, Ordering::SeqCst);
        service.expired.store(!lost_scope, Ordering::SeqCst);
        assert!(engine.llm_target(key.clone(), false).await.is_err());
        assert!(session.is_cancelled());
        assert!(engine.llm_target(key.clone(), false).await.is_err());
        assert_eq!(service.calls.load(Ordering::SeqCst), 1);
        let config = engine.get_llm_config().unwrap();
        assert_eq!(config.chatgpt.accounts[0].signed_in, lost_scope);
        assert!(!config.chatgpt.accounts[0].sharing);
        assert!(config.primary.is_empty() && config.resolve(&key).is_none());
    }
}

#[tokio::test]
async fn plan_route_is_sealed_and_never_accepts_api_key_operations() {
    let (_tmp, engine, _) = make_test_engine();
    let mut config = sign_in(&engine, "client-1", tokens("one")).await.config;
    let key = config.primary.clone();
    let provider = config.resolve(&key).unwrap().0.clone();
    assert!(engine
        .list_llm_models(provider.clone(), Some("fake".into()))
        .await
        .is_err());
    assert!(engine
        .test_llm_connection(provider.clone(), None, "chat-test".into())
        .await
        .is_err());
    assert!(engine
        .save_llm_provider(provider.clone(), None, None)
        .await
        .is_err());
    assert!(engine
        .remove_llm_connection(provider.id.clone(), false)
        .await
        .is_err());
    let i = config
        .providers
        .iter()
        .position(|p| p.id == provider.id)
        .unwrap();
    config.providers[i].url = "https://example.org/v1".into();
    engine.store.save_llm_config(&config).unwrap();
    assert!(engine.llm_target(key.clone(), false).await.is_err());
    config.providers[i] = provider;
    config.providers[i].models[0].context += 1;
    engine.store.save_llm_config(&config).unwrap();
    assert!(engine.llm_target(key, false).await.is_err());
}

#[tokio::test]
async fn public_state_is_redacted_and_vault_rejects_corruption_and_competing_writers() {
    let (_tmp, engine, _) = make_test_engine();
    let result = sign_in(&engine, "client-private", tokens("one")).await;
    let public = serde_json::to_string(&result).unwrap();
    let dir = engine.paths.state_dir();
    let vault = Vault::load(dir.clone()).await.unwrap();
    assert!(Vault::load(dir.clone()).await.is_err());
    let path = dir.join("chatgpt.bin");
    let mut raw = std::fs::read(&path).unwrap();
    for secret in [
        "client-private",
        "access-one",
        "refresh-one",
        "private-id-token",
        &vault.data.host,
    ] {
        assert!(!public.contains(secret));
        assert!(!raw.windows(secret.len()).any(|w| w == secret.as_bytes()));
    }
    drop(vault);
    *raw.last_mut().unwrap() ^= 1;
    std::fs::write(path, raw).unwrap();
    assert!(Vault::load(dir).await.is_err());
    assert!(engine
        .llm_target(result.config.primary, false)
        .await
        .is_err());
}

#[tokio::test]
async fn cancel_blocks_concurrent_attempts_and_does_not_publish_a_session() {
    let (_tmp, engine, _) = make_test_engine();
    let cancel = CancellationToken::new();
    *engine.sessions().pending.lock() = Some(cancel.clone());
    let guard = Attempt(engine.sessions());
    assert!(engine.chatgpt_sign_in(None).await.is_err());
    engine.chatgpt_cancel_sign_in();
    assert!(cancel.is_cancelled());
    drop(guard);
    assert!(engine.sessions().pending.lock().is_none());
    let mut vault = Vault::load(engine.paths.state_dir()).await.unwrap();
    let i = vault.data.register(None, "client-1").unwrap();
    assert!(matches!(
        engine.accept_login(vault, i, tokens("one"), &cancel).await,
        Err(OllieError::Cancelled(_))
    ));
    assert!(engine.get_llm_config().unwrap().chatgpt.accounts.is_empty());
    assert!(Vault::load(engine.paths.state_dir())
        .await
        .unwrap()
        .data
        .profiles
        .is_empty());
}
