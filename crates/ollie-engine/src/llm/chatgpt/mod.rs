//! Sign in with ChatGPT for local apps. Only the OpenAI Responses route
//! may receive a plan token. It never crosses the webview or CLI boundary.
mod oauth;
#[cfg(test)]
mod tests;
mod vault;

#[cfg(not(test))]
use super::catalog;
use super::{invalid, validate, OllieEngine, Target, STALE};
use oauth::{RefreshError, Tokens};
use ollie_agents::CancellationToken;
use ollie_core::{
    ChatgptAccount, ChatgptResult, ChatgptStatus, LlmModel, LlmProtocol, LlmProvider, OllieError,
    OllieResult, CHATGPT_PROVIDER_ID, OPENAI_BASE_URL,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use uuid::Uuid;
use vault::Vault;

const REAUTH: &str =
    "请在模型与服务商中重新登录 ChatGPT。 / Sign in to ChatGPT again in Models & providers.";
const PERMISSION: &str = "尚未授权使用 ChatGPT 套餐。请授权或另选模型。 / ChatGPT plan usage is not enabled. Grant permission or select another model.";
const RETRY: &str = "暂时无法续期 ChatGPT 登录，请稍后重试。 / Could not renew the ChatGPT session. Try again later.";

#[derive(Default)]
pub(super) struct Sessions {
    // A browser interaction never owns the refresh lock.
    pending: Mutex<Option<CancellationToken>>,
    changes: tokio::sync::Mutex<()>,
    running: Mutex<CancellationToken>,
    #[cfg(test)]
    service: tests::Service,
}

impl Sessions {
    fn interrupt(&self) {
        std::mem::take(&mut *self.running.lock()).cancel();
    }
}

#[derive(Serialize, Deserialize)]
struct Registration {
    // The local id, the issued client ID, and the verified subject have
    // distinct lifecycles. In particular, email never identifies a registration.
    id: String,
    client_id: String,
    subject: Option<String>,
    email: Option<String>,
    tokens: Option<Tokens>,
}

#[derive(Serialize, Deserialize)]
struct Accounts {
    host: String,
    profiles: Vec<Registration>,
    active: Option<String>,
    version: String,
    models: Vec<LlmModel>,
    welcomed: bool,
}

impl Default for Accounts {
    fn default() -> Self {
        Self {
            host: format!("urn:uuid:{}", Uuid::new_v4()),
            profiles: vec![],
            active: None,
            version: String::new(),
            models: vec![],
            welcomed: false,
        }
    }
}

impl Accounts {
    fn profile(&self, id: &str) -> OllieResult<usize> {
        self.profiles
            .iter()
            .position(|p| p.id == id)
            .ok_or_else(|| invalid(STALE))
    }

    fn current(&self) -> OllieResult<usize> {
        self.profile(self.active.as_deref().ok_or_else(|| invalid(REAUTH))?)
    }

    fn deactivate(&mut self) {
        self.active = None;
        self.models.clear();
        self.version.clear();
    }

    fn public(&self) -> ChatgptStatus {
        ChatgptStatus {
            accounts: self
                .profiles
                .iter()
                .enumerate()
                .map(|(i, p)| ChatgptAccount {
                    id: p.id.clone(),
                    label: format!("{} · {}", p.email.as_deref().unwrap_or("ChatGPT"), i + 1),
                    signed_in: p.tokens.is_some(),
                    sharing: p.tokens.as_ref().is_some_and(Tokens::sharing),
                })
                .collect(),
            active_id: self.active.clone(),
        }
    }

    fn provider(&self) -> LlmProvider {
        let enabled = self
            .current()
            .ok()
            .and_then(|i| self.profiles[i].tokens.as_ref())
            .is_some_and(Tokens::sharing)
            && !self.models.is_empty()
            && !self.version.is_empty();
        LlmProvider {
            id: CHATGPT_PROVIDER_ID.into(),
            name: "ChatGPT".into(),
            url: OPENAI_BASE_URL.into(),
            protocol: LlmProtocol::OpenaiResponses,
            connected: enabled,
            version: if enabled {
                self.version.clone()
            } else {
                String::new()
            },
            models: if enabled { self.models.clone() } else { vec![] },
        }
    }
}

// The browser listener is closed on timeout, cancellation or task drop.
struct Attempt<'a>(&'a Sessions);
impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        self.0.pending.lock().take();
    }
}

fn login_cancelled() -> OllieError {
    OllieError::Cancelled("已取消 ChatGPT 登录。 / ChatGPT sign-in cancelled.".into())
}

impl OllieEngine {
    fn sessions(&self) -> &Sessions {
        &self.llm.chatgpt
    }

    /// Project only the non-secret account picker and the active catalogue into
    /// SQLite. A stale projection cannot route a turn without a matching vault.
    fn publish_chatgpt(
        &self,
        data: &Accounts,
        welcome: bool,
        warning: Option<String>,
    ) -> OllieResult<ChatgptResult> {
        let _lock = self.llm.verified.lock();
        let mut config = self.get_llm_config()?;
        let provider = data.provider();
        validate(&provider)?;
        let first = !config.providers.iter().any(|p| p.connected);
        let previous = config
            .providers
            .iter_mut()
            .find(|p| p.id == CHATGPT_PROVIDER_ID)
            .ok_or_else(|| invalid(STALE))?;
        if previous.version != provider.version {
            self.sessions().interrupt();
        }
        *previous = provider;
        if first && previous.connected {
            config.primary = previous
                .models
                .iter()
                .find(|m| m.enabled)
                .map(|m| previous.model_key(m))
                .unwrap_or_default();
        }
        config.chatgpt = data.public();
        config.clear_stale_defaults();
        self.store.save_llm_config(&config)?;
        Ok(ChatgptResult {
            config,
            welcome,
            warning,
        })
    }

    pub fn chatgpt_cancel_sign_in(&self) {
        if let Some(attempt) = self.sessions().pending.lock().as_ref() {
            attempt.cancel();
        }
    }

    pub fn open_chatgpt_usage(&self) -> OllieResult<()> {
        oauth::open_usage()
    }

    pub async fn chatgpt_sign_in(&self, account_id: Option<String>) -> OllieResult<ChatgptResult> {
        let sessions = self.sessions();
        let cancel = CancellationToken::new();
        {
            let mut pending = sessions.pending.lock();
            if pending.is_some() {
                return Err(invalid(
                    "ChatGPT 登录已开始。 / ChatGPT sign-in is already in progress.",
                ));
            }
            *pending = Some(cancel.clone());
        }
        let _attempt = Attempt(sessions);
        let (host, client, consent, hint) = {
            let _change = sessions.changes.lock().await;
            let vault = Vault::load(self.paths.state_dir()).await?;
            let data = &vault.data;
            let profile = account_id
                .as_deref()
                .map(|id| data.profile(id))
                .transpose()?
                .map(|i| &data.profiles[i]);
            let tokens = profile.and_then(|p| p.tokens.as_ref());
            (
                data.host.clone(),
                profile.map(|p| p.client_id.clone()),
                tokens.is_some_and(|t| !t.sharing()),
                tokens.map(|t| t.id_token.clone()),
            )
        };
        let grant = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(login_cancelled()),
            result = oauth::authorize(&host, client.as_deref(), consent, hint.as_deref()) => result?,
        };
        let _change = sessions.changes.lock().await;
        let mut vault = Vault::load(self.paths.state_dir()).await?;
        if cancel.is_cancelled() || vault.data.host != host {
            return Err(login_cancelled());
        }
        let index = vault
            .data
            .register(account_id.as_deref(), &grant.client_id)?;
        // Persist the issued registration even when a one-time code expires.
        // A retry reuses it without replacing any active credentials.
        let vault = vault.save().await?;
        self.publish_chatgpt(&vault.data, false, None)?;
        let tokens = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(login_cancelled()),
            result = oauth::exchange(grant) => result?,
        };
        self.accept_login(vault, index, tokens, &cancel).await
    }

    async fn accept_login(
        &self,
        mut vault: Vault,
        index: usize,
        tokens: Tokens,
        cancel: &CancellationToken,
    ) -> OllieResult<ChatgptResult> {
        let profile = &mut vault.data.profiles[index];
        if profile
            .subject
            .as_ref()
            .is_some_and(|id| *id != tokens.subject)
        {
            return Err(invalid("ChatGPT 账户不匹配，请重新选择。 / ChatGPT account mismatch. Select the original account."));
        }
        profile.email.clone_from(&tokens.email);
        profile.subject = Some(tokens.subject.clone());
        profile.tokens = Some(tokens);
        self.activate(vault, index, Some(cancel)).await
    }

    pub async fn chatgpt_select(&self, account_id: String) -> OllieResult<ChatgptResult> {
        let _change = self.sessions().changes.lock().await;
        let vault = Vault::load(self.paths.state_dir()).await?;
        let index = vault.data.profile(&account_id)?;
        let vault = self.renew(vault, index).await?;
        self.activate(vault, index, None).await
    }

    pub async fn chatgpt_refresh_models(&self) -> OllieResult<ChatgptResult> {
        let _change = self.sessions().changes.lock().await;
        let vault = Vault::load(self.paths.state_dir()).await?;
        let index = vault.data.current()?;
        let vault = self.renew(vault, index).await?;
        self.activate(vault, index, None).await
    }

    async fn activate(
        &self,
        mut vault: Vault,
        index: usize,
        login: Option<&CancellationToken>,
    ) -> OllieResult<ChatgptResult> {
        let id = vault.data.profiles[index].id.clone();
        let switched = login.is_some() || vault.data.active.as_ref() != Some(&id);
        if switched {
            vault.data.deactivate();
            vault.data.active = Some(id);
            vault.data.version = Uuid::new_v4().to_string();
        }
        let profile = &vault.data.profiles[index];
        let tokens = profile.tokens.as_ref().ok_or_else(|| invalid(REAUTH))?;
        let sharing = tokens.sharing();
        let warning = if sharing {
            let provider = vault.data.provider();
            let fetch = async {
                #[cfg(not(test))]
                let result = catalog::list(&provider, &tokens.access_token).await;
                #[cfg(test)]
                let result = self
                    .sessions()
                    .service
                    .models(&provider, &tokens.access_token);
                result
            };
            let result = if let Some(cancel) = login {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(login_cancelled()),
                    result = fetch => result,
                }
            } else {
                fetch.await
            };
            match result {
                Ok(models) if !models.is_empty() => {
                    vault.data.models = models;
                    None
                }
                Ok(_) => {
                    vault.data.models.clear();
                    Some("此账户没有可用模型。 / No models are available for this account.".into())
                }
                Err(err) => Some(err.to_string()),
            }
        } else {
            vault.data.models.clear();
            Some(PERMISSION.into())
        };
        if login.is_some_and(CancellationToken::is_cancelled) {
            return Err(login_cancelled());
        }
        let welcome = sharing && !vault.data.welcomed;
        vault.data.welcomed |= welcome;
        let vault = vault.save().await?;
        self.publish_chatgpt(&vault.data, welcome, warning)
    }

    pub async fn chatgpt_sign_out(&self, account_id: String) -> OllieResult<ChatgptResult> {
        self.chatgpt_cancel_sign_in();
        let _change = self.sessions().changes.lock().await;
        let mut vault = Vault::load(self.paths.state_dir()).await?;
        let index = vault.data.profile(&account_id)?;
        if vault.data.active.as_ref() == Some(&account_id) {
            self.sessions().interrupt();
            vault.data.deactivate();
        }
        let profile = &mut vault.data.profiles[index];
        let warning = if let Some(refresh) = profile
            .tokens
            .as_ref()
            .and_then(|t| t.refresh_token.as_deref())
        {
            let client = &profile.client_id;
            #[cfg(not(test))]
            let revoked = oauth::revoke(client, refresh).await;
            #[cfg(test)]
            let revoked = self.sessions().service.revoke(client, refresh);
            (!revoked).then(|| "已在本机退出，未能确认远端撤销。请在 ChatGPT 设置中断开授权。 / Signed out locally. Revocation was not confirmed. Disconnect the app in ChatGPT settings.".into())
        } else {
            None
        };
        profile.tokens = None;
        let vault = vault.save().await?;
        self.publish_chatgpt(&vault.data, false, warning)
    }

    async fn renew(&self, mut vault: Vault, index: usize) -> OllieResult<Vault> {
        let entry = &vault.data.profiles[index];
        let tokens = entry.tokens.as_ref().ok_or_else(|| invalid(REAUTH))?;
        let now = chrono::Utc::now().timestamp();
        if tokens.expires_at > now + 120
            || (tokens.expires_at > now
                && (tokens.earliest_refresh_at.is_some_and(|t| t > now)
                    || tokens.refresh_token.is_none()))
        {
            return Ok(vault);
        }
        let result = if tokens.refresh_token.is_none() {
            Err(RefreshError::Terminal)
        } else {
            #[cfg(not(test))]
            let refresh = oauth::refresh(&entry.client_id, tokens).await;
            #[cfg(test)]
            let refresh = self.sessions().service.refresh(&entry.client_id, tokens);
            refresh
        };
        match result {
            Ok(replacement) if replacement.subject == tokens.subject => {
                let lost_scope = tokens.sharing() && !replacement.sharing();
                vault.data.profiles[index].tokens = Some(replacement);
                if lost_scope && vault.data.active.as_ref() == Some(&vault.data.profiles[index].id)
                {
                    vault.data.models.clear();
                    self.sessions().interrupt();
                }
                let vault = vault.save().await?;
                self.publish_chatgpt(&vault.data, false, None)?;
                Ok(vault)
            }
            Err(RefreshError::RetryLater) => Err(invalid(RETRY)),
            _ => {
                if vault.data.active.as_ref() == Some(&entry.id) {
                    vault.data.deactivate();
                    self.sessions().interrupt();
                }
                vault.data.profiles[index].tokens = None;
                let vault = vault.save().await?;
                self.publish_chatgpt(&vault.data, false, None)?;
                Err(invalid(REAUTH))
            }
        }
    }

    pub(in crate::llm) async fn chatgpt_target(
        self: &Arc<Self>,
        version: String,
        model: LlmModel,
        allow_read: bool,
    ) -> OllieResult<Target> {
        // Let a started refresh persist its rotating credentials even if the user
        // cancels the turn while waiting. No inference is made by this task.
        let engine = Arc::clone(self);
        tokio::spawn(async move {
            let _change = engine.sessions().changes.lock().await;
            let vault = Vault::load(engine.paths.state_dir()).await?;
            if version.is_empty()
                || vault.data.version != version
                || !vault.data.models.contains(&model)
            {
                return Err(invalid(STALE));
            }
            let index = vault.data.current()?;
            let vault = engine.renew(vault, index).await?;
            let tokens = vault.data.profiles[index]
                .tokens
                .as_ref()
                .ok_or_else(|| invalid(REAUTH))?;
            if !tokens.sharing() {
                return Err(invalid(PERMISSION));
            }
            let session = engine.sessions().running.lock().clone();
            Ok(Target {
                deepseek: false,
                chatgpt: true,
                chatgpt_session: Some(session),
                url: OPENAI_BASE_URL.into(),
                protocol: LlmProtocol::OpenaiResponses,
                images: vec![],
                api_key: tokens.access_token.clone(),
                model,
                allow_read,
                extended_read: false,
                allow_actions: false,
                planning: false,
                documents: String::new(),
                external: None,
                prototype_store: None,
                prototype_publish: false,
                remote_session: None,
            })
        })
        .await
        .map_err(|_| invalid(RETRY))?
    }
}

impl Accounts {
    fn register(&mut self, id: Option<&str>, client_id: &str) -> OllieResult<usize> {
        if client_id.is_empty() || client_id == "dynamic_agent_client" {
            return Err(invalid("Missing ChatGPT registration."));
        }
        if let Some(id) = id {
            let index = self.profile(id)?;
            return if self.profiles[index].client_id == client_id {
                Ok(index)
            } else {
                Err(invalid(STALE))
            };
        }
        if self.profiles.iter().any(|p| p.client_id == client_id) {
            return Err(invalid(
                "请使用已保存的 ChatGPT 账户登录。 / Sign in using the saved ChatGPT account.",
            ));
        }
        self.profiles.push(Registration {
            id: Uuid::new_v4().to_string(),
            client_id: client_id.to_owned(),
            subject: None,
            email: None,
            tokens: None,
        });
        Ok(self.profiles.len() - 1)
    }
}
